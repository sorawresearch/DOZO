"""Workspace-owned world families, native evaluation evidence and supervised handovers.

The HTTP layer of the World transfer page. ``scene_api.serve_scenes`` hands every path under
``/api/scenes/worlds`` here after its own error handling is in place (ValueError and TypeError become
400 there). A world family is a ``WorldStore`` record in the selected workspace: a reference scene, its
capture, candidate world variants and an append-only list of events (evaluations, matrices, position
checks, handovers, physical trials). Reads:

  GET  /api/scenes/worlds                                families whose reference scene the caller can see
  GET  /api/scenes/worlds/<family>[/trials|/matrix/<id>|/handover?run_id&device_id&package_sha256]
  GET  /api/scenes/worlds/<family>/capture/rgb.png|depth.png, /trials/<trial>/evidence.png
  GET  /api/scenes/worlds/<family>/trials/<trial>/plan|delivery|development|views|frames/<sha256>.png
  GET  /api/scenes/worlds/physics-fits[/<id>], /development-episodes, /studies/...

Writes are POSTs from a workspace editor with ``X-Workcell-Action: scene`` and the scene settings
revision in ``X-Dozo-Config``; family writes also carry the family ``revision`` the operator loaded.
Physical steps (station protocol, handover, trial plans, trial frames and outcomes, physical
assessments and trials) additionally need a platform administrator or an editor of the ``workcell``
workspace. Every scene, scene run and VLA checkpoint a family names must be granted to the caller's
workspace (``require_inputs``), so a family never exposes another workspace's evidence. Replies: 403
rights, 404 unknown or out-of-scope records, 409 integrity failures and stale revisions.
"""
from contextlib import ExitStack
import hashlib
from tempfile import TemporaryFile
import json
import re
from urllib.parse import parse_qs, urlsplit

from dozo.data.integrity import IntegrityError, digest_json
from dozo.data.native import open_native
from dozo.core.research_config import ConfigChanged
from dozo.scenes import runtime, world_trials
from dozo.scenes.library import FileConflict
from dozo.scenes.method_target import METHODS
from dozo.scenes.policy_registry import pin
from dozo.scenes.sealed_evaluation import trial_receipt
from dozo.scenes.tasks import GraspYellowCube
from dozo.scenes.worlds import WorldStore, selected_scene
from dozo.training import checkpoints, vla_runs
from dozo.hardware.deployment.transfer import make_package, validate_trial
from dozo.hardware.deployment.transfer_registry import calibration, hardware_pair
from research_api import read_body
from scene_api import public_scene, save_scene
from workbench_http import send_file
from workspace_scope import ScopeDenied, native_publication, ownership_write

BASE = "/api/scenes/worlds"


def fields(value, required, optional=()):
    """Require ``value`` to be an object with every ``required`` key and nothing beyond ``optional``."""
    if not isinstance(value, dict) or not set(required) <= value.keys() <= set(required) | set(optional):
        raise ValueError("Unexpected or missing world transfer fields.")


def require_inputs(scope, family):
    """Raise ScopeDenied unless every scene, scene run and checkpoint the family's events name is granted
    to the caller's workspace. Built-in method selectors (``method:<id>``) have no artifact to check."""
    scope.require("scene", family["scene_id"])
    if family.get("measured_parent"):
        scope.require("scene", family["measured_parent"]["scene_id"])
    for event in family["events"]:
        if event["event"] == "position_check":
            scope.require("scene", event["receipt"]["observation_scene_id"])
        if event["event"] == "matrix":
            for cell in event["receipt"]["cells"]:
                scope.require("scene", cell["scene_id"])
                scope.require("vla", cell["checkpoint_id"])
        for field, kind in (("scene_id", "scene"), ("revised_scene_id", "scene"), ("run_id", "scene-run"), ("checkpoint_id", "vla")):
            value = event["receipt"].get(field)
            if (kind == "vla" and event["event"] in ("development_started", "evaluation_reserved", "evaluation")
                    and value in {"method:" + name for name in METHODS}):
                # Built-in selectors have no VLA artifact. Their scene and run still require access.
                continue
            if value is not None:
                scope.require(kind, value)


def evaluation(root, scope, family, world, run_id):
    """Return ``(receipt, plan)`` for a verified native evaluation; see ``_native_evaluation``."""
    result, plan, _ = _native_evaluation(root, scope, family, world, run_id)
    return result, plan


def _native_evaluation(root, scope, family, world, run_id):
    """Verify completed scene run ``run_id`` as evidence for ``world`` of ``family``.

    The run must be a completed policy or method run whose pinned plan and report digests match its
    job, bound to this family and world, scene, task, robot and target, with the frozen checkpoint (or
    method) the run recorded. A sealed evaluation needs its prelaunch reservation in the family's
    events, and a method run its prelaunch trial record. Returns ``(receipt, plan, initial_joints)``,
    where ``initial_joints`` are the robot's initial joint angles in radians from the report, or None.
    Raises ScopeDenied, ValueError for the wrong kind of run, and IntegrityError for any mismatch.
    """
    scope.require("scene-run", run_id)
    folder = runtime.run_folder(root, run_id)
    job = runtime.status(folder)
    if job["id"] != run_id or job["state"] != "completed" or job["mode"] not in ("policy", "method"):
        raise ValueError("Choose a completed native policy or method evaluation.")
    method = job["mode"] == "method"
    if not method:
        scope.require("vla", job["checkpoint_id"])
    with open_native(folder / "plan.json") as f:
        plan = json.load(f)
    with open_native(folder / "report.json") as f:
        raw = f.read()
    report = json.loads(raw)
    expected = selected_scene(family, world)
    expected_target = family["target_id"] if family["task_id"] == GraspYellowCube.id else None
    if (digest_json(plan) != job["plan_digest"] or hashlib.sha256(raw).hexdigest() != job["report_sha256"]
            or plan.get("world_binding") != {"family_id": family["id"], "world_id": world}
            or job["scene_id"] != expected or plan["scene"]["id"] != expected or report["scene_id"] != expected
            or plan["settings"]["task_id"] != family["task_id"]
            or plan["robot_id"] != family["robot_id"] or plan.get("target_id") != expected_target
            or report["metrics"] != job["metrics"]):
        raise IntegrityError("The native result does not match this world or task.")
    if method:
        model = plan["method"]
        if (plan.get("mode") != "method" or report.get("mode") != "method" or model["id"] not in METHODS
                or family["task_id"] != GraspYellowCube.id or report.get("task_id") != family["task_id"]
                or report.get("target_id") != expected_target or job["task_id"] != family["task_id"]
                or plan["engine"] != job["engine"] or report.get("engine") != job["engine"]
                or model["id"] != job["method_id"] or model["digest"] != job["method_digest"]
                or report.get("method") != {key: model[key] for key in ("id", "digest")}):
            raise IntegrityError("The native result does not match the frozen method.")
        trial = trial_receipt(plan, job)
        event = "evaluation_reserved" if plan.get("sealed_evaluation") else "development_started"
        if not any(e["event"] == event and trial.items() <= e["receipt"].items() for e in family["events"]):
            raise IntegrityError("Missing prelaunch method trial record.")
    else:
        model = plan["checkpoint"]
        if (model["id"] != job["checkpoint_id"] or model["digest"] != job["checkpoint_digest"]
                or model["task_id"] != family["task_id"] or report.get("checkpoint") != model):
            raise IntegrityError("The native result does not match the frozen checkpoint.")
        trial = trial_receipt(plan, {**job, "task_id": family["task_id"]})
    protocol = "development"
    if plan.get("sealed_evaluation"):
        matched = any(e["event"] == "evaluation_reserved" and e["receipt"]["run_id"] == run_id
                      and e["receipt"]["plan_digest"] == job["plan_digest"] and e["receipt"]["world_id"] == world
                      for e in family["events"])
        if not matched:
            raise IntegrityError("Missing prelaunch evaluation reservation.")
        protocol = plan["sealed_evaluation"].get("protocol", "prospective-world-v1")
    initial = report.get("object_state_initial", {}).get("joints_rad", {}).get(plan["robot_id"])
    return {**trial, "evaluation_protocol": protocol, "report_sha256": job["report_sha256"],
            "task_success": report["metrics"]["task_success"], "metrics": report["metrics"]}, plan, initial


def workcell_rights(scope):
    """Raise PermissionError unless the caller may act on the physical station: a platform administrator
    or an editor of the ``workcell`` workspace."""
    if not (scope.admin or (scope.workspace == "workcell" and scope.editor)):
        raise PermissionError("Workcell editor access is required for a physical handover.")


def handovers(family):
    """The receipts of the family's handover events, oldest first."""
    return [e["receipt"] for e in family["events"] if e["event"] == "handover"]


def serve_worlds(handler, path, scenes, writing):
    """Serve one ``/api/scenes/worlds`` request (routes and rules in the module docstring).

    ``scenes`` is the ``SceneStore`` (settings revision, request limits, library) and ``writing`` is
    set for POST. ScopeDenied, PermissionError, unknown records and conflicts are answered here;
    other errors propagate to ``serve_scenes``.
    """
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
            if not parts or parts[-1] in {"physical-assessment", "physical-trial", "frame"}:
                # Captures and review images contain base64; long physical traces can exceed
                # the scene-edit limit even without any embedded images.
                size += 4 * ((store.profile["limits"]["max_capture_bytes"] + 2) // 3)
            body = read_body(handler, size)
        if parts[:1] == ["studies"] and writing:
            from world_study_api import serve_studies
            return serve_studies(handler, path, scope, body)
        if writing and parts in (["pendulum-fit"], ["physics-fit"]):
            if parts == ["pendulum-fit"]:
                from dozo.scenes.pendulum_calibration import fit_pendulum
                fit = fit_pendulum(body, store.profile["pendulum_fit"])
            else:
                from dozo.scenes.physics_calibration import fit_contact
                fit = fit_contact(body, store.profile, root)
            with ownership_write(handler):
                saved = store.save_fit(body, fit)
            return handler.json_reply(200, saved)
        if parts == ["physics-fits"] and not writing:
            return handler.json_reply(200, {"calibrations": store.list_fits()})
        if len(parts) == 2 and parts[0] == "physics-fits" and not writing:
            return handler.json_reply(200, store.get_fit(parts[1]))
        if parts == ["development-episodes"] and not writing:
            rows = []
            for family_id in world_trials.development_catalog(store):
                record = store.get(family_id)
                try:
                    require_inputs(scope, record)
                except ScopeDenied:
                    continue
                rows.extend({**e["receipt"], "family_id": family_id, "family_name": record["name"]}
                            for e in record["events"] if e["event"] == "development_episode")
            return handler.json_reply(200, {"episodes": rows})
        if not parts:
            if not writing:
                # The list shows only families whose reference scene this workspace can see.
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
            if action.startswith("matrix/"):
                from dozo.scenes.evaluation_matrix import report
                def state(identity):
                    try:
                        return runtime.status(runtime.run_folder(root, identity))["state"]
                    except (OSError, KeyError, ValueError):
                        return "unavailable"
                return handler.json_reply(200, report(family, action.split("/")[1], state))
            if not action:
                return handler.json_reply(200, family)
            if action == "trials":
                return handler.json_reply(200, {"trials": world_trials.ledger(family)})
            endpoint = re.fullmatch(r"trials/([0-9a-f]{32})/(plan|delivery|development|views|frames/([0-9a-f]{64})\.png)", action)
            if endpoint:
                identity = endpoint[1]
                if endpoint[2] == "plan":
                    planned = world_trials.receipt(family, "trial_planned", identity)
                    if not planned:
                        raise FileNotFoundError("Unknown planned trial.")
                    return handler.json_reply(200, planned)
                if endpoint[2] == "delivery":
                    return handler.json_reply(200, world_trials.delivery_status(store, family, identity))
                if endpoint[2] == "views":
                    return handler.json_reply(200, world_trials.learning_views(family, identity))
                if endpoint[2] == "development":
                    return handler.json_reply(200, world_trials.development_export(family, identity))
                with TemporaryFile() as stream:
                    stream.write(world_trials.frame(store, family, identity, endpoint[3]))
                    stream.seek(0)
                    return send_file(handler, scenes.base / "frame.png", "image/png", verified_stream=stream)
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
                query = parse_qs(urlsplit(handler.path).query, max_num_fields=3)
                if set(query) - {"run_id", "device_id", "package_sha256"} or any(len(v) != 1 for v in query.values()):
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
            with ExitStack() as publication:
                reserve = publication.enter_context(native_publication(handler, "scene"))

                def authorize_scene(identity):
                    # The scene is durable here. Check access before the dependent family is saved.
                    publication.close()
                    scope.require("scene", identity)

                child, scene = measured_reference(store, family, body["annotation"], body["expected_revision"], accepted,
                    on_create=reserve, authorize_scene=authorize_scene)
            return handler.json_reply(200, {"ok": True, "family": child, "scene": public_scene(scene, scenes.limits)})
        elif action == "materialize":
            fields(body, {"world_id","revision"})
            # A stale revision is accepted only when it repeats a variant already materialized.
            if body["revision"] != family["revision"] and not any(
                    e["event"] == "materialized" and e["receipt"]["world_id"] == body["world_id"] for e in family["events"]):
                raise FileConflict("World family changed. Reload before saving this variant.")
            variant = body["world_id"]
            if variant == "reference":
                scene = scenes.get(family["scene_id"])
            else:
                content = store.candidate_scene(key, variant)
                content["copy_from"] = content.pop("base_scene")
                scene, _ = save_scene(handler, scenes, content)
                store.bind(key, "materialized", {"world_id": variant, "scene_id": scene["id"]}, body.get("revision"))
            return handler.json_reply(200, public_scene(scene, scenes.limits))
        elif action == "matrix":
            from dozo.scenes.evaluation_matrix import commit, reject_archived_attempts
            from dozo.scenes.sealed_evaluation import validate
            fields(body, {"revision", "worlds", "checkpoints", "engines", "reset_seeds", "station_budget"}, {"required_success_fraction"})
            matrix = commit(family, body["worlds"], body["checkpoints"], body["engines"], body["reset_seeds"], body["station_budget"],
                            body.get("required_success_fraction", 1.0))
            identities = sorted({m["checkpoint_id"] for m in body["checkpoints"]})
            for identity in identities:
                scope.require("vla", identity)
            known = any(e["event"] == "matrix" and e["receipt"] == matrix for e in family["events"])
            if not known:
                reject_archived_attempts(root, family, matrix)
            with ExitStack() as guards:
                # Acquire each checkpoint once in a stable order through the world event commit.
                for identity in identities:
                    guards.enter_context(checkpoints.vla_guard(vla_runs.run_path(root, identity)))
                for m in body["checkpoints"]:
                    model = pin(root, m["checkpoint_id"], m["checkpoint_digest"])
                    if model["task_id"] != family["task_id"]:
                        raise ValueError("Checkpoint and matrix task differ.")
                    if known:
                        continue  # An identical frozen plan is resolved by the store.
                    for world in body["worlds"]:
                        draft = {"mode":"policy","world_binding":{"family_id":key,"world_id":world},"checkpoint":model,
                                 "scene":scenes.get(selected_scene(family,world))}
                        validate(root, family, draft)
                saved = store.bind(key, "matrix", matrix, body["revision"])
            return handler.json_reply(200, saved)
        elif action == "station-protocol":
            workcell_rights(scope)
            fields(body, {"revision", "protocol"})
            from dozo.hardware.deployment import station_protocol
            protocol = station_protocol.validate(body["protocol"])
            hardware_pair(handler.server.accounts, protocol["device_id"], protocol["camera_id"])
            if any(e["event"] == "station_protocol" and e["receipt"]["protocol"] == protocol for e in family["events"]):
                return handler.json_reply(200, family)
            item = {"world_id":"reference", "scene_id":family["scene_id"], "protocol":protocol,
                    "report_sha256":digest_json(protocol), "operator":scope.user}
            return handler.json_reply(200, store.bind(key, "station_protocol", item, body["revision"]))
        elif action == "position-check":
            fields(body, {"revision", "observation_family_id", "annotation"})
            if body["annotation"] != "cube_top_face_center":
                raise ValueError("Confirm the held-out pixel marks the center of the top face.")
            observed = store.get(body["observation_family_id"])
            require_inputs(scope, observed)
            from dozo.scenes.world_reference import check_position
            receipt = check_position(store, family, observed)
            return handler.json_reply(200, store.bind(key, "position_check", receipt, body["revision"]))
        elif action in ("evaluation", "handover"):
            required = {"revision", "world_id", "run_id"}
            if action == "handover":
                workcell_rights(scope)
                required.add("device_id")
            fields(body, required, {"calibration_id"} if action == "handover" else ())
            receipt, plan, initial = _native_evaluation(root, scope, family, body["world_id"], body["run_id"])
            if action == "handover":
                if plan.get("mode") == "method":
                    raise ValueError("A visual target method is simulation-only. Select a checkpoint for handover.")
                if not any(e["event"] == "evaluation" and e["receipt"] == receipt for e in family["events"]):
                    raise ValueError("Record this checkpoint evaluation first.")
                arm, camera = hardware_pair(handler.server.accounts, body["device_id"], family["capture"]["device_id"])
                folder = vla_runs.run_path(root, receipt["checkpoint_id"])
                with checkpoints.vla_guard(folder):
                    frozen = pin(root, receipt["checkpoint_id"], receipt["checkpoint_digest"])
                cal = calibration(root, body.get("calibration_id"), arm, family["capture"])
                from dozo.scenes.evaluation_matrix import promotion
                from dozo.scenes.sealed_evaluation import geometry
                def verify_native(held):
                    native, held_plan = evaluation(root, scope, family, held["world_id"], held["run_id"])
                    if native != held or geometry(held_plan["scene"]) == geometry(plan["scene"]):
                        raise IntegrityError("The independent evaluation differs from its registered evidence or duplicates the reference.")
                held = promotion(family, receipt, verify_native)
                receipt = make_package(family, receipt, plan, frozen, arm, camera, cal, initial_joints=initial, independent=held)
            return handler.json_reply(200, store.bind(key, action, receipt, body["revision"]))
        elif action == "trial-plan":
            workcell_rights(scope)
            fields(body, {"package_sha256", "trial_id", "batch", "purpose", "criterion", "steps", "revision"}, {"recording_source"})
            return handler.json_reply(200, world_trials.plan(store, family, body, scope.user))
        elif operation := re.fullmatch(r"trials/([0-9a-f]{32})/(frame|finalize|release|revision)", action):
            workcell_rights(scope)
            identity, name = operation.groups()
            if name == "frame":
                fields(body, {"sha256", "png"})
                if not isinstance(body["png"], str):
                    raise ValueError("Choose the recorded RGB PNG.")
                return handler.json_reply(200, world_trials.frame(store, family, identity, body["sha256"], body["png"]))
            if name == "revision":
                fields(body, {"revision", "revised_family_id", "hypothesis"})
                revised = store.get(body["revised_family_id"])
                require_inputs(scope, revised)
                return handler.json_reply(200, world_trials.link_position_revision(store, family, identity, revised,
                    body["hypothesis"], scope.user, body["revision"]))
            if name == "release":
                fields(body, {"revision", "reason"})
                return handler.json_reply(200, world_trials.release_development(store, family, identity, body, scope.user))
            fields(body, {"revision"})
            return handler.json_reply(200, world_trials.finalize(store, family, identity, body["revision"]))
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
