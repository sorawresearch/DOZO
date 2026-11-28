"""Read immutable, workspace-owned study reports and replay media."""
import re
from dozo.data.native import open_native
from dozo.scenes.world_studies import studies
from dozo.scenes import world_study_jobs
from workbench_http import send_file

BASE = "/api/scenes/worlds/studies"


def serve_studies(handler, path, scope, body=None):
    root = handler.server.launch_root
    def visible(row):
        return (not row.get("transfer_scene_id") or scope.visible("scene", row["transfer_scene_id"])) and (not row.get("scene_id") or scope.visible("scene", row["scene_id"])) and (
            not row.get("source_run") or scope.visible("scene-run", row["source_run"]))
    if path == BASE + "/transfer-inputs" and body is None:
        from dozo.scenes.world_study_transfer import options
        return handler.json_reply(200, options(root, scope))
    if path == BASE and body is None:
        return handler.json_reply(200, {"studies": [s for s in studies(root, scope.workspace) if visible(s)],
            "jobs": [j for j in world_study_jobs.jobs(root, scope.workspace)
                     if scope.visible("scene-run", j["recording"]) and visible(j)]})
    if body is not None:
        if path == BASE + "/jobs" and isinstance(body,dict) and {"run_id"} <= set(body) <= {"run_id","skill_study","transfer"}:
            return handler.json_reply(202, world_study_jobs.launch(root, scope, body["run_id"],body.get("skill_study"),body.get("transfer")))
        cancel = re.fullmatch(re.escape(BASE)+r"/jobs/(campaign-[a-f0-9]{32})/cancel",path)
        if cancel and body == {}:
            return handler.json_reply(200, world_study_jobs.stop(root,cancel[1],scope))
        raise ValueError("Unknown study action or input.")
    match = re.fullmatch(re.escape(BASE) + r"/(study-[a-f0-9]{64})(?:/([a-f0-9]{64}\.(?:mp4|json|npz|safetensors|jpg|xml)))?", path)
    if not match:
        raise FileNotFoundError("Unknown study.")
    identity, asset = match.groups()
    detail = studies(root, scope.workspace, identity)
    if not visible(detail):
        raise FileNotFoundError("Study unavailable in this workspace.")
    if not asset:
        return handler.json_reply(200, detail)
    if asset not in detail["assets"]:
        raise FileNotFoundError("Unknown study artifact.")
    filename = root / "var/dozo/world-studies" / identity / asset
    with open_native(filename) as stream:
        return send_file(handler, filename, verified_stream=stream, allow_ranges=True)
