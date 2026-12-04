"""Authenticated 3090 API for registering immutable adapters and running an offline vector sample."""

from contextlib import closing, contextmanager
from functools import lru_cache
from urllib.parse import urlsplit
import json
import logging
import re
import sqlite3
import time

from access_capabilities import effective_access
from auth_routes import session_token
from json_request import request_body
from dozo.integrations import adapters, catalog, wheels
from dozo.core.paths import CONFIG_DIR


BASE = "/api/integrations/adapters"
ROUTE = re.compile(BASE + rf"/({adapters.ID})/({adapters.VERSION})(?:/(predict|archive|restore|delete))?\Z")


@lru_cache(maxsize=1)
def shipped_examples():
    """Load release-owned templates once, alongside the cached runtime configuration."""
    return [json.loads(path.read_bytes()) for path in sorted((CONFIG_DIR / "integrations").glob("*.json"))]


@contextmanager
def authorized(handler, actor, permission):
    # Hold the same authority writer lock used to revoke grants until the registry commit completes.
    authority = handler.server.accounts
    with authority.transaction(write=permission != "workspace_view") as auth:
        current = authority._principal(auth, session_token(handler), touch=False)
        if not current or current["user"] != actor["user"] or not effective_access(current)[permission]:
            raise PermissionError("The requested workspace permission is required.")
        if current["workspace"] != actor["workspace"]:
            raise catalog.Conflict("The active workspace changed. Refresh and try again.")
        yield auth


def serve(h, path, actor):
    match = ROUTE.fullmatch(path)
    from wheel_api import DELETE, serve as serve_wheels
    delete_wheel = DELETE.fullmatch(path)
    wheel_route = path == BASE + "/wheels" or bool(delete_wheel)
    if path != BASE and not match and not wheel_route:
        return h.json_reply(404, {"error": "Unknown adapter operation."})
    root, workspace = h.server.launch_root, actor["workspace"]
    access = effective_access(actor)
    read = h.command in ("GET", "HEAD")
    action = match[3] if match else None
    if not access["workspace_view"]:
        return h.json_reply(403, {"error": "Select an authorized workspace."})
    try:
        if wheel_route:
            return serve_wheels(h, actor, authorized, delete_wheel[1] if delete_wheel else None)
        if read and path == BASE and urlsplit(h.path).query == "view=scene":
            from dozo.scenes.adapter_binding import choices
            with authorized(h, actor, "workspace_view"):
                return h.json_reply(200, {"adapters": choices(root, workspace)})
        limits, _ = adapters.profile()
        if read and not action:
            with authorized(h, actor, "workspace_view"), catalog.store(root) as db:
                if match:
                    entry, manifest = catalog.get(db, workspace, match[1], match[2])
                    result = {"entry": entry, "manifest": manifest}
                else:
                    runtimes = adapters.runtime_catalog()
                    available = {runtime["id"] for runtime in runtimes if runtime["available"]}
                    templates = [m for m in shipped_examples() if m["adapter"] in available]
                    result = {
                        "workspace": workspace,
                        "wheel_sets": wheels.inventory(db, workspace),
                        "max_wheel_bytes": wheels.settings()["max_bundle_bytes"],
                        "can_edit": access["workspace_edit"],
                        "entries": catalog.entries(db, workspace),
                        "runtimes": runtimes,
                        "templates": templates,
                        "example": next(m for m in shipped_examples() if m["id"] == "cartesian-gain"),
                    }
            return h.json_reply(200, result)
        if h.command != "POST" or (match and not action):
            return h.json_reply(405, {"error": "Unsupported adapter method."})
        permission = "platform_admin" if action == "delete" else "workspace_edit"
        if not access[permission] or h.headers.get("X-Workcell-Action") != "adapter":
            return h.json_reply(
                403, {"error": "Use an authorized workspace session and the adapter action."}
            )
        body = request_body(h, limits["max_manifest_bytes"])
        if path == BASE:
            provenance = None
            if set(body) == {"import_id", "path"}:
                from dozo.hub.imports import read_import_json

                if not isinstance(body["import_id"], str) or not isinstance(body["path"], str):
                    raise ValueError("Supply a model import ID and manifest file path.")
                body, provenance = read_import_json(
                    root, workspace, body["import_id"], body["path"], limits["max_manifest_bytes"]
                )
                if provenance["kind"] != "model":
                    raise ValueError("Select a ready model import containing an adapter manifest.")
            release = None
            if set(body) == {"wheel_digest", "manifest"}:
                from dozo.integrations import wheel_worker
                key, body = body["wheel_digest"], body["manifest"]
                adapters.manifest_contract(body)
                with authorized(h,actor,permission), catalog.store(root) as db:
                    info, files = wheels.get(db,workspace,key,files=True)
                if body["adapter"] not in info["runtimes"]:
                    raise ValueError("Choose an entry point from the selected wheel set.")
                with wheel_worker.worker(root,info["image"],files) as (proc,_):
                    wheel_worker.select(proc,body)
                release = wheels.PREFIX + key
            else:
                release = adapters.validated(body).release
            with authorized(h, actor, permission) as auth, catalog.store(root, True) as db:
                if release.startswith(wheels.PREFIX):
                    wheels.get(db,workspace,release.removeprefix(wheels.PREFIX))
                entry, created = catalog.register(db, actor, body, release, provenance)
                if created:
                    h.server.accounts._audit(
                        auth,
                        actor["user"],
                        "register_adapter",
                        workspace + "/" + body["id"] + "/" + body["version"],
                    )
            return h.json_reply(201 if created else 200, {"entry": entry})
        key, version, action = match.groups()
        if action == "predict":
            adapters.keys(body, ("inputs",), "Prediction request")
            with catalog.store(root) as db:
                entry, manifest = catalog.get(db, workspace, key, version)
            if entry["archived"]:
                raise catalog.Conflict("Restore this version before running inference.")
            start = time.perf_counter()
            release = entry["runtime_release"]
            if release.startswith(wheels.PREFIX):
                from dozo.integrations.wheel_worker import Prediction
                with closing(Prediction(root,workspace,release,manifest)) as predict:
                    outputs = predict(body["inputs"])
            else:
                outputs = adapters.predict(manifest, release, body["inputs"])
            elapsed = (time.perf_counter() - start) * 1000
            with authorized(h, actor, permission), catalog.store(root) as db:
                checked, _ = catalog.get(db, workspace, key, version)
                if checked != entry:
                    raise catalog.Conflict("The adapter changed during inference.")
            return h.json_reply(
                200,
                {
                    "id": key,
                    "version": version,
                    "digest": entry["digest"],
                    "runtime_release": entry["runtime_release"],
                    "outputs": outputs,
                    "inference_ms": elapsed,
                },
            )
        with authorized(h, actor, permission) as auth, catalog.store(root, True) as db:
            entry, _ = catalog.get(db, workspace, key, version)
            row = (workspace, key, version)
            if action == "delete":
                if not entry["archived"] or body != {"digest": entry["digest"]}:
                    raise catalog.Conflict("Archive the version first and confirm its exact digest.")
                db.execute("DELETE FROM adapters WHERE workspace=? AND id=? AND version=?", row)
            else:
                adapters.keys(body, (), "Archive or restore request")
                entry["archived"] = action == "archive"
                db.execute(
                    "UPDATE adapters SET archived=? WHERE workspace=? AND id=? AND version=?",
                    (entry["archived"], *row),
                )
            h.server.accounts._audit(
                auth, actor["user"], action + "_adapter", workspace + "/" + key + "/" + version
            )
        return h.json_reply(200, {"deleted": True} if action == "delete" else {"entry": entry})
    except PermissionError as error:
        return h.json_reply(403, {"error": str(error)})
    except KeyError:
        return h.json_reply(404, {"error": "Adapter or imported artifact unavailable in this workspace."})
    except catalog.Conflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, UnicodeError, RecursionError) as error:
        return h.json_reply(400, {"error": str(error)})
    except adapters.RuntimeUnavailable as error:
        return h.json_reply(503, {"error": str(error)})
    except (RuntimeError, sqlite3.Error, OSError):
        logging.exception("Adapter service failure")
        return h.json_reply(503, {"error": "The adapter service is unavailable."})
