"""Run the RoArm grasp with Isaac PhysX and publish synchronized RTX frames."""

import base64
from io import BytesIO
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import time
import traceback

import numpy as np
from PIL import Image
from scipy.ndimage import label

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
PUBLIC = ROOT / "var/visualization/live"
# Both the checkout and the overlay expose shared research modules under dozo.
project = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(project / "runtime" if (project / "runtime/dozo").is_dir() else project))
from dozo.simulation.grasp_settings import archive_grasp_settings, load_grasp_settings, passed_grasp


def save(path, obj):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(obj, allow_nan=False))
    temp.replace(path)


def target_xy(image, pick, settings):
    scene, engine = settings["scene"], settings["isaac"]
    width, height = scene["image_size_px"]
    top = np.asarray(scene["overhead_position_m"])
    mask = engine["yellow_mask"]

    u, v = pick["u"], pick["v"]
    if not pick.get("found", True) or not (0 <= u < width and 0 <= v < height):
        raise ValueError("The policy did not select a visible block")
    r, g, b = image.astype(float).transpose(2, 0, 1)
    components, _ = label((r > mask["min_red"]) & (g > mask["min_green_red_ratio"] * r) & (b < mask["max_blue_green_ratio"] * g))
    hit = components[v, u]
    if not hit:
        raise ValueError("The policy pixel missed the yellow block")
    ys, xs = np.where(components == hit)
    if not mask["area_px"][0] <= len(xs) <= mask["area_px"][1]:
        raise ValueError("Selected region outside expected block size")
    delta = np.array([xs.mean() + 0.5 - width / 2, height / 2 - ys.mean() - 0.5])
    return top[:2] + delta * (top[2] - scene["cube_edge_m"]) / engine["overhead_focal_px"]


def run(out, open_jaw, publish_control=False, agentic=False):
    out.mkdir(mode=0o700)
    settings = load_grasp_settings()
    revision = archive_grasp_settings(out, settings)
    scene, engine, motion = settings["scene"], settings["isaac"], settings["motion"]
    width, height = scene["image_size_px"]
    dt, fps = 1 / engine["physics_hz"], engine["render_fps"]
    home = np.array([*scene["home_arm_rad"], motion["open_jaw_rad"]])
    approach_s, descend_s, close_s, lift_s = engine["phase_seconds"]
    feed_dir = PUBLIC if not open_jaw or publish_control else out
    event = {"run": out.name, "grasp_config_revision": revision, "engine": "Isaac Sim 5.1.0 / PhysX", "state": "running"}

    def publish(stage, **fields):
        if event.get("stage") != stage:
            event["stage_started_at"] = time.time()
        event.update(stage=stage, **fields)
        save(feed_dir / "isaac-grasp-event.json", event)
        save(
            feed_dir / "isaac-grasp-status.json",
            {k: v for k, v in event.items() if k != "jpeg"},
        )

    if agentic:
        event.update(implementation="agentic_policy_base")
    publish("Starting Isaac Sim")
    app = movie = None
    try:
        from isaacsim import SimulationApp

        app = SimulationApp(
            {"headless": True, "renderer": "RayTracedLighting", "multi_gpu": False}
        )
        import omni.replicator.core as rep
        import omni.usd
        from isaacsim.core.api import World
        from isaacsim.core.prims import Articulation, RigidPrim
        from roarm_scene import ARM, PAD_PATHS, setup, inverse

        world = World(
            stage_units_in_meters=1, physics_dt=dt, rendering_dt=1 / fps, device="cpu"
        )
        stage = omni.usd.get_context().get_stage()
        transforms, limits, names = setup(stage, settings)
        arm = world.scene.add(Articulation(ARM, name="roarm"))
        block = world.scene.add(
            RigidPrim(
                "/World/Yellow", name="block", contact_filter_prim_paths_expr=PAD_PATHS
            )
        )
        stage.Export(str(out / "scene.usdc"))
        sensors = []
        for name in ["Overhead", "Overview"]:
            product = rep.create.render_product("/World/" + name, (width, height))
            rgb = rep.AnnotatorRegistry.get_annotator("rgb")
            rgb.attach(product)
            sensors.append(rgb)
        world.reset()
        order = [arm.get_dof_index(n) for n in names]

        def targets(q):
            arm.set_joint_position_targets(
                np.asarray([q], np.float32), joint_indices=order
            )

        targets(home)
        arm.set_joint_positions(np.array([home], np.float32), joint_indices=order)
        for _ in range(engine["settle_steps"]):
            world.step(render=False)
        for _ in range(engine["warmup_renders"]):
            world.render()

        def pixels(sensor):
            # A cold shader cache can leave the buffer empty after the warmup renders. Rendering
            # without a physics step leaves the grasp state unchanged.
            for _ in range(120):
                array = np.asarray(sensor.get_data())
                if array.shape == (height, width, 4) and array[:, :, :3].max() > 0:
                    break
                world.render()
            else:
                raise RuntimeError("Isaac RTX camera has no frame")
            return np.ascontiguousarray(array[:, :, :3])

        def z():
            return float(block.get_world_poses()[0][0, 2])

        initial = z()

        def readings():
            forces = np.linalg.norm(
                block.get_contact_force_matrix(dt=dt).reshape(3, 3), axis=1
            )
            return (
                (z() - initial) * 1000,
                int(np.count_nonzero(forces[:2] > engine["contact_threshold_n"])),
                bool(forces[2] > engine["contact_threshold_n"]),
            )

        if not engine["initial_cube_z_range_m"][0] < initial < engine["initial_cube_z_range_m"][1] or not readings()[2]:
            raise ValueError(
                f"Cube must start supported by the tabletop: z={initial}, contacts={readings()}"
            )

        elapsed_steps = 0

        def record(stage_name):
            image = pixels(sensors[1])
            jpeg = BytesIO()
            Image.fromarray(image).save(jpeg, "JPEG", quality=engine["jpeg_quality"])
            h, pads, table = readings()
            publish(
                stage_name,
                sim_time=elapsed_steps * dt,
                lift_mm=h,
                pads=pads,
                table=table,
                jpeg=base64.b64encode(jpeg.getvalue()).decode("ascii"),
            )
            if movie:
                movie.stdin.write(image.tobytes())

        record("Selecting yellow block")
        overhead = pixels(sensors[0])
        Image.fromarray(overhead).save(out / "observation.png")
        policy_info = {}
        if agentic:
            sys.path.insert(0, str(ROOT / "runtime"))
            from dozo.robot_learning.policies.agentic_robotics.isaac_grasp import run_policy
            from dozo.robot_learning.policies.agentic_robotics.agentic_policy_base import Frame, RejectedTool

            config = json.loads(Path(os.environ["DOZO_SIM_CONFIG"]).read_text())
            model = config["model"]
        else:
            raw = subprocess.check_output(
                [
                    "/isaac-sim/python.sh",
                    "-m", "dozo.robot_learning.policies.agentic_robotics.grasp_target",
                    out / "observation.png",
                    "Isaac overhead",
                ],
                text=True,
                timeout=settings["localizer_timeout_s"],
            )
            decision = json.loads(
                next(
                    line
                    for line in reversed(raw.splitlines())
                    if line.startswith('{"model"')
                )
            )
            save(out / "decision.json", decision)
            model = decision["model"]

        jaw = motion["open_jaw_rad"] if open_jaw else engine["closed_jaw_rad"]
        movie = subprocess.Popen(
            [
                "ffmpeg",
                "-nostdin",
                "-loglevel",
                "error",
                "-y",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{width}x{height}",
                "-r",
                str(fps),
                "-i",
                "-",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                str(out / "replay.mp4"),
            ],
            stdin=subprocess.PIPE,
        )
        hold = []
        start = home.copy()
        xy = above = down = lift = None
        with (out / "trajectory.jsonl").open("w", buffering=1) as trace, (out / "hold.jsonl").open("w") as hold_log:

            def move(phase, joints, finger, seconds):
                nonlocal elapsed_steps, start
                # Only physics time contributes to the video; model calls pause the world between skills.
                clock = time.monotonic()
                goal = np.r_[joints, finger]
                count = round(seconds / dt)
                for step in range(1, count + 1):
                    f = step / count
                    targets(start + (goal - start) * f * f * (3 - 2 * f))
                    world.step(render=False)
                    elapsed_steps += 1
                    if phase == "Hold":
                        reading = readings()
                        hold.append(reading)
                        hold_log.write(json.dumps(dict(step=elapsed_steps, lift_mm=reading[0],
                                                       pads=reading[1], table=reading[2])) + "\n")
                    if elapsed_steps % round(1 / (dt * fps)) == 0:
                        world.render()
                        time.sleep(
                            max(0, clock + step * dt - time.monotonic())
                        )
                        record(phase)
                        row = {
                            k: event[k]
                            for k in ("stage", "sim_time", "lift_mm", "pads", "table")
                        }
                        row.update(
                            q_rad=arm.get_joint_positions()[0, order].tolist(),
                            cube_xyz_m=block.get_world_poses()[0][0].tolist(),
                            contact_forces_n=block.get_contact_force_matrix(dt=dt)
                            .reshape(3, 3)
                            .tolist(),
                        )
                        trace.write(json.dumps(row) + "\n")
                start = goal

            def measure():
                height, fingers, on_table = readings()
                return dict(lift_mm=height, contacting_fingers=fingers, table_contact=on_table)

            def capture(turn):
                nonlocal overhead
                world.render()
                stage_name = f"Policy decision {turn + 1}"
                record(stage_name)
                frames = []
                for name, sensor in zip(("overhead", "overview"), sensors):
                    image = pixels(sensor)  # uint8[H,W,3]; the model tool selects (u,v) on overhead.
                    if name == "overhead":
                        overhead = image
                    path = out / f"observation-{turn}-{name}.png"
                    Image.fromarray(image).save(path)
                    frames.append(Frame(name, path.read_bytes(), "image/png", tuple(image.shape)))
                return elapsed_steps, measure(), frames

            def dispatch(name, args):
                nonlocal xy, above, down, lift
                if name == "approach_target":
                    try:
                        xy = target_xy(overhead, args, settings)
                    except ValueError as exc:
                        if agentic:
                            raise RejectedTool(str(exc)) from exc
                        raise
                    if agentic:
                        save(out / "decision.json", dict(model=model, implementation="agentic_policy_base",
                             decision=dict(name=name, arguments=args)))
                    # Leave clearance for the stationary pad, then close the rotating jaw against it.
                    approach_xy = xy + engine["approach_offset_xy_m"]
                    above = inverse(transforms, limits, approach_xy, motion["approach_z_m"], home[:5], motion)
                    down = inverse(transforms, limits, approach_xy, motion["grasp_z_m"], above, motion)
                    lift = inverse(transforms, limits, approach_xy, motion["lift_z_m"], down, motion)
                    move("Approach", above, motion["open_jaw_rad"], approach_s)
                    move("Descend", down, motion["open_jaw_rad"], descend_s)
                elif name == "close_gripper":
                    move("Close jaws", down, jaw, close_s)
                elif name == "lift_and_hold":
                    move("Lift", lift, jaw, lift_s)
                    move("Hold", lift, jaw, motion["hold_seconds"])
                return dict(executed=name, **measure())

            if agentic:
                policy_info = run_policy(out, config, width, height, capture, dispatch)
            else:
                dispatch("approach_target", decision["decision"]["arguments"])
                dispatch("close_gripper", {})
                dispatch("lift_and_hold", {})
        movie.stdin.close()
        if movie.wait() != 0:
            raise RuntimeError("Replay encoding failed")
        if not hold:
            # No measured hold means an incomplete trial. Keep turns and replay without grading it.
            result = dict(status="budget_censored", grasp_config_revision=revision, evaluation=settings["evaluation"], **policy_info, native_success=None,
                          valid_for_success_rate=False, engine=event["engine"], motor_commands=0)
            save(out / "result.json", result)
            publish("Decision budget exhausted", state="complete", result=result)
            return
        minimum_height = min(h for h, _, _ in hold)
        both = sum(p == 2 for _, p, _ in hold) / len(hold)
        table_steps = sum(t for _, _, t in hold)
        passed = passed_grasp(settings["evaluation"], minimum_height, both, table_steps)
        result = dict(
            status="grasp_passed" if passed else "grasp_failed",
            grasp_config_revision=revision, evaluation=settings["evaluation"],
            engine=event["engine"],
            minimum_hold_lift_mm=minimum_height,
            bilateral_hold_fraction=both,
            table_contact_steps=table_steps,
            hold_steps=len(hold),
            hold_seconds=len(hold) * dt,
            model=model,
            target_xy_m=xy.tolist(),
            open_jaw_control=open_jaw,
            native_control_steps=elapsed_steps,
            motor_commands=0,
        )
        result.update(policy_info)
        save(out / "result.json", result)
        if feed_dir == PUBLIC:
            tmp = PUBLIC / "isaac-grasp-replay.tmp"
            shutil.copyfile(out / "replay.mp4", tmp)
            os.replace(tmp, PUBLIC / "isaac-grasp-replay.mp4")
        publish("Complete", state="complete", result=result)
    except Exception as exc:
        traceback.print_exc()
        publish("Failed", state="failed", error=str(exc))
        raise
    finally:
        if movie and movie.poll() is None:
            movie.kill()
            movie.wait()
        if app:
            app.close()


if __name__ == "__main__":
    folder = Path(sys.argv[1]).resolve()
    control = "--open-jaw" in sys.argv[2:]
    publish_control = "--publish" in sys.argv[2:]
    agentic = "--agentic-policy-base" in sys.argv[2:]
    sys.argv = sys.argv[:1]
    run(folder, control, publish_control, agentic)
