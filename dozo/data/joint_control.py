"""Join finalized native RoboDojo commands, measured joints and simulation timestamps."""

import hashlib
import json
import math
import os

from .native import open_native, plain_directory, regular, snapshot_result

CHANNEL = "robodojo-joint-control-v1"
FEATURES = [f"{side}_{name}" for side in ("left", "right")
            for name in ("joint_1", "joint_2", "joint_3", "joint_4", "joint_5", "joint_6", "measured_gripper")]
SCHEMA = {
    "features": FEATURES, "action_features": [f.replace("measured_gripper", "target_gripper") for f in FEATURES],
    "units": (["rad"] * 6 + ["normalized aperture"]) * 2,
    "action_units": (["rad"] * 6 + ["normalized aperture"]) * 2,
    "state_shape": [14], "action_shape": [14], "next_state_shape": [14], "time_unit": "s",
    "meaning": "State is the measured joint position and gripper aperture of each arm. "
               "The 14-element native joint/gripper target command advanced step n−1 to n. "
               "RGB files remain in the source archive; this channel contains numeric transitions.",
}


def eligible(row, folder):
    if not folder or row.get("state") != "finished" or row.get("trashed") or row.get("simulator") != "robodojo":
        return False
    sim = folder / "sim"
    return (plain_directory(folder) and plain_directory(sim) and plain_directory(sim / "observations")
            and regular(folder / "result.json") and regular(sim / "native_result.json")
            and regular(sim / "actions.jsonl") and regular(sim / "video-frames.jsonl")
            and plain_directory(sim / "observations/000000") and regular(sim / "observations/000000/state.json")
            and (sim / "actions.jsonl").stat().st_size > 0)


def _vector(value, size):
    if not isinstance(value, list) or len(value) != size or not all(
        type(n) in (int, float) and math.isfinite(n) for n in value
    ):
        raise ValueError(f"expected a finite numeric vector of length {size}")
    return value


def _state(sim, step, episode, append):
    path = sim / "observations" / f"{step:06d}"
    if not plain_directory(path):
        raise ValueError(f"missing or invalid observation directory at step {step}")
    with open_native(path / "state.json") as f:
        native = append(f"sim/observations/{step:06d}/state.json", f.read())
    if (native["episode_id"] != episode or type(native["step_id"]) is not int or native["step_id"] != step
            or native["observation_id"] != f"{episode}:{step}"):
        raise ValueError(f"misaligned observation at step {step}")
    values = []
    for side in ("left", "right"):
        arm = native["arms"][side]
        values.extend(_vector(arm["joint_pos"], 6))
        # 'gripper' is sometimes the previous control target. Only measured_gripper is a sensor label.
        grip = arm["measured_gripper"]
        if not 0 <= _vector([grip], 1)[0] <= 1:
            raise ValueError(f"invalid measured gripper at step {step}")
        values.append(grip)
    return values


def capture(row, folder, temporary):
    """Emit one 14D action-conditioned example per executed native control."""
    if not eligible(row, folder):
        raise ValueError(f"Run {row.get('id')} requires a finalized native episode, actions and timestamps")
    temporary.mkdir()
    sim = folder / "sim"
    instruction = None
    native_digest, channel_digest = hashlib.sha256(), hashlib.sha256()
    with (temporary / "source").open("wb") as source, (temporary / "channel").open("wb") as channel:
        # The reversible native download stores unchanged UTF-8 file content; JSONL reader offsets do not
        # depend on whether state.json was pretty printed or whether a final newline had been written.
        def append(path, raw):
            nonlocal instruction
            value = json.loads(raw)
            if not isinstance(value, dict):
                raise ValueError(f"{path} is not a JSON object")
            if path == "sim/observations/000000/state.json":
                text = value.get("instruction")
                instruction = text if isinstance(text, str) and text.strip() else None
            entry = (json.dumps({"path": path, "raw": raw.decode("utf-8")}, separators=(",", ":")) + "\n").encode()
            source.write(entry)
            native_digest.update(entry)
            return value

        def timestamp(frames, step):
            frame = append("sim/video-frames.jsonl", frames.readline())
            index, t = frame["native_control_step"], frame["simulation_time_s"]
            if type(index) is not int or index != step or type(t) not in (int, float) or not math.isfinite(t):
                raise ValueError(f"invalid simulated time at native step {step}")
            return t

        try:
            with open_native(sim / "native_result.json") as f:
                native = append("sim/native_result.json", f.read())
            episode, count = native["episode_id"], native["native_control_steps"]
            if not isinstance(episode, str) or not episode or type(count) is not int or count < 1:
                raise ValueError("invalid native terminal episode identity/control count")
            with open_native(sim / "actions.jsonl") as actions, open_native(sim / "video-frames.jsonl") as frames:
                before, t = _state(sim, 0, episode, append), timestamp(frames, 0)
                first = t
                for step in range(1, count + 1):
                    control = append("sim/actions.jsonl", actions.readline())
                    anchor, separator, source_step = control["observation_id"].rpartition(":")
                    if (type(control["step"]) is not int or control["step"] != step
                            or anchor != episode or not separator or not source_step.isdecimal() or int(source_step) >= step):
                        raise ValueError(f"out-of-order or cross-episode control at native step {step}")
                    action = _vector(control["command"], 14)
                    after, next_t = _state(sim, step, episode, append), timestamp(frames, step)
                    dt = next_t - t
                    if not math.isfinite(dt) or dt <= 0:
                        raise ValueError(f"nonincreasing simulation time at native step {step}")
                    sample = dict(t_s=t, dt_s=dt, step=step, state=before, action=action, next_state=after)
                    encoded = (json.dumps(sample, separators=(",", ":"), allow_nan=False) + "\n").encode()
                    channel.write(encoded)
                    channel_digest.update(encoded)
                    before, t = after, next_t
                if actions.readline() or frames.readline():
                    raise ValueError("extra actions or frame timestamps beyond native terminal control count")
        except (AttributeError, KeyError, TypeError, ValueError, OSError, OverflowError) as error:
            raise ValueError(f"Run {row['id']}, invalid RoboDojo episode: {error}") from None
        source_bytes, channel_bytes = source.tell(), channel.tell()
        for f in (source, channel):
            f.flush()
            os.fsync(f.fileno())
    return dict(**snapshot_result(row, folder, temporary), native_format="robodojo-records-jsonl-v1",
                capture_facts=dict(start_s=first, duration_s=t - first, instruction=instruction),
                sha256=native_digest.hexdigest(), channel_sha256=channel_digest.hexdigest(), episode_id=episode,
                source_bytes=source_bytes, channel_bytes=channel_bytes, sample_count=count)
