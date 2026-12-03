"""Simulated closed-loop robot policy test. Model outputs are world-frame tool increments, never joint angles."""

import json
import time
import numpy as np
from scipy.spatial.transform import Rotation

from .capture import camera_recording, camera_report, delta, left_axis, sha256, write_json
from .policy_ipc import predict
from .tasks import GraspYellowCube, configured_task
from .grasp_evidence import HoldWindow


def bounded(vector, limit):
    return vector * min(1.0, limit / max(np.linalg.norm(vector), np.finfo(float).eps))


def joint_command(backend, action, cfg, open_jaw, closed_jaw, *, station=False):
    """Map [dx,dy,dz,wx,wy,wz,gripper] to five arm targets and a jaw target.

    Translational Jacobian rows are in m/rad. Angular rows use world-frame
    relative rotations and a metre lever-arm weight; damping keeps reachable
    five-DOF motion bounded at singularities without inventing a sixth axis.
    """
    action = np.asarray(action, dtype=float)
    if (
        action.shape != (7,)
        or not np.isfinite(action).all()
        or action[-1] not in (-1, 1)
    ):
        raise ValueError("Expected seven finite native actions and a binary gripper.")
    joints = backend.control_joints().astype(float)
    limits = np.asarray(backend.control_bounds())
    pose = backend.tcp_for(joints)
    jac = np.empty((6, 5))
    eps = np.cbrt(np.finfo(float).eps)
    for joint in range(5):
        probe = joints.copy()
        probe[joint] += eps
        next_pose = backend.tcp_for(probe)
        jac[:3, joint] = (next_pose[:3, 3] - pose[:3, 3]) / eps
        jac[3:, joint] = (
            Rotation.from_matrix(next_pose[:3, :3] @ pose[:3, :3].T).as_rotvec() / eps
        )
    weight = cfg["orientation_weight_m"]
    jac[3:] *= weight
    target = np.r_[
        bounded(action[:3], cfg["max_translation_m"]),
        weight * bounded(action[3:6], cfg["max_rotation_rad"]),
    ]
    update = np.linalg.solve(
        jac.T @ jac + cfg["ik_damping_m"] ** 2 * np.eye(5), jac.T @ target
    )
    jaw = open_jaw if action[6] < 0 else closed_jaw
    if station:
        from dozo.robot_learning.robots.station_motion import jaw_target
        jaw = jaw_target({"gripper_open_rad":open_jaw, "gripper_closed_rad":closed_jaw}, cfg, joints[5], action[6])
    command = np.r_[
        joints[:5]
        + np.clip(update, -cfg["max_joint_step_rad"], cfg["max_joint_step_rad"]),
        jaw,
    ]
    return np.clip(command, limits[:, 0], limits[:, 1])


def run_policy(folder, plan, backend):
    settings, cfg = plan["settings"], plan["settings"]["policy"]
    active = plan["robot_id"]
    model = plan["checkpoint"]
    task = configured_task(settings)
    if model.get("task_id") != task.id or model["instruction"] != task.instruction:
        raise ValueError("Selected checkpoint and simulated task bindings differ.")
    open_jaw = plan["grasp"]["motion"]["open_jaw_rad"]
    closed_jaw = plan["grasp"][plan["engine"]]["closed_jaw_rad"]
    backend.reset(np.r_[plan["grasp"]["scene"]["home_arm_rad"], open_jaw])
    window = HoldWindow(plan, backend.grasp_sample()) if task is GraspYellowCube else None
    initial = backend.state()
    origin = backend.tcp()[:3, 3].copy()
    left, tangent_valid = left_axis(plan, origin)
    travel = excursion = left_excursion = latency = error = 0.0
    images, targets, predicted, measured = [], [], [], []
    metrics = None
    clipped_steps = 0
    count = cfg["steps"]
    with (
        camera_recording(folder, settings) as publish,
        (folder / "trace.jsonl").open("x") as trace,
    ):
        for step in range(count):
            observed_at = time.monotonic()
            rgb = publish(backend.frame())
            if hasattr(backend, "inspect"):
                backend.inspect(rgb, None, step)
            write_json(
                folder / "progress.json",
                {
                    "stage": f"{model.get('robot_policy', {}).get('id', 'openvla')} inference {step + 1}/{count}",
                    "progress": step / count,
                    "metrics": metrics,
                },
            )
            response = predict(folder, rgb, step, cfg["response_timeout_s"])
            action = np.asarray(response["action"], dtype=float)
            if "station_budget" in settings:
                if time.monotonic() - observed_at >= settings["station_budget"]["max_observation_age_s"]:
                    raise ValueError("Station-budget observation expired before simulated dispatch.")
                clipped_steps += int(np.linalg.norm(action[:3]) > cfg["max_translation_m"]
                                     or np.linalg.norm(action[3:6]) > cfg["max_rotation_rad"])
            command = joint_command(backend, action, cfg, open_jaw, closed_jaw, station="station_budget" in settings)
            before = backend.tcp()
            evidence = {}
            if window is not None:
                samples = backend.advance_grasp(command)
                window.extend(samples)
                evidence = {"target_id": plan["target_id"], "grasp_samples": samples}
                if step == 0:
                    evidence["grasp_initial"] = window.initial
            else:
                backend.advance(command)
            after = backend.tcp()
            state = backend.state()
            # Measured opening is classified from the post-step *measured* jaw.
            jaw = state["joints_rad"][active][-1]
            observed = delta(
                before,
                after,
                -1.0 if abs(jaw - open_jaw) <= abs(jaw - closed_jaw) else 1.0,
            )
            offset = after[:3, 3] - origin
            travel += float(np.linalg.norm(observed[:3]))
            return_error = float(np.linalg.norm(offset))
            excursion = max(excursion, return_error)
            left_excursion = max(left_excursion, float(offset @ left))
            latency += response["inference_ms"]
            error += float(np.linalg.norm(action[:3] - observed[:3]))
            metrics = {
                "policy_steps": step + 1,
                "tcp_path_length_m": travel,
                "max_excursion_m": excursion,
                "left_excursion_m": left_excursion,
                "return_error_m": return_error,
                "mean_tracking_error_m": error / (step + 1),
                "mean_inference_ms": latency / (step + 1),
                "task_success": None,
            }
            if "station_budget" in settings:
                metrics["cartesian_clipped_steps"] = clipped_steps
            if window is not None:
                metrics.update(window.metrics())
                if step + 1 < count:
                    metrics["task_success"] = None
            elif step + 1 == count:
                metrics["task_success"] = task.score(left_excursion, return_error, tangent_valid, cfg)
            row = {
                **response, **evidence,
                "dt_s": 1 / settings["fps"],
                "wall_time_s": time.time(),
                "checkpoint_id": model["id"],
                "target_joints_rad": command.tolist(),
                "tcp_before_world": before.tolist(),
                "tcp_after_world": after.tolist(),
                "measured_action": observed.tolist(),
                "state": state,
                "metrics": metrics,
            }
            trace.write(json.dumps(row, allow_nan=False, separators=(",", ":")) + "\n")
            trace.flush()
            images.append(rgb)
            targets.append(command)
            predicted.append(action)
            measured.append(observed)
        final_rgb = publish(backend.frame())
    np.savez_compressed(
        folder / "rollout.npz",
        rgb=np.stack(images),
        final_rgb=final_rgb,
        predicted_action=np.stack(predicted),
        measured_action=np.stack(measured),
        target_joints_rad=np.stack(targets),
    )
    write_json(
        folder / "report.json",
        {
            "schema_version": 1,
            "scene_id": plan["scene"]["id"],
            "mode": "policy",
            "engine": plan["engine"],
            "engine_version": backend.version,
            "checkpoint": model,
            "instruction": task.instruction,
            "task_id": task.id,
            "metrics": metrics,
            "frames": count + 1,
            "physics_hz": settings["physics_hz"],
            "render_fps": settings["fps"],
            "image_size_px": settings["image_size_px"],
            "scoring": plan["grasp"]["evaluation"] if window is not None else {
                k: cfg[k]
                for k in (
                    "left_excursion_min_m",
                    "return_error_max_m",
                )
            },
            "objects": backend.summary,
            "object_state_initial": initial,
            "object_state_final": backend.state(),
            "camera": camera_report(plan),
            "physics_steps_in_intervals": count
            * (settings["physics_hz"] // settings["fps"]),
            "artifacts": {
                name: sha256(folder / name)
                for name in ("trace.jsonl", "rollout.npz", "replay.mp4")
            },
        },
    )
