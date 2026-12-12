"""Serve workspace leaderboard imports and the signed-in user's matrix preferences."""
import json
import re
from urllib.parse import parse_qs, urlsplit

from dozo.model_arena import leaderboards as arena, imports as arena_imports, matrix as arena_matrix
from workspace_scope import ownership_write

PREFIX = "/api/arena/imports/"
IMPORT_ACTIONS = {PREFIX + action for action in ("preview", "save", "refresh", "remove")}
SNAPSHOT = re.compile(r"/api/arena/imports/(import-[0-9a-f]{32})/snapshot/([a-f0-9]{64})")
PREFERENCES = "/api/arena/preferences"


def identity(handler):
    scope = getattr(handler, "resource_scope", None)
    if scope is not None:
        return scope.user, scope.workspace
    # Unauthenticated access is possible only on the gateway's explicit loopback test fixture.
    return "fixture", "fixture"


# The Sources view reads only what it shows: no imported board, matrix preference or workspace evaluation.
SOURCES_PART = ("sources", "pending", "pull", "log", "history", "can_review", "operator", "revision", "protocols",
                "families", "models", "published", "full_list", "tracked_models", "lab_snapshot_ready")


def personalize(handler, data, part=""):
    if part not in ("", "sources"):
        raise ValueError("Read part=sources or the whole arena.")
    root = handler.server.launch_root
    user, workspace = identity(handler)
    imports = [] if part else arena_imports.boards(root, workspace)
    local, matched = arena_matrix.workspace_models(root, workspace, data["models"])
    models = [*data["models"], *local]
    tracked = arena_matrix.tracked_ids(models, data["checkpoints"], matched)
    query = parse_qs(urlsplit(handler.path).query)
    # A shared rank pins the population for this read without changing anyone's saved preference.
    population = query.get("list", [""])[0]
    full = population == "full" if population in ("full", "tracked") else arena_matrix.full_list(root, user, workspace)
    focus = query.get("models", [""])[0].split(",")[:4]
    detail_id = query.get("details", [""])[0]
    shown = {m["id"] for m in models} if full else tracked | set(focus)
    imports = [dict(board, total_rows=len(board["rows"]),
                    rows=[r if detail_id == board["id"] else {k: v for k, v in r.items() if k != "source_cells"}
                          for r in board["rows"] if full or (r.get("model") or r.get("base_model")) in shown],
                    unscored_cells={k: v for k, v in board.get("unscored_cells", {}).items()
                                    if detail_id == board["id"] and (full or board.get("mapping", {}).get(k) in shown)},
                    mapping={k: v for k, v in board.get("mapping", {}).items() if full or v in shown},
                    unscored_names=[n for n in board["unscored_names"] if full or board.get("mapping", {}).get(n) in shown],
                    **({"table_locator": {k: v for k, v in board["table_locator"].items() if k != "row_labels"}}
                       if not full and board.get("table_locator") else {}))
               for board in imports]
    models = [m for m in models if m["id"] in shown]
    families = {m["family"] for m in models}
    whole = dict(data, models=models, families=[f for f in [*data["families"], arena_matrix.WORKSPACE_FAMILY] if f["id"] in families],
                published=[p for p in data["published"] if p["model"] in shown],
                breakdowns={k: v for k, v in data["breakdowns"].items() if detail_id == "published" and k.partition(":")[2] in shown},
                full_list=full, tracked_models=sorted(tracked), imports=imports)
    if part:
        return {key: whole[key] for key in SOURCES_PART if key in whole}
    config = arena_imports.settings()
    columns = arena_matrix.allowed_columns(data["protocols"], imports, data["lab_suites"])
    return dict(whole, import_config={key: config[key] for key in ("example", "upload_bytes", "upload_pdf_bytes")},
                matrix=arena_matrix.preferences(root, user, workspace, columns))


def manage(handler, path):
    root = handler.server.launch_root
    user, workspace = identity(handler)
    personal = path == PREFERENCES
    if not handler.operator_request("arena-preferences" if personal else "arena"):
        return handler.json_reply(403, {"error": "An authorized same-origin request is required."})
    try:
        length = handler.headers.get("Content-Length", "0")
        if not re.fullmatch(r"[0-9]{1,8}", length):
            raise ValueError("Invalid request size.")
        # Preview accepts a pasted or uploaded document. The import parser separately caps the source bytes.
        limit = (arena_imports.settings()["max_request_bytes"]
                 if path in (PREFIX + "preview", PREFIX + "save") else 65536)
        if int(length) > limit:
            return handler.json_reply(413, {"error": "The request exceeds the size limit."})
        body = json.loads(handler.rfile.read(int(length)) or b"{}")
        if not isinstance(body, dict):
            raise ValueError("Expected a JSON object.")
        if personal and "full_list" in body:
            if set(body) != {"full_list"} or type(body["full_list"]) is not bool:
                raise ValueError("Choose a model list.")
            data = {"full_list": arena_matrix.full_list(root, user, workspace, body["full_list"])}
        elif personal:
            from dozo.training import vla_runs
            from access_gateway import research_can_edit
            # Members choose their own columns. Only workspace editors change the view everyone starts from.
            if body.get("scope") == "workspace" and not research_can_edit(handler):
                return handler.json_reply(403, {"error": "Workspace editor access is required to change the lab default."})
            allowed = arena_matrix.allowed_columns(
                arena.catalog_for_workspace(root)["protocols"], arena_imports.boards(root, workspace), vla_runs.catalog()[0]["suites"]
            )
            data = arena_matrix.save_preferences(root, user, workspace, allowed, body)
        elif path == PREFIX + "preview":
            data = arena_imports.preview(root, workspace, body)
        elif path == PREFIX + "remove":
            data = arena_imports.remove(root, workspace, body)
        elif path in (PREFIX + "save", PREFIX + "refresh"):
            published = arena.catalog_for_workspace(root)["models"]
            local, _ = arena_matrix.workspace_models(root, workspace, published)
            if path == PREFIX + "save":
                data = arena_imports.save(root, workspace, body, user, [*published, *local], ownership=ownership_write(handler))
            else:
                data = arena_imports.refresh(root, workspace, body, user, [*published, *local])
        else:
            return handler.json_reply(404, {"error": "Unknown leaderboard action."})
        return handler.json_reply(200, data)
    except KeyError:
        return handler.json_reply(404, {"error": "The leaderboard or preview is unavailable in this workspace."})
    except RuntimeError as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except (ValueError, TypeError) as exc:
        return handler.json_reply(400, {"error": str(exc) or "Invalid leaderboard request."})
    except PermissionError:
        return handler.json_reply(403, {"error": "Active workspace editor access is required."})
    except OSError:
        return handler.json_reply(502, {"error": "The leaderboard source or storage is unavailable."})


def download(handler, match):
    _, workspace = identity(handler)
    board, digest = match.groups()
    try:
        raw, _mime = arena_imports.artifact(handler.server.launch_root, workspace, board, digest)
    except (FileNotFoundError, KeyError, ValueError):
        return handler.json_reply(404, {"error": "Snapshot unavailable in this workspace."})
    except (OSError, RuntimeError):
        return handler.json_reply(503, {"error": "The stored snapshot could not be verified."})
    handler.send_response(200)
    handler.send_header("Content-Type", "application/octet-stream")
    handler.send_header("Content-Disposition", f'attachment; filename="{board}-{digest[:12]}.snapshot"')
    handler.send_header("Content-Length", str(len(raw)))
    handler.end_headers()
    if handler.command != "HEAD":
        handler.wfile.write(raw)
