"""Scientific I/O contracts between registered vector adapters and an authored MuJoCo scene."""
import math
import re

from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.integrations import adapters, catalog

JOINTS = ["link1", "link2", "link3", "link4", "link5", "gripper_link"]


def tensor(features, unit, frame):
    return dict(dtype="float32", shape=[len(features)], features=features,
                units=[unit] * len(features), frame=frame)


JOINT_SPEC = tensor(JOINTS, "rad", "robot_joint")
POSITION_SPEC = tensor(["x", "y", "z"], "m", "world")
OBSERVATIONS = [{"joints": JOINT_SPEC}, {"tcp": POSITION_SPEC}, {"object": POSITION_SPEC}]
OUTPUTS = {"controller": {"targets": JOINT_SPEC}, "scorer": {"score": tensor(["score"], "1", "task")}}


def role(entry):
    if entry["inputs"] in OBSERVATIONS:
        return next((key for key, spec in OUTPUTS.items() if entry["outputs"] == spec), None)
    return None


def choices(root, workspace):
    if not catalog.has_entries(root, workspace):
        return []
    available = {r["id"]: r["release"] for r in adapters.runtime_catalog() if r["available"]}
    with catalog.store(root) as db:
        rows = catalog.entries(db, workspace)
    return [dict(id=row["id"], version=row["version"], digest=row["digest"], name=row["name"],
                 role=binding, observation=next(iter(row["inputs"])))
            for row in rows if not row["archived"] and available.get(row["adapter"]) == row["runtime_release"]
            and (binding := role(row))]


def pin(root, workspace, selection, scene):
    if not isinstance(selection, dict) or not {"controller", "scorer", "steps", "pass_at"} <= selection.keys() <= {
            "controller", "scorer", "steps", "pass_at", "object_id"}:
        raise ValueError("Select a controller, scorer, horizon and passing score.")
    steps, threshold = selection["steps"], selection["pass_at"]
    if type(steps) is not int or not 1 <= steps <= 256:
        raise ValueError("Adapter runs require 1 to 256 control intervals.")
    if type(threshold) not in (float, int) or not -adapters.FLOAT_MAX <= threshold <= adapters.FLOAT_MAX:
        raise ValueError("Choose a finite float32 passing score.")
    result = dict(contract="mujoco-vector-v1", steps=steps, pass_at=threshold)
    needs_object = False
    with catalog.store(root) as db:
        for key in OUTPUTS:
            ref = selection[key]
            adapters.keys(ref, ("id", "version", "digest"), key)
            if (not adapters.identifier(ref["id"]) or not isinstance(ref["version"], str)
                    or not re.fullmatch(adapters.VERSION, ref["version"]) or not isinstance(ref["digest"], str)
                    or not re.fullmatch("[a-f0-9]{64}", ref["digest"])):
                raise ValueError("Invalid adapter version reference.")
            try:
                entry, manifest = catalog.get(db, workspace, ref["id"], ref["version"])
            except KeyError:
                raise FileNotFoundError("Unknown adapter in this workspace.") from None
            except RuntimeError as exc:
                raise IntegrityError(str(exc)) from exc
            if entry["archived"] or entry["digest"] != ref["digest"]:
                raise ConfigChanged("The selected adapter is archived or its digest differs.")
            if role(entry) != key:
                raise ValueError(f"The selected adapter has no compatible {key} contract.")
            try:
                adapters.validated(manifest, entry["runtime_release"])
            except adapters.RuntimeUnavailable as exc:
                raise ConfigChanged(str(exc)) from exc
            result[key] = dict(**ref, manifest=manifest, runtime_release=entry["runtime_release"])
            needs_object |= "object" in entry["inputs"]
    if needs_object:
        obj = selection.get("object_id")
        boxes = [o["id"] for o in scene["objects"] if scene["assets"][o["asset_id"]]["kind"] == "box"]
        if obj not in boxes:
            raise ValueError("Select a placed dynamic box for the object-position observation.")
        result["object_id"] = obj
    elif "object_id" in selection:
        raise ValueError("The selected adapters do not consume an object position.")
    return result


def observation(pin, backend, state, robot_id, object_id):
    name = next(iter(pin["manifest"]["inputs"]))
    if name == "joints":
        return state["joints_rad"][robot_id]
    if name == "object":
        return state["body_centers_m"][object_id]
    return backend.tcp()[:3, 3].tolist()


def verdict(score, threshold):
    if type(score) not in (float, int) or not math.isfinite(score):
        raise ValueError("The adapter returned a nonfinite score.")
    return dict(score=score, pass_at=threshold, passed=score >= threshold)
