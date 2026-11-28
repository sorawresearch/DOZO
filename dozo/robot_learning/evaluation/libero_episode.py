"""Serve one native LIBERO rollout to a model living in a different Python environment.

The simulator runs on its installed Python 3.8 with the official BDDL tasks.
Communication is a local stdin/stdout pipe. Each policy decision receives the
actual camera image after the preceding action. No simulator state is given to the model.
"""
import argparse
import base64
import hashlib
import io
import json
import sys
from pathlib import Path

# LIBERO and robosuite print initialization messages to stdout. Keep the
# JSON-lines channel exclusive and send their messages to the parent log.
responses = sys.stdout


def publish(image, **fields):
    from PIL import Image
    buffer = io.BytesIO()
    Image.fromarray(image).save(buffer, format="PNG")
    payload = buffer.getvalue()
    row = dict(fields, rgb_png=base64.b64encode(payload).decode("ascii"),
               image_sha256=hashlib.sha256(payload).hexdigest())
    responses.write(json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n")
    responses.flush()


def run(cfg, task_index, initial_index, replay):
    import imageio.v2 as imageio
    import numpy as np
    from libero.libero import benchmark, get_libero_path
    from libero.libero.envs import OffScreenRenderEnv

    # LIBERO looks up BDDL, reset states and meshes through a separate local
    # YAML file. Keep these scientific inputs within the verified checkout.
    native_root = Path(cfg["environment"]["source"]).resolve() / "libero/libero"
    for key, directory in (("bddl_files", "bddl_files"), ("init_states", "init_files"), ("assets", "assets")):
        if Path(get_libero_path(key)).resolve(strict=True) != (native_root / directory).resolve(strict=True):
            raise ValueError("The LIBERO " + key + " directory differs from the pinned source checkout.")
    task_spec = next(task for task in cfg["tasks"] if task["index"] == task_index)
    suite = benchmark.get_benchmark_dict()[cfg["native_suite"]]()
    task = suite.get_task(task_index)
    if task.name != task_spec["id"] or initial_index not in cfg["initial_states"]:
        raise ValueError("Suite task identity or initial-state index differs from the frozen protocol.")
    state = suite.get_task_init_states(task_index)[initial_index]
    bddl = Path(get_libero_path("bddl_files")) / task.problem_folder / task.bddl_file
    env = OffScreenRenderEnv(bddl_file_name=str(bddl), camera_heights=cfg["camera_size"],
                             camera_widths=cfg["camera_size"])
    try:
        env.seed(cfg["seed"])
        env.reset()
        obs = env.set_init_state(state)
        for _ in range(cfg["settle_steps"]):
            obs, _, _, _ = env.step([0., 0., 0., 0., 0., 0., -1.])
        if env.check_success():
            raise ValueError("Initial state already satisfies the native task predicate.")
        # The HDF5 agentview_rgb is in raw simulator orientation. The same
        # 180-degree rotation is applied by our training dataset and here.
        def rgb(observation):
            return np.ascontiguousarray(observation["agentview_image"][::-1, ::-1])

        with imageio.get_writer(str(replay), format="FFMPEG", fps=cfg["replay_fps"],
                                codec="libx264", macro_block_size=1, ffmpeg_log_level="error") as movie:
            frame = rgb(obs)
            movie.append_data(frame)
            publish(frame, stage="reset", instruction=task.language,
                    bddl_sha256=hashlib.sha256(bddl.read_bytes()).hexdigest(),
                    initial_state_sha256=hashlib.sha256(np.asarray(state).tobytes()).hexdigest())
            for step in range(1, cfg["max_steps"] + 1):
                line = sys.stdin.readline()
                if not line:
                    raise RuntimeError("Model process closed the action channel.")
                command = json.loads(line)
                if command.get("stop") == "invalid_action":
                    # The attempted language/action generation was unusable. The
                    # simulator does not apply an invented substitute command.
                    publish(frame, stage="policy_stopped")
                    break
                action = np.asarray(command["action"], dtype=np.float64)
                if action.shape != (7,) or not np.isfinite(action).all() or np.any(np.abs(action) > 1.000001):
                    raise ValueError("LIBERO requires seven finite native OSC/gripper commands in [-1,1].")
                obs, reward, done, _ = env.step(action.tolist())
                success = bool(env.check_success())
                terminal = success or bool(done) or step == cfg["max_steps"]
                reason = ("native_success" if success else "native_done" if done else
                          "horizon" if terminal else None)
                frame = rgb(obs)
                movie.append_data(frame)
                publish(frame, stage="step", step=step, reward=float(reward), success=success,
                        terminal=terminal, termination=reason)
                if terminal:
                    break
    finally:
        env.close()


if __name__ == "__main__":
    sys.stdout = sys.stderr
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--task-index", type=int, required=True)
    parser.add_argument("--initial-state", type=int, required=True)
    parser.add_argument("--replay", type=Path, required=True)
    args = parser.parse_args()
    run(json.loads(args.config.read_text()), args.task_index, args.initial_state, args.replay)
