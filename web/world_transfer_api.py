"""Workspace-owned world families, native evaluation evidence and supervised handovers."""
import hashlib
from tempfile import TemporaryFile
import json
import re
from urllib.parse import parse_qs, urlsplit

from dozo.data.integrity import IntegrityError, digest_json
from dozo.data.native import open_native
from dozo.core.research_config import ConfigChanged
from dozo.scenes import runtime
from dozo.scenes.library import FileConflict
from dozo.scenes.policy_registry import pin
from dozo.scenes.tasks import GraspYellowCube
from dozo.scenes.worlds import WorldStore, selected_scene
from dozo.training import checkpoints, vla_runs
from dozo.hardware.deployment.transfer import make_package, validate_trial
from dozo.hardware.deployment.transfer_registry import calibration, hardware_pair
from research_api import read_body
from scene_api import public_scene
from workbench_http import send_file
from workspace_scope import ScopeDenied, record_created

BASE = "/api/scenes/worlds"


def fields(value, required, optional=()):
    if not isinstance(value, dict) or not set(required) <= value.keys() <= set(required) | set(optional):
        raise ValueError("Unexpected or missing world transfer fields.")


def require_inputs(scope, family):
    scope.require("scene", family["scene_id"])
    if family.get("measured_parent"):
        scope.require("scene", family["measured_parent"]["scene_id"])
    for event in family["events"]:
        for field, kind in (("scene_id", "scene"), ("run_id", "scene-run"), ("checkpoint_id", "vla")):
            value = event["receipt"].get(field)
            if value is not None:
                scope.require(kind, value)


def evaluation(root, scope, family, world, run_id):
    result, plan, _ = _native_evaluation(root, scope, family, world, run_id)
    return result, plan


def _native_evaluation(root, scope, family, world, run_id):
    scope.require("scene-run", run_id)
    folder = runtime.run_folder(root, run_id)
    job = runtime.status(folder)
    if job["id"] != run_id or job["state"] != "completed" or job["mode"] != "policy":
        raise ValueError("Choose a completed native checkpoint evaluation.")
    scope.require("vla", job["checkpoint_id"])
    with open_native(folder / "plan.json") as f:
        plan = json.load(f)
    with open_native(folder / "report.json") as f:
        raw = f.read()
    report = json.loads(raw)
    model = plan["checkpoint"]
    expected = selected_scene(family, world)
    expected_target = family["target_id"] if family["task_id"] == GraspYellowCube.id else None
    if (digest_json(plan) != job["plan_digest"] or hashlib.sha256(raw).hexdigest() != job["report_sha256"]
            or plan.get("world_binding") != {"family_id": family["id"], "world_id": world}
            or job["scene_id"] != expected or plan["scene"]["id"] != expected or report["scene_id"] != expected
            or model["id"] != job["checkpoint_id"] or model["digest"] != job["checkpoint_digest"]
            or plan["settings"]["task_id"] != family["task_id"] or model["task_id"] != family["task_id"]
            or plan["robot_id"] != family["robot_id"] or plan.get("target_id") != expected_target
            or report.get("checkpoint") != model or report["metrics"] != job["metrics"]):
        raise IntegrityError("The native result does not match this world, task or frozen checkpoint.")
    protocol = "development"
    if plan.get("sealed_evaluation"):
        matched = any(e["event"] == "evaluation_reserved" and e["receipt"]["run_id"] == run_id
                      and e["receipt"]["plan_digest"] == job["plan_digest"] and e["receipt"]["world_id"] == world
                      for e in family["events"])
        if not matched:
            raise IntegrityError("Missing prelaunch evaluation reservation.")
        protocol = "prospective-world-v1"
    initial = report.get("object_state_initial", {}).get("joints_rad", {}).get(plan["robot_id"])
    return {"world_id": world, "scene_id": expected, "run_id": run_id, "engine": job["engine"],
            "evaluation_protocol": protocol,
            "plan_digest": job["plan_digest"], "report_sha256": job["report_sha256"],
            "checkpoint_id": model["id"], "checkpoint_digest": model["digest"], "task_id": family["task_id"],
            "task_success": report["metrics"]["task_success"], "metrics": report["metrics"]}, plan, initial


def workcell_rights(scope):
    if not (scope.admin or (scope.workspace == "workcell" and scope.editor)):
        raise PermissionError("Workcell editor access is required for a physical handover.")


def handovers(family):
    return [e["receipt"] for e in family["events"] if e["event"] == "handover"]


def serve_worlds(handler, path, scenes, writing):
    scope = getattr(handler, "resource_scope", None)
    if not scope:
        return handler.json_reply(403, {"error": "Select an authenticated research workspace."})
    root = handler.server.launch_root
    store = WorldStore(root, scope.workspace)
    parts = path[len(BASE):].strip("/").split("/") if path != BASE else []
    try:
        if parts[:1] == ["studies"] and not writing:
            from world_study_api import serve_studies
            return serve_studies(handler, path, scope)
        if writing:
            if handler.command != "POST" or not scope.editor or not handler.operator_request("scene"):
                raise PermissionError("World changes require same-origin workspace editor access.")
            scenes.check_revision(handler.headers.get("X-Dozo-Config"))
            size = scenes.limits["request_bytes"]
            if not parts or parts[-1] in {"physical-assessment", "physical-trial"}:
                # Captures and review images contain base64; long physical traces can exceed
                # the scene-edit limit even without any embedded images.
                size += 4 * ((store.profile["limits"]["max_capture_bytes"] + 2) // 3)
            body = read_body(handler, size)
        if parts[:1] == ["studies"] and writing:
            from world_study_api import serve_studies
            return serve_studies(handler, path, scope, body)
        if parts == ["pendulum-fit"] and writing:
            from dozo.scenes.pendulum_calibration import fit_pendulum
            return handler.json_reply(200, store.save_fit(body, fit_pendulum(body, store.profile["pendulum_fit"])))
        if parts == ["physics-fits"] and not writing:
            return handler.json_reply(200, {"calibrations": store.list_fits()})
        if len(parts) == 2 and parts[0] == "physics-fits" and not writing:
            return handler.json_reply(200, store.get_fit(parts[1]))
        if parts == ["physics-fit"] and writing:
            from dozo.scenes.physics_calibration import fit_contact
            return handler.json_reply(200, store.save_fit(body, fit_contact(body, store.profile, root)))
        if not parts:
            if not writing:
                rows = [row for row in store.list() if scope.visible("scene", row["scene_id"])]
                return handler.json_reply(200, {"experiments": rows, "profile": store.profile})
            scene_id = body.pop("scene_id", None)
            scope.require("scene", scene_id)
            if scenes.library.for_revision(scene_id)["trashed"]:
                raise ValueError("Restore the reference scene first.")
            return handler.json_reply(201, store.create(scenes.get(scene_id), body))
        key = parts[0]
        family = store.get(key)
        require_inputs(scope, family)
        action = "/".join(parts[1:])
        if not writing:
            if not action:
                return handler.json_reply(200, family)
            if action in ("capture/rgb.png", "capture/depth.png"):
                raw, _ = store.capture_file(key, action[8:-4])
                with TemporaryFile() as stream:
                    stream.write(raw)
                    stream.seek(0)
                    return send_file(handler, scenes.base / "capture.png", "image/png", verified_stream=stream)
            evidence = re.fullmatch(r"trials/([0-9a-f]{32})/evidence\.png", action)
            if evidence:
                with TemporaryFile() as stream:
                    stream.write(store.assessment_image(key, evidence[1]))
                    stream.seek(0)
                    return send_file(handler, scenes.base / "evidence.png", "image/png", verified_stream=stream)
            if action == "handover":
                query = parse_qs(urlsplit(handler.path).query, max_num_fields=2)
                if set(query) - {"run_id", "device_id"} or any(len(v) != 1 for v in query.values()):
                    raise ValueError("Invalid handover selection.")
                items = [p for p in handovers(family) if all(p[k] == v[0] for k, v in query.items())]
                if not items:
                    raise FileNotFoundError("No matching handover.")
                return handler.json_reply(200, items[-1])
        elif action == "measured-reference":
            from dozo.scenes.world_reference import measured_reference
            from site_config import site
            fields(body, {"annotation", "expected_revision"})
            capture = family["capture"]
            if (capture["origin"] != "measured" or "target_pixel" not in capture
                    or not capture.get("calibration_id") or not capture.get("robot_device_id")):
                raise ValueError("Choose a measured capture with an annotated depth pixel and accepted calibration.")
            arm, camera = hardware_pair(handler.server.accounts, capture["robot_device_id"], capture["device_id"])
            accepted = calibration(root, capture["calibration_id"], arm, capture)
            if camera["model_id"] != "realsense-d455" or accepted["camera_serial"] != site()["camera"]["serial"]:
                raise ValueError("The accepted calibration differs from the registered workcell camera.")
            child, scene = measured_reference(store, family, body["annotation"], body["expected_revision"], accepted,
                on_create=lambda identity: record_created(handler, "scene", identity),
                authorize_scene=lambda identity: scope.require("scene", identity))
            return handler.json_reply(200, {"ok": True, "family": child, "scene": public_scene(scene, scenes.limits)})
        elif action == "materialize":
            fields(body, {"world_id","revision"})
            if body["revision"] != family["revision"] and not any(
                    e["event"] == "materialized" and e["receipt"]["world_id"] == body["world_id"] for e in family["events"]):
                raise FileConflict("World family changed. Reload before saving this variant.")
            variant = body["world_id"]
            if variant == "reference":
                scene = scenes.get(family["scene_id"])
            else:
                content = store.candidate_scene(key, variant)
                content["copy_from"] = content.pop("base_scene")
                scene, _ = scenes.library.save(content, workspace=None if scope.legacy else scope.workspace,
                                               on_create=lambda identity: record_created(handler, "scene", identity))
                scope.require("scene", scene["id"])
                store.bind(key, "materialized", {"world_id": variant, "scene_id": scene["id"]}, body.get("revision"))
            return handler.json_reply(200, public_scene(scene, scenes.limits))
        elif action in ("evaluation", "handover"):
            required = {"revision", "world_id", "run_id"}
            if action == "handover":
                workcell_rights(scope)
                required.add("device_id")
            fields(body, required, {"calibration_id"} if action == "handover" else ())
            receipt, plan, initial = _native_evaluation(root, scope, family, body["world_id"], body["run_id"])
            if action == "handover":
                if not any(e["event"] == "evaluation" and e["receipt"] == receipt for e in family["events"]):
                    raise ValueError("Record this checkpoint evaluation first.")
                arm, camera = hardware_pair(handler.server.accounts, body["device_id"], family["capture"]["device_id"])
                folder = vla_runs.run_path(root, receipt["checkpoint_id"])
                with checkpoints.vla_guard(folder):
                    frozen = pin(root, receipt["checkpoint_id"], receipt["checkpoint_digest"])
                cal = calibration(root, body.get("calibration_id"), arm, family["capture"])
                receipt = make_package(family, receipt, plan, frozen, arm, camera, cal, initial_joints=initial)
            return handler.json_reply(200, store.bind(key, action, receipt, body["revision"]))
        elif action == "physical-assessment":
            workcell_rights(scope)
            fields(body, {"revision", "trial_id", "verdict", "note", "evidence_png"})
            return handler.json_reply(200, store.assess_trial(key, body["trial_id"], body["verdict"], body["note"],
                                                              body["evidence_png"], scope.user, body["revision"]))
        elif action == "physical-trial":
            workcell_rights(scope)
            fields(body, {"revision", "trial"})
            receipt = validate_trial(body["trial"], handovers(family))
            return handler.json_reply(200, store.bind(key, "physical_trial", receipt, body["revision"]))
        return handler.json_reply(404, {"error": "Unknown world transfer operation."})
    except ScopeDenied:
        return handler.json_reply(404, {"error": "Resource unavailable in this workspace."})
    except PermissionError as exc:
        return handler.json_reply(403, {"error": str(exc)})
    except (FileNotFoundError, KeyError):
        return handler.json_reply(404, {"error": "Unknown world transfer record or referenced resource."})
    except (IntegrityError, FileConflict, ConfigChanged) as exc:
        return handler.json_reply(409, {"error": str(exc)})
