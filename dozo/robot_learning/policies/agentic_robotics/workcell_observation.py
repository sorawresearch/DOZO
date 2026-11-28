"""Ground a named target in an aligned RGB-D and RoArm telemetry snapshot."""

import argparse
import hashlib
from io import BytesIO
import json
import math
from pathlib import Path
import time

from PIL import Image

from .agentic_policy_base import Frame, Observation, RejectedTool, run_agentic_policy_episode
from .profile import load_policy


INSTRUCTIONS = (
    "Inspect the supplied image for the target described in the observed state. Select a pixel well "
    "inside its visible upper face (u from left, v from top). Use select_target only if the target "
    "is unambiguous and the selected arm has valid feedback at capture. Otherwise use hold and set "
    "u and v to -1. Copy the observation_id exactly and describe the visual evidence for your choice. "
    "The tools annotate a saved observation."
)


def object_schema(fields):
    return {"type": "object", "properties": fields, "required": list(fields), "additionalProperties": False}


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def tool_schemas(width, height):
    def arguments(minimum, u_max, v_max):
        return object_schema({
            "observation_id": {"type": "string"},
            "u": {"type": "integer", "minimum": minimum, "maximum": u_max},
            "v": {"type": "integer", "minimum": minimum, "maximum": v_max},
            "description": {"type": "string"},
        })
    schemas = {"select_target": arguments(0, width - 1, height - 1), "hold": arguments(-1, -1, -1)}
    wire = object_schema({
        "name": {"type": "string", "enum": list(schemas)},
        "arguments": arguments(-1, width - 1, height - 1),
    })
    return schemas, wire


def read_observation(folder, arm_id=None, camera_name="color"):
    """Read one aligned RGB image and the explicitly selected instance's six measured joints."""
    capture = json.loads((folder / "capture.json").read_text())
    meta = json.loads((folder / "cloud-meta.json").read_text())
    status = json.loads((folder / "monitor-status.json").read_text())
    captured = capture["snapshot_unix_s"]
    if not (0 <= captured - capture["cloud_published_unix_s"] < 3 and 0 <= captured - status["updated_unix_s"] < 2):
        raise ValueError("RGB-D and telemetry must belong to the same fresh capture.")
    if meta["coordinate_frame"] != "color_optical" or meta["units"] != "metres":
        raise ValueError("Expected aligned optical-frame RGB-D data in metres.")
    # The input is encoded JPEG bytes. The model receives one named RGB array [height, width, 3].
    rgb = (folder / "cloud-rgb.jpg").read_bytes()
    with Image.open(BytesIO(rgb)) as image:
        width, height = image.size
        k = meta["aligned_depth_intrinsics"]
        if image.format != "JPEG" or image.mode != "RGB" or (width, height) != (k["width"], k["height"]):
            raise ValueError("RGB exposure and aligned depth dimensions disagree.")
        image.load()
    frame = meta["depth_frame_number"]
    if not finite(frame) or frame < 0 or frame != int(frame):
        raise ValueError("Invalid depth frame number.")
    digest = hashlib.sha256(rgb).hexdigest()
    arms = status["arms"]
    if arm_id is None:
        if len(arms) != 1:
            raise ValueError("Select an arm instance with --arm-id for this snapshot.")
        arm_id = next(iter(arms))
    if arm_id not in arms:
        raise ValueError("The selected arm instance is absent from the snapshot.")
    arm = arms[arm_id]
    sample = arm.get("sample") or {}
    # The six scalars use the native RoArm axes in radians; report no joints when feedback is unavailable.
    joints = {key: sample.get(key) for key in ("b", "s", "e", "t", "r", "g")}
    reported_age = arm.get("age_s")
    received_at = arm.get("received_at")
    capture_age = captured - received_at if finite(received_at) else None
    # Recheck against the capture clock; the publisher's online flag was set on an earlier poll.
    valid = (arm.get("online") is True and sample.get("T") == 1051
             and finite(reported_age) and 0 <= reported_age < 2
             and capture_age is not None and 0 <= capture_age < 2 and all(finite(x) for x in joints.values()))
    state = {
        "observation_id": f"rgbd:{captured}:{int(frame)}:{digest[:16]}", "step_id": int(frame),
        "snapshot_unix_s": captured, "rgb_sha256": digest, "image_size_px": [width, height],
        "arm": {"id": arm_id, "feedback_valid_at_capture": valid, "reported_age_s": reported_age if finite(reported_age) else None,
                  "received_at_unix_s": received_at if finite(received_at) else None, "age_at_capture_s": capture_age,
                  "joints_rad": joints if valid else None},
    }
    return Observation(state, (Frame(camera_name, rgb, "image/jpeg", (height, width, 3)),))


class GroundingEnvironment:
    def __init__(self, observation, deadline):
        self.observation = observation
        self.deadline = deadline
        self.selection = None

    def observe(self):
        return self.observation if self.selection is None else Observation({}, (), self.selection["name"])

    def check(self):
        if time.monotonic() >= self.deadline:
            raise TimeoutError("Physical observation decision exceeded the model time budget.")

    def execute(self, name, arguments):
        # This environment has only the immutable snapshot. A validated selection is a pixel annotation.
        if name == "select_target" and not self.observation.state["arm"]["feedback_valid_at_capture"]:
            raise RejectedTool("The selected arm did not have valid joint feedback at capture.")
        self.selection = {"name": name, "arguments": arguments}
        return {"observation_id": arguments["observation_id"], "selected_tool": name, "motor_commands": 0}


def run(folder, config, executable=None, *, arm_id=None, camera_name="color", target):
    from .agentic_policy_base.agentic_policy_transport import make_decider

    if executable is not None:
        config = {**config, "codex_bin": executable}
    if not isinstance(target, str) or not target.strip():
        raise ValueError("Describe the target to be annotated.")
    captured = read_observation(folder, arm_id=arm_id, camera_name=camera_name)
    state = {**captured.state, "target_description": target}
    observation = Observation(state, captured.images)
    schemas, wire = tool_schemas(*state["image_size_px"])
    env = GroundingEnvironment(observation, time.monotonic() + config["episode_wall_time_s"])
    result = {
        "implementation": "agentic_policy_base", "provider": config["provider"], "model": config["model"],
        "effort": config.get("effort"), "frame": state["step_id"], "observation_id": state["observation_id"],
        "snapshot_unix_s": state["snapshot_unix_s"], "rgb_sha256": state["rgb_sha256"],
        "arm_id": state["arm"]["id"], "camera_name": camera_name, "target_description": target,
        "motor_commands": 0, "actuated": False, "model_timing": {},
    }
    result_path = folder / "result.json"
    if result_path.exists():
        raise FileExistsError(result_path)
    with (folder / "turns.jsonl").open("x", buffering=1) as trace:
        def record(event, turn, data):
            trace.write(json.dumps({"event": event, "turn": turn, "data": data, "time": time.time()}, allow_nan=False) + "\n")

        record("protocol", 0, {"instructions": INSTRUCTIONS, "tools": schemas, "max_decisions": 1})
        try:
            propose = make_decider(config, INSTRUCTIONS, schemas, wire)

            def timed_decision(obs, feedback, turn):
                started = time.monotonic()
                try:
                    return propose(obs, feedback, turn)
                finally:
                    result["model_timing"]["request_elapsed_s"] = time.monotonic() - started

            reason, turns = run_agentic_policy_episode(env, timed_decision, schemas, 1, record)
            if env.selection is None:
                raise ValueError(f"No valid annotation within the decision budget ({reason}).")
            args = env.selection["arguments"]
            result.update(status="completed", policy_stop_reason=reason, decisions=turns, selected_tool=reason,
                          decision={"found": reason == "select_target", "u": args["u"], "v": args["v"],
                                    "description": args["description"]})
        except Exception as exc:
            result.update(status="failed", error=str(exc))
            raise
        finally:
            with result_path.open("x") as output:
                json.dump(result, output, indent=2, allow_nan=False)
                output.write("\n")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, required=True, help="Fresh snapshot directory from the Jetson collector.")
    parser.add_argument("--config", type=Path, help="Optional frozen policy settings for this run.")
    parser.add_argument("--codex-bin", help="Override the profile's executable when running outside its container.")
    parser.add_argument("--arm-id", help="Instance key in the recorded arms map. Optional for a single arm.")
    parser.add_argument("--camera-name", default="color", help="Display name for the aligned RGB exposure.")
    parser.add_argument("--target", required=True, help="Describe the visible object to annotate.")
    args = parser.parse_args()
    profile = load_policy(snapshot=args.config)
    print(json.dumps(run(args.snapshot, profile, args.codex_bin, arm_id=args.arm_id,
                         camera_name=args.camera_name, target=args.target), indent=2))
