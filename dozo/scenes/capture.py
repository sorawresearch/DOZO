"""Record paired pre-action RGB and measured world-frame TCP motion for scene training."""
from contextlib import contextmanager
import hashlib
import json
import math
import os
import subprocess

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation

from .tasks import GraspYellowCube, configured_task
from .grasp_evidence import HoldWindow


def sha256(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def write_json(path, value):
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(value, allow_nan=False, indent=2) + '\n')
    os.replace(temp, path)


def delta(before, after, grip):
    """T_tool_world maps local axes to world; R1 R0.T expresses the change in world axes."""
    turn = Rotation.from_matrix(after[:3, :3] @ before[:3, :3].T).as_rotvec()
    return np.asarray([*(after[:3, 3] - before[:3, 3]), *turn, grip], dtype=np.float32)


def left_axis(plan, origin):
    robot = next(o for o in plan["scene"]["objects"] if o["id"] == plan["robot_id"])
    up = Rotation.from_euler("xyz", robot["rotation_deg"], degrees=True).apply([0, 0, 1])
    tangent = np.cross(up, origin - np.asarray(robot["position_m"]))
    norm = np.linalg.norm(tangent)
    return tangent / max(norm, 1e-8), norm > 1e-8


def camera(plan):
    """Frame the full authored workcell, including props beyond the selected robot."""
    if spec := plan.get("capture_camera"):
        transform = np.asarray(spec["world_from_color"])
        eye = transform[:3, 3]
        return eye, eye + transform[:3, 2]
    objects = plan['scene']['objects']
    bounds = []
    for obj in objects:
        size = np.array(plan['scene']['assets'][obj['asset_id']]['size_m']) * obj['scale']
        rot = Rotation.from_euler('xyz', obj['rotation_deg'], degrees=True)
        anchor = np.array(obj['position_m'])
        for x in [-size[0]/2, size[0]/2]:
            for y in [-size[1]/2, size[1]/2]:
                for z in [0, size[2]]:
                    bounds.append(anchor + rot.apply([x, y, z]))
    if bounds:
        lo, hi = np.min(bounds, axis=0), np.max(bounds, axis=0)
    else:
        lo, hi = np.zeros(3), np.zeros(3)
    cfg = plan['settings']
    target = (lo + hi) / 2
    radius = max(cfg['min_view_radius_m'], np.linalg.norm(hi-lo) / 2)
    direction = np.array(cfg['camera_direction'], dtype=float)
    eye = target + direction / np.linalg.norm(direction) * radius / math.sin(math.radians(cfg['camera_fovy_deg']/2))
    return eye, target


def camera_report(plan):
    report = dict(zip(["eye_m", "look_at_m"], [v.tolist() for v in camera(plan)]))
    if spec := plan.get("capture_camera"):
        from .world_camera import resized_intrinsics
        report.update(capture_camera=spec, render_intrinsics=resized_intrinsics(spec, plan["settings"]["image_size_px"]))
    return report


@contextmanager
def camera_recording(folder, cfg):
    """Encode actual rendered poses into the replay and atomically publish the newest live image."""
    width, height = cfg['image_size_px']
    video_tmp = folder / 'encoding.mp4'
    proc = subprocess.Popen(['ffmpeg','-nostdin','-loglevel','error','-y','-f','rawvideo',
                             '-pix_fmt','rgb24','-s',f'{width}x{height}','-r',str(cfg['fps']),
                             '-i','-','-an','-threads','2','-c:v','libx264','-pix_fmt','yuv420p',
                             '-movflags','+faststart',str(video_tmp)], stdin=subprocess.PIPE)
    def publish(frame):
        rgb = np.asarray(frame)
        if rgb.dtype != np.uint8 or rgb.shape != (height,width,3) or rgb.max() == rgb.min():
            raise RuntimeError('Native simulation RGB was empty or had unexpected shape')
        rgb = np.ascontiguousarray(rgb)
        proc.stdin.write(rgb.tobytes())
        image_tmp = folder / 'frame.tmp'
        Image.fromarray(rgb).save(image_tmp, 'JPEG', quality=cfg['jpeg_quality'])
        image_tmp.replace(folder / 'frame.jpg')
        return rgb

    try:
        yield publish
    finally:
        proc.stdin.close()
        rc = proc.wait()
    if rc != 0:
        raise RuntimeError('Encoding the native camera replay failed')
    video_tmp.replace(folder/'replay.mp4')


def record(folder, plan, backend):
    """backend implements reset(q), advance(q), frame(), tcp(), state(). Physics precedes labels."""
    cfg = plan['settings']
    mode = plan['mode']
    if mode == "adapter":
        from .adapter_rollout import record_adapters
        return record_adapters(folder, plan, backend)
    if mode == "policy":
        from .policy_rollout import run_policy
        return run_policy(folder, plan, backend)
    task = configured_task(cfg) if mode in ('demonstrate', 'control', 'method') else None
    frames = cfg['demo_frames'] if task else cfg['preview_frames']
    episodes = cfg['episodes'] if task else [None]
    if mode in ('control', 'method'):
        episodes = episodes[:1]
    width, height = cfg['image_size_px']
    saved = []
    total = 0
    first = last = None
    with camera_recording(folder,cfg) as publish:
        with (folder / 'trace.jsonl').open('x') as trace:
            for episode in episodes:
                goal = np.array([*plan['grasp']['scene']['home_arm_rad'], plan['grasp']['motion']['open_jaw_rad']])
                if episode:
                    rng = np.random.default_rng(episode['seed'])
                    goal[0] += rng.uniform(*cfg['base_start_offset_rad'])
                    sweep = rng.uniform(*cfg['base_sweep_rad'])
                backend.reset(goal)
                initial = backend.state()
                if first is None:
                    first = initial
                images, actions = [], []
                grasping = task is GraspYellowCube
                if grasping:
                    from .grasp_expert import commands
                    if mode == 'method':
                        from itertools import repeat
                        from .method_target import select
                        decision, center = select(folder, plan, backend.frame())
                        try:
                            # Solve the reach before moving. An unreachable or missing target holds the home pose.
                            expert = iter(list(commands(plan, backend, center))) if center else repeat(goal)
                        except ValueError:
                            center, expert = None, repeat(goal)
                    else:
                        expert = commands(plan, backend)
                    window = HoldWindow(plan, backend.grasp_sample())
                if episode:
                    origin = backend.tcp()[:3, 3].copy()
                    left, tangent_valid = left_axis(plan, origin)
                    left_excursion = 0.0
                for step in range(frames):
                    rgb = publish(backend.frame())
                    if hasattr(backend, 'inspect'):
                        backend.inspect(rgb, episode['id'] if episode else None, step)
                    control = goal.copy()
                    row = {'episode':episode['id'] if episode else None,'frame':step,'dt_s':1/cfg['fps']}
                    if episode:
                        # A complete smooth outward/return trajectory. Commands vary independently by episode seed.
                        if grasping:
                            control = np.array(next(expert))
                            if mode == 'control':
                                control[-1] = plan['grasp']['motion']['open_jaw_rad']
                        else:
                            control[0] += task.base_offset(step, frames, sweep)
                        before = backend.tcp()
                    if grasping:
                        samples = backend.advance_grasp(control)
                        window.extend(samples)
                        row.update(target_id=plan['target_id'], grasp_samples=samples)
                        if step == 0:
                            row['grasp_initial'] = window.initial
                    else:
                        backend.advance(control)
                    last = backend.state()
                    if episode:
                        after = backend.tcp()
                        opened = plan['grasp']['motion']['open_jaw_rad']
                        closed = plan['grasp'][plan['engine']]['closed_jaw_rad']
                        jaw = last['joints_rad'][plan['robot_id']][-1]
                        if not math.isfinite(jaw) or (not grasping and abs(jaw-opened) > abs(jaw-closed)):
                            raise RuntimeError("Sweep demonstration requires a measured open gripper.")
                        offset = after[:3, 3] - origin
                        left_excursion = max(left_excursion, float(offset @ left))
                        grip = -1. if abs(jaw-opened) <= abs(jaw-closed) else 1.
                        action = delta(before, after, grip)
                        if not np.isfinite(action).all():
                            raise RuntimeError('Nonfinite measured robot motion')
                        row.update(target_joints_rad=control.tolist(),tcp_before_world=before.tolist(),
                                   tcp_after_world=after.tolist(),action=action.tolist())
                        images.append(rgb.copy())
                        actions.append(action)
                    row['state'] = last
                    trace.write(json.dumps(row,allow_nan=False,separators=(',',':'))+'\n')
                    trace.flush()
                    total += 1
                    write_json(folder/'progress.json', {'stage':'Recording '+(episode['id'] if episode else 'physics preview'),
                               'progress':total/(frames*len(episodes))})
                if episode:
                    travel = float(np.linalg.norm(np.array(actions)[:,:3],axis=1).sum())
                    if mode != 'method' and travel < cfg['min_observed_travel_m']:
                        raise RuntimeError(f'Simulated arm travelled only {travel:.5f} m')
                    return_error = float(np.linalg.norm(offset))
                    evidence = window.metrics() if grasping else {'left_excursion_m': left_excursion, 'return_error_m': return_error}
                    if mode in ('control', 'method'):
                        continue
                    if grasping and evidence['task_success'] is not True:
                        raise RuntimeError(f'Grasp demonstration failed native hold checks: {evidence}')
                    if not grasping and not task.score(left_excursion, return_error, tangent_valid, cfg['policy']):
                        raise RuntimeError(f'Sweep demonstration missed its task criteria: left {left_excursion:.5f} m, return error {return_error:.5f} m.')
                    arrays = folder/'episodes'
                    arrays.mkdir(exist_ok=True)
                    path = arrays/(episode['id']+'.npz')
                    # One digest connects the exact frame-ordered training labels to the native trace.
                    labels = np.ascontiguousarray(actions, dtype="<f4")
                    np.savez_compressed(path, rgb=np.stack(images), action=labels)
                    saved.append({**episode,'file':str(path.relative_to(folder)),'frames':frames,
                                  'sha256':sha256(path), 'action_sha256':hashlib.sha256(labels.tobytes()).hexdigest(),
                                  'tcp_path_length_m':travel,
                                  **evidence})
    if saved:
        write_json(folder/'demonstrations.json', {'schema_version':2,'task_id':task.id,'scene_id':plan['scene']['id'],
                   'scene_revision':plan['scene']['id'][6:],'instruction':task.instruction,
                   'action_schema':task.action_schema,'robot_id':plan['robot_id'],'episodes':saved})
    write_json(folder/'report.json', {'schema_version':1,'scene_id':plan['scene']['id'],'mode':mode,
               'engine':plan['engine'],'engine_version':backend.version,'physics_hz':cfg['physics_hz'],
               'render_fps':cfg['fps'],'frames':total,'image_size_px':[width,height],
               'task_id':task.id if task else None,'object_state_initial':first,'object_state_final':last,'objects':backend.summary,
               **({'metrics': evidence, 'control': 'open_jaw', 'target_id': plan['target_id']} if mode == 'control' else {}),
               **({'metrics': evidence, 'target_id': plan['target_id'], 'decision': decision, 'selected_center_m': center,
                   'method': {k: plan['method'][k] for k in ('id', 'digest')}} if mode == 'method' else {}),
               'episodes_recorded':len(saved),'physics_steps_in_intervals':total*(cfg['physics_hz']//cfg['fps']),
               'camera':camera_report(plan)})
