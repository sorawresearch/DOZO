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
    comparison = re.fullmatch(re.escape(BASE) + r"/(study-[0-9a-f]{64})/compare/(study-[0-9a-f]{64})", path)
    if comparison and body is None:
        import json
        from dozo.scenes.world_skills import matched_effect
        left, right = (studies(root, scope.workspace, key) for key in comparison.groups())
        if not all(visible(detail) for detail in (left, right)):
            raise FileNotFoundError("Study unavailable in this workspace.")
        def artifact(detail, name):
            asset = detail["supporting"][name]
            f = root / "var/dozo/world-studies" / detail["id"] / asset
            with open_native(f) as stream:
                import hashlib
                raw = stream.read()
            if hashlib.sha256(raw).hexdigest() != asset.split(".")[0]:
                raise ValueError("Frozen comparison evidence changed.")
            return json.loads(raw)
        return handler.json_reply(200, matched_effect(left, right, artifact(left,"commitment.json"), artifact(right,"commitment.json"),
                                                      artifact(left,"freeze.json"), artifact(right,"freeze.json")))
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
