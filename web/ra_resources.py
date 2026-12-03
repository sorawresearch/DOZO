"""Research assistant access to the same workspace files and datasets exposed by the gateway."""
import hashlib
import json
import re

from dozo.assistant import store
from dozo.assistant.config import validate_text
from workspace_scope import managed_rows


def _file_id(identity):
    if not isinstance(identity, str) or not re.fullmatch(r"file-[0-9a-f]{32}", identity):
        raise ValueError("Choose a workspace file ID.")
    return identity


def workspace_operation(scope, operation, **args):
    if operation == "world_skill_recall":
        from dozo.scenes.world_studies import studies
        from dozo.scenes.world_skills import recall
        tags = {}
        for name in ("scene", "robot"):
            if name in args:
                tags[name] = validate_text(args[name], 160, name)
        for name in ("phases", "objects"):
            values = args.get(name, [])
            if not isinstance(values, list) or len(values) > 32:
                raise ValueError(f"Choose up to 32 {name}.")
            tags[name] = [validate_text(value, 160, name) for value in values]
        cards = {}
        for row in studies(scope.catalog.root, scope.workspace):
            if row.get("source_run") and not scope.visible("scene-run", row["source_run"]):
                continue
            if row.get("scene_id") and not scope.visible("scene", row["scene_id"]):
                continue
            if row.get("transfer_scene_id") and not scope.visible("scene", row["transfer_scene_id"]):
                continue
            card = studies(scope.catalog.root, scope.workspace, row["id"]).get("card")
            if card and card["status"] == "verified":
                cards[card["id"]] = card
        matches = recall(list(cards.values()), tags)
        return {"text":json.dumps(matches),"summary":f"{len(matches)} matching development-validated skills"}
    if operation in ("world_development_evidence", "world_revision_candidate"):
        return world_operation(scope, operation, args)
    limit = store.profile()["worker"]["text_artifact_bytes"]
    catalog, workspace = scope.catalog, scope.workspace
    if operation == "workspace_resources":
        query = args.get("query", "")
        if not isinstance(query, str) or len(query) > 160:
            raise ValueError("Enter a short search term.")
        rows = []
        for row in managed_rows(scope, {"dataset", "file"}, workspace=workspace, search=query.casefold()):
            if row["state"] == "active":
                rows.append({k: row[k] for k in ("kind", "id", "name", "bytes", "state")})
            if len(rows) == 60:
                break
        return {"text": json.dumps(rows), "summary": f"{len(rows)} matching resources"}
    if operation == "workspace_read_text":
        identity = _file_id(args.get("file_id"))
        name, size, _ = catalog.download(identity, workspace, include_content=False)
        if size > limit:
            raise ValueError(f"This text tool reads files up to {limit} bytes.")
        name, _, raw = catalog.download(identity, workspace, include_content=True)
        try:
            content = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("This file is not UTF-8 text.") from exc
        value = {"id": identity, "name": name, "content": content, "sha256": hashlib.sha256(raw).hexdigest()}
        return {"text": json.dumps(value), "summary": f"Read {name}"}
    if not scope.editor:
        raise PermissionError("Workspace editor access is required.")
    if operation == "workspace_write_text":
        name, content = args.get("name"), args.get("content")
        if not isinstance(content, str) or len(content.encode()) > limit:
            raise ValueError(f"Enter UTF-8 text of at most {limit} bytes.")
        parent, expected = args.get("source_file_id"), args.get("expected_sha256")
        if parent is not None or expected is not None:
            previous = json.loads(workspace_operation(scope, "workspace_read_text", file_id=parent)["text"])
            if expected != previous["sha256"]:
                raise ValueError("The source digest does not match. Read the file again.")
        raw = content.encode()
        row = catalog.upload(name, raw, workspace, scope.user)
        receipt = {"id": row["id"], "name": row["name"], "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                   "source_file_id": parent, "source_sha256": expected}
        return {"text": json.dumps(receipt), "summary": f"Saved {row['name']}",
                "parts": [{"kind": "ref", "data": {"type": "file", "id": row["id"], "label": row["name"]}},
                          {"kind": "json", "title": "File receipt", "data": {"value": receipt}}]}
    identity, action, name = _file_id(args.get("file_id")), args.get("action"), args.get("name")
    if operation != "workspace_manage_file" or action not in ("rename", "archive", "restore") or (action == "rename") != (name is not None):
        raise ValueError("Choose rename with a new name, archive or restore.")
    row = next((r for r in managed_rows(scope, {"file"}, workspace=workspace, search=identity) if r["id"] == identity), None)
    if row is None or action not in row["actions"]:
        raise PermissionError("File or action unavailable in the current workspace.")
    catalog.change("file", identity, action, user=scope.user, workspace=workspace, name=name)
    return {"text": json.dumps({"id": identity, "action": action, "name": name}), "summary": f"Applied {action}"}


def world_operation(scope, operation, args):
    import base64
    from dozo.scenes.store import SceneStore, text_value
    from dozo.scenes.worlds import WorldStore
    from world_transfer_api import evaluation

    store = WorldStore(scope.catalog.root, scope.workspace)
    if operation == "world_development_evidence" and args.get("family_id") is None:
        rows = [{k: row[k] for k in ("id", "name", "task_id")}
                for row in store.list() if scope.visible("scene", row["scene_id"])][:60]
        return {"text": json.dumps(rows), "summary": f"{len(rows)} workspace world families"}
    if operation == "world_revision_candidate" and not scope.editor:
        raise PermissionError("Workspace editor access is required to create a candidate world.")
    try:
        family = store.get(args.get("family_id"))
    except FileNotFoundError as exc:
        raise ValueError("World family unavailable in this workspace.") from exc
    scope.require("scene", family["scene_id"])
    # Only the original development protocol can supply training feedback. Keep simulator
    # initializations, hidden verdicts, physical trials and image bytes out of the agent transcript.
    sealed = {e["receipt"]["world_id"] for e in family["events"] if e["event"] == "evaluation_reserved"}
    dev = [e["receipt"] for e in family["events"] if e["event"] == "evaluation"
           and e["receipt"].get("evaluation_protocol") == "development" and e["receipt"]["world_id"] not in sealed
           and all(scope.visible(kind, e["receipt"][field]) for kind, field in (
               ("scene", "scene_id"), ("scene-run", "run_id"), ("vla", "checkpoint_id")))]
    if operation == "world_development_evidence":
        record = {"family_id": family["id"], "task_id": family["task_id"], "capture_digest": family["capture_digest"],
                  "candidate_limits": store.profile["limits"], "development_results": dev[-20:]}
        # Expose only operator-released development summaries. Keep sealed outcomes, frames
        # and arbitrary operator notes outside the assistant's context.
        physical = [e["receipt"] for e in family["events"] if e["event"] == "development_episode"
                    and all(scope.visible(kind, e["receipt"][field]) for kind, field in (
                        ("scene","scene_id"), ("scene-run","run_id"), ("vla","checkpoint_id")))]
        if physical:
            record["physical_development"] = [{k: r[k] for k in ("trial_id", "episode_sha256", "verdict", "capture_source")}
                                               for r in physical[-20:]]
        parent = family.get("development_parent")
        if parent and all(scope.visible(kind, parent[field]) for kind, field in (
                ("scene", "source_scene_id"), ("scene-run", "source_run_id"), ("vla", "checkpoint_id"))):
            record["experience"] = parent
        return {"text": json.dumps(record), "summary": f"{len(dev)} accessible development evaluations"}
    required = {"family_id", "run_id", "name", "seed", "count", "offset_xy_m", "hypothesis", "applicability"}
    if set(args) != required or type(args["count"]) is not int or args["count"] <= 0:
        raise ValueError("Specify the source run, candidate budget, hypothesis and applicability.")
    failed = next((r for r in dev if r["run_id"] == args["run_id"] and r["task_success"] is False), None)
    if failed is None:
        raise ValueError("Choose an accessible failed, unsealed development evaluation.")
    native, _ = evaluation(scope.catalog.root, scope, family, failed["world_id"], failed["run_id"])
    if native != failed:
        raise ValueError("Development evidence changed. Inspect the native experiment again.")
    # Persist original encoded pixels under exactly the same checksum. Calibration and the
    # operator's pixel annotation are revalidated through the standard capture ingestion path.
    capture = {k: family["capture"][k] for k in (
        "device_id", "camera_serial", "origin", "captured_at", "intrinsics", "base_from_color", "base_registration", "robot_device_id",
        "calibration_id", "depth_unit_m", "target_pixel") if k in family["capture"]}
    for channel in ("rgb", "depth"):
        if channel in family["capture"]:
            data, _ = store.capture_file(family["id"], channel)
            capture[channel+"_png"] = base64.b64encode(data).decode("ascii")
    lineage = {"schema": "dozo.world.development_candidate.v1", "status": "candidate",
               "protocol": "development", "source_family_id": family["id"], "source_world_id": failed["world_id"],
               "source_scene_id": failed["scene_id"], "source_run_id": failed["run_id"],
               "checkpoint_id": failed["checkpoint_id"], "checkpoint_digest": failed["checkpoint_digest"],
               "report_sha256": failed["report_sha256"], "parent_capture_digest": family["capture_digest"],
               "source_task_success": False, "hypothesis": text_value(args["hypothesis"], 480, "hypothesis"),
               "applicability": text_value(args["applicability"], 480, "applicability"),
               "change": {k: args[k] for k in ("seed", "count", "offset_xy_m")}}
    body = {k: family[k] for k in ("task_id", "robot_id", "target_id", "support_id",
                                    "variation_profile", "physics_observations") if k in family}
    body.update(name=args["name"], capture=capture, **lineage["change"])
    scenes = SceneStore(scope.catalog.root)
    if scenes.library.for_revision(family["scene_id"])["trashed"]:
        raise ValueError("Restore the reference scene before deriving candidates.")
    revised = store.create(scenes.get(family["scene_id"]), body, development_parent=lineage)
    result = {"family_id": revised["id"], "world_count": revised["world_count"],
              "geometrically_accepted": revised["accepted_count"], "experience": lineage}
    return {"text": json.dumps(result), "summary": "Candidate world family recorded for independent evaluation.",
            "parts": [{"kind": "json", "title": "Candidate world family", "data": {"value": result}}]}
