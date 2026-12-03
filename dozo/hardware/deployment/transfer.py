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


def make_package(family, receipt, plan, model, arm, camera, calibration, *, initial_joints=None, independent=None):
    capture = family["capture"]
    blockers = []
    if not (model.get("execution_contract") or {}).get("station", family["task_id"] == "roarm.grasp-yellow-cube-hold.v1"):
        blockers.append("This task and runtime have no qualified station scorer.")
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
    from . import station_protocol
    receiver = station_protocol.latest(family, arm["id"])
    if receiver is None:
        blockers.append("Station receiver protocol is unknown. Import the commissioning capability report.")
    elif 2 not in receiver["supported_handover_versions"]:
        blockers.append(f"Station reports handover v{receiver['max_handover_version']}; v2 execution is required.")
    elif (receiver["camera_id"] != camera["id"] or receiver["camera_serial"] != capture.get("camera_serial")
          or receiver["calibration_id"] != (calibration or {}).get("id")):
        blockers.append("The station capability report identifies a different camera or calibration.")
    limits = profile()
    position = next((e["receipt"] for e in reversed(family["events"]) if e["event"] == "position_check"), None)
    if not position or not position.get("passed"):
        blockers.append("An independent measured top-face position check must pass.")
    if plan["settings"].get("station_budget") != limits:
        blockers.append("Re-evaluate the reference with the current station control budget.")
    if (not independent or independent.get("world_id") in (None, "reference")
            or independent.get("run_id") == receipt.get("run_id")
            or independent.get("task_success") is not True
            or independent.get("evaluation_protocol") not in ("prospective-world-v1", "paired-world-v1")
            or any(independent.get(k) != receipt.get(k) for k in ("task_id", "checkpoint_digest", "checkpoint_id"))):
        blockers.append("A passing prospectively reserved independent layout with the same frozen checkpoint is required.")
    robot = next(obj for obj in plan["scene"]["objects"] if obj["id"] == plan["robot_id"])
    rotation = _rotation(robot)
    transform = [[*row, t] for row, t in zip(rotation, robot["position_m"])] + [[0, 0, 0, 1]]
    result = {**receipt, "schema": "dozo.physical.handover.v2", "family_id": family["id"],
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
              "position_check": position, "independent_evaluation": independent, "station_protocol": receiver,
              "station_budget_sha256": digest_json(plan["settings"].get("station_budget")),
              "execution_blockers": blockers, "real_validation": "pending", "limits": limits}
    if "robot_policy" in model:
        result["robot_policy"] = model["robot_policy"]
    return {**result, "package_sha256": digest_json(result)}


def check_current_measurement(family, package):
    latest = next((e["receipt"] for e in reversed(family["events"]) if e["event"] == "position_check"), None)
    if not latest or not latest.get("passed") or latest != package.get("position_check"):
        raise ValueError("Requalify the handover using the current independent position check.")


def check_package(package, *, historical=False):
    allowed = {"dozo.physical.handover.v2"}
    if historical:
        allowed.add("dozo.physical.handover.v1")
    if not isinstance(package, dict) or package.get("schema") not in allowed:
        raise ValueError("Expected a DOZO physical handover.")
    if package.get("package_sha256") != digest_json({k:v for k,v in package.items() if k != "package_sha256"}):
        raise ValueError("Physical handover digest mismatch.")
    if (package.get("world_id") != "reference" or not package.get("reference_scene_id") or
            package["reference_scene_id"] != package.get("scene_id")):
        raise ValueError("Only a handover for the original measured reference scene permits a physical trial.")
    if package.get("execution_blockers") != [] or package["real_validation"] != "pending":
        raise ValueError("This handover still requires commissioning evidence or a passing simulation.")
    if package["schema"] == "dozo.physical.handover.v2":
        from . import station_protocol
        receiver = station_protocol.validate(package.get("station_protocol"))
        if (2 not in receiver["supported_handover_versions"] or receiver["device_id"] != package.get("device_id")
                or receiver["camera_id"] != package.get("capture_device_id")
                or receiver["camera_serial"] != (package.get("calibration") or {}).get("camera_serial")
                or receiver["calibration_id"] != (package.get("calibration") or {}).get("id")):
            raise ValueError("The receiver report does not qualify this device and calibration for handover v2.")
        position = package.get("position_check") or {}
        held = package.get("independent_evaluation") or {}
        if held.get("evaluation_protocol") == "paired-world-v1":
            q = held.get("qualification") or {}
            digests = q.get("report_digests")
            if (type(q.get("planned")) is not int or q["planned"] < 1 or q.get("scored") != q["planned"]
                    or type(q.get("successes")) is not int or not 0 < q["successes"] <= q["planned"]
                    or type(q.get("required_success_fraction")) not in (int,float)
                    or not 0 < q["required_success_fraction"] <= q["successes"] / q["planned"]
                    or not isinstance(digests,list) or len(digests) != q["planned"] or held.get("report_sha256") not in digests
                    or not all(re.fullmatch(r"[0-9a-f]{64}", str(v)) for v in [q.get("matrix_id"), *digests])):
                raise ValueError("Incomplete paired-evaluation qualification receipt.")
        if (package.get("station_budget_sha256") != digest_json(package["limits"])
                or (not historical and package["limits"] != profile()) or position.get("passed") is not True
                or position.get("capture_digest") != package.get("capture_digest")
                or not re.fullmatch(r"[0-9a-f]{64}", str(position.get("observation_digest")))
                or position["observation_digest"] == package.get("capture_digest")
                or held.get("world_id") in (None, "reference") or held.get("task_success") is not True
                or held.get("run_id") == package.get("run_id")
                or held.get("evaluation_protocol") not in ("prospective-world-v1", "paired-world-v1")
                or any(not re.fullmatch(r"[0-9a-f]{64}", str(held.get(k))) for k in ("report_sha256", "plan_digest"))
                or any(not package.get(k) or held.get(k) != package[k] for k in ("task_id", "checkpoint_id", "checkpoint_digest"))):
            raise ValueError("Physical execution requires independent measurement, sealed evaluation and current station limits.")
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


RECORDING_SOURCES = ("autonomous_policy", "human_demonstration", "operator_takeover")


def _check_observations(trial, package):
    steps, observations, terminal = trial["steps"], trial["observations"], trial["terminal_observation"]
    autonomous = trial["capture_source"] == "autonomous_policy"
    if (trial["capture_source"] not in RECORDING_SOURCES or trial["clock"] != "station_unix_s"
            or trial["action_schema"] != package.get("action_schema")
            or trial["camera_id"] != package.get("capture_device_id")
            or trial["calibration_id"] != (package.get("calibration") or {}).get("id")
            or (trial["plan_digest"] is not None and not re.fullmatch(r"[0-9a-f]{64}", str(trial["plan_digest"])))
            or type(trial["requested_steps"]) is not int or not 1 <= trial["requested_steps"] <= package["limits"]["max_steps"]
            or not isinstance(observations, list) or len(observations) > trial["requested_steps"]
            or (autonomous and not len(steps) <= len(observations) <= len(steps)+1)
            or (not autonomous and steps)
            or (trial["outcome"] == "completed" and (len(steps) if autonomous else len(observations)) != trial["requested_steps"])):
        raise ValueError("Invalid physical episode horizon, recording source, or capture binding.")
    if terminal is None:
        reason = trial["terminal_missing"]
        if not isinstance(reason, str) or not 1 <= len(reason) <= 500:
            raise ValueError("A missing terminal exposure needs its recorded reason.")
    elif trial["terminal_missing"] is not None:
        raise ValueError("Conflicting terminal exposure and missing reason.")
    previous = 0
    for index, obs in enumerate(observations + ([terminal] if terminal is not None else [])):
        name = "terminal.png" if index == len(observations) else f"rgb-{index:04d}.png"
        fields = {"file", "joints_rad", "sample_unix_s", "image_sha256"}
        if isinstance(obs, dict) and "deadman_epoch" in obs:
            fields.add("deadman_epoch")
            if type(obs["deadman_epoch"]) is not int or obs["deadman_epoch"] < 0:
                raise ValueError("Invalid physical deadman epoch.")
        if isinstance(obs, dict) and "tcp_base" in obs:
            from dozo.scenes.base_registration import rigid_transform
            rigid_transform(obs["tcp_base"])
            fields.update(("tcp_base", "tcp_unix_s", "sync_tolerance_s"))
            if (not vector([obs.get("tcp_unix_s"), obs.get("sync_tolerance_s")], 2)
                    or obs["tcp_unix_s"] <= 0 or not 0 < obs["sync_tolerance_s"] <= package["limits"]["max_observation_age_s"]):
                raise ValueError("Invalid measured TCP sample clock.")
        if (not isinstance(obs, dict) or set(obs) != fields
                or obs["file"] != name or not isinstance(obs["image_sha256"], str)
                or not re.fullmatch(r"[0-9a-f]{64}", obs["image_sha256"])
                or not vector(obs["joints_rad"], 6) or not vector([obs["sample_unix_s"]], 1)
                or obs["sample_unix_s"] <= previous):
            raise ValueError("Invalid original physical exposure.")
        previous = obs["sample_unix_s"]


def validate_trial(trial, packages):
    if not isinstance(trial, dict) or trial.get("schema") not in ("dozo.physical.trial.v1", "dozo.physical.trial.v2"):
        raise ValueError("Import the station's physical trial JSON.")
    pkg = next((p for p in packages if p["package_sha256"] == trial.get("package_sha256")), None)
    if pkg is None:
        raise ValueError("Unknown handover for this family.")
    v2 = trial["schema"] == "dozo.physical.trial.v2"
    check_package(pkg, historical=not v2)
    extra = {"plan_digest", "requested_steps", "capture_source", "clock", "action_schema", "camera_id",
             "calibration_id", "observations", "terminal_observation", "terminal_missing"} if v2 else set()
    if (set(trial) != extra | {"schema","trial_id","package_sha256","device_id","checkpoint_digest","outcome","steps","trace_sha256","reason"}
            or not re.fullmatch("[0-9a-f]{32}", str(trial["trial_id"])) or trial["device_id"] != pkg["device_id"]
            or trial["checkpoint_digest"] != pkg["checkpoint_digest"]
            or trial["outcome"] not in ("completed", "interrupted")
            or not isinstance(trial["reason"], str) or len(trial["reason"]) > 500
            or not isinstance(trial["steps"], list) or len(trial["steps"]) > pkg["limits"]["max_steps"]
            or digest_json(trial["steps"]) != trial.get("trace_sha256")):
        raise ValueError("Invalid physical trial binding or trace digest.")
    if v2:
        _check_observations(trial, pkg)
    complete = 0
    previous = 0
    for i, row in enumerate(trial["steps"]):
        step_fields = {"step", "sample_unix_s", "image_sha256", "before_joints_rad", "proposal",
                       "approved_action", "status", "inference_ms"}
        if isinstance(row, dict) and row.get("status") == "acknowledged":
            step_fields.add("after_joints_rad")
            if v2:
                step_fields.add("feedback_unix_s")
                if "acknowledged_target_rad" in row:
                    step_fields.add("acknowledged_target_rad")
                    if not vector(row["acknowledged_target_rad"], 6):
                        raise ValueError("Invalid acknowledged station joint target.")
        if v2:
            step_fields.add("dispatch_intent_unix_s")
            observation = trial["observations"][i]
            if isinstance(row, dict):
                # A crash can leave a durable intent without a known driver-call timestamp.
                clock_fields = ("inference_started_unix_s", "inference_returned_unix_s", "dispatch_started_unix_s")
                step_fields.update(key for key in clock_fields if key in row)
                timeline = [observation["sample_unix_s"]] + [row[key] for key in (
                    *clock_fields[:2], "dispatch_intent_unix_s", "dispatch_started_unix_s", "feedback_unix_s") if key in row]
                if not vector(timeline, len(timeline)) or timeline != sorted(timeline):
                    raise ValueError("Physical inference, dispatch and feedback clocks must be ordered.")
            if (not isinstance(row, dict) or observation["image_sha256"] != row.get("image_sha256")
                    or observation["sample_unix_s"] != row.get("sample_unix_s")
                    or observation["joints_rad"] != row.get("before_joints_rad")
                    or not vector([row.get("dispatch_intent_unix_s")], 1)
                    or row["dispatch_intent_unix_s"] < observation["sample_unix_s"]
                    or (row.get("status") == "acknowledged" and
                        (not vector([row.get("feedback_unix_s")], 1) or row["feedback_unix_s"] < row["dispatch_intent_unix_s"]))):
                raise ValueError("The action and physical exposure clocks or channels disagree.")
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
    if trial["outcome"] == "completed" and not complete and (not v2 or trial["capture_source"] == "autonomous_policy"):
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
