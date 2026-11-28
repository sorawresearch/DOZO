"""Independently rescore a saved Scene Studio demonstration in its recorded robot frame."""

import argparse
import hashlib
import json
import math
import struct
from pathlib import Path

from .tasks import GraspYellowCube, configured_task, recorded_task
from .grasp_evidence import verify_interval


def verify(folder, plan, manifest):
    """Rescore [T, 7] actions against consecutive measured 4×4 world-frame TCP transforms.

    Each episode starts its own continuity check. Translation is in metres and the
    final action element encodes jaw state. Native contact samples decide grasp success.
    """
    task = recorded_task(manifest)
    settings = plan["settings"]
    if manifest["schema_version"] == 2 and configured_task(settings) is not task:
        raise ValueError("The recorded demonstration differs from the admitted task.")
    robot_id = plan["robot_id"]
    robot = next(obj for obj in plan["scene"]["objects"] if obj["id"] == robot_id)
    roll, pitch, yaw = map(math.radians, robot["rotation_deg"])
    # World-frame local Z for the authored extrinsic XYZ Euler rotation.
    up = (math.cos(yaw)*math.sin(pitch)*math.cos(roll) + math.sin(yaw)*math.sin(roll),
          math.sin(yaw)*math.sin(pitch)*math.cos(roll) - math.cos(yaw)*math.sin(roll),
          math.cos(pitch)*math.cos(roll))
    opened = plan["grasp"]["motion"]["open_jaw_rad"]
    closed = plan["grasp"][plan["engine"]]["closed_jaw_rad"]
    results = []
    with (folder / "trace.jsonl").open() as trace:
        for episode in manifest["episodes"]:
            action_digest = hashlib.sha256()
            previous_end = None
            left_excursion = 0.0
            window = None
            if episode["frames"] < 1:
                raise ValueError("Empty demonstration episode.")
            for step in range(episode["frames"]):
                raw = trace.readline()
                if not raw:
                    raise ValueError("Truncated demonstration trace.")
                row = json.loads(raw)
                if row["episode"] != episode["id"] or row["frame"] != step:
                    raise ValueError("Demonstration trace differs from the recorded episode order.")
                start, end = ([matrix[k][3] for k in range(3)] for matrix in
                              (row["tcp_before_world"], row["tcp_after_world"]))
                if not all(math.isfinite(value) for value in start + end):
                    raise ValueError("Demonstration has a nonfinite measured TCP position.")
                if previous_end is None:
                    origin = start
                    x, y, z = (a-b for a, b in zip(origin, robot["position_m"]))
                    tangent = (up[1]*z-up[2]*y, up[2]*x-up[0]*z, up[0]*y-up[1]*x)
                    norm = math.hypot(*tangent)
                elif math.dist(start, previous_end) > 1e-6:
                    raise ValueError("Demonstration has a discontinuity in measured TCP poses.")
                action = row["action"]
                if (len(action) != 7 or not all(math.isfinite(value) for value in action) or
                        any(not math.isclose(action[i], end[i]-start[i], abs_tol=1e-7) for i in range(3))):
                    raise ValueError("Recorded action differs from the measured TCP displacement.")
                action_digest.update(struct.pack("<7f", *action))
                jaw = row["state"]["joints_rad"][robot_id][-1]
                if task is GraspYellowCube:
                    window = verify_interval(plan, row, window)
                    expected_jaw = -1 if abs(jaw-opened) <= abs(jaw-closed) else 1
                    if not math.isfinite(jaw) or action[-1] != expected_jaw:
                        raise ValueError("Grasp label differs from the measured jaw position.")
                elif not math.isfinite(jaw) or abs(jaw-opened) > abs(jaw-closed) or row["action"][-1] != -1:
                    raise ValueError("The trace does not show an open jaw for the sweep demonstration.")
                offset = [a-b for a, b in zip(end, origin)]
                left_excursion = max(left_excursion, sum(a*b for a, b in zip(tangent, offset))/max(norm, 1e-8))
                previous_end = end
            if "action_sha256" in episode and action_digest.hexdigest() != episode["action_sha256"]:
                raise ValueError("Archived training actions differ from the native demonstration trace.")
            if task is GraspYellowCube:
                metrics = window.metrics()
                if any(episode[k] != value for k, value in metrics.items()):
                    raise ValueError("Manifest grasp score differs from native hold measurements.")
                results.append({"episode": episode["id"], "frames": episode["frames"], **metrics})
                continue
            error = math.dist(end, origin)
            success = task.score(left_excursion, error, norm > 1e-8, settings["policy"])
            if manifest["schema_version"] == 2:
                for field, actual in (("left_excursion_m", left_excursion), ("return_error_m", error)):
                    if not math.isclose(episode[field], actual, rel_tol=1e-6, abs_tol=1e-8):
                        raise ValueError("Manifest task measurements differ from recorded native poses.")
            results.append({"episode": episode["id"], "frames": episode["frames"], "left_excursion_m": left_excursion,
                            "return_error_m": error, "task_success": success})
        if trace.read().strip():
            raise ValueError("Unexpected additional demonstration frames.")
    return {"task_id": task.id, "episodes": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    folder = parser.parse_args().folder
    print(json.dumps(verify(folder, json.loads((folder / "plan.json").read_text()),
                            json.loads((folder / "demonstrations.json").read_text())), indent=2, allow_nan=False))
