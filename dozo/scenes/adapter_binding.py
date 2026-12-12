"""Scientific I/O contracts between registered vector adapters and an authored MuJoCo scene."""
import json
import math
import re

from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError, digest_json
from dozo.integrations import adapters, catalog, wheels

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
    if not catalog.catalog_path(root).is_file():
        return []
    with catalog.store(root) as db:
        rows = catalog.entries(db, workspace)
        installed = {wheels.PREFIX + i["digest"]: i["runtimes"] for i in wheels.inventory(db,workspace)}
    if not rows:
        return []
    available = {r["id"]: r["release"] for r in adapters.runtime_catalog() if r["available"]}
    return [dict(id=row["id"], version=row["version"], digest=row["digest"], name=row["name"],
                 role=binding, observation=next(iter(row["inputs"])))
            for row in rows if not row["archived"] and (available.get(row["adapter"]) == row["runtime_release"]
                or row["adapter"] in installed.get(row["runtime_release"], ()))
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
                release = entry["runtime_release"]
                if release.startswith(wheels.PREFIX):
                    info = wheels.get(db,workspace,release.removeprefix(wheels.PREFIX))
                    if manifest["adapter"] not in info["runtimes"]:
                        raise ConfigChanged("The installed wheel has no matching entry point.")
                    adapters.manifest_contract(manifest)
                else:
                    adapters.validated(manifest,release)
            except adapters.RuntimeUnavailable as exc:
                raise ConfigChanged(str(exc)) from exc
            result[key] = dict(**ref, manifest=manifest, runtime_release=entry["runtime_release"])
            if release.startswith(wheels.PREFIX):
                result[key]["wheel_workspace"] = workspace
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


def reserve_wheels(root, workspace, pair, stack):
    releases = {pair[role]["runtime_release"] for role in OUTPUTS}
    digests = [release.removeprefix(wheels.PREFIX) for release in releases if release.startswith(wheels.PREFIX)]
    if not digests:
        return ()
    # Serialize admission with removal, then retain the leases through lazy controller and scorer loads.
    with catalog.store(root, True) as db:
        try:
            return tuple(stack.enter_context(wheels.lease(db, workspace, key)) for key in sorted(digests))
        except KeyError:
            raise ConfigChanged("A selected workspace wheel was removed during scene admission.") from None


def prepare_pin(pin, resources=None, root=None):
    manifest = pin["manifest"]
    if digest_json(manifest) != pin["digest"]:
        raise IntegrityError("Pinned adapter manifest failed its digest check.")
    release = pin["runtime_release"]
    if release.startswith(wheels.PREFIX):
        from dozo.integrations.wheel_worker import Prediction
        predictor = Prediction(root,pin["wheel_workspace"],release,manifest)
        resources.callback(predictor.close)
        return predictor
    return adapters.prepare(manifest, release)


def observation(pin, state, robot_id, object_id):
    name = next(iter(pin["manifest"]["inputs"]))
    if name == "joints":
        return state["joints_rad"][robot_id]
    if name == "object":
        return state["body_centers_m"][object_id]
    return state["tcp_world_m"]


def verdict(score, threshold):
    if type(score) not in (float, int) or not math.isfinite(score):
        raise ValueError("The adapter returned a nonfinite score.")
    return dict(score=score, pass_at=threshold, passed=score >= threshold)

def verify(folder, plan, report):
    pair = plan["adapter_pair"]
    state = report["object_state_initial"]
    limits = report["joint_bounds_rad"]
    if len(limits) != 6 or not all(math.isfinite(lo) and math.isfinite(hi) and lo <= hi for lo, hi in limits):
        raise IntegrityError("Invalid native joint limits.")
    with (folder / "trace.jsonl").open() as trace:
        for step in range(pair["steps"]):
            row = json.loads(trace.readline())
            expected = observation(pair["controller"], state, plan["robot_id"], pair.get("object_id"))
            requested = row["requested_joints_rad"]
            if (row["frame"] != step or row["observation"] != expected or len(requested) != 6
                    or not all(math.isfinite(x) for x in requested)
                    or row["target_joints_rad"] != [max(lo, min(hi, x)) for x, (lo, hi) in zip(requested, limits)]):
                raise IntegrityError("Controller trace differs from measured state or native limits.")
            state = row["state"]
        if trace.readline():
            raise IntegrityError("Unexpected additional adapter intervals.")
    if (state != report["object_state_final"] or report["frames"] != pair["steps"]
            or report["terminal_observation"] != observation(pair["scorer"], state, plan["robot_id"], pair.get("object_id"))
            or report["result"] != verdict(report["result"]["score"], pair["pass_at"])):
        raise IntegrityError("Scorer evidence differs from the terminal state or threshold.")
