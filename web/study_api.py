"""Studies, their runs and sweeps, and the workspace study registry, partitioned by workspace.

GET  /api/studies/catalog                       release and workspace studies, limits, the catalog revision
GET  /api/studies/registry                      this workspace's registered studies with their revisions
GET  /api/studies/runs[?study=]                 runs, newest first
GET  /api/studies/runs/<run>                    one run with progress, report, files, log tail and notes
GET  /api/studies/runs/<run>/files/<name>       a pinned file, verified, or log.txt
GET  /api/studies/runs/<run>/archive.zip        every pinned file, verified, in one archive
GET  /api/studies/sweeps[?study=]               sweeps with their runs
GET  /api/studies/sweeps/<sweep>
POST /api/studies/runs                          start or queue a phase
POST /api/studies/runs/<run>/cancel             (no body)
POST /api/studies/runs/<run>/notes              {"note", "tags", optional "base_revision"}
     A run RSI owns is read here but cancelled through its line: 400 for cancel and notes.
POST /api/studies/sweeps                        admit a sweep
POST /api/studies/sweeps/<sweep>/<action>       pause · resume · cancel · stop (no body)
POST /api/studies/registry                      {"action": "save" | "archive" | "check", ...}
Every POST needs editor access, a same-origin request and the current catalog revision in X-Dozo-Study-Config.
"""
import logging
import os
from pathlib import Path
import re
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlsplit
import zipfile

import access_gateway
from access_capabilities import effective_access
from research_api import read_body
from workbench_http import send_file
from workspace_scope import ownership_write
from dozo.core.research_config import ConfigChanged, research_config
from dozo.data.integrity import IntegrityError, verified_copy
from dozo.robot_learning.evaluation import study_registry, study_runs

BASE = "/api/studies"
RUN = re.compile(re.escape(BASE) + r"/runs/(study-run-[0-9a-f]{32})(?:/(cancel|notes)|/files/(.+)|/(archive\.zip))?\Z")
SWEEP = re.compile(re.escape(BASE) + r"/sweeps/(study-sweep-[0-9a-f]{32})(?:/(pause|resume|cancel|stop))?\Z")
REVISION_HEADER = "X-Dozo-Study-Config"
_lock = threading.Lock()


def _session(handler):
    """Return ``(workspace, user, may_edit)`` for the request, or None if it has no workspace."""
    scope = getattr(handler, "resource_scope", None)
    if scope is not None:
        return scope.workspace, scope.user, scope.editor
    # A loopback browser fixture has no accounts. Its records live in one local workspace.
    if getattr(handler.server, "allow_unauthenticated_fixture", False) and getattr(handler.server, "accounts", None) is None:
        return "local", "operator", access_gateway.research_can_edit(handler)
    return None


def authorize_download(handler):
    """Recheck the original workspace and viewer after preparing a study or RSI download."""
    scope = getattr(handler, "resource_scope", None)
    if scope is None:
        return _session(handler) is not None  # Only the local browser fixture has no accounts.
    current = access_gateway.principal(handler)
    if (current and current["user"] == scope.user and current.get("workspace") == scope.workspace
            and effective_access(current)["workspace_view"]):
        return True
    handler.json_reply(403, {"error": "Workspace access changed. Refresh before downloading."})
    return False


def _placer(server):
    """``placer(workspace)`` -> ``place(entry, choice)`` on registered machines, or None without Compute."""
    try:
        import compute_api
    except ImportError:
        return lambda _workspace: None
    return lambda workspace: (lambda entry, choice: compute_api.place(server, workspace, entry, choice))


def start_dispatcher(server):
    """The research gateway owns one dispatcher across listener rebinds."""
    from site_config import site
    with _lock:
        if getattr(server, "study_dispatcher", None):
            return
        root = server.launch_root
        live = study_runs.directory(root).parent / "live-runs-v1"
        placer = _placer(server)
        stop = server.study_dispatch_stop = threading.Event()
        wake = server.study_dispatch_wake = threading.Event()
        reconcile_s = site()["ui"]["history_reconcile_s"]

        def loop():
            next_reconcile = retry_at = 0
            previous = None
            while not stop.is_set():
                notified = wake.is_set()
                wake.clear()
                now = time.monotonic()
                try:
                    try:
                        generation = live.stat().st_mtime_ns
                    except FileNotFoundError:
                        generation = None
                    repair = now >= next_reconcile
                    # Local supervisors and other gateways change the directory when a slot opens.
                    if repair or notified or generation != previous or now >= retry_at and next(live.glob("study-run-*"), None):
                        previous = generation
                        study_runs.dispatch(root, placer, reconcile=repair, stop=stop)
                        if repair:
                            next_reconcile = time.monotonic() + reconcile_s
                    if now >= retry_at:
                        retry_at = now + 3  # External GPU and machine availability can change independently.
                except Exception:
                    logging.getLogger(__name__).exception("Study dispatch failed")
                wake.wait(0.5)
        server.study_dispatcher = threading.Thread(target=loop, daemon=True, name="study-dispatcher")
        server.study_dispatcher.start()


def stop_dispatcher(server):
    thread = getattr(server, "study_dispatcher", None)
    if thread:
        server.study_dispatch_stop.set()
        server.study_dispatch_wake.set()
        thread.join()


def _queue_reply(handler, status, value):
    wake = getattr(handler.server, "study_dispatch_wake", None)
    if wake is not None:
        wake.set()
    return handler.json_reply(status, value)


def _machines(handler, workspace, studies):
    """Registered machines a run of this workspace could go to, with each study's availability on each machine."""
    try:
        import compute_api
        snapshot = compute_api.placement_snapshot(handler.server)
        machines = compute_api.placement_candidates(snapshot, workspace, False)
        groups = {(False, None): {m["id"]: m for m in machines}}
        per_study = {}
        for study in studies:
            requirement = (study["needs_gpu"], study.get("gpu_memory_gb"))
            if requirement not in groups:
                groups[requirement] = {m["id"]: m for m in compute_api.placement_candidates(snapshot, workspace, *requirement)}
            per_study[study["id"]] = groups[requirement]
    except Exception:  # Compute is optional: without it every run stays on this host.
        return []
    return [{**{k: m[k] for k in ("id", "name", "kind", "gpus", "active", "max_jobs", "load", "availability", "gpu_memory")},
             "studies": {sid: {k: rows[m["id"]][k] for k in ("available", "auto", "reason")} for sid, rows in per_study.items()}}
            for m in machines]


def _registry(root, workspace):
    records = study_registry.workspace_studies(root, workspace)
    return {"workspace": [{"id": sid, "archived": r["archived"], "entry": r["revisions"][-1]["entry"],
                           "revision": r["revisions"][-1]["n"],
                           "revisions": [{"n": v["n"], "author": v["author"], "at": v["at"]} for v in r["revisions"]]}
                          for sid, r in sorted(records.items())],
            "release": sorted(sid for sid, entry in study_registry.registry()[0].items() if study_registry.listed(root, entry))}


def _unowned(root, workspace, identity, refusal):
    """Refuse a write on a run RSI owns; reads stay open to the workspace."""
    _, job = study_runs.get(root, workspace, identity)  # KeyError for another workspace's run
    if (job.get("owner") or {}).get("kind") == "rsi":
        raise ValueError(refusal)


def _archive(handler, folder, job):
    """Stream every pinned file of a run, each checked against its digest, as one zip."""
    pinned = job.get("artifact_sha256") or {}
    if not pinned:
        raise KeyError("No pinned files")
    api = research_config().api
    with tempfile.TemporaryFile() as out:
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, digest in sorted(pinned.items()):
                with verified_copy(folder / name, digest, api) as stream, archive.open(f"{job['id']}/{name}", "w", force_zip64=True) as entry:
                    for block in iter(lambda: stream.read(1 << 20), b""):
                        entry.write(block)
        out.flush()
        out.seek(0)
        if not authorize_download(handler):
            return
        return send_file(handler, Path(f"{job['id']}.zip"), mime="application/zip", verified_stream=os.fdopen(os.dup(out.fileno()), "rb"))


def serve_studies(handler, path, writing=False):
    session = _session(handler)
    if session is None:
        return handler.json_reply(403, {"error": "Select an authenticated research workspace."})
    workspace, user, editor = session
    root = handler.server.launch_root
    try:
        studies, limits, revision = study_registry.catalog(root, workspace)
        run, sweep = RUN.fullmatch(path), SWEEP.fullmatch(path)
        query = parse_qs(urlsplit(handler.path).query, max_num_fields=4)
        if writing:
            if handler.command != "POST" or not editor or not handler.operator_request("study"):
                return handler.json_reply(403, {"error": "Study runs require workspace editor access and a same-origin request."})
            sent = handler.headers.get(REVISION_HEADER)
            if sent != revision:
                return handler.json_reply(409 if sent else 428, {"error": "Reload the study catalog and review the current settings."})
            place = _placer(handler.server)(workspace)
            if path in (BASE + "/runs", BASE + "/sweeps"):
                body = read_body(handler, limits["max_request_bytes"])
                admit = study_runs.launch if path == BASE + "/runs" else study_runs.create_sweep
                return _queue_reply(handler, 202, admit(root, workspace, user, body, place,
                                    request_revision=revision, ownership=ownership_write(handler)))
            if path == BASE + "/registry":
                body = read_body(handler, limits["max_request_bytes"])
                action = body.get("action") if isinstance(body, dict) else None
                if action == "check" and set(body) == {"action", "module"}:
                    return handler.json_reply(200, study_runs.check_module(root, body["module"]))
                if action == "save" and set(body) == {"action", "study", "base_revision"}:
                    with ownership_write(handler):
                        n = study_registry.save_study(root, workspace, user, body["study"], body["base_revision"])
                elif action == "archive" and set(body) == {"action", "id", "archived", "base_revision"}:
                    study_registry.archive_study(root, workspace, body["id"], body["archived"], body["base_revision"])
                    n = body["base_revision"]
                else:
                    raise ValueError("Send action save with a study and its base revision, archive with an ID, or check with a module.")
                return handler.json_reply(200, {"revision": n, "registry": _registry(root, workspace),
                                                "catalog_revision": study_registry.catalog(root, workspace)[2]})
            if sweep and sweep[2]:
                if handler.headers.get("Content-Length", "0") != "0" and read_body(handler, 64) != {}:
                    raise ValueError("This action takes no request body.")
                return _queue_reply(handler, 200, study_runs.control_sweep(root, workspace, sweep[1], sweep[2]))
            if run and run[2] == "notes":
                _unowned(root, workspace, run[1], "This run is managed by RSI.")
                return handler.json_reply(200, study_runs.save_notes(root, workspace, run[1], user, read_body(handler, 32768)))
            if run and run[2] == "cancel":
                if handler.headers.get("Content-Length", "0") != "0":
                    raise ValueError("This action takes no request body.")
                _unowned(root, workspace, run[1], "Cancel the RSI line instead.")
                return _queue_reply(handler, 200, study_runs.cancel(root, workspace, run[1]))
            return handler.json_reply(404, {"error": "Unknown study operation."})
        if path == BASE + "/catalog":
            python = study_runs.interpreter(root)
            return handler.json_reply(200, {"revision": revision, "studies": list(studies.values()), "limits": limits,
                                            "can_edit": editor, "workspace": workspace,
                                            "interpreter": {"path": str(python), "available": python.is_file()},
                                            "machines": _machines(handler, workspace, studies.values())})
        if path == BASE + "/registry":
            return handler.json_reply(200, _registry(root, workspace))
        if path == BASE + "/runs":
            return handler.json_reply(200, {"runs": study_runs.runs(root, workspace, query.get("study", [None])[0])})
        if path == BASE + "/sweeps":
            return handler.json_reply(200, {"sweeps": study_runs.sweeps(root, workspace, query.get("study", [None])[0])})
        if sweep and not sweep[2]:
            return handler.json_reply(200, study_runs.sweep_detail(root, workspace, sweep[1]))
        if not run or run[2]:
            return handler.json_reply(404, {"error": "Unknown study resource."})
        if run[4]:
            folder, job = study_runs.get(root, workspace, run[1])
            return _archive(handler, folder, job)
        if not run[3]:
            return handler.json_reply(200, study_runs.detail(root, workspace, run[1]))
        folder, job = study_runs.get(root, workspace, run[1])
        name = run[3]
        if name == "log.txt":
            # The log is not pinned: it can receive output until the process group has gone.
            if (folder / name).is_symlink():
                raise KeyError(name)
            if not authorize_download(handler):
                return
            return send_file(handler, folder / name, mime="text/plain; charset=utf-8")
        expected = (job.get("artifact_sha256") or {}).get(name)
        if not expected:
            raise KeyError(name)
        with verified_copy(folder / name, expected, research_config().api) as stream:
            if not authorize_download(handler):
                return
            return send_file(handler, folder / name, verified_stream=stream, allow_ranges=True)
    except (KeyError, FileNotFoundError):
        return handler.json_reply(404, {"error": "Unknown study, run, sweep or file in this workspace."})
    except (ConfigChanged, IntegrityError) as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except (ValueError, TypeError) as exc:
        return handler.json_reply(400, {"error": str(exc)})
    except PermissionError:
        return handler.json_reply(403, {"error": "Active workspace editor access is required."})
    except OSError as exc:
        return handler.json_reply(503, {"error": "Study runs are unavailable: " + str(exc)})
