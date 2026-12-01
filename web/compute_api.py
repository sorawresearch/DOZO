"""Compute: every machine that runs DOZO work, what each job holds, and registration of new machines.

Session routes (signed-in members; changes need a platform administrator):
  GET  /api/compute/state                 machines with their latest sample, and the jobs of every queue
  GET  /api/compute/machines/<id>/history per-minute history of the last day
  POST /api/compute/machines              create_join · update · pause · remove
Machine routes (no browser session; the machine key or a join code):
  GET  /api/compute/agent.py              the agent script
  POST /api/compute/agent/join            exchange a one-time code for a machine key
  POST /api/compute/agent/heartbeat       report a sample
"""
import json
from pathlib import Path
import re
import sqlite3
import ssl
import threading
import time

from access_capabilities import effective_access
from auth_routes import session_token
from json_request import request_body
from dozo.compute import agent
from dozo.compute.registry import LOCAL, Conflict, Registry
from workbench_http import send_file

ACTION = "compute"
HISTORY = re.compile(r"/api/compute/machines/([a-z0-9][a-z0-9-]{0,47})/history\Z")
_lock = threading.Lock()


def registry(server):
    """One registry per gateway, with a background sampler for the Simulation Computer itself."""
    with _lock:
        reg = getattr(server, "compute_registry", None)
        if reg is None:
            reg = server.compute_registry = Registry(server.launch_root)
            reg.local_hardware = agent.hardware()
            sampler = agent.Sampler(tuple(reg.config["local_disks"]))

            def loop():
                while True:
                    try:
                        reg.record(LOCAL, sampler.sample())
                    except Exception:  # A failed reading must not stop later ones.
                        pass
                    time.sleep(reg.config["heartbeat_s"])

            threading.Thread(target=loop, daemon=True, name="compute-local-sampler").start()
        return reg


def _status(sample, config, paused=False):
    if sample is None or time.time() - sample["time"] > config["offline_after_s"]:
        return "offline"
    return "paused" if paused else "online"


def machines(reg, admin):
    local = reg.latest(LOCAL)
    rows = [{"id": LOCAL, "name": "Simulation Computer", "kind": "server", "builtin": True, "status": _status(local, reg.config),
             "hardware": reg.local_hardware, "sample": local, "rules": {"accepts": ["training", "studies", "simulation"], "workspaces": "all",
             "max_jobs": 1, "keep_free_gb": 0, "availability": "always", "note": "Runs this gateway."}, "paused": False, "revision": None,
             "created_by": None, "created_at": None, "last_seen": local["time"] if local else None}]
    for m in reg.machines():
        sample = reg.latest(m["id"])
        rows.append({**m, "builtin": False, "status": _status(sample, reg.config, m["paused"]), "sample": sample,
                     "last_seen": sample["time"] if sample else m["last_seen"], "created_by": m["created_by"] if admin else None})
    return rows


def _recent(ts, hours):
    return ts is not None and time.time() - ts < hours * 3600


def jobs(root, config):
    """Every queue's active and recent jobs, each with where it runs and what it asked for."""
    root, out, hours = Path(root), [], config["recent_jobs_h"]
    try:
        from dozo.robot_learning.evaluation import study_registry, study_runs
        studies = study_registry.registry()[0]
        folder = study_runs.directory(root)
        for path in folder.glob("study-run-*/job.json") if folder.is_dir() else []:
            if not study_runs.RUN_ID.fullmatch(path.parent.name) or path.parent.is_symlink():
                continue
            try:
                row = study_runs.status(path.parent)
            except (OSError, ValueError, KeyError):
                continue
            if row["state"] not in study_runs.ACTIVE and not _recent(row.get("finished_at"), hours):
                continue
            entry = studies.get(row["study_id"], {})
            phase = next((p["title"] for p in entry.get("phases", []) if p["id"] == row["phase"]), row["phase"])
            progress = study_runs.read_progress(path.parent) if row["state"] == "running" else None
            out.append({"id": row["id"], "source": "study", "kind": "Study", "title": f'{row.get("title") or row["study_id"]} · {phase}',
                        "workspace": row["workspace"], "owner": row.get("actor"), "state": row["state"], "created_at": row["created_at"],
                        "started_at": row.get("started_at"), "finished_at": row.get("finished_at"), "progress": progress,
                        "requests": {"gpus": 1 if row.get("needs_gpu") else 0, "note": "GPU" if row.get("needs_gpu") else "CPU only, GPU hidden"},
                        "machine": LOCAL, "gpu_index": None, "href": f"?run={row['id']}#studies"})
    except ImportError:
        pass  # Studies are not installed in this release.
    vla = root / "var/dozo/vla/runs"
    if vla.is_dir():
        from dozo.training import vla_runs
        for folder in vla.iterdir():
            try:
                item = vla_runs.record(folder)
            except Exception:  # An unreadable run must not hide the others.
                continue
            if item["state"] not in vla_runs.ACTIVE and not _recent(item.get("updated_at"), hours):
                continue
            indices = item.get("gpu_indices") or ([item["gpu_index"]] if item.get("gpu_index") is not None else [])
            out.append({"id": item["id"], "source": "vla", "kind": "Benchmark" if item.get("kind") == "benchmark" else "Training",
                        "title": item.get("label") or item["id"], "workspace": item.get("workspace"), "owner": item.get("owner"),
                        "state": "running" if item["state"] in vla_runs.ACTIVE else item["state"], "created_at": item.get("created_at"),
                        "started_at": item.get("started_at"), "finished_at": item.get("updated_at") if item["state"] not in vla_runs.ACTIVE else None,
                        "progress": None, "requests": {"gpus": max(1, len(indices)), "note": None}, "machine": LOCAL,
                        "gpu_index": indices[0] if indices else None, "href": f"?view=runs&job={item['id']}#training"})
    try:
        from dozo.training.queue import TrainingQueue
        for row in TrainingQueue(root).jobs(limit=50):
            if row["state"] not in ("queued", "running") and not _recent(row.get("updated_at"), hours):
                continue
            out.append({"id": row["id"], "source": "training", "kind": "Training", "title": f'Train {row.get("recipe") or "model"} · {row["epochs"]} epochs',
                        "workspace": None, "owner": None, "state": row["state"], "created_at": row["created_at"], "started_at": None,
                        "finished_at": row.get("updated_at") if row["state"] not in ("queued", "running") else None,
                        "progress": {"stage": "Epoch", "done": row.get("epoch") or 0, "total": row["epochs"]} if row["state"] == "running" else None,
                        "requests": {"gpus": 0 if row.get("compute_device") == "CPU" else 1, "note": row.get("compute_device")}, "machine": LOCAL,
                        "gpu_index": row.get("gpu_index"), "href": f"?view=runs&job={row['id']}#training"})
    except Exception:  # The training queue is optional on a fresh installation.
        pass
    try:
        from workbench_runs import current_job
        job, active, unidentified = current_job(root)
        if active or unidentified:
            out.append({"id": job.get("id") or "simulation", "source": "simulation", "kind": "Simulation", "title": job.get("label") or "Simulation run",
                        "workspace": job.get("workspace"), "owner": job.get("user"), "state": "running", "created_at": job.get("started_at") or job.get("created"),
                        "started_at": job.get("started_at"), "finished_at": None, "progress": None,
                        "requests": {"gpus": 1, "note": "exclusive GPU lease"}, "machine": LOCAL, "gpu_index": None, "href": "#runs"})
    except (OSError, ValueError, KeyError, ImportError):
        pass
    order = {"running": 0, "starting": 0, "queued": 1}
    out.sort(key=lambda j: (order.get(j["state"], 2), -(j.get("created_at") or 0)))
    position = 0
    for j in out:
        if j["state"] == "queued":
            position += 1
            j["position"] = position
    return out


def redact(rows, actor):
    """Another workspace's job shows its kind, state and the resources it holds, not its name or owner."""
    if actor.get("admin"):
        return rows
    mine = actor.get("workspace")
    return [j if j.get("workspace") in (None, mine) else {**j, "title": "Job in another workspace", "owner": None, "id": None, "href": None, "workspace": "other"}
            for j in rows]


def attach_processes(machine_rows, job_rows):
    """Name the local GPU processes that belong to a known job, by the run ID in their command line."""
    ids = [j["id"] for j in job_rows if j["state"] in ("running", "starting") and j.get("id")]
    for m in machine_rows:
        if m["id"] != LOCAL or not m["sample"]:
            continue
        for p in m["sample"]["processes"]:
            try:
                cmd = Path(f"/proc/{p['pid']}/cmdline").read_bytes().decode(errors="replace")
            except OSError:
                continue
            p["job"] = next((i for i in ids if i in cmd), None)


def _principal(h):
    with h.server.accounts.transaction(write=False) as db:
        actor = h.server.accounts._principal(db, session_token(h), touch=False)
    if not actor or not actor.get("workspace") and not actor.get("admin"):
        raise PermissionError("Sign in with a workspace to see compute.")
    return actor


def serve(h, path, actor):
    reg = registry(h.server)
    try:
        current = _principal(h)
        if current["user"] != actor["user"]:
            raise PermissionError("Sign in again.")
        admin = bool(current.get("admin"))
        if path == "/api/compute/state" and h.command in ("GET", "HEAD"):
            rows = machines(reg, admin)
            job_rows = jobs(h.server.launch_root, reg.config)
            attach_processes(rows, job_rows)
            return h.json_reply(200, {"machines": rows, "jobs": redact(job_rows, current), "can_manage": admin, "now": time.time(),
                                      "config": {k: reg.config[k] for k in ("heartbeat_s", "offline_after_s", "join_code_ttl_s", "kinds", "accepts")}})
        match = HISTORY.fullmatch(path)
        if match and h.command in ("GET", "HEAD"):
            return h.json_reply(200, {"machine": match.group(1), "points": reg.series(match.group(1))})
        if path == "/api/compute/machines" and h.command == "POST":
            if h.headers.get("X-Workcell-Action") != ACTION:
                return h.json_reply(403, {"error": "Use the Compute page to change machines."})
            if not admin:
                raise PermissionError("Platform administrator access is required to change machines.")
            body = request_body(h, reg.config["max_request_bytes"])
            action = body.get("action")
            if action == "create_join":
                if set(body) - {"action", "name", "kind", "rules"}:
                    raise ValueError("Unexpected fields.")
                result = reg.create_join(current["user"], body.get("name"), body.get("kind"), body.get("rules", {}))
            elif action in ("update", "pause"):
                if body.get("id") == LOCAL:
                    raise ValueError("The Simulation Computer is managed by its deployment.")
                if action == "update" and set(body) - {"action", "id", "revision", "name", "rules"}:
                    raise ValueError("Unexpected fields.")
                if action == "pause" and (set(body) != {"action", "id", "revision", "paused"} or type(body["paused"]) is not bool):
                    raise ValueError("Send the machine, its revision and paused true or false.")
                reg.change(body.get("id"), body.get("revision"), name=body.get("name"), rules=body.get("rules"), paused=body.get("paused"))
                result = {}
            elif action == "remove":
                if set(body) != {"action", "id", "confirmation"}:
                    raise ValueError("Send the machine and its ID as confirmation.")
                reg.remove(body["id"], body["confirmation"])
                result = {}
            else:
                raise ValueError("Unknown compute action.")
            with h.server.accounts.transaction() as db:
                h.server.accounts._audit(db, current["user"], "compute_" + action, str(body.get("id") or body.get("name")))
            return h.json_reply(200, {**result, "machines": machines(reg, True)})
        return h.json_reply(404 if h.command in ("GET", "HEAD") else 405, {"error": "Unknown compute route."})
    except KeyError:
        return h.json_reply(404, {"error": "This machine is not registered."})
    except PermissionError as error:
        return h.json_reply(403, {"error": str(error)})
    except Conflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, TypeError) as error:
        return h.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return h.json_reply(503, {"error": "Compute records are unavailable."})


def serve_agent(h, path):
    """Requests from machines: never with a browser cookie or origin."""
    if h.headers.get("Origin") or h.headers.get("Cookie"):
        return h.json_reply(403, {"error": "Machine routes do not accept browser requests."})
    if getattr(h.server, "gateway_role", None) != "research":
        return h.json_reply(404, {"error": "Unknown research route."})
    if not isinstance(h.connection, ssl.SSLSocket) and h.server.server_address[0] not in ("127.0.0.1", "::1"):
        # Keys travel in headers: accept them over TLS, or on loopback through an SSH tunnel.
        return h.json_reply(403, {"error": "Use the HTTPS research endpoint or an SSH tunnel to it."})
    if path == "/api/compute/agent.py" and h.command in ("GET", "HEAD"):
        return send_file(h, Path(agent.__file__), mime="text/x-python; charset=utf-8")
    reg = registry(h.server)
    try:
        if h.command != "POST":
            return h.json_reply(405, {"error": "Use POST."})
        body = request_body(h, reg.config["max_request_bytes"])
        if path == "/api/compute/agent/join":
            if set(body) - {"code", "hardware"}:
                raise ValueError("Send the join code and the hardware.")
            result = reg.join(body.get("code"), body.get("hardware"))
            with h.server.accounts.transaction() as db:
                h.server.accounts._audit(db, "machine", "compute_join", result["machine"])
            return h.json_reply(200, result)
        if path == "/api/compute/agent/heartbeat":
            auth = h.headers.get("Authorization", "")
            return h.json_reply(200, reg.heartbeat(auth[7:] if auth.startswith("Bearer ") else None, body))
        return h.json_reply(404, {"error": "Unknown machine route."})
    except PermissionError as error:
        return h.json_reply(401, {"error": str(error)})
    except Conflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, TypeError) as error:
        return h.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return h.json_reply(503, {"error": "Compute records are unavailable."})
