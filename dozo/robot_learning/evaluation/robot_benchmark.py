"""Evaluate a verified OpenVLA checkpoint on registered native robot tasks.

Run with the model's Python. A separate subprocess owns the existing LIBERO
environment and MuJoCo renderer. Successful tasks must satisfy the simulator's
BDDL predicate. Model failures and simulator errors are counted separately.
"""
import argparse
import base64
import hashlib
import io
import json
import math
import os
from pathlib import Path
import select
import subprocess
import time

from dozo.data.integrity import digest_json


def read_protocol(path):
    cfg = json.loads(path.read_text())
    if cfg.get("schema_version") == 1 and cfg.get("kind") == "offline" and cfg.get("suite") in ("libero-heldout-actions", "scene-heldout-actions"):
        return cfg
    if cfg.get("schema_version") != 1 or cfg.get("kind") != "simulation" or cfg.get("native_suite") != "libero_spatial":
        raise ValueError("Unsupported robot benchmark protocol")
    for key, lower, upper in (("max_steps", 1, 10000), ("settle_steps", 0, 200), ("seed", 0, 2**31-1),
                              ("camera_size", 64, 1024), ("replay_fps", 1, 120), ("progress_interval_steps", 1, 10000), ("simulator_timeout_s", 1, 600)):
        # The first archived v1 protocol published status only after each episode.
        if key == "progress_interval_steps" and key not in cfg:
            continue
        if type(cfg[key]) is not int or not lower <= cfg[key] <= upper:
            raise ValueError("Invalid " + key)
    indices = cfg["initial_states"]
    if (not isinstance(indices, list) or not indices or any(type(i) is not int or not 0 <= i < 50 for i in indices)
            or len(set(indices)) != len(indices)):
        raise ValueError("Initial-state indices must be distinct and within the native suite")
    tasks = cfg["tasks"]
    if (not isinstance(tasks, list) or not tasks or len({t["id"] for t in tasks}) != len(tasks) or
            len({t["index"] for t in tasks}) != len(tasks) or
            any(type(t["index"]) is not int or not 0 <= t["index"] < 10 or
                not isinstance(t["id"], str) or not t["id"].isidentifier() for t in tasks)):
        raise ValueError("Duplicate or invalid LIBERO task identity")
    return cfg


def stats(trials, planned):
    scored = [t for t in trials if t["status"] == "scored"]
    success = sum(int(t["success"]) for t in scored)
    actions = sum(t["steps"] for t in trials)
    return dict(planned_episodes=planned, episodes=len(scored), successes=success,
                errors=len(trials) - len(scored), samples=actions,
                metrics={"success_rate": success / len(scored) if scored else None,
                         "mean_episode_steps": sum(t["steps"] for t in scored) / len(scored) if scored else None,
                         "mean_inference_ms": sum(t["inference_ms"] for t in trials) / actions if actions else None})


def summarize(cfg, episodes, checkpoint, status):
    tasks = []
    for spec in cfg["tasks"]:
        trials = [t for t in episodes if t["task_id"] == spec["id"]]
        tasks.append(dict(id=spec["id"], label=spec["label"], description=spec["id"].replace("_", " "),
                          **stats(trials, len(cfg["initial_states"])), trials=trials))
    return dict(suite=cfg["suite"], label=cfg["label"], kind=cfg["kind"], status=status,
                description=cfg["description"], config_revision=digest_json(cfg), checkpoint=checkpoint,
                max_steps=cfg["max_steps"], initial_states=cfg["initial_states"], tasks=tasks,
                **stats(episodes, len(cfg["initial_states"]) * len(tasks)))


def publish(path, data):
    pending = path.with_suffix(".tmp")
    with pending.open("w") as f:
        json.dump(data, f, allow_nan=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    pending.replace(path)


def append_line(stream, row):
    stream.write(json.dumps(row, allow_nan=False, separators=(",", ":")) + "\n")
    stream.flush()


def receive(proc, timeout):
    if not select.select([proc.stdout], [], [], timeout)[0]:
        raise TimeoutError("Timed out waiting for the simulator camera.")
    line = proc.stdout.readline()
    if not line:
        raise RuntimeError("Native simulator exited before publishing its next observation. See simulator.log.")
    return json.loads(line)


def checked_image(packet, size):
    from PIL import Image
    raw = base64.b64decode(packet["rgb_png"], validate=True)
    if hashlib.sha256(raw).hexdigest() != packet["image_sha256"]:
        raise ValueError("Observation hash mismatch")
    with Image.open(io.BytesIO(raw)) as image:
        if image.format != "PNG" or image.mode != "RGB" or image.size != (size, size):
            raise ValueError("Unexpected simulator RGB observation shape")
        return image.copy(), raw


def publish_progress(output, report, png=None):
    """Switch the report only after the complete, content-addressed policy PNG exists."""
    current = None
    if png is not None:
        current = output / (".live-policy-" + report["active_episode"]["frame_sha256"] + ".png")
        pending = output / ".live-policy.tmp"
        pending.write_bytes(png)
        pending.replace(current)
    publish(output / "benchmark.json", report)
    # These short-lived files sit outside the artifact inventory and replays/.
    # Readers that already opened a superseded inode can finish their response.
    for previous in output.glob(".live-policy-*.png"):
        if previous != current:
            previous.unlink(missing_ok=True)


def trial(cfg, path, task, initial, out, runner, actions, env, progress=None):
    # Start a fresh native environment for every initial condition. A failed or
    # truncated worker can never contribute a synthetic success or replay.
    replay = Path("replays") / f"task-{task['index']}-init-{initial}.mp4"
    # FFmpeg writes the MP4 index on close. Publish in replays/ only after
    # native finalization so a live browser cannot open an incomplete movie.
    recording = out / (".recording-" + replay.name)
    row = dict(task_id=task["id"], initial_state=initial, steps=0, inference_ms=0., status="error")
    command = [cfg["environment"]["python"], str(Path(__file__).with_name("libero_episode.py")),
               "--config", str(path), "--task-index", str(task["index"]), "--initial-state", str(initial),
               "--replay", str(recording)]
    with (out / "simulator.log").open("a") as log:
        proc = subprocess.Popen(command, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, env=env)
        try:
            obs = receive(proc, cfg["simulator_timeout_s"])
            if obs.get("stage") != "reset" or obs.get("instruction") != task["id"].replace("_", " "):
                raise ValueError("Unexpected native task instruction")
            row.update(bddl_sha256=obs["bddl_sha256"], initial_state_sha256=obs["initial_state_sha256"])
            instruction = obs["instruction"]
            image, png = checked_image(obs, cfg["camera_size"])
            interval = cfg.get("progress_interval_steps")
            if progress and interval:
                progress(0, None, obs["image_sha256"], png)
            for step in range(1, cfg["max_steps"] + 1):
                stamp = time.monotonic()
                try:
                    action = [float(x) for x in runner.predict(image, instruction)]
                    if len(action) != 7 or not all(math.isfinite(x) and abs(x) <= 1.000001 for x in action):
                        raise ValueError("Invalid native LIBERO action")
                except ValueError as error:
                    proc.stdin.write('{"stop":"invalid_action"}\n')
                    proc.stdin.flush()
                    stopped = receive(proc, cfg["simulator_timeout_s"])
                    if stopped.get("stage") != "policy_stopped":
                        raise RuntimeError("Simulator did not acknowledge the rejected action")
                    if proc.wait(timeout=cfg["simulator_timeout_s"]) != 0:
                        raise RuntimeError("Simulator failed to finalize an invalid-action episode")
                    append_line(actions, dict(task_id=task["id"], initial_state=initial, step=step,
                                              observation_sha256=obs["image_sha256"], action=None,
                                              error=str(error), applied=False))
                    recording.replace(out / replay)
                    row.update(status="scored", success=False, termination="invalid_action",
                               replay=replay.as_posix(), replay_sha256=hashlib.sha256((out / replay).read_bytes()).hexdigest())
                    break
                latency = (time.monotonic() - stamp) * 1000
                proc.stdin.write(json.dumps({"action": action}, allow_nan=False) + "\n")
                proc.stdin.flush()
                next_obs = receive(proc, cfg["simulator_timeout_s"])
                if next_obs.get("stage") != "step" or next_obs.get("step") != step:
                    raise ValueError("Stale simulator receipt")
                row.update(steps=step, inference_ms=row["inference_ms"] + latency)
                append_line(actions, dict(task_id=task["id"], initial_state=initial, step=step,
                                          observation_sha256=obs["image_sha256"], action=action, inference_ms=latency,
                                          reward=next_obs["reward"], success=next_obs["success"],
                                          next_observation_sha256=next_obs["image_sha256"]))
                obs = next_obs
                image, png = checked_image(obs, cfg["camera_size"])
                if progress and interval and step % interval == 0:
                    progress(step, latency, obs["image_sha256"], png)
                if obs["terminal"]:
                    if proc.wait(timeout=cfg["simulator_timeout_s"]) != 0 or not recording.is_file():
                        raise RuntimeError("Native recorder did not finalize the episode.")
                    recording.replace(out / replay)
                    row.update(status="scored", success=obs["success"], termination=obs["termination"],
                               replay=replay.as_posix(), replay_sha256=hashlib.sha256((out / replay).read_bytes()).hexdigest())
                    break
            if row["status"] != "scored":
                raise RuntimeError("Missing native terminal receipt")
        except (OSError, ValueError, RuntimeError, TimeoutError, subprocess.SubprocessError) as exc:
            row["error"] = str(exc)[:500]
        finally:
            try:
                proc.stdin.close()
            except BrokenPipeError:
                pass
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            proc.stdout.close()
            recording.unlink(missing_ok=True)
    return row


def run(protocol, parent, output):
    from dozo.robot_learning.policies.vla.openvla.openvla_finetune import OpenVLARunner, load_openvla_checkpoint
    cfg = read_protocol(protocol)
    config, adapter = load_openvla_checkpoint(parent)
    if (cfg.get("input") == "scene_demonstrations") != (config.get("input") == "scene_demonstrations"):
        raise ValueError("Checkpoint and benchmark use different robot action spaces")
    checkpoint = dict(run_id=parent.name, report_sha256=hashlib.sha256((parent / "report.json").read_bytes()).hexdigest())
    output.mkdir(exist_ok=True, parents=True)
    if (output / "benchmark.json").exists():
        raise ValueError("Benchmark results already exist in this directory")
    if cfg["kind"] == "offline":
        from .heldout_actions import run_heldout
        return run_heldout(cfg, config, parent, adapter, output, checkpoint)
    environment = cfg["environment"]
    source_revision = subprocess.check_output(["git", "-C", environment["source"], "rev-parse", "HEAD"], text=True).strip()
    dirty = subprocess.check_output(["git", "-C", environment["source"], "status", "--porcelain", "--untracked-files=no"], text=True)
    if source_revision != environment["source_commit"] or dirty:
        raise ValueError("Installed LIBERO revision differs from the frozen protocol")
    (output / "replays").mkdir()
    frozen = output / "benchmark-protocol.json"
    publish(frozen, cfg)
    episode_rows = []
    publish(output / "benchmark.json", summarize(cfg, episode_rows, checkpoint, "running"))
    env = dict(os.environ, LIBERO_CONFIG_PATH=environment["config_dir"], MUJOCO_GL=environment["mujoco_gl"],
               PYTHONPATH=environment["source"], PYTHONNOUSERSITE="1")
    runner = OpenVLARunner(config, adapter)
    with (output / "actions.jsonl").open("x") as actions, (output / "episodes.jsonl").open("x") as episodes:
        for task in cfg["tasks"]:
            for init in cfg["initial_states"]:
                def progress(step, latency, frame_sha=None, png=None):
                    report = summarize(cfg, episode_rows, checkpoint, "running")
                    report["active_episode"] = dict(task_id=task["id"], label=task["label"], initial_state=init,
                                                    step=step, max_steps=cfg["max_steps"], latest_inference_ms=latency)
                    if frame_sha is not None:
                        report["active_episode"]["frame_sha256"] = frame_sha
                    publish_progress(output, report, png)
                progress(0, None)
                row = trial(cfg, frozen, task, init, output, runner, actions, env, progress)
                append_line(episodes, row)
                episode_rows.append(row)
                publish_progress(output, summarize(cfg, episode_rows, checkpoint, "running"))
    status = "failed" if any(e["status"] != "scored" for e in episode_rows) else "completed"
    publish(output / "benchmark.json", summarize(cfg, episode_rows, checkpoint, status))
    return status == "completed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--checkpoint", required=True, type=Path, help="Completed OpenVLA training run")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    return run(args.config.resolve(), args.checkpoint.resolve(strict=True), args.output.resolve())


if __name__ == "__main__":
    raise SystemExit(0 if main() else 1)
