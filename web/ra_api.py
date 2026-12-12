"""Serve the research assistant: settings, provider keys, conversations, turns and approvals.

Every member of a workspace can talk to RA. Its tools act with the member's own role, so a viewer's
assistant reads but never changes anything. Workspace settings and keys need an editor. A site
administrator opens Claude Code and Codex to accounts.
"""
import json
import os
import re
from functools import partial
from types import SimpleNamespace

from auth_routes import session_token
from workspace_scope import Scope
from ra_resources import workspace_operation
from urllib.parse import parse_qs, urlsplit

from dozo.assistant import conversations, local_servers, plans, registry, routes, runner, store, tools
from dozo.assistant.config import validate_text

PREFIX = "/api/ra/"
SESSION = re.compile(r"/api/ra/sessions/(ra-[0-9a-f]{24})(?:/(turns|stop|fork|rename|delete|approvals))?")


def _scope(handler):
    scope = getattr(handler, "resource_scope", None)
    if scope is not None:
        return scope.user, scope.workspace, scope.editor, partial(scope.visible, "vla")
    # Only the gateway's explicit loopback test fixture reaches here without an account.
    return "fixture", "fixture", True, None


def _caller(handler):
    user, workspace, editor, include = _scope(handler)
    server = handler.server
    snapshot = getattr(server, "arena_snapshot", None)
    arena_view = snapshot.view if snapshot is not None else None
    if getattr(handler, "resource_scope", None) is None:
        return tools.Caller(server.launch_root, user, workspace, editor, include, arena_view=arena_view)
    token = session_token(handler)

    def refresh():
        principal = server.accounts.principal(token)
        if not principal or principal["user"] != user or principal.get("workspace") != workspace:
            raise tools.ToolError("The session or current workspace changed. Start a new turn.")
        scope = Scope(SimpleNamespace(server=server), principal, workspace)
        if not scope.admin and scope.role not in ("editor", "viewer"):
            raise tools.ToolError("Workspace access ended.")
        return tools.Caller(server.launch_root, user, workspace, scope.editor, partial(scope.visible, "vla"),
                            refresh, partial(workspace_operation, scope), arena_view=arena_view)
    return refresh()


def _body(handler, limit=262144):
    length = handler.headers.get("Content-Length", "0")
    if not re.fullmatch(r"[0-9]{1,8}", length) or int(length) > limit:
        raise ValueError("The request is too large.")
    body = json.loads(handler.rfile.read(int(length)) or b"{}")
    if not isinstance(body, dict):
        raise ValueError("Expected a JSON object.")
    return body


def _admin(handler):
    scope = getattr(handler, "resource_scope", None)
    return bool(scope and scope.admin)


def _public_settings(root, user, workspace, editor, admin):
    """The settings document. ``plan_access`` is the plan grants and their revision for a site administrator,
    with ``profile`` naming the accounts the shipped profile lists; it is None for everyone else."""
    data = store.settings(root, user, workspace)
    shipped = store.profile()["worker"]["plans"]
    return {**data, "keys": store.key_status(root, workspace), "editor": editor, "providers": store.provider_catalogs(root, workspace),
            "local_endpoints": store.profile()["worker"]["local_endpoints"],
            "registry": registry.public(store.profile()),
            "plans": {engine: {"allowed": store.plan_allowed(root, engine, user)} for engine in plans.ENGINES},
            "plan_access": {**store.plan_access(root), "profile": {e: shipped[e]["accounts"] for e in plans.ENGINES}} if admin else None,
            "tools": [{"name": t.name, "label": t.label, "kind": t.kind, "description": t.note or t.description} for t in tools.TOOLS.values()],
            "agent": runner.status(), "spent_today_usd": round(store.spent_today(root, user, workspace), 4)}


def _sources(root, user, workspace, kind=None):
    """What this account can run beyond hosted keys: its plans and the approved local servers.

    A filtered request probes only the named group and returns just that field. In particular, checking
    a saved Local model never starts or waits on a subscription tool.

    Returns:
        dict: ``{"plans": {engine: {"allowed": bool, "installed": bool, "version": str|None,
        "sign_in": str|None, "models": list[dict], "error": str|None}}, "local": [scan entry]}``.
        A plan's status and models are read only for an account the plan is open to, and models only
        when the tool is installed and signed in. ``local`` is ``local_servers.scan`` of
        ``worker.local_endpoints`` with the workspace's local key sent only to the server it was saved for.
    """
    if kind not in (None, "local", "plans"):
        raise ValueError("Choose local or plans.")
    result = {}
    if kind != "plans":
        team = store.settings(root, user, workspace)["workspace"]["values"]
        default = team["providers"]["local"]["base_url"]
        endpoints = store.profile()["worker"]["local_endpoints"]
        result["local"] = local_servers.scan(endpoints, lambda endpoint: store.local_key(root, workspace, endpoint, default))
    if kind == "local":
        return result
    out = {}
    for engine in plans.ENGINES:
        entry = {"allowed": store.plan_allowed(root, engine, user), "installed": False, "version": None,
                 "sign_in": None, "models": [], "error": None}
        if entry["allowed"]:
            entry.update(plans.status(engine))
            if entry["installed"] and entry["sign_in"] not in (None, "signed-out"):
                try:
                    entry["models"] = plans.models(engine)
                except plans.PlanError as exc:
                    entry["error"] = str(exc)
        out[engine] = entry
    result["plans"] = out
    return result


def _events(root, user, workspace, sid, after):
    summary, events = conversations.events_since(root, user, workspace, sid, after)
    turn = runner.live(sid)
    visible = [e for e in events if e["type"] != "agent" and e["seq"] > after]
    state = summary["state"]
    if turn is not None:
        state = "running"  # The HTTP poll may beat the first disk append of a newly admitted turn.
    elif state == "running":
        state = "interrupted"  # The gateway restarted during the turn; what was recorded is kept.
    return {"session": {**summary, "state": state}, "events": visible,
            "cursor": summary["cursor"], "state": state,
            "active_user_seq": turn.active_user_seq if turn else None,
            "partial": dict(turn.partial) if turn else None}


def serve(handler, url):
    """GET routes."""
    root = handler.server.launch_root
    user, workspace, editor, _ = _scope(handler)
    try:
        if url == PREFIX + "launcher":
            return handler.json_reply(200, store.personal_settings(root, user, workspace))
        if url == PREFIX + "settings":
            return handler.json_reply(200, _public_settings(root, user, workspace, editor, _admin(handler)))
        if url == PREFIX + "sources":
            kind = parse_qs(urlsplit(handler.path).query, keep_blank_values=True).get("kind", [None])[0]
            return handler.json_reply(200, _sources(root, user, workspace, kind))
        if url == PREFIX + "sessions":
            retention = store.settings(root, user, workspace)["personal"]["values"]["retention_days"]
            running = {t.sid for t in runner.running(workspace, user)}
            sessions = conversations.sessions(root, user, workspace, retention)
            for session in sessions:
                if session["state"] == "running" and session["id"] not in running:
                    session["state"] = "interrupted"
            return handler.json_reply(200, {"sessions": sessions, "running": sorted(running)})
        match = SESSION.fullmatch(url)
        if match and match[2] is None:
            query = parse_qs(urlsplit(handler.path).query)
            after = int(query.get("after", ["0"])[0] or 0)
            wait = min(float(query.get("wait", ["0"])[0] or 0), 20.0)
            turn = runner.live(match[1])
            revision = turn.updates.revision if turn else None
            since = int(query["since"][0]) if "since" in query else None
            if wait and since is None:
                raise ValueError("Long polling requires the last seen revision.")
            data = _events(root, user, workspace, match[1], after)
            if wait and turn and not data["events"] and data["state"] == "running":
                turn.updates.wait(since, wait)
                revision = turn.updates.revision
                data = _events(root, user, workspace, match[1], after)
            return handler.json_reply(200, {**data, "revision": revision})
    except KeyError:
        return handler.json_reply(404, {"error": "Unknown conversation."})
    except ValueError as exc:
        return handler.json_reply(400, {"error": str(exc)})
    return handler.json_reply(404, {"error": "Unknown assistant resource."})


def _context(value, options):
    if value is None or not options["enabled"]:
        return None
    if not isinstance(value, dict) or len(json.dumps(value)) > 60000:
        raise ValueError("The page context is too large.")
    def strings(items, count, width):
        if not isinstance(items, list) or not all(isinstance(x, str) for x in items):
            raise ValueError("Expected a list of page labels.")
        return [item[:width] for item in items[:count]]

    result = {"label": validate_text(value.get("label"), 200, "page label"),
              "items": strings(value.get("items", []), 8, 640)}
    if options["selection"] and value.get("selection"):
        result["selection"] = validate_text(value["selection"], 2000, "selected text")
    if options["tables"] and value.get("tables"):
        tables = value["tables"]
        if not isinstance(tables, list):
            raise ValueError("Expected a list of tables.")
        result["tables"] = []
        for table in tables[:3]:
            if not isinstance(table, dict) or not isinstance(table.get("rows"), list):
                raise ValueError("The page table is invalid.")
            result["tables"].append({"caption": validate_text(table.get("caption", "Table"), 120, "caption", empty=True),
                                     "columns": strings(table.get("columns", []), 14, 60),
                                     "rows": [strings(row, 14, 160) for row in table["rows"][:40]]})
    return result


def manage(handler, path):
    """POST routes."""
    root = handler.server.launch_root
    user, workspace, editor, _ = _scope(handler)
    if not handler.operator_request("assistant"):
        return handler.json_reply(403, {"error": "An authorized same-origin request is required."})
    try:
        body = _body(handler)
        if path == PREFIX + "settings":
            if body.keys() != {"changes"}:
                raise ValueError("Submit settings in changes.")
            changes = body["changes"]
            if isinstance(changes, dict) and "workspace" in changes and not editor:
                return handler.json_reply(403, {"error": "Workspace editor access is required to change these settings."})
            store.save_batch(root, user, workspace, changes)
            return handler.json_reply(200, _public_settings(root, user, workspace, editor, _admin(handler)))
        if path == PREFIX + "plan-access":
            if not _admin(handler):
                return handler.json_reply(403, {"error": "Only a site administrator can open a plan to accounts."})
            if body.keys() != {"engine", "accounts", "revision"}:
                raise ValueError("Submit the plan, its accounts and the revision you read.")
            authority = handler.server.accounts
            # Serialize account changes with the grant write, including its file revision check.
            with authority.transaction() as db:
                current = authority._principal(db, session_token(handler), touch=False)
                if not current or current["user"] != user or not current["admin"]:
                    raise PermissionError("Current administrator access is required.")
                if current["workspace"] != workspace:
                    raise RuntimeError("The active workspace changed. Refresh before continuing.")
                known = {account["user"] for account in authority._directory(db)["accounts"]}
                if not isinstance(body["accounts"], list) or not all(isinstance(a, str) and a in known for a in body["accounts"]):
                    raise ValueError("Choose existing accounts.")
                store.save_plan_access(root, body["revision"], body["engine"], body["accounts"])
                authority._audit(db, user, "assistant_plan_access", body["engine"])
            return handler.json_reply(200, _public_settings(root, user, workspace, editor, True))
        if path == PREFIX + "keys":
            if not editor:
                return handler.json_reply(403, {"error": "Workspace editor access is required to change provider keys."})
            provider, key = body.get("provider"), body.get("key")
            store.set_key(root, user, workspace, provider, key, body.get("endpoint"))
            if key is not None and provider in store.hosted():
                store.refresh_catalog(root, workspace, provider, expected_key=key.strip())
            return handler.json_reply(200, _public_settings(root, user, workspace, editor, _admin(handler)))
        if path == PREFIX + "models/refresh":
            if not editor:
                return handler.json_reply(403, {"error": "Workspace editor access is required to refresh provider models."})
            store.refresh_catalog(root, workspace, body.get("provider"))
            return handler.json_reply(200, _public_settings(root, user, workspace, editor, _admin(handler)))
        if path == PREFIX + "sessions":
            return handler.json_reply(200, conversations.create(root, user, workspace, body.get("title"), body.get("origin", "page")))
        match = SESSION.fullmatch(path)
        if not match or match[2] is None:
            return handler.json_reply(404, {"error": "Unknown assistant action."})
        sid, action = match[1], match[2]
        conversations.require_session(root, user, workspace, sid)
        if action == "turns":
            return _turn(handler, root, user, workspace, editor, sid, body)
        if action == "stop":
            turn = runner.live(sid)
            if turn:
                turn.stop()
            return handler.json_reply(200, {"stopping": bool(turn)})
        if action == "approvals":
            turn = runner.live(sid)
            if turn is None:
                raise KeyError("This approval is no longer waiting.")
            turn.decide(body.get("id"), body.get("decision"))
            return handler.json_reply(200, {"ok": True})
        if action == "rename":
            return handler.json_reply(200, conversations.rename(root, user, workspace, sid, body.get("title"), body.get("pinned")))
        if action == "delete":
            runner.remove_if_idle(root, user, workspace, sid)
            return handler.json_reply(200, {"id": sid})
        if action == "fork":
            new, message = conversations.fork(root, user, workspace, sid, body.get("seq"))
            return handler.json_reply(200, {"session": new, "text": message["text"]})
    except (tools.ToolError, PermissionError) as exc:
        return handler.json_reply(403, {"error": str(exc)})
    except KeyError as exc:
        return handler.json_reply(404, {"error": str(exc).strip("'") or "Unknown conversation."})
    except RuntimeError as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except (ValueError, TypeError) as exc:
        return handler.json_reply(400, {"error": str(exc) or "Invalid request."})
    return handler.json_reply(404, {"error": "Unknown assistant action."})


def _turn(handler, root, user, workspace, editor, sid, body):
    text = validate_text(body.get("text"), 20000, "message")
    place = body.get("place", "chat")
    if place not in ("chat", "window"):
        raise ValueError("Unknown place.")
    team, personal, route = routes.turn(root, user, workspace, place, scripted=bool(os.environ.get("DOZO_RA_FAUX")))
    context = _context(body.get("context"), personal["page_context"])
    runtime = runner.status()
    if not runtime["ready"]:
        raise RuntimeError(runtime["message"])
    limits = team["limits"]
    if limits["spend_per_day_usd"] and store.spent_today(root, user, workspace) >= limits["spend_per_day_usd"]:
        raise RuntimeError(f"Today's spend limit of ${limits['spend_per_day_usd']} is reached.")
    runner.start(_caller(handler), sid, team, personal, place, text, context, route)
    return handler.json_reply(202, {"id": sid})
