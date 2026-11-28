"""Contracts between immutable sim evidence, a commissioned station and an operator's trial."""
import json
import math
import os
import re
import select
import time

from dozo.data.integrity import digest_json
from dozo.core.paths import CONFIG_DIR
from dozo.scenes.world_geometry import _rotation
from dozo.scenes.world_camera import camera_spec
from dozo.scenes.base_registration import ROOT_FROM_DRIVER_BASE, compose, inverse_rigid, registered_camera
from dozo.scenes.action_schema import ACTION_SCHEMA, POLICY_TCP, POLICY_JOINT_NAMES


def profile():
    cfg = json.loads((CONFIG_DIR / "project/physical-transfer.json").read_bytes())
    if (cfg["schema_version"] != 1 or type(cfg["max_steps"]) is not int or not 1 <= cfg["max_steps"] <= 256
            or type(cfg["max_frame_bytes"]) is not int or not 1 <= cfg["max_frame_bytes"] <= 16 << 20
            or any(type(v) not in (int, float) or not math.isfinite(v) or v <= 0 for v in cfg.values())):
        raise ValueError("Invalid workcell transfer limits.")
    return cfg


def make_package(family, receipt, plan, model, arm, camera, calibration, *, initial_joints=None):
    capture = family["capture"]
    blockers = []
    if "robot_policy" in model and "deploy" not in model["robot_policy"]["capabilities"]:
        blockers.append("This policy release is registered for simulation only.")
    if (receipt["world_id"] != "reference" or receipt["scene_id"] != family["scene_id"]
            or plan["scene"]["id"] != family["scene_id"]):
        blockers.append("Evaluate this checkpoint on the measured reference layout. Register a new capture after moving the target.")
    if (capture["origin"] != "measured" or family["grounding"]["status"] != "measured_surface_match"
            or family["grounding"].get("target_id") != family["target_id"]):
        blockers.append("A measured, depth-supported reference match for the selected target is required.")
    if camera["id"] != capture["device_id"] or camera["model_id"] != "realsense-d455":
        blockers.append("Select the registered RealSense D455 instance used for the capture.")
    if not calibration:
        blockers.append("An accepted calibration for the selected physical arm and camera is required.")
    elif (arm["id"] != capture.get("robot_device_id") or calibration["id"] != capture.get("calibration_id")
            or calibration["arm_binding"] != arm["observation"]
            or calibration["base_from_color"] != capture.get("base_from_color")):
        blockers.append("The calibration must identify the captured robot instance, binding and camera-to-base transform.")
    elif not capture.get("camera_serial") or capture["camera_serial"] != calibration["camera_serial"]:
        blockers.append("Record the capture camera serial and match it to the accepted calibration.")
    registration = capture.get("base_registration")
    root_from_color = registered_camera(capture)
    if (not registration or not root_from_color or
            (capture.get("base_registration_checks") or {}).get("evidence_sha256") != digest_json(registration)):
        blockers.append("Register the firmware coordinate frame against the mounted URDF asset using measured landmarks.")
    if not plan.get("capture_camera") or plan["capture_camera"] != camera_spec(family, plan["scene"]):
        blockers.append("Evaluate the checkpoint using the bound capture camera.")
    if model["action_schema"] != ACTION_SCHEMA:
        blockers.append("Select a checkpoint using the qualified world-frame RoArm action convention.")
    start = None
    if vector(initial_joints, 6):
        start = {"joint_names": list(POLICY_JOINT_NAMES), "joints_rad": initial_joints,
                 "jaw_open_rad": plan["grasp"]["motion"]["open_jaw_rad"],
                 "jaw_closed_rad": plan["grasp"][plan["engine"]]["closed_jaw_rad"]}
    if start is None or not valid_initial_state(start):
        blockers.append("Re-evaluate the checkpoint to record the native encoder start state and gripper endpoints.")
    if receipt["task_success"] is not True:
        blockers.append("This checkpoint has no passing result for this evaluation.")
    robot = next(obj for obj in plan["scene"]["objects"] if obj["id"] == plan["robot_id"])
    rotation = _rotation(robot)
    transform = [[*row, t] for row, t in zip(rotation, robot["position_m"])] + [[0, 0, 0, 1]]
    result = {**receipt, "schema": "dozo.physical.handover.v1", "family_id": family["id"],
              "workspace": family["workspace"], "device_id": arm["id"], "device_model": arm["model_id"],
              "device_binding": arm["observation"], "capture_device_id": camera["id"], "driver": "ros2_moveit",
              "instruction": model["instruction"], "action_schema": model["action_schema"],
              "reference_scene_id": family["scene_id"], "policy_tcp": POLICY_TCP, "policy_initial_state": start,
              "driver_base_frame": "base_link",
              "base_registration_sha256": (capture.get("base_registration_checks") or {}).get("evidence_sha256"),
              "driver_base_from_color": compose(inverse_rigid(ROOT_FROM_DRIVER_BASE), root_from_color) if root_from_color else None,
              "base_revision": model["base_revision"], "world_from_base": compose(transform, ROOT_FROM_DRIVER_BASE), "calibration": calibration,
              "intrinsics": capture["intrinsics"], "camera_shape": capture["rgb"]["shape"],
              "policy_image_size_px": plan["settings"]["image_size_px"],
              "capture_digest": family["capture_digest"], "grounding": family["grounding"],
              "execution_blockers": blockers, "real_validation": "pending", "limits": profile()}
    if "robot_policy" in model:
        result["robot_policy"] = model["robot_policy"]
    return {**result, "package_sha256": digest_json(result)}


def check_package(package):
    if not isinstance(package, dict) or package.get("schema") != "dozo.physical.handover.v1":
        raise ValueError("Expected a DOZO physical handover.")
    if package.get("package_sha256") != digest_json({k:v for k,v in package.items() if k != "package_sha256"}):
        raise ValueError("Physical handover digest mismatch.")
    if (package.get("world_id") != "reference" or not package.get("reference_scene_id") or
            package["reference_scene_id"] != package.get("scene_id")):
        raise ValueError("Only a handover for the original measured reference scene permits a physical trial.")
    if package.get("execution_blockers") != [] or package["real_validation"] != "pending":
        raise ValueError("This handover still requires commissioning evidence or a passing simulation.")
    if (package.get("driver_base_frame") != "base_link" or package.get("policy_tcp") != POLICY_TCP or
            not re.fullmatch(r"[0-9a-f]{64}", str(package.get("base_registration_sha256")))):
        raise ValueError("Physical execution requires a measured base registration and pinned grasp site.")
    if not valid_initial_state(package.get("policy_initial_state")):
        raise ValueError("Physical execution requires the qualified native encoder start state and gripper mapping.")
    from dozo.scenes.base_registration import rigid_transform
    rigid_transform(package.get("driver_base_from_color"))
    rigid_transform(package.get("world_from_base"))


def vector(value, length):
    return (isinstance(value, list) and len(value) == length and
            all(type(v) in (int, float) and math.isfinite(v) for v in value))


def valid_initial_state(start):
    return (isinstance(start, dict) and start.get("joint_names") == list(POLICY_JOINT_NAMES)
            and vector(start.get("joints_rad"), 6) and vector([start.get("jaw_open_rad"), start.get("jaw_closed_rad")], 2)
            and start["jaw_open_rad"] > start["jaw_closed_rad"]
            and start["jaw_closed_rad"]-1e-6 <= start["joints_rad"][-1] <= start["jaw_open_rad"]+1e-6)


def checked_action(action, cfg):
    if not vector(action, 7) or action[-1] not in (-1, 1):
        raise ValueError("Expected a finite world-frame TCP delta and a binary jaw.")
    # Retain the raw proposal. Limit per-step magnitude without changing its direction.
    out = []
    for part, bound in ((action[:3], cfg["max_translation_m"]), (action[3:6], cfg["max_rotation_rad"])):
        norm = math.hypot(*part)
        scale = min(1, bound / norm) if norm else 1
        out.extend(v * scale for v in part)
    return [*out, action[-1]]


def validate_trial(trial, packages):
    if not isinstance(trial, dict) or trial.get("schema") != "dozo.physical.trial.v1":
        raise ValueError("Import the station's physical trial JSON.")
    pkg = next((p for p in packages if p["package_sha256"] == trial.get("package_sha256")), None)
    if pkg is None:
        raise ValueError("Unknown handover for this family.")
    check_package(pkg)
    if (set(trial) != {"schema","trial_id","package_sha256","device_id","checkpoint_digest","outcome","steps","trace_sha256","reason"}
            or not re.fullmatch("[0-9a-f]{32}", str(trial["trial_id"])) or trial["device_id"] != pkg["device_id"]
            or trial["checkpoint_digest"] != pkg["checkpoint_digest"]
            or trial["outcome"] not in ("completed", "interrupted")
            or not isinstance(trial["reason"], str) or len(trial["reason"]) > 500
            or not isinstance(trial["steps"], list) or len(trial["steps"]) > pkg["limits"]["max_steps"]
            or digest_json(trial["steps"]) != trial.get("trace_sha256")):
        raise ValueError("Invalid physical trial binding or trace digest.")
    complete = 0
    previous = 0
    for i, row in enumerate(trial["steps"]):
        step_fields = {"step", "sample_unix_s", "image_sha256", "before_joints_rad", "proposal",
                       "approved_action", "status", "inference_ms"}
        if isinstance(row, dict) and row.get("status") == "acknowledged":
            step_fields.add("after_joints_rad")
        if (not isinstance(row, dict) or set(row) != step_fields
                or type(row["step"]) is not int or row["step"] != i
                or not isinstance(row["image_sha256"], str) or not re.fullmatch("[0-9a-f]{64}", row["image_sha256"])
                or row["inference_ms"] is not None and (not vector([row["inference_ms"]], 1) or row["inference_ms"] < 0)
                or not vector([row.get("sample_unix_s")], 1) or row["sample_unix_s"] <= previous
                or not vector(row.get("before_joints_rad"), 6) or
                row.get("approved_action") != checked_action(row.get("proposal"), pkg["limits"])):
            raise ValueError("Invalid model proposal or measured step evidence.")
        previous = row["sample_unix_s"]
        if row.get("status") == "acknowledged" and vector(row.get("after_joints_rad"), 6):
            complete += 1
        elif i != len(trial["steps"]) - 1 or row.get("status") != "requested" or trial["outcome"] != "interrupted":
            raise ValueError("A missing motion acknowledgement can only terminate an interrupted trial.")
    if trial["outcome"] == "completed" and not complete:
        raise ValueError("A completed trial needs measured action feedback.")
    return {**{k: pkg[k] for k in ("package_sha256", "device_id", "world_id", "scene_id", "run_id",
                                     "checkpoint_id", "checkpoint_digest")},
            "trial_id": trial["trial_id"], "trace_sha256": trial["trace_sha256"], "steps_completed": complete,
            "source": "operator_import", "outcome": trial["outcome"], "task_success": None, "trial": trial}


def _ready(fd, deadline, *, reading):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Physical station transport deadline expired.")
    readers, writers, _ = select.select([fd] if reading else [], [] if reading else [fd], [], remaining)
    if not readers and not writers:
        raise TimeoutError("Physical station transport deadline expired.")


class MessageReader:
    """Read bounded JSON lines from a dedicated pipe. A trickle never extends the absolute deadline."""
    def __init__(self, stream):
        self.fd = stream.fileno()
        self.buffer = bytearray()

    def read(self, limit, deadline):
        start = 0
        while time.monotonic() < deadline:
            end = self.buffer.find(b"\n", start)
            if end != -1:
                if end+1 > limit:
                    raise ValueError("Oversized station message.")
                line = self.buffer[:end]
                del self.buffer[:end+1]
                data = json.loads(line)
                if not isinstance(data, dict):
                    raise ValueError("Expected a station JSON object.")
                return data
            start = len(self.buffer)
            if start >= limit:
                raise ValueError("Oversized station message.")
            _ready(self.fd, deadline, reading=True)
            chunk = os.read(self.fd, min(65536, limit-start))
            if not chunk:
                if self.buffer:
                    raise ValueError("Incomplete station message.")
                raise EOFError
            self.buffer.extend(chunk)
        raise TimeoutError("Physical station transport deadline expired.")


def output(stream, value, deadline):
    """Write the complete frame with a deadline even if the SSH peer stops draining its pipe."""
    fd = stream.fileno()
    data = memoryview(json.dumps(value, allow_nan=False, separators=(",", ":")).encode() + b"\n")
    original = os.get_blocking(fd)
    try:
        os.set_blocking(fd, False)
        while data:
            _ready(fd, deadline, reading=False)
            try:
                count = os.write(fd, data[:65536])
            except BlockingIOError:
                continue
            if not count:
                raise BrokenPipeError("Station transport closed while writing.")
            data = data[count:]
    finally:
        os.set_blocking(fd, original)
