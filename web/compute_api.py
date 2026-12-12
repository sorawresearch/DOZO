"""Compute: every machine that runs DOZO work, what each job holds, and registration of new machines.

Session routes (signed-in members; changes need a platform administrator):
  GET  /api/compute/state                 machines with their latest sample, and the jobs of every queue
       ?part=machines                      the machines and the page settings, without reading any queue
       ?part=jobs                          the jobs, and which process on this host each running job holds
  GET  /api/compute/machines/<id>/history per-minute history of the last day; ?window=recent every report of the last five minutes
  GET  /api/compute/usage?days=7|14|30    GPU-hours by day, workspace and machine; add format=csv for a file
  POST /api/compute/machines              create_join · update · pause · remove · hold
  POST /api/compute/settings              save the night window and scheduled kinds against their revision
Machine routes (no browser session; the machine key or a join code):
  GET  /api/compute/agent.py              the agent script
  GET  /api/compute/agent/ca.pem          the gateway's public release CA, when it uses one
  POST /api/compute/agent/join            exchange a one-time code for a machine key
  POST /api/compute/agent/heartbeat       report a sample; the reply lists study runs placed on the machine
  POST /api/compute/agent/jobs/<run>/start|report|finish     run a placed study phase
  PUT  /api/compute/agent/jobs/<run>/files/<name>            upload one file the recipe wrote (X-Content-SHA256)
  GET  /api/compute/agent/jobs/<run>/parents/<phase>/<name>  a pinned file of a parent run, verified
  GET  /api/compute/agent/code/<sha256>.tar.gz               the code bundle a run names
"""
from collections import Counter
from concurrent.futures import Future
import csv
from datetime import date, timedelta
import gzip
import hashlib
from importlib.machinery import PathFinder
import io
import logging
import os
from pathlib import Path
import re
import sqlite3
import ssl
import sys
import tarfile
import threading
import time
from urllib.parse import parse_qs, urlsplit

from auth_routes import session_token
from json_request import request_body
from resource_catalog import ResourceCatalog
from site_config import site
from dozo.compute import agent
from dozo.compute.registry import EDITABLE, LOCAL, PLACED, Conflict, Registry, save_settings
from dozo.core.paths import CONFIG_DIR, PACKAGE_ROOT
from dozo.core.research_config import ConfigChanged, research_config
from dozo.data.integrity import IntegrityError, verified_copy
from workbench_http import send_file

ACTION = "compute"
HISTORY = re.compile(r"/api/compute/machines/([a-z0-9][a-z0-9-]{0,47})/history\Z")
JOB = re.compile(r"/api/compute/agent/jobs/(study-run-[0-9a-f]{32})/(?:(start|report|finish)|files/(.+)|parents/([a-z0-9][a-z0-9_-]{0,47})/(.+))\Z")
CODE = re.compile(r"/api/compute/agent/code/([0-9a-f]{64})\.tar\.gz\Z")
JOBS_AGENT = (0, 2)  # Agents from this version run placed study phases.
SECRET = re.compile(r"secret|credential|token|password|private|\.local\.", re.I)
_bundles = {}
_lock = threading.Lock()


def registry(server):
    """One registry per gateway, with a background sampler for the gateway host."""
    with _lock:
        reg = getattr(server, "compute_registry", None)
        if reg is None:
            reg = server.compute_registry = Registry(server.launch_root)
            reg.local_hardware = agent.hardware()
            sampler = agent.Sampler(agent.disk_paths(reg.config["local_disks"], server.launch_root))

            accounted = 0.0

            def sample():
                nonlocal accounted
                try:
                    reg.record(LOCAL, sampler.sample())
                except Exception as exc:  # A failed reading must not stop later ones.
                    logging.getLogger(__name__).warning("Local compute sample failed (%s)", type(exc).__name__)
                if time.time() - accounted >= 60:
                    accounted = time.time()
                    try:
                        account_jobs(reg, server.launch_root)
                        reg.local_hardware = agent.hardware()  # Addresses change with DHCP and VPNs.
                    except Exception as exc:
                        logging.getLogger(__name__).warning("Compute accounting refresh failed (%s)", type(exc).__name__)

            if hasattr(server, "start_poller"):
                server.start_poller("compute-local-sampler", sample, lambda: reg.config["heartbeat_s"])
        return reg


def _status(sample, config, paused=False):
    if sample is None or time.time() - sample["time"] > config["offline_after_s"]:
        return "offline"
    return "paused" if paused else "online"


def machines(reg, admin, config=None, *, workspace=None):
    if config is None:
        config = reg.config
    local = reg.latest(LOCAL)
    hardware = reg.local_hardware
    if hardware and not admin:
        hardware = {**hardware, "interfaces": []}
    rows = [{"id": LOCAL, "name": site()["labels"]["research"], "kind": "server", "builtin": True, "status": _status(local, config),
             "hardware": hardware, "sample": local, "rules": {"accepts": ["training", "studies", "simulation"], "workspaces": "all",
             "max_jobs": 1, "keep_free_gb": 0, "availability": "always", "note": "Runs this gateway."}, "paused": False, "revision": None,
             "created_by": None, "created_at": None, "last_seen": local["time"] if local else None}]
    for m in reg.machines():
        sample = reg.latest(m["id"])
        allowed = m["rules"]["workspaces"]
        if not admin and allowed != "all" and workspace not in allowed and m.get("hardware"):
            m = {**m, "hardware": {**m["hardware"], "interfaces": []}}
        rows.append({**m, "builtin": False, "status": _status(sample, config, m["paused"]), "sample": sample,
                     "last_seen": sample["time"] if sample else m["last_seen"], "created_by": m["created_by"] if admin else None})
    return rows


def _recent(ts, hours):
    return ts is not None and time.time() - ts < hours * 3600


def account_jobs(reg, root):
    """Commit native numerical claims and their event cursor together with the other queues."""
    from dozo.training.queue import TrainingQueue
    config = reg.config
    before = reg.numerical_cursor()
    attempts, cursor = TrainingQueue(root).usage_attempts(before, time.time() - config["usage_retention_days"] * 86400)
    reg.account(jobs(root, config, numerical=attempts), numerical_cursor=(before, cursor))


def _scan_jobs(root, hours, numerical=None, *, dashboard=False):
    """Collect native records without applying any account or workspace permissions."""
    root, out = Path(root), []
    study_jobs_unavailable = False
    try:
        from dozo.robot_learning.evaluation import study_runs
        for folder, row in study_runs.run_records(root, include_linked_root=True):
            waiting = row["state"] == study_runs.WAITING  # Admitted and pinned; starts when its sweep or study has room.
            if row["state"] not in study_runs.ACTIVE and not waiting and not _recent(row.get("finished_at"), hours):
                continue
            phase = study_runs.phase_title(row)
            progress = study_runs.read_progress(folder) if row["state"] == "running" else None
            out.append({"id": row["id"], "source": "study", "kind": "Study", "title": f'{row.get("title") or row["study_id"]} · {phase}',
                        "workspace": row["workspace"], "owner": row.get("actor"), "state": "queued" if waiting else row["state"], "created_at": row["created_at"],
                        "started_at": row.get("started_at"), "finished_at": row.get("finished_at"), "progress": progress,
                        "requests": {"gpus": 1 if row.get("needs_gpu") else 0, "note": "GPU" if row.get("needs_gpu") else "CPU only, GPU hidden"},
                        "machine": "" if waiting else (row.get("remote") or {}).get("machine") or LOCAL, "gpu_index": None,
                        "href": f"?run={row['id']}#studies"})
    except ImportError:
        pass  # Studies are not installed in this release.
    except OSError:
        if not dashboard:
            raise  # Placement and accounting need a complete occupancy scan.
        out.clear()  # Discard any partial Study listing.
        study_jobs_unavailable = True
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
                        "title": item.get("label") or item["id"], "_parent": item.get("parent_id") if item.get("kind") == "benchmark" else None,
                        "workspace": None, "owner": None,
                        "state": "running" if item["state"] in vla_runs.ACTIVE else item["state"], "created_at": item.get("created_at"),
                        "started_at": item.get("started_at"), "finished_at": item.get("updated_at") if item["state"] not in vla_runs.ACTIVE else None,
                        "progress": None, "requests": {"gpus": max(1, len(indices)), "note": None}, "machine": LOCAL,
                        "gpu_indices": indices, "gpu_index": indices[0] if indices else None, "href": f"?view=runs&job={item['id']}#training"})
    try:
        from dozo.training.queue import TrainingQueue
        if numerical is None:
            numerical = TrainingQueue(root).compute_jobs(time.time() - hours * 3600)
        for row in numerical:
            out.append({"id": row["id"], "source": "training", "kind": "Training", "title": f'Train {row.get("recipe") or "model"} · {row["epochs"]} epochs',
                        "workspace": None, "owner": None, "state": row["state"], "created_at": row["created_at"], "started_at": row.get("meter_start"),
                        "_meter_id": row.get("meter_id"),
                        "finished_at": row.get("stop", row.get("updated_at")) if row["state"] not in ("queued", "running") else None,
                        "progress": {"stage": "Epoch", "done": row.get("epoch") or 0, "total": row["epochs"]} if row["state"] == "running" else None,
                        "requests": {"gpus": 0 if row.get("compute_device") == "CPU" else 1, "note": row.get("compute_device")}, "machine": LOCAL,
                        "gpu_index": row.get("gpu_index"), "href": f"?view=runs&job={row['id']}#training"})
    except Exception:  # The training queue is optional on a fresh installation.
        pass
    try:
        from workbench_runs import current_job
        job, active, unidentified = current_job(root)
        if active or unidentified:
            # A simulation started outside the Workbench holds the lease without a run record of its own.
            job = job if active and not unidentified else {}
            out.append({"id": job.get("id"), "source": "simulation", "kind": "Simulation", "title": job.get("label") or "Simulation run",
                        "workspace": job.get("workspace"), "owner": job.get("user"), "state": "running", "created_at": job.get("started_at") or job.get("created"),
                        "started_at": job.get("started_at"), "finished_at": None, "progress": None,
                        "requests": {"gpus": 1, "note": "exclusive GPU lease"}, "machine": LOCAL, "gpu_index": None, "href": "#runs"})
    except (OSError, ValueError, KeyError, ImportError):
        pass
    return out, study_jobs_unavailable


def jobs(root, config, *, numerical=None):
    """Accounting and placement always need a new scan."""
    rows, _ = _scan_jobs(root, config["recent_jobs_h"], numerical)
    return _assign_jobs(root, rows)


def dashboard_jobs(server, config):
    """Share only an in-flight scan. Re-read grants and order a private copy per request."""
    hours = config["recent_jobs_h"]
    with _lock:
        pending = getattr(server, "dashboard_scans", None)
        if pending is None:
            pending = server.dashboard_scans = {}
        scan = pending.get(hours)
        if scan is None:
            scan = pending[hours] = Future()
            owner = True
        else:
            owner = False
    if owner:
        try:
            scan.set_result(_scan_jobs(server.launch_root, hours, dashboard=True))
        except BaseException as error:
            scan.set_exception(error)
            raise
        finally:
            with _lock:
                del pending[hours]
    rows, study_jobs_unavailable = scan.result()
    return _assign_jobs(server.launch_root, [row.copy() for row in rows]), study_jobs_unavailable


def _assign_jobs(root, out):
    native = [(j, "run" if j["source"] == "simulation" else j["source"])
              for j in out if j["source"] in ("training", "vla", "simulation") and j.get("id")]
    if native:
        keys = {(kind, j["id"]) for j, kind in native}
        keys.update(("vla", j["_parent"]) for j, _ in native if j.get("_parent"))
        grants = ResourceCatalog(root).job_grants(keys)
        for j, kind in native:
            grant = grants.get((kind, j["id"])) or {}
            parent_id = j.pop("_parent", None)
            parent = grants.get(("vla", parent_id)) or {}
            j.update(workspace=grant.get("workspace"), owner=grant.get("owner"),
                     _restricted=bool(grant.get("archived") or j["kind"] == "Benchmark" and
                                      (not parent_id or parent.get("archived") or
                                       parent.get("workspace") != grant.get("workspace"))))
    order = {"running": 0, "starting": 0, "queued": 1}
    out.sort(key=lambda j: (order.get(j["state"], 2), -(j.get("created_at") or 0), j["source"], j.get("id") or ""))
    position = 0
    for j in out:
        if j["state"] == "queued":
            position += 1
            j["position"] = position
    return out


def _version(text):
    try:
        return tuple(int(x) for x in str(text).split(".")[:2])
    except ValueError:
        return (0, 0)


def in_night_window(config, now=None):
    """Whether a machine marked for nights and weekends may take new work now, in the gateway's local time."""
    window, moment = config["night_window"], time.localtime(now)
    if window["weekends"] and moment.tm_wday >= 5:
        return True
    start, end, hour = window["start_hour"], window["end_hour"], moment.tm_hour
    return start <= hour < end if start < end else hour >= start or hour < end


def placement_snapshot(server, job_rows=None):
    """One request's machine rules, samples and occupancy. Actual placement always takes a fresh snapshot."""
    reg = registry(server)
    hold, config = reg.hold()["on"], reg.config
    rows = job_rows if job_rows is not None else jobs(server.launch_root, config)
    active = Counter(j["machine"] for j in rows if j["state"] in ("queued", "running", "starting"))
    machine_rows = [(m, reg.latest(m["id"])) for m in reg.machines()]
    return hold, config, active, machine_rows


def candidates(server, workspace, needs_gpu, job_rows=None, gpu_memory_gb=None, now=None):
    return placement_candidates(placement_snapshot(server, job_rows), workspace, needs_gpu, gpu_memory_gb, now)


def placement_candidates(snapshot, workspace, needs_gpu, gpu_memory_gb=None, now=None):
    """Named and automatic placement eligibility for a study in this workspace."""
    hold, config, active, machine_rows = snapshot
    window = config["night_window"]
    out = []
    for m, sample in machine_rows:
        rules = m["rules"]
        gpus = (sample or {}).get("gpus") or []
        status = _status(sample, config, m["paused"])
        reserve = rules["keep_free_gb"] * 2**30
        free = [max(0, (g.get("memory_total") or 0) - (g.get("memory_used") or 0) - reserve) for g in gpus]
        best = max(free, default=0)
        need = (gpu_memory_gb or 0) * 2**30
        reason = ("New jobs are held on every machine." if hold else
                  "Studies are not scheduled on registered machines." if "studies" not in config["scheduled"] else
                  "Not answering." if status == "offline" else
                  "Not taking new jobs." if status == "paused" else
                  "Not set up for studies." if "studies" not in rules["accepts"] else
                  "Not open to this workspace." if rules["workspaces"] != "all" and workspace not in rules["workspaces"] else
                  "Has no GPU." if needs_gpu and not gpus else
                  "Update the agent to run studies." if _version((m["hardware"] or {}).get("agent")) < JOBS_AGENT else
                  f"Already running {active[m['id']]} of {rules['max_jobs']} jobs." if active[m["id"]] >= rules["max_jobs"] else
                  (f"Available nights{' and weekends' if window['weekends'] else ''} "
                   f"({window['start_hour']:02d}:00–{window['end_hour']:02d}:00).")
                  if rules["availability"] == "nights" and not in_night_window(config, now) else
                  f"Needs {gpu_memory_gb:g} GB free on one GPU; {best / 2**30:.1f} GB is free after the {rules['keep_free_gb']:g} GB reserve."
                  if needs_gpu and need and best < need else
                  f"No GPU memory is free after the {rules['keep_free_gb']:g} GB reserve." if needs_gpu and best <= 0 else None)
        load = sum(g.get("util") or 0 for g in gpus) / len(gpus) if gpus else 0
        out.append({"id": m["id"], "name": m["name"], "kind": m["kind"], "gpus": len(gpus), "active": active[m["id"]],
                    "max_jobs": rules["max_jobs"], "load": round(load, 1), "availability": rules["availability"],
                    "gpu_free_gb": round(best / 2**30, 1),
                    "gpu_memory": [{"index": g.get("index"), "used_gb": round((g.get("memory_used") or 0) / 2**30, 1),
                                    "total_gb": round((g.get("memory_total") or 0) / 2**30, 1)} for g in gpus],
                    "available": reason is None, "auto": reason is None and rules["availability"] != "manual", "reason": reason})
    return out


def place(server, workspace, entry, choice):
    """Choose the machine for a study run: a named one, or with "auto" the least busy one that can take it."""
    rows = candidates(server, workspace, entry["needs_gpu"], gpu_memory_gb=entry.get("gpu_memory_gb"))
    if choice == "auto":
        ready = sorted((r for r in rows if r["auto"]), key=lambda r: (r["active"] / r["max_jobs"], r["load"], -r["gpu_free_gb"]))
        if not ready:
            raise ValueError(f"No registered machine can take this run now. Run it on {site()['labels']['research']} or try later.")
        chosen = ready[0]
    else:
        chosen = next((r for r in rows if r["id"] == choice), None)
        if chosen is None:
            raise ValueError("That machine is not registered.")
        if not chosen["available"]:
            raise ValueError(f"{chosen['name']} cannot take this run: {chosen['reason']}")
    return {"machine": chosen["id"], "silence_s": registry(server).config["job_silence_s"]}


def bundle(root, module):
    """A deterministic archive of the code a study recipe runs: the dozo package, the recipe's package and configs.

    Only Python sources and JSON travel; names that look like credentials or local overrides are left out.
    Returns the SHA-256 and size of the archive, cached under var/dozo/compute/code.
    """
    from dozo.robot_learning.evaluation import study_runs
    top = module.split(".")[0]
    revision = study_runs.code_revision(module)
    key = (top, revision["revision"]) if revision and not revision["dirty"] else None
    cache = Path(root) / "var/dozo/compute/code"
    if key in _bundles and (cache / f"{_bundles[key]['sha256']}.tar.gz").is_file():
        return _bundles[key]
    sources = [("dozo", PACKAGE_ROOT / "dozo"), ("configs", CONFIG_DIR)]
    if top != "dozo":
        search = [str(PACKAGE_ROOT), *filter(None, os.environ.get("PYTHONPATH", "").split(os.pathsep)), *sys.path]
        spec = PathFinder.find_spec(top, search)
        if spec is None or not spec.origin or spec.origin in ("built-in", "frozen"):
            raise ValueError(f"The recipe module {module} is not installed on the gateway.")
        origin = Path(spec.origin)
        sources.append((top, origin.parent) if spec.submodule_search_locations else (origin.name, origin))
    files = []
    for name, path in sources:
        if path.is_file():
            files.append((name, path))
            continue
        for f in sorted(path.rglob("*")):
            parts = f.relative_to(path).parts
            if (f.suffix not in (".py", ".json") or not f.is_file() or SECRET.search(f.name)
                    or f.name == "workbench.overrides.json"
                    or (path == CONFIG_DIR and parts[:2] == ("robot_learning", "extensions"))
                    or any(x.startswith(".") or x in ("__pycache__", "node_modules") for x in parts)):
                continue
            source = f
            if f.is_symlink():
                # A deployed profile may name a curated example. Ship its bytes at the profile path.
                source = f.resolve(strict=True)
                if (path != CONFIG_DIR or f.suffix != ".json" or source.suffix != ".json"
                        or not source.is_relative_to((CONFIG_DIR.parent / "examples").resolve())
                        or SECRET.search(source.name) or source.name == "workbench.overrides.json"):
                    continue
            files.append((f"{name}/{f.relative_to(path).as_posix()}", source))
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as packed, tarfile.open(fileobj=packed, mode="w", format=tarfile.GNU_FORMAT) as tar:
        for name, path in files:
            data = path.read_bytes()
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), 0o644, 0
            tar.addfile(info, io.BytesIO(data))
    data = buffer.getvalue()
    result = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}
    cache.mkdir(parents=True, exist_ok=True)
    target = cache / f"{result['sha256']}.tar.gz"
    if not target.is_file():
        partial = cache / f".{result['sha256']}.{os.getpid()}-{threading.get_ident()}"
        partial.write_bytes(data)
        os.replace(partial, target)
    if key:
        _bundles[key] = result
    return result


def redact(rows, actor):
    """Another workspace's job shows its kind, state and the resources it holds, not its name or owner."""
    projected = []
    for job in rows:
        workspace = job.get("workspace")
        visible = (bool(actor.get("admin")) or workspace == actor.get("workspace")) if workspace else (
            actor.get("admin") and actor.get("workspace") == "legacy")
        if visible and not job.get("_restricted") and job.get("id"):
            projected.append({k: v for k, v in job.items() if not k.startswith("_")})
        else:
            projected.append({**{k: job.get(k) for k in ("kind", "source", "state", "machine", "gpu_index")},
                              "title": "Job in another workspace", "workspace": "other", "owner": None, "id": None,
                              "href": None, "progress": None, "created_at": None, "started_at": None, "finished_at": None,
                              "requests": {"gpus": job["requests"]["gpus"], "note": None}})
    return projected


def process_jobs(machine_rows, job_rows):
    """The running job each process on this host belongs to, keyed by its process ID."""
    ids = [j["id"] for j in job_rows if j["state"] in ("running", "starting") and j.get("id")]
    owners = {}
    for machine in machine_rows:
        if machine["id"] != LOCAL or not ids or not machine["sample"]:
            continue
        for process in machine["sample"]["processes"]:
            try:
                cmd = Path(f"/proc/{process['pid']}/cmdline").read_bytes().decode(errors="replace")
            except OSError:
                continue
            job = next((i for i in ids if i in cmd), None)
            if job:
                owners[str(process["pid"])] = job
    return owners


def attach_processes(machine_rows, job_rows, admin=False, owners=None):
    """Project each process into this response without modifying shared telemetry.
    Without job rows, a process is unattributed and a non-administrator sees no label: the jobs read attributes it."""
    owners = process_jobs(machine_rows, job_rows) if owners is None else owners
    for machine in machine_rows:
        sample = machine["sample"]
        if not sample:
            continue
        processes = []
        for process in sample["processes"]:
            job = owners.get(str(process["pid"])) if machine["id"] == LOCAL else None
            p = {**process, "job": job}
            if not admin and job is None:
                p.update(label=None, name=None)
            processes.append(p)
        machine["sample"] = {**sample, "processes": processes}


USAGE_DAYS = (7, 14, 30)


def usage_report(reg, days, workspace=None, now=None):
    """GPU-hours of the last `days` local days, by day, workspace and machine.

    With a workspace only its runs count. A run held over midnight is split between the days; its
    sampled, busy and idle time count in proportion to the part inside the window.
    """
    now = time.time() if now is None else now
    today = date.fromtimestamp(now)
    dates = [today - timedelta(days=days - 1 - i) for i in range(days)]
    bounds = [time.mktime(d.timetuple()) for d in dates] + [now]
    names = {LOCAL: site()["labels"]["research"], **{m["id"]: m["name"] for m in reg.machines()}}
    cells, sampled, busy, idle = {}, 0.0, 0.0, 0.0
    legacy = 0
    for r in reg.usage(bounds[0], workspace, until=now):
        held_s = (min(r["end"], now) - max(r["start"], bounds[0])) * r["gpus"]
        legacy += int(r["legacy_record"] and r["sampled_s"] < held_s)
        for i in range(days):
            overlap = min(r["end"], bounds[i + 1]) - max(r["start"], bounds[i])
            if overlap > 0:
                key = (i, r["workspace"] or "", r["machine"])
                cells[key] = cells.get(key, 0) + overlap * r["gpus"] / 3600
        sampled += r["sampled_s"]
        busy += r["busy_s"]
        idle += r["idle_s"]
    total, by_machine = Counter(), Counter()
    for (_, ws, m), h in cells.items():
        total[ws, m] += h
        by_machine[m] += h
    workspaces = sorted({ws for _, ws, _ in cells})
    return {"window_days": days, "from": bounds[0], "until": now, "retention_days": reg.config["usage_retention_days"],
            "all_workspaces": workspace is None, "workspaces": workspaces,
            "machines": [{"id": m, "name": names.get(m, m), "hours": round(h, 2)} for m, h in by_machine.most_common()],
            "days": [{"date": d.isoformat(), "weekend": d.weekday() >= 5,
                      "hours": {ws: round(sum(h for (i, w, _), h in cells.items() if i == n and w == ws), 2) for ws in workspaces}}
                     for n, d in enumerate(dates)],
            "cells": [{"workspace": ws, "machine": m, "hours": round(h, 2)} for (ws, m), h in sorted(total.items())],
            "total_hours": round(sum(by_machine.values()), 2), "sampled_hours": round(sampled / 3600, 2), "legacy_unverified_jobs": legacy,
            "busy_percent": round(100 * busy / sampled, 1) if sampled else None, "idle_hours": round(idle / 3600, 2),
            "daily": [{"date": dates[i].isoformat(), "workspace": ws, "machine": m, "machine_name": names.get(m, m), "hours": round(h, 3)}
                      for (i, ws, m), h in sorted(cells.items())]}


def _csv(report):
    """One row per day, workspace and machine. A cell that a spreadsheet would read as a formula is quoted as text."""
    text = lambda v: "'" + v if isinstance(v, str) and v[:1] in ("=", "+", "-", "@") else v
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["date", "workspace", "machine", "machine_name", "gpu_hours"])
    for row in report["daily"]:
        writer.writerow([row["date"], text(row["workspace"]), row["machine"], text(row["machine_name"]), f'{row["hours"]:.3f}'])
    return out.getvalue().encode()


def _principal(h):
    with h.server.accounts.transaction(write=False) as db:
        actor = h.server.accounts._principal(db, session_token(h), touch=False)
    if not actor or not actor.get("workspace") and not actor.get("admin"):
        raise PermissionError("Sign in with a workspace to see compute.")
    return actor


def serve(h, path, actor):
    reg = registry(h.server)
    try:
        current = actor if h.command in ("GET", "HEAD") else _principal(h)
        if not current.get("workspace") and not current.get("admin"):
            raise PermissionError("Sign in with a workspace to see compute.")
        if current["user"] != actor["user"]:
            raise PermissionError("Sign in again.")
        admin = bool(current.get("admin"))
        if path == "/api/compute/state" and h.command in ("GET", "HEAD"):
            # The Machines and Jobs panels read their own part, so neither waits on the other.
            part = parse_qs(urlsplit(h.path).query).get("part", [""])[0]
            if part not in ("", "machines", "jobs"):
                raise ValueError("Read part=machines, part=jobs or the whole state.")
            config = reg.config
            rows = machines(reg, admin, config, workspace=current.get("workspace"))
            body = {"can_manage": admin, "now": time.time()}
            if part != "machines":
                jobs_found, body["study_jobs_unavailable"] = dashboard_jobs(h.server, config)
                job_rows = redact(jobs_found, current)
                owners = process_jobs(rows, job_rows)
                body["jobs"] = job_rows
                if part == "jobs":
                    local = next((m["sample"] for m in rows if m["id"] == LOCAL), None)
                    return h.json_reply(200, {**body, "processes": owners,
                                              "process_sample_time": local["time"] if local else None})
            attach_processes(rows, [] if part else job_rows, admin, {} if part else owners)
            authority, moment = gateway_ca(h.server.launch_root), time.localtime()
            return h.json_reply(200, {**body, "machines": rows, "hold": reg.hold(),
                                      "clock": {"weekday": moment.tm_wday, "hour": moment.tm_hour, "minute": moment.tm_min},
                                      "ca_fingerprint": authority["fingerprint"] if authority else None,
                                      "config": {**{k: config[k] for k in ("heartbeat_s", "offline_after_s", "join_code_ttl_s", "kinds", "accepts",
                                                                               "scheduled", "night_window", "revision", "history_minutes", "job_silence_s",
                                                                               "max_upload_bytes", "max_machines", "usage_retention_days")},
                                                 "placed": list(PLACED)}})
        if path == "/api/compute/usage" and h.command in ("GET", "HEAD"):
            query = parse_qs(urlsplit(h.path).query)
            days = query.get("days", ["14"])[0]
            if days not in [str(d) for d in USAGE_DAYS]:
                raise ValueError("Show 7, 14 or 30 days of usage.")
            report = usage_report(reg, int(days), None if admin else current["workspace"])
            if query.get("format") == ["csv"]:
                data = _csv(report)
                h.send_response(200)
                h.send_header("Content-Type", "text/csv; charset=utf-8")
                h.send_header("Content-Length", str(len(data)))
                h.send_header("Cache-Control", "no-store")
                h.send_header("Content-Disposition", f'attachment; filename="dozo-gpu-hours-{days}d-{date.today().isoformat()}.csv"')
                h.end_headers()
                if h.command != "HEAD":
                    h.wfile.write(data)
                return None
            del report["daily"]
            return h.json_reply(200, report)
        if path == "/api/compute/settings" and h.command == "POST":
            if h.headers.get("X-Workcell-Action") != ACTION:
                return h.json_reply(403, {"error": "Use the Compute page to change placement rules."})
            if not admin:
                raise PermissionError("Platform administrator access is required to change placement rules.")
            body = request_body(h, reg.config["max_request_bytes"])
            if not isinstance(body, dict) or "revision" not in body or set(body) - {"revision", *EDITABLE}:
                raise ValueError("Send the revision you edited and the night window or scheduled kinds.")
            saved = save_settings(h.server.launch_root, body["revision"], {k: body[k] for k in EDITABLE if k in body})
            with h.server.accounts.transaction() as db:
                h.server.accounts._audit(db, current["user"], "compute_settings", saved["revision"][:12])
            return h.json_reply(200, {"config": {k: saved[k] for k in ("night_window", "scheduled", "revision")}})
        match = HISTORY.fullmatch(path)
        if match and h.command in ("GET", "HEAD"):
            recent = parse_qs(urlsplit(h.path).query).get("window") == ["recent"]
            return h.json_reply(200, {"machine": match.group(1), "points": reg.series(match.group(1), recent)})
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
                    raise ValueError(f"{site()['labels']['research']} is managed by its deployment.")
                if action == "update" and set(body) - {"action", "id", "revision", "name", "rules"}:
                    raise ValueError("Unexpected fields.")
                if action == "pause" and (set(body) != {"action", "id", "revision", "paused"} or type(body["paused"]) is not bool):
                    raise ValueError("Send the machine, its revision and paused true or false.")
                reg.change(body.get("id"), body.get("revision"), name=body.get("name"), rules=body.get("rules"), paused=body.get("paused"))
                result = {}
            elif action == "hold":
                if set(body) != {"action", "hold"}:
                    raise ValueError("Send hold true or false.")
                reg.set_hold(current["user"], body["hold"])
                result = {"hold": reg.hold()}
            elif action == "remove":
                if set(body) != {"action", "id", "confirmation"}:
                    raise ValueError("Send the machine and its ID as confirmation.")
                from dozo.robot_learning.evaluation import study_runs
                reg.remove(body["id"], body["confirmation"])
                study_runs.remote_removed(h.server.launch_root, body["id"])
                result = {}
            else:
                raise ValueError("Unknown compute action.")
            with h.server.accounts.transaction() as db:
                h.server.accounts._audit(db, current["user"], "compute_" + action, str(body.get("id") or body.get("name") or body.get("hold")))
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
    if path == "/api/compute/agent/ca.pem" and h.command in ("GET", "HEAD"):
        authority = gateway_ca(h.server.launch_root)
        if authority is None:
            return h.json_reply(404, {"error": "This gateway uses a publicly trusted certificate."})
        return send_file(h, authority["path"], mime="application/x-pem-file")
    reg = registry(h.server)
    try:
        if JOB.fullmatch(path) or CODE.fullmatch(path):
            return _serve_job(h, reg, path)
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
            reply = reg.heartbeat(_key(h), body)
            from dozo.robot_learning.evaluation import study_runs
            reply["jobs"] = study_runs.remote_assignments(h.server.launch_root, reply["machine"])
            return h.json_reply(200, reply)
        return h.json_reply(404, {"error": "Unknown machine route."})
    except PermissionError as error:
        return h.json_reply(401, {"error": str(error)})
    except Conflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, TypeError) as error:
        return h.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return h.json_reply(503, {"error": "Compute records are unavailable."})


def gateway_ca(root):
    """The release CA a new machine must trust, with its SHA-256 fingerprint, or None for a provided certificate."""
    try:
        from lab_tls import ingress
        if ingress(root)[0]["mode"] != "release_ca":
            return None
    except (OSError, ValueError, KeyError):
        return None
    path = Path(root) / "var/dozo/private/pki/authority/root.crt"
    if not path.is_file():
        return None
    der = ssl.PEM_cert_to_DER_cert(path.read_text())
    digest = hashlib.sha256(der).hexdigest().upper()
    return {"path": path, "fingerprint": ":".join(digest[i:i + 2] for i in range(0, 64, 2))}


def _key(h):
    auth = h.headers.get("Authorization", "")
    return auth[7:] if auth.startswith("Bearer ") else None


def _serve_job(h, reg, path):
    """A placed study run, driven by the agent of the machine it was placed on."""
    from dozo.robot_learning.evaluation import study_runs
    machine, root = reg.authenticate(_key(h)), h.server.launch_root
    try:
        code = CODE.fullmatch(path)
        if code:
            target = Path(root) / "var/dozo/compute/code" / f"{code[1]}.tar.gz"
            if h.command not in ("GET", "HEAD") or not target.is_file():
                raise KeyError(code[1])
            return send_file(h, target, mime="application/gzip")
        run, action, name, phase, parent = JOB.fullmatch(path).groups()
        if parent:
            if h.command not in ("GET", "HEAD"):
                return h.json_reply(405, {"error": "Use GET."})
            source, expected = study_runs.remote_parent_file(root, machine, run, phase, parent)
            with verified_copy(source, expected, research_config().api) as stream:
                return send_file(h, source, verified_stream=stream)
        if name:
            if h.command != "PUT":
                return h.json_reply(405, {"error": "Use PUT."})
            length = int(h.headers.get("Content-Length", "-1"))
            study_runs.remote_file(root, machine, run, name, h.rfile, length, h.headers.get("X-Content-SHA256"), reg.config["max_upload_bytes"])
            return h.json_reply(201, {"name": name, "sha256": h.headers.get("X-Content-SHA256"), "size": length})
        if h.command != "POST":
            return h.json_reply(405, {"error": "Use POST."})
        body = request_body(h, 2 << 20)
        if action == "start":
            spec = study_runs.remote_start(root, machine, run, body.get("claim"))
            try:
                sha = spec.pop("pinned_bundle")
                expected = spec.pop("admitted_code") or {}
                if not sha:
                    candidate = bundle(root, spec["module"])
                    if expected.get("source") in ("checkout-runtime", "installed-runtime"):
                        observed = study_runs.code_revision(spec["module"]) or {}
                        if observed.get("revision") != expected["revision"]:
                            raise ValueError("The recipe sources changed after this run was admitted.")
                    sha = study_runs.remote_code(root, machine, run, candidate["sha256"])
                path = Path(root) / "var/dozo/compute/code" / f"{sha}.tar.gz"
                spec["code"] = {"sha256": sha, "size": path.stat().st_size}
            except Exception as exc:  # Without code the run cannot start; say why on the run.
                study_runs.remote_finish(root, machine, run, None, problem=f"The code bundle could not be built: {exc}")
                raise ValueError(f"The code bundle could not be built: {exc}") from exc
            return h.json_reply(200, spec)
        if action == "report":
            if set(body) - {"progress", "log", "log_offset", "log_b64"}:
                raise ValueError("Send progress and log output.")
            return h.json_reply(200, study_runs.remote_report(root, machine, run, body.get("progress"), body.get("log"), body.get("log_offset"), body.get("log_b64")))
        problem = body.get("problem")
        if set(body) - {"exit_code", "stopped", "problem", "artifacts", "runtime", "log_bytes"} or body.get("stopped") not in (None, "cancelled", "timeout") \
                or problem is not None and (not isinstance(problem, str) or len(problem) > 300):
            raise ValueError("Send the exit code, stopped when the gateway asked the run to stop, and a short problem when the agent failed.")
        job = study_runs.remote_finish(root, machine, run, body.get("exit_code"), body.get("stopped"), problem or None,
                                       body.get("artifacts"), body.get("runtime"), body.get("log_bytes"))
        return h.json_reply(200, {"state": job["state"], "reason": job["reason"], "message": job.get("message"),
                                  "delivery_receipt": job["remote"].get("delivery_receipt")})
    except (KeyError, FileNotFoundError):
        return h.json_reply(404, {"error": "Unknown run or file for this machine."})
    except (ConfigChanged, IntegrityError) as error:
        return h.json_reply(409, {"error": str(error)})
