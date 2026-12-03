"""Project simulator-native grasp measurements into a common state-transition channel."""

import hashlib
import json
import math
import os
from .native import native_directory, open_native, plain_directory, regular, snapshot_result

CHANNEL = "grasp-telemetry-v1"
FEATURES = ["lift_mm", "pad_count", "table_contact"]
SCHEMA = {
    "features": FEATURES,
    "units": ["mm", "count", "binary"],
    "state_shape": [3],
    "next_state_shape": [3],
    "time_unit": "s",
    "meaning": "Measured states at successive saved trajectory frames within one run. "
               "Pad count is 0–2. Table contact is 0 or 1. No commanded action or RGB target.",
}


def eligible(row, folder):
    """Metadata-only check for finalized native trajectories; create() validates their actual rows."""
    return bool(folder and row.get("state") == "finished" and not row.get("trashed")
                and row.get("task") == "yellow_cube_grasp" and row.get("simulator") in ("isaac", "mujoco")
                and plain_directory(folder) and regular(folder / "result.json")
                and regular(folder / "trajectory.jsonl"))


def _measurement(raw, simulator):
    row = json.loads(raw)
    if not isinstance(row, dict):
        raise ValueError("expected a measurement object")
    time_key, height_key = ("sim_time", "lift_mm") if simulator == "isaac" else ("t", "height_mm")
    timestamp, lift = row.get(time_key), row.get(height_key)
    pads, table = row.get("pads"), row.get("table")
    if not all(type(n) in (int, float) and math.isfinite(n) for n in (timestamp, lift)):
        raise ValueError(f"expected finite {time_key} and {height_key}")
    if type(pads) is not int or not 0 <= pads <= 2 or type(table) is not bool:
        raise ValueError("expected pads in 0..2 and a boolean table contact")
    return float(timestamp), [float(lift), pads, int(table)]


def capture(row, folder, temporary):
    """Stream the source once and spool its training rows. Keep native bytes for future channels."""
    if not eligible(row, folder):
        raise ValueError(f"Run {row.get('id')} has no finalized grasp trajectory")
    with native_directory(folder) as directory_fd:
        return _project(row, folder, temporary, directory_fd)


def _project(row, folder, temporary, directory_fd):
    temporary.mkdir()
    run_id, simulator = row["id"], row["simulator"]
    source_hash = hashlib.sha256()
    channel_hash = hashlib.sha256()
    count = 0
    first = previous = None
    with open_native(folder / "trajectory.jsonl", directory_fd=directory_fd) as reader, (temporary / "source").open("wb") as native, \
            (temporary / "channel").open("wb") as channel:
        start = os.fstat(reader.fileno())
        for line_no, line in enumerate(reader, 1):
            native.write(line)
            source_hash.update(line)
            try:
                now, state = _measurement(line, simulator)
                if first is None:
                    first = now
                if previous:
                    last, before = previous
                    delta = now - last
                    if not math.isfinite(delta) or delta <= 0:
                        raise ValueError("simulation time must increase between saved frames")
                    sample = dict(t_s=last, dt_s=delta, state=before, next_state=state)
                    encoded = (json.dumps(sample, separators=(",", ":"), allow_nan=False) + "\n").encode()
                    channel.write(encoded)
                    channel_hash.update(encoded)
                    count += 1
                previous = now, state
            except (ValueError, OverflowError) as error:
                raise ValueError(f"Run {run_id}, trajectory line {line_no}: {error}") from None
        end = os.fstat(reader.fileno())
        if (start.st_size, start.st_mtime_ns) != (end.st_size, end.st_mtime_ns):
            raise ValueError(f"Run {run_id} changed during capture")
        if not count:
            raise ValueError(f"Run {run_id} needs at least two recorded frames")
        source_bytes, channel_bytes = native.tell(), channel.tell()
        for stream in (native, channel):
            stream.flush()
            os.fsync(stream.fileno())
    if row.get("recording_sha256") and row.get("trajectory_sha256") != source_hash.hexdigest():
        raise ValueError(f"Run {row['id']}, trajectory differs from the recording manifest")
    return dict(**snapshot_result(row, folder, temporary, directory_fd=directory_fd), native_format="trajectory-jsonl",
                capture_facts=dict(start_s=first, duration_s=previous[0] - first, instruction=None),
                sha256=source_hash.hexdigest(), channel_sha256=channel_hash.hexdigest(),
                source_bytes=source_bytes, channel_bytes=channel_bytes, sample_count=count)
