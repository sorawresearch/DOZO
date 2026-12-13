"""Manage web simulation records while preserving their native logs and artifacts."""

import fcntl
import hashlib
import json
import os
import re
import stat
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from site_config import site
from dozo.data.integrity import IntegrityError, digest_json, verified_copy
from dozo.core.research_config import research_config
from dozo.simulation.recording import ARTIFACTS, load_receipt, replay_name, verified_result

from access_gateway import research_can_edit
from policy_diagnostics import policy_diagnostics
from workbench_http import send_file
from workbench_native import (CLI_ID, cli_folder, identify_cli,
                              read, regular as _file, stat_as as _stat, unfinalized_update)

RUN = r"web-(isaac-grasp|mujoco|workcell|agentic|policy|preview)-[0-9a-f]{12}"

RECORD_ID = rf"(?:{RUN}|{CLI_ID})"
VIEWS = ("frame", "reference", "real", "left-wrist", "right-wrist", "hover")

def simulator(preset):
    if preset in ("isaac-grasp", "workcell"):
        return "isaac"
    return "mujoco" if preset == "mujoco" else "robodojo"


def _within(folder, path):
    try:
        path.resolve().relative_to(folder.resolve())
        return True
    except (ValueError, OSError, RuntimeError):
        return False


def _lock_held(path):
    """A web child inherits the lease, even across preview-server restarts."""
    try:
        with path.open("rb") as lease:
            try:
                fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
    except FileNotFoundError:
        pass
    return False


def current_job(root):
    logs = root / "logs"
    web_writer = _lock_held(logs / "web-simulation.lock")
    job = read(logs / "web-simulation.json")
    if not web_writer and job.get("state") in ("starting", "running"):
        job["state"] = "interrupted"
    # A CLI simulation/observer also holds a lease but has no web run ID.
    unidentified = ((web_writer and not re.fullmatch(RUN, str(job.get("id", ""))))
                    or (not web_writer and any(_lock_held(logs / name) for name in
                                              ("simulation-gpu.lock", "simulation-preview.lock"))))
    return job, web_writer, unidentified


@contextmanager
def index_lock(logs):
    """Serialize short index edits and new ID registration, never a whole experiment."""
    with (logs / "web-run-library.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def web_report(root, run_id, current):
    path = root / "logs" / (run_id + ".json")
    if _file(path):
        report = read(path)
        if not report:
            return {"recording_error": "The per-run report is unreadable."}
    elif path.is_symlink() or _file(root / "logs" / (run_id + ".launch.json")):
        return {"recording_error": "The pinned run is missing its per-run report."}
    else:
        report = {}
    if current[0].get("id") == run_id:
        # Prefer the per-run terminal record over an earlier global pointer.
        if report.get("state") not in ("finished", "failed"):
            report.update(current[0])
    return report


def record(root, run_id, current, result=None, report=None):
    """Combine existing native outputs with optional reports from newer launches."""
    archives = root / "var/runs"
    if run_id.startswith("cli~"):
        folder = cli_folder(archives, run_id)
        if folder is None:
            return None
        result_path = folder / "result.json"
        result_info = _file(result_path)
        if result is None:
            result = read(result_path) if result_info else {}
        identity = identify_cli(folder, result)
        if identity is None:
            return None
        preset, task, method = identity
        error = result.get("error")
        outcome = result.get("termination_reason") or result.get("status") or ("policy_error" if error and preset == "policy" else error)
        if result:
            state = "failed" if result.get("error") or result.get("status") == "runtime_error" else "finished"
            updated_at = result_info.st_mtime if result_info else 0
        else:
            state = "unfinalized"
            updated_at = unfinalized_update(folder)
            native_result = folder / "sim/native_result.json"
            if _file(native_result):
                native = read(native_result)
                outcome = native.get("reason") or native.get("status")
        # Older direct CLI runs may have no service lease. Briefly protect
        # archives that are still acquiring files, including fresh camera frames.
        recent_writer = not result and time.time() - updated_at < 120
        return dict(id=run_id, name=folder.relative_to(archives).as_posix(), source="cli",
                    preset=preset, simulator=simulator(preset), task=task, method=method,
                    model=result.get("model"), state=state,
                    updated_at=updated_at, can_trash=not (current[2] or recent_writer),
                    outcome=outcome)
    preset = re.fullmatch(RUN, run_id)[1]
    folder = archives / run_id
    logs = root / "logs"
    native = _stat(folder, stat.S_ISDIR)
    # A web run can fail during startup, before the simulator creates a folder.
    if not native and folder.is_symlink():
        return None
    log = _file(logs / (run_id + ".log"))
    report_path = logs / (run_id + ".json")
    report_info = _file(report_path)
    job, web_writer, unidentified = current
    current_id = job.get("id") == run_id
    if not (native or log or report_info or current_id):
        return None
    if report is None:
        report = web_report(root, run_id, current)
    result_path = folder / "result.json"
    result_info = _file(result_path) if native else None
    receipt = None
    integrity_error = report.get("recording_error")
    try:
        receipt = load_receipt(report, run_id)
        if result is None:
            result = verified_result(folder, receipt) if receipt else read(result_path) if result_info else {}
    except IntegrityError as exc:
        integrity_error = str(exc)
    if integrity_error:
        result = {}
    state = report.get("state") or ("failed" if result.get("error") else
                                    "finished" if result else "archived")
    if state in ("starting", "running") and not (current_id and web_writer):
        state = "interrupted"
    timestamp = max((x.st_mtime for x in (native, log, result_info, report_info) if x), default=0)
    protected = unidentified or (web_writer and current_id)
    task = report.get("task")
    if not task and preset in ("policy", "agentic", "preview"):
        task = result.get("task")
        manifest = folder / "manifest.json"
        if not task and _file(manifest):
            case = read(manifest).get("case")
            if isinstance(case, dict):
                task = case.get("task")
    if not task:
        # These native run formats contain one fixed experiment each. A
        # retired multi-task preset cannot identify the task by itself.
        task = {"workcell": "d455_reconstruction", "isaac-grasp": "yellow_cube_grasp",
                "mujoco": "yellow_cube_grasp"}.get(preset, "Unknown task")
    error = report.get("error") or result.get("error")
    return dict(id=run_id, name=run_id, source="web", simulator=simulator(preset),
                preset=preset, task=task, method=report.get("method"), method_id=report.get("method_id"),
                model=result.get("model") or report.get("model") or report.get("requested_model"),
                requested_model=report.get("requested_model"), launch_digest=report.get("launch_digest"),
                catalog_revision=report.get("catalog_revision"), state="integrity_error" if integrity_error else state,
                recording_sha256=report.get("recording_sha256"), integrity_error=integrity_error,
                result_sha256=(receipt["artifacts"].get("result") or {}).get("sha256") if receipt else None,
                trajectory_sha256=(receipt["artifacts"].get("trajectory") or {}).get("sha256") if receipt else None,
                updated_at=timestamp, started_at=report.get("started_at"),
                outcome=None if integrity_error else (report.get("outcome") or result.get("termination_reason")
                         or result.get("status") or result.get("episode_status")
                         or ("policy_error" if error and preset == "policy" else error)),
                can_trash=not protected)


def trash_ids(root):
    directory = root / "logs/web-run-trash"
    if directory.is_symlink():
        raise OSError("Invalid trash directory")
    return {p.name for p in directory.glob("*") if re.fullmatch(RECORD_ID, p.name) and _file(p)}


def library(root, current, operator):
    from run_index import for_root
    index = for_root(root, RUN)
    rows = index.snapshot(root, current, record, trash_ids, site()["ui"]["history_reconcile_s"])
    if not operator:
        return [{**row, "can_trash": False} for row in rows]
    return rows


def serve_library(handler, root):
    from run_index import for_root
    operator = research_can_edit(handler)
    index = for_root(root, RUN)
    cards = index.snapshot(root, current_job(root), record, trash_ids, site()["ui"]["history_reconcile_s"])
    params = parse_qs(urlsplit(handler.path).query, keep_blank_values=True)
    mode = params.get("view", [""])[0]
    if any(len(v) != 1 for v in params.values()) or (mode not in ("history", "selector") and set(params) - {"limit", "cursor"}):
        return handler.json_reply(400, {"error": "Invalid history page parameters."})
    ctx = getattr(handler, "resource_scope", None)
    scope = (ctx.workspace, ctx.user) if ctx else None
    include, ids = ctx.selection("run") if ctx else (False, [])
    allowed = frozenset(ids)

    if mode == "selector":
        try:
            limit = int(params.get("limit", [site()["ui"]["history_page_size"]])[0])
            page = int(params.get("page", ["0"])[0])
            selected = params.get("selected", [""])[0]
            if set(params) - {"view", "page", "limit", "selected"} or not 1 <= limit <= 500 or page < 0 or len(selected) > 256:
                raise ValueError
        except ValueError:
            return handler.json_reply(400, {"error": "Invalid run selector page."})

        def visible_options():
            # Keep only ordered pointers and positions into the scoped in-memory run index.
            active = [row for row in cards if not row["trashed"] and (row["id"] in allowed) == include]
            return active, {row["id"]: i for i, row in enumerate(active)}

        active, positions = index.scoped(cards, ("selector", scope, include, allowed), visible_options)
        page = min(page, max(0, (len(active) - 1) // limit))
        start = page * limit
        visible = active[start:start + limit]
        position = positions.get(selected)
        if position is not None and not start <= position < start + limit:
            visible.append(active[position])
        fields = ("id", "name", "source", "preset", "simulator", "task", "method", "model")
        return handler.json_reply(200, {"operator": operator, "page": page, "total": len(active),
                                        "latest": active[0]["id"] if active else None,
                                        "records": [{k: row.get(k) for k in fields} for row in visible]})

    def view():
        rows = [row if operator else {**row, "can_trash": False} for row in cards
                if (row["id"] in allowed) == include]
        encoded = json.dumps([scope, operator, rows], separators=(",", ":")).encode()
        return rows, hashlib.sha256(encoded).hexdigest()

    rows, revision = index.scoped(cards, (scope, operator, include, allowed), view)
    if params.get("view") == ["history"]:
        from workbench_history_page import history_page
        try:
            page = history_page(root, rows, params, operator, site()["ui"]["history_page_size"])
        except ValueError as exc:
            return handler.json_reply(400, {"error": str(exc)})
        # The selected source files may have changed independently of the run receipt.
        return handler.json_reply(200, page)
    result = {"operator": operator, "records": rows}
    if params:
        try:
            limit = int(params.get("limit", [site()["ui"]["history_page_size"]])[0])
            if not 1 <= limit <= 500:
                raise ValueError
            start = 0
            if "cursor" in params:
                version, position = params["cursor"][0].split(".")
                if version != revision:
                    return handler.json_reply(409, {"error": "History changed. Reload the first page."})
                start = int(position)
                if not 0 <= start <= len(rows):
                    raise ValueError
        except ValueError:
            return handler.json_reply(400, {"error": "Invalid history cursor or page size."})
        stop = start + limit
        result.update(records=rows[start:stop], total=len(rows), revision=revision,
                      next_cursor=f"{revision}.{stop}" if stop < len(rows) else None)
    # Owner names are attached by workspace_scope after pagination. Hash the final
    # response for signed-in readers, while keeping cursor revisions independent.
    if hasattr(handler, "actor"):
        return handler.json_reply(200, result)
    tag = hashlib.sha256((revision + "|" + urlsplit(handler.path).query).encode()).hexdigest()
    return handler.json_reply(200, result, etag='"' + tag + '"')


def manage_run(handler, run_id, action):
    root = handler.server.launch_root
    # The HTTP route restricts IDs too. Keep filesystem access safe for other callers.
    if not re.fullmatch(RECORD_ID, run_id) or action not in ("trash", "restore"):
        return handler.json_reply(404, {"error": "Unknown simulation record."})
    try:
        with index_lock(root / "logs"):
            return _change_membership(handler, root, run_id, action)
    except OSError:
        return handler.json_reply(503, {"error": "Simulation record storage is unavailable."})


def _change_membership(handler, root, run_id, action):
    row = record(root, run_id, current_job(root))
    if row is None:
        return handler.json_reply(404, {"error": "Unknown simulation record."})
    # Each zero-byte marker is an atomic, reversible change to library membership.
    # Opening the directory without following symlinks keeps mutations inside logs.
    directory = root / "logs/web-run-trash"
    directory.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if action == "trash":
            if not row["can_trash"] and not _file(directory / run_id):
                message = ("A command-line writer may still be updating this unfinished run. Try again after it is idle."
                           if row["state"] == "unfinalized" else
                           "A simulator or camera publisher is still writing. Try again after it stops.")
                return handler.json_reply(409, {"error": message})
            try:
                marker = os.open(run_id, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
            except FileExistsError:
                if not stat.S_ISREG(os.stat(run_id, dir_fd=fd, follow_symlinks=False).st_mode):
                    raise OSError("Invalid trash marker")
            else:
                os.close(marker)
        else:
            try:
                os.unlink(run_id, dir_fd=fd)
            except FileNotFoundError:
                pass
    finally:
        os.close(fd)
    return handler.json_reply(200, {"id": run_id, "trashed": action == "trash"})


def decision_summary(path):
    """Count complete decision events even if one log line was damaged during a restart."""
    count, last = 0, None
    with path.open("rb") as log:
        for line in log:
            if not line.endswith(b"\n"):
                break
            try:
                event = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if not isinstance(event, dict) or event.get("event") != "decision":
                continue
            data = event.get("data")
            if isinstance(data, dict) and isinstance(data.get("name"), str):
                count += 1
                last = data["name"]
    return {"decisions": count, "last_tool": last}


def _latest_observation(folder):
    observations = folder / "sim/observations"
    if not _within(folder, observations):
        return None
    try:
        with os.scandir(observations) as entries:
            latest = max((entry.name for entry in entries if entry.name.isascii() and entry.name.isdigit()
                          and entry.is_dir(follow_symlinks=False)), key=int, default=None)
    except (FileNotFoundError, NotADirectoryError, PermissionError):
        return None
    if latest is None:
        return None
    # Directory entries can be stale by the end of a scan. Recheck only the selected step.
    path = observations / latest
    return path if _stat(path, stat.S_ISDIR) else None


def _run_views(folder, preset, resource):
    latest = _latest_observation(folder)
    if latest:
        paths = {
            "frame": latest / "cam_high.png",
            "left-wrist": latest / "cam_left_wrist.png",
            "right-wrist": latest / "cam_right_wrist.png",
        }
    elif preset == "workcell":
        paths = {
            "frame": folder / "sim/cloud-rgb.jpg",
            "hover": folder / "sim/hover.jpg",
            "real": folder / "real/cloud-rgb.jpg",
            "reference": folder / "reference/cloud-rgb.jpg",
        }
    else:
        paths = {"frame": folder / "observation.png"}
    views = {key: path for key, path in paths.items()
             if resource in ("status", key) and _within(folder, path) and path.is_file()}
    return latest, views


def serve_run(handler, url):
    root = handler.server.launch_root
    if root is None or not url.startswith("/api/runs"):
        return False
    archives = root / "var/runs"
    if url in ("/api/runs", "/api/runs/library"):
        try:
            if url == "/api/runs/library":
                serve_library(handler, root)
            else:
                trash = trash_ids(root)
                visible = []
                for path in archives.glob("web-*"):
                    if re.fullmatch(RUN, path.name) and path.name not in trash:
                        info = _stat(path, stat.S_ISDIR)
                        if info:
                            visible.append((info.st_mtime, path.name))
                handler.json_reply(200, [name for _, name in sorted(visible, reverse=True)[:100]])
        except OSError:
            handler.json_reply(503, {"error": "Simulation record storage is unavailable."})
        return True
    match = re.fullmatch(
        rf"/api/runs/(?P<run_id>{RECORD_ID})/(?P<resource>status|configuration|recording|replay|{'|'.join(VIEWS)}|{'|'.join(ARTIFACTS)})",
        url,
    )
    if not match:
        handler.send_error(404)
        return True
    run_id, resource = match["run_id"], match["resource"]
    try:
        cli = run_id.startswith("cli~")
        folder = cli_folder(archives, run_id) if cli else archives / run_id
        if folder is None:
            handler.send_error(404)
            return True
        directory = root / "logs/web-run-trash"
        if directory.is_symlink():
            raise OSError("Invalid trash directory")
        if _file(directory / run_id) or folder.is_symlink():
            handler.send_error(404)
            return True
        current = current_job(root)
        report = {} if cli else web_report(root, run_id, current)
        if report.get("recording_error"):
            raise IntegrityError("The simulation evidence could not be sealed: " + report["recording_error"])
        receipt = load_receipt(report, run_id)
        if resource == "recording":
            if receipt:
                handler.json_reply(200, {"sha256": report["recording_sha256"], "manifest": receipt})
            else:
                handler.json_reply(404, {"error": "This run has no sealed recording manifest."})
            return True
        result_path = folder / "result.json"
        if receipt:
            # Other files have independent hashes. A damaged result must not hide the launch or replay.
            result = verified_result(folder, receipt) if resource == "status" else {}
        else:
            result = read(result_path) if _file(result_path) else {}
        row = record(root, run_id, current, result, report)
        if row is None:
            handler.send_error(404)
            return True
        if resource == "status" or resource in VIEWS:
            latest, views = _run_views(folder, row["preset"], resource)
    except IntegrityError as exc:
        handler.json_reply(409, {"error": str(exc)})
        return True
    except OSError:
        handler.json_reply(503, {"error": "Simulation record storage is unavailable."})
        return True
    if resource in VIEWS:
        if resource in views:
            send_file(handler, views[resource])
        else:
            handler.send_error(404)
        return True
    public = Path(handler.directory)
    preset = row["preset"]
    movie = folder / replay_name(preset)
    # Some CLI controllers disconnected after the native recorder finalized its
    # MP4. A recorded process exit certifies that its encoder is no longer active.
    cleanup = folder / "sim/cleanup.json"
    finalized = bool(result) or (cli and _within(folder, cleanup) and _file(cleanup)
                                 and read(cleanup).get("process_exited") is True)
    replay = bool(finalized and _within(folder, movie) and movie.is_file())
    # A trajectory is append-only while the simulator runs. Offer downloads once
    # its writer has finished so Content-Length and all rows refer to the same file.
    artifacts = {key: (folder / name, mime) for key, (name, mime) in ARTIFACTS.items()
                 if (finalized or not name.endswith(".jsonl")) and _file(folder / name)}
    if receipt:
        sealed = receipt["artifacts"]
        replay = "replay" in sealed
        artifacts = {key: (folder / filename, mime) for key, (filename, mime) in ARTIFACTS.items() if key in sealed}
        if resource in sealed:
            path, mime = (movie, "video/mp4") if resource == "replay" else artifacts[resource]
            if not _within(folder, path) or path.parent.is_symlink():
                handler.json_reply(409, {"error": "The recorded artifact path is invalid."})
                return True
            try:
                with verified_copy(path, sealed[resource]["sha256"], research_config().api) as stream:
                    send_file(handler, path, mime=mime, verified_stream=stream)
            except IntegrityError:
                handler.json_reply(409, {"error": f"The recorded {resource} failed SHA-256 verification."})
            return True
    if resource == "configuration":
        pin = root / "logs" / (run_id + ".launch.json")
        if cli or not row.get("launch_digest"):
            handler.json_reply(404, {"error": "This historical run has no pinned launch configuration."})
            return True
        plan = read(pin) if _file(pin) else {}
        if not plan or digest_json(plan) != row["launch_digest"]:
            handler.json_reply(409, {"error": "The saved configuration failed its integrity check."})
            return True
        # The lab protocol can contain deployment paths and environment values. Expose
        # the experiment settings and digests here; keep private deployment inputs local.
        public = {k: plan[k] for k in ("catalog_revision", "preset", "task", "requested_model", "profile", "execution") if k in plan}
        public.update(method=plan["method"]["id"], digest=row["launch_digest"],
                      protocol={k: plan["protocol"][k] for k in ("provider", "model", "effort", "max_decisions", "episode_wall_time_s",
                                "control_step_limit", "max_joint_increment_rad") if k in plan["protocol"]})
        if "grasp" in plan:
            public["grasp"] = plan["grasp"]
        handler.json_reply(200, public)
        return True
    if resource in artifacts:
        path, mime = artifacts[resource]
        send_file(handler, path, mime=mime)
    elif resource == "replay":
        if replay:
            send_file(handler, movie)
        else:
            handler.send_error(404)
    elif resource != "status":
        handler.send_error(404)
    else:
        event = (
            read(public / (preset + "-status.json"))
            if preset in ("isaac-grasp", "mujoco")
            else read(folder / "progress.json") if _file(folder / "progress.json") else {}
        )
        if preset in ("isaac-grasp", "mujoco") and event.get("run") != run_id:
            event = {}
        job = current[0]
        fields = (
            "status",
            "native_success",
            "native_control_steps",
            "decisions",
            "grasp_config_revision",
            "minimum_hold_lift_mm",
            "implementation",
            "bilateral_hold_fraction",
            "table_contact_steps",
            "hold_steps",
            "hold_seconds",
            "target_xy_m",
            "pair_delta_mm",
            "model",
            "reason",
            "error",
        )
        data = {k: result[k] for k in fields if k in result}
        if job.get("id") == run_id and job.get("error"):
            data["error"] = job["error"]
        data.update(
            views=list(views),
            artifacts=list(artifacts) + (["recording"] if receipt else []) + (["configuration"] if row.get("launch_digest") else []),
            **{key: row[key] for key in ("id", "preset", "name", "source", "simulator",
                                         "method", "method_id", "model", "requested_model", "task",
                                         "state", "outcome") if key in row},
            replay=replay,
            step=int(latest.name) if latest else None,
            frame="frame" in views,
            event={
                k: event[k]
                for k in (
                    "stage",
                    "sim_time",
                    "lift_mm",
                    "pads",
                    "table",
                    "jpeg",
                    "state",
                    "decisions",
                    "native_step",
                )
                if k in event
            },
        )
        if preset == "policy":
            data["diagnostics"] = policy_diagnostics(folder)
            if data.get("error"):
                data["error"] = "Policy execution reported an error."
        if finalized:
            from dozo.data import DatasetStore
            data["dataset_channel"] = DatasetStore.channel_for(row, folder)
        if preset == "agentic" and _file(folder / "turns.jsonl"):
            try:
                data.update(decision_summary(folder / "turns.jsonl"))
            except OSError:
                pass
        handler.json_reply(200, data)
    return True
