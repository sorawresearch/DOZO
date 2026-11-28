"""Step a free yellow cube and a position-controlled RoArm-M3 using MuJoCo contacts."""

import argparse
import base64
from io import BytesIO
import json
import math
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

os.environ.setdefault("MUJOCO_GL", "egl")
import mujoco as mj
import numpy as np
from PIL import Image
from scipy.ndimage import label
from scipy.optimize import least_squares

from model import make_scene

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
HERE = Path(__file__).resolve().parent
project = HERE.parents[1] if (HERE.parents[1] / "dozo/__init__.py").is_file() else HERE.parent / "runtime"
sys.path.insert(0, str(project))
from dozo.simulation.grasp_settings import CONFIG_PATH, archive_grasp_settings, load_grasp_settings, passed_grasp


def save(path, obj):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, indent=2))
    tmp.replace(path)


def target_xy(image, decision, model, settings):
    scene = settings["scene"]
    width, height = scene["image_size_px"]
    mask = settings["mujoco"]["yellow_mask"]
    pick = decision["decision"]["arguments"]
    u, v = pick["u"], pick["v"]
    if not pick["found"] or not (0 <= u < width and 0 <= v < height):
        raise ValueError("Model did not select a visible grasp target")
    red, green, blue = image.astype(float).transpose(2, 0, 1)
    labels, _ = label(
        (red > mask["min_red"]) & (green > mask["min_green"])
        & (blue < mask["max_blue_green_ratio"] * green) & (green > mask["min_green_red_ratio"] * red)
    )
    component = labels[v, u]
    if not component:
        raise ValueError("Selected pixel missed the yellow surface")
    ys, xs = np.where(labels == component)
    if not mask["area_px"][0] <= len(xs) <= mask["area_px"][1]:
        raise ValueError("Selected surface area outside the block-size range")
    # Intersect the overhead pinhole ray with the nominal upper face of the cube.
    cx, cy, cz = model.cam_pos[model.camera("top").id]
    focal = height / (2 * math.tan(math.radians(model.camera("top").fovy[0]) / 2))
    return np.array(
        [
            cx + (xs.mean() + 0.5 - width / 2) * (cz - scene["cube_edge_m"]) / focal,
            cy - (ys.mean() + 0.5 - height / 2) * (cz - scene["cube_edge_m"]) / focal,
        ]
    )


def inverse(model, xy, z, seed, motion):
    test = mj.MjData(model)
    adr = model.jnt_qposadr[model.actuator_trnid[:5, 0]]

    def error(q):
        test.qpos[adr] = q
        mj.mj_forward(model, test)
        site = test.site("grasp")
        rot = site.xmat.reshape(3, 3)
        return np.r_[
            site.xpos - np.r_[xy, z],
            motion["ik_axis_weights"][0] * (rot[:, 2] - [0, 0, -1]),
            motion["ik_axis_weights"][1] * (rot[:, 0] - [1, 0, 0]),
        ]

    fit = least_squares(error, seed, bounds=model.actuator_ctrlrange[:5].T)
    if (
        np.linalg.norm(error(fit.x)[:3]) > motion["ik_position_tolerance_m"]
        or np.max(np.abs(error(fit.x)[3:])) > motion["ik_axis_tolerance"]
    ):
        raise ValueError("Requested grasp outside the simulated arm workspace")
    return fit.x


def run(args):
    out, public = args.run.resolve(), args.public.resolve()
    out.mkdir(parents=True, exist_ok=False)
    settings = load_grasp_settings()
    revision = archive_grasp_settings(out, settings)
    scene, engine, motion = settings["scene"], settings["mujoco"], settings["motion"]
    width, height = scene["image_size_px"]
    dt, fps = 1 / engine["physics_hz"], engine["render_fps"]
    public.mkdir(parents=True, exist_ok=True)
    status = dict(
        run=out.name, engine="MuJoCo " + mj.__version__, seed=args.seed, state="running", grasp_config_revision=revision
    )

    encoded_frame = None

    def publish(**values):
        if values.get("stage") != status.get("stage"):
            status["stage_started_at"] = time.time()
        status.update(values)
        save(public / "mujoco-status.json", status)
        # Pair the image with the contacts and clock from this exact physics step.
        event = {**status, "jpeg": encoded_frame}
        tmp = public / "mujoco-event.tmp"
        tmp.write_text(json.dumps(event, separators=(",", ":")))
        tmp.replace(public / "mujoco-event.json")

    publish(stage="Loading model", sim_time=0)
    movie = None
    try:
        make_scene(HERE / "description", out / "scene.xml", settings)
        model = mj.MjModel.from_xml_path(str(out / "scene.xml"))
        data = mj.MjData(model)
        adr = model.jnt_qposadr[model.actuator_trnid[:, 0]]
        data.ctrl[:] = [*scene["home_arm_rad"], motion["open_jaw_rad"]]
        data.qpos[adr] = data.ctrl
        rng = np.random.default_rng(args.seed)
        pos = model.joint("block_pose").qposadr[0]
        data.qpos[pos : pos + 2] = rng.uniform(engine["target_xy_min_m"], engine["target_xy_max_m"])
        for _ in range(engine["settle_steps"]):
            mj.mj_step(model, data)
        initial_z = float(data.body("yellow_block").xpos[2])
        ids = {
            model.geom(key).id: key
            for key in ("fixed_pad", "moving_pad", "yellow", "table")
        }

        def contacts():
            touching = set()
            for c in data.contact:
                pair = {ids.get(int(c.geom1)), ids.get(int(c.geom2))}
                if "yellow" in pair and c.efc_address >= 0:
                    touching |= pair
            return touching

        with mj.Renderer(model, height, width) as renderer, (
            out / "trajectory.jsonl"
        ).open("w", buffering=1) as trace:

            def render(camera):
                renderer.update_scene(data, camera=camera)
                return renderer.render()

            image = render("top")
            Image.fromarray(image).save(out / "observation.png")

            def record(stage):
                nonlocal encoded_frame
                z = float(data.body("yellow_block").xpos[2])
                touch = contacts()
                row = dict(
                    stage=stage,
                    t=round(float(data.time), 4),
                    qpos=data.qpos.tolist(),
                    height_mm=round(1000 * (z - initial_z), 2),
                    pads=len({"fixed_pad", "moving_pad"} & touch),
                    table="table" in touch,
                )
                state_vector = np.empty(
                    mj.mj_stateSize(model, mj.mjtState.mjSTATE_INTEGRATION)
                )
                mj.mj_getState(
                    model, data, state_vector, mj.mjtState.mjSTATE_INTEGRATION
                )
                row["integration"] = state_vector.tolist()
                trace.write(json.dumps(row) + "\n")
                frame = render("overview")
                tmp = public / "mujoco-live.tmp"
                jpeg = BytesIO()
                Image.fromarray(frame).save(jpeg, "JPEG", quality=engine["jpeg_quality"])
                encoded_frame = base64.b64encode(jpeg.getbuffer()).decode("ascii")
                tmp.write_bytes(jpeg.getbuffer())
                tmp.replace(public / "mujoco-live.jpg")
                if movie:
                    movie.stdin.write(frame.tobytes())
                publish(
                    stage=stage,
                    sim_time=row["t"],
                    lift_mm=row["height_mm"],
                    pads=row["pads"],
                    table=row["table"],
                )

            record("Selecting yellow block")
            if args.reuse_decision:
                decision = json.loads(args.reuse_decision.read_text())
                if (args.reuse_decision.parent / "observation.png").read_bytes() != (
                    out / "observation.png"
                ).read_bytes():
                    raise ValueError(
                        "A reused decision requires the identical observation"
                    )
            else:
                raw = subprocess.check_output(
                    [
                        ROOT / "runtime/.venv/bin/python",
                        "-m", "dozo.robot_learning.policies.agentic_robotics.grasp_target",
                        out / "observation.png",
                    ],
                    env={**os.environ, "PYTHONPATH": str(ROOT / "runtime")},
                    text=True,
                    timeout=settings["localizer_timeout_s"],
                )
                decision = json.loads(raw)
            save(out / "decision.json", decision)
            xy = target_xy(image, decision, model, settings)
            above = inverse(model, xy, motion["approach_z_m"], data.ctrl[:5], motion)
            down = inverse(model, xy, motion["grasp_z_m"], above, motion)
            lift = inverse(model, xy, motion["lift_z_m"], down, motion)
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
            motion_start = time.monotonic()
            sim_start = float(data.time)
            approach_s, descend_s, close_s, lift_s = engine["phase_seconds"]
            opened = motion["open_jaw_rad"]
            holding = opened if args.open_jaw else engine["closed_jaw_rad"]
            for stage, joints, jaw, seconds in [
                ("Approach", above, opened, approach_s),
                ("Descend", down, opened, descend_s),
                ("Close jaws", down, holding, close_s),
                ("Lift", lift, holding, lift_s),
                ("Hold", lift, holding, motion["hold_seconds"]),
            ]:
                start = data.ctrl.copy()
                goal = np.r_[joints, jaw]
                steps = round(seconds / dt)
                for i in range(1, steps + 1):
                    f = i / steps
                    data.ctrl[:] = start + (goal - start) * (3 * f * f - 2 * f * f * f)
                    mj.mj_step(model, data)
                    if stage == "Hold":
                        c = contacts()
                        hold.append(
                            dict(step=round((float(data.time) - sim_start) / dt),
                                 lift_mm=1000 * (float(data.body("yellow_block").xpos[2]) - initial_z),
                                 pads=len({"fixed_pad", "moving_pad"} & c),
                                 table="table" in c)
                        )
                    if i % round(1 / (dt * fps)) == 0:
                        if args.realtime:
                            elapsed = float(data.time) - sim_start
                            time.sleep(max(0, motion_start + elapsed - time.monotonic()))
                        record(stage)
            movie.stdin.close()
            if movie.wait() != 0:
                raise RuntimeError("Replay encoder failed")
            # Rendered trajectory samples are decimated. Retain all physics
            # measurements used by the evaluator, in the same units as Isaac.
            with (out / "hold.jsonl").open("w") as readings:
                for sample in hold:
                    readings.write(json.dumps(sample) + "\n")
            minimum = min(row["lift_mm"] for row in hold)
            bilateral = sum(row["pads"] == 2 for row in hold) / len(hold)
            table_steps = sum(row["table"] for row in hold)
            passed = passed_grasp(settings["evaluation"], minimum, bilateral, table_steps)
            outcome = dict(
                status="grasp_passed" if passed else "grasp_failed",
                grasp_config_revision=revision, evaluation=settings["evaluation"],
                seed=args.seed,
                open_jaw_control=args.open_jaw,
                model=decision["model"],
                target_xy_m=xy.tolist(),
                minimum_hold_lift_mm=minimum,
                bilateral_hold_fraction=bilateral,
                table_contact_steps=table_steps,
                hold_steps=len(hold),
                hold_seconds=len(hold) * dt,
            )
            save(out / "result.json", outcome)
            tmp = public / "mujoco-replay.tmp"
            shutil.copyfile(out / "replay.mp4", tmp)
            tmp.replace(public / "mujoco-replay.mp4")
            publish(state="complete", stage="Complete", result=outcome)
            print(json.dumps(outcome))
    except Exception as e:
        publish(state="failed", stage="Failed", error=str(e))
        raise
    finally:
        if movie and movie.poll() is None:
            movie.kill()
            movie.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("--public", type=Path, required=True)
    parser.add_argument("--seed", type=int, help="Override the workbench execution seed")
    parser.add_argument("--realtime", action="store_true", help="Pace motion to the simulation clock for live viewing")
    parser.add_argument("--open-jaw", action="store_true")
    parser.add_argument("--reuse-decision", type=Path)
    args = parser.parse_args()
    if args.seed is None:
        args.seed = json.loads(CONFIG_PATH.with_name("workbench.json").read_text())["execution"]["seed"]
    run(args)
