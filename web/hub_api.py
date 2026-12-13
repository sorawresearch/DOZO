"""Authenticated workspace imports of immutable Hugging Face model and dataset artifacts.

``web/access_gateway.allow`` sends ``/api/hub/imports`` requests on the Simulation Computer here
after verifying the session; the gateway has already required the workbench origin for writes.
Routes, all scoped to the caller's active workspace:

- ``GET /api/hub/imports``: the workspace's imports and whether the caller may manage them.
- ``POST /api/hub/imports``: submit a pinned import (202) and wake the download worker.
- ``GET /api/hub/imports/<id>``: one import with a page of its manifest (``limit``, ``offset``, ``q``).
- ``GET /api/hub/imports/<id>/file?path=<manifest path>``: download one verified file, with ranges.
- ``POST /api/hub/imports/<id>/cancel`` and ``.../delete`` with an empty JSON body.

Reads need viewer access and writes editor access to the active workspace (platform administrators
have both), rechecked against the current session row so a revoked session or a switched workspace
fails. Writes also need ``X-Workcell-Action: hub`` and are audited as ``hub_import``, ``hub_cancel``
or ``hub_delete``. The store is ``dozo.hub.imports.Imports`` under the launch root.
"""

from pathlib import Path
import re
import sqlite3
import threading
from urllib.parse import parse_qs, urlsplit

from access_capabilities import effective_access
from auth_routes import session_token
from json_request import request_body
from dozo.hub.imports import Imports, ImportConflict, validator
from dozo.hub.worker import Worker
from workbench_http import send_file


BASE = "/api/hub/imports"
ROUTE = re.compile(BASE + r"/(hub-[a-f0-9]{32})(?:/(cancel|delete|file))?\Z")
WORKER_LOCK = threading.Lock()


def ensure_worker(server):
    """Start the server's background download worker if it is not running, then wake it."""
    with WORKER_LOCK:
        worker = getattr(server, "hub_worker", None)
        if worker is None or not worker.is_alive():
            worker = server.hub_worker = Worker(Imports(server.launch_root), server.accounts)
            worker.start()
        worker.wake.set()


def page_options(url, max_files):
    """Parse the optional manifest page options of a detail request URL.

    Returns ``{}`` without a query, so the store lists the whole manifest. Otherwise returns
    ``limit`` (1 to 200, default 30), ``offset`` (at most ``max_files``, default 0) and ``search``
    (``q``, at most 1024 characters). Raises ValueError for another parameter, a repeated one or an
    out-of-range value.
    """
    query = parse_qs(urlsplit(url).query, keep_blank_values=True, strict_parsing=True, max_num_fields=3)
    if set(query) - {"limit", "offset", "q"} or any(len(values) != 1 for values in query.values()):
        raise ValueError("Invalid manifest page options.")
    if not query:
        return {}
    search = query.get("q", [""])[0]
    limit, offset = query.get("limit", ["30"])[0], query.get("offset", ["0"])[0]
    if (
        len(search) > 1024
        or not re.fullmatch(r"[0-9]{1,3}", limit)
        or not 1 <= int(limit) <= 200
        or not re.fullmatch(r"[0-9]{1,10}", offset)
        or int(offset) > max_files
    ):
        raise ValueError("Use a page size from 1 to 200, a valid offset and a short search string.")
    return {"limit": int(limit), "offset": int(offset), "search": search}


def serve_hub(h, path, actor):
    """Serve one Hugging Face import request for ``actor``, the verified session principal.

    Replies 404 for an unknown route or an import outside the active workspace, 405 for an
    unsupported method, 403 without the hub action header or the required workspace role, 409 when
    the active workspace changed or the store reports a conflict, 400 for invalid input and 503
    when import storage is unavailable.
    """
    match = ROUTE.fullmatch(path)
    if path != BASE and not match:
        return h.json_reply(404, {"error": "Unknown Hugging Face import operation."})
    identity, action = match.groups() if match else (None, None)
    read = h.command in ("GET", "HEAD")
    if not (
        (read and action in (None, "file"))
        or (h.command == "POST" and (not identity or action in ("cancel", "delete")))
    ):
        return h.json_reply(405, {"error": "Unsupported Hugging Face import operation."})
    if not read and h.headers.get("X-Workcell-Action") != "hub":
        return h.json_reply(403, {"error": "Use the workbench Hugging Face import action."})
    workspace = actor.get("workspace")
    authority = h.server.accounts
    try:
        store = Imports(h.server.launch_root)
        body = None if read else request_body(h, store.limits["max_request_bytes"])
        if not read and identity and body:
            raise ValueError("Send an empty JSON object.")

        # Reread the session inside the given accounts transaction, so the check and the change
        # it guards commit together.
        def authorize(db):
            current = authority._principal(db, session_token(h), touch=False)
            if not current or current["user"] != actor["user"]:
                raise PermissionError("Sign in again to access Hugging Face imports.")
            if current.get("workspace") != workspace:
                raise ImportConflict("The active workspace changed. Refresh and try again.")
            access = effective_access(current)
            if not access["workspace_view" if read else "workspace_edit"]:
                raise PermissionError(
                    "The active workspace requires viewer access to read and editor access to manage imports."
                )
            return access

        # Both a pinned resubmission and a file read can hash an entire snapshot.
        # Even a read transaction on the accounts database can stall other writers at commit.
        # Authorize in a short transaction, do the slow work outside it, then authorize again
        # where the result is committed or sent.
        if action == "file" or (not read and not identity):
            with authority.transaction(write=False) as db:
                authorize(db)
            if action == "file":
                query = parse_qs(urlsplit(h.path).query, strict_parsing=True, max_num_fields=1)
                if list(query) != ["path"]:
                    raise ValueError("Select an exact manifest path.")
                # Verify the file's bytes first, then recheck the grant and that the snapshot was
                # not replaced before streaming.
                stream, entry, row = store.open_file(workspace, identity, query["path"][0])
                with stream:
                    with authority.transaction(write=False) as db:
                        authorize(db)
                        store.require_current_file(workspace, row, entry, stream)
                    return send_file(
                        h, Path(entry["path"]), mime="application/octet-stream",
                        allow_ranges=True, verified_stream=stream,
                    )
            submission = store.prepare_submission(workspace, body)
        with authority.transaction(write=not read) as db:
            access = authorize(db)
            if read:
                if identity:
                    options = page_options(h.path, store.limits["max_import_files"])
                    tag, result = store.detail_page(
                        workspace, identity, **options, previous=h.headers.get("If-None-Match")
                    )
                else:
                    result = {"imports": store.list(workspace), "can_edit": access["workspace_edit"]}
                    tag = validator(workspace, result)
            elif action == "delete":
                store.delete(workspace, identity)
                result = {"deleted": True}
            elif action == "cancel":
                result = {"import": store.cancel(workspace, identity)}
            else:
                result = {"import": store.commit_submission(actor["user"], submission)}
            if not read:
                authority._audit(
                    db, actor["user"], "hub_" + (action or "import"), identity or result["import"]["id"]
                )
        # A detail page has no body when If-None-Match already matches; json_reply answers 304.
        if read:
            return h.json_reply(200, result, etag=tag)
        # Wake the worker only after the new submission is committed.
        if not identity:
            ensure_worker(h.server)
        return h.json_reply(202 if not read and not identity else 200, result)
    except KeyError:
        return h.json_reply(404, {"error": "Import or file unavailable in this workspace."})
    except PermissionError as error:
        return h.json_reply(403, {"error": str(error)})
    except ImportConflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, TypeError, RecursionError) as error:
        return h.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return h.json_reply(503, {"error": "Hugging Face import storage is unavailable."})
