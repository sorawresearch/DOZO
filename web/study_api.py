"""Launch and read phases of the registered studies, partitioned by workspace."""
import re
from urllib.parse import parse_qs, urlsplit

import access_gateway
from research_api import read_body
from workbench_http import send_file
from dozo.core.research_config import ConfigChanged, research_config
from dozo.data.integrity import IntegrityError, verified_copy
from dozo.robot_learning.evaluation import study_registry, study_runs

BASE = "/api/studies"
RUN = re.compile(re.escape(BASE) + r"/runs/(study-run-[0-9a-f]{32})(?:/(cancel)|/files/(.+))?\Z")
REVISION_HEADER = "X-Dozo-Study-Config"


def _session(handler):
    """Return ``(workspace, user, may_edit)`` for the request, or None if it has no workspace."""
    scope = getattr(handler, "resource_scope", None)
    if scope is not None:
        return scope.workspace, scope.user, scope.editor
    # A loopback browser fixture has no accounts. Its records live in one local workspace.
    if getattr(handler.server, "allow_unauthenticated_fixture", False) and getattr(handler.server, "accounts", None) is None:
        return "local", "operator", access_gateway.research_can_edit(handler)
    return None


def _machines(handler, workspace, studies):
    """Registered machines a run of this workspace could go to, with each study's availability on each machine."""
    try:
        import compute_api
        jobs = compute_api.jobs(handler.server.launch_root, compute_api.registry(handler.server).config)
        per_study = {s["id"]: {m["id"]: m for m in compute_api.candidates(
            handler.server, workspace, s["needs_gpu"], jobs, s.get("gpu_memory_gb"))} for s in studies}
        machines = compute_api.candidates(handler.server, workspace, False, jobs)
    except Exception:  # Compute is optional: without it every run stays on this host.
        return []
    return [{**{k: m[k] for k in ("id", "name", "kind", "gpus", "active", "max_jobs", "load", "availability", "gpu_memory")},
             "studies": {sid: {k: rows[m["id"]][k] for k in ("available", "auto", "reason")} for sid, rows in per_study.items()}}
            for m in machines]


def serve_studies(handler, path, writing=False):
    session = _session(handler)
    if session is None:
        return handler.json_reply(403, {"error": "Select an authenticated research workspace."})
    workspace, user, editor = session
    root = handler.server.launch_root
    try:
        studies, limits, revision = study_registry.registry()
        run = RUN.fullmatch(path)
        if writing:
            if handler.command != "POST" or not editor or not handler.operator_request("study"):
                return handler.json_reply(403, {"error": "Study runs require workspace editor access and a same-origin request."})
            sent = handler.headers.get(REVISION_HEADER)
            if sent != revision:
                return handler.json_reply(409 if sent else 428, {"error": "Reload the study catalog and review the current settings."})
            if path == BASE + "/runs":
                import compute_api
                place = lambda entry, choice: compute_api.place(handler.server, workspace, entry, choice)
                return handler.json_reply(202, study_runs.launch(root, workspace, user, read_body(handler, limits["max_request_bytes"]), place))
            if run and run[2]:
                if handler.headers.get("Content-Length", "0") != "0":
                    raise ValueError("This action takes no request body.")
                return handler.json_reply(200, study_runs.cancel(root, workspace, run[1]))
            return handler.json_reply(404, {"error": "Unknown study operation."})
        if path == BASE + "/catalog":
            python = study_runs.interpreter(root)
            return handler.json_reply(200, {"revision": revision, "studies": list(studies.values()), "limits": limits,
                                            "can_edit": editor, "workspace": workspace,
                                            "interpreter": {"path": str(python), "available": python.is_file()},
                                            "machines": _machines(handler, workspace, studies.values())})
        if path == BASE + "/runs":
            query = parse_qs(urlsplit(handler.path).query, max_num_fields=4)
            study = query.get("study", [None])[0]
            return handler.json_reply(200, {"runs": study_runs.runs(root, workspace, study)})
        if not run or run[2]:
            return handler.json_reply(404, {"error": "Unknown study resource."})
        if not run[3]:
            return handler.json_reply(200, study_runs.detail(root, workspace, run[1]))
        folder, job = study_runs.get(root, workspace, run[1])
        name = run[3]
        if name == "log.txt":
            # The log is not pinned: it can receive output until the process group has gone.
            if (folder / name).is_symlink():
                raise KeyError(name)
            return send_file(handler, folder / name, mime="text/plain; charset=utf-8")
        expected = (job.get("artifact_sha256") or {}).get(name)
        if not expected:
            raise KeyError(name)
        with verified_copy(folder / name, expected, research_config().api) as stream:
            return send_file(handler, folder / name, verified_stream=stream, allow_ranges=True)
    except (KeyError, FileNotFoundError):
        return handler.json_reply(404, {"error": "Unknown study, run or file in this workspace."})
    except (ConfigChanged, IntegrityError) as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except (ValueError, TypeError) as exc:
        return handler.json_reply(400, {"error": str(exc)})
    except OSError as exc:
        return handler.json_reply(503, {"error": "Study runs are unavailable: " + str(exc)})
