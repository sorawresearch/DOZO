"""Admit, supervise and read runs of a registered study.

One run is one phase of one study. Its folder under ``var/dozo/studies/runs`` holds the
admitted request, the recipe's files, the captured log and ``job.json``. A detached
supervisor owns the run through a file lock, so a reader can tell a live run from one whose
process died. A completed run pins the SHA-256 of every file it produced. A later phase may
only consume a completed parent run of the same study and workspace, after rehashing it.
"""

import argparse
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time
import uuid

from dozo.core.paths import PACKAGE_ROOT
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError, file_hash
from dozo.data.native import open_native, plain_directory, regular
from dozo.robot_learning.evaluation import study_registry

RUN_ID = re.compile(r"study-run-[0-9a-f]{32}")
ACTIVE = {"queued", "running"}
# Files the platform writes itself. The log can receive output until the process group is gone.
PRIVATE = {"job.json", "log.txt", "supervisor.log", "worker.lock", "cancel"}
INTERPRETER_ENV = "DOZO_STUDY_PYTHON"
SEED_NOTE = "Seeds are study parameters. The platform adds no randomness of its own."


def directory(root):
    return Path(root) / "var/dozo/studies/runs"


def run_folder(root, identity):
    if not isinstance(identity, str) or not RUN_ID.fullmatch(identity):
        raise KeyError("Unknown study run")
    folder = directory(root) / identity
    if folder.is_symlink():
        raise IntegrityError("Invalid study run directory")
    return folder


def interpreter(root):
    """The Python that runs a recipe: a development override, the host simulator venv, or this one."""
    override = os.environ.get(INTERPRETER_ENV)
    if override:
        return Path(override)
    native = Path(root) / ".mujoco-venv/bin/python"
    return native if native.is_file() else Path(sys.executable)


def code_revision():
    """Identify the code that will run, when the checkout or the release records it."""
    try:
        if (PACKAGE_ROOT / ".git").exists():
            def git(*args):
                return subprocess.run(["git", "-C", str(PACKAGE_ROOT), *args], capture_output=True, text=True,
                                      stdin=subprocess.DEVNULL, timeout=5, check=True).stdout.strip()
            return {"source": "git", "revision": git("rev-parse", "HEAD"),
                    "dirty": bool(git("status", "--porcelain", "--untracked-files=no"))}
        bundle = PACKAGE_ROOT.parent / "workbench/bundle.json"
        if bundle.is_file():
            return {"source": "release", "revision": file_hash(bundle), "dirty": False}
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _read(folder):
    with open_native(folder / "job.json") as stream:
        return json.load(stream)


def status(folder):
    """Read a run. A run whose supervisor died is closed with that reason."""
    job = _read(folder)
    if job["state"] in ACTIVE:
        with (folder / "worker.lock").open("rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return job
            job = _read(folder)
            if job["state"] in ACTIVE:
                job.update(state="failed", reason="supervisor_lost", finished_at=time.time(),
                           message="The study supervisor stopped before the recipe finished. Its files are retained.")
                write_json(folder / "job.json", job)
    return job


def runs(root, workspace, study_id=None):
    folder = directory(root)
    if not plain_directory(folder):
        return []
    rows = []
    for path in folder.glob("study-run-*/job.json"):
        if not RUN_ID.fullmatch(path.parent.name) or path.parent.is_symlink():
            continue
        try:
            row = status(path.parent)
        except (OSError, ValueError, KeyError):
            continue  # A run that is still being created has no readable record yet.
        if row["workspace"] == workspace and (study_id is None or row["study_id"] == study_id):
            rows.append(row)
    return sorted(rows, key=lambda row: row["created_at"], reverse=True)


def get(root, workspace, identity):
    folder = run_folder(root, identity)
    if not regular(folder / "job.json"):
        raise KeyError("Unknown study run")
    job = status(folder)
    if job["workspace"] != workspace:
        raise KeyError("Unknown study run")
    return folder, job


def verify(folder, job):
    """Rehash every pinned file of a completed run."""
    pinned = job.get("artifact_sha256")
    if job["state"] != "completed" or not isinstance(pinned, dict) or "report.json" not in pinned:
        raise ValueError("Choose a completed run of the required phase.")
    for name, expected in pinned.items():
        path = folder / name
        try:
            with open_native(path) as stream:
                actual = file_hash_stream(stream)
        except (OSError, ValueError) as exc:
            raise IntegrityError(f"Study run {job['id']} is missing {name}.") from exc
        if actual != expected:
            raise IntegrityError(f"Study run {job['id']} changed after completion: {name}.")
    return pinned


def file_hash_stream(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(8 << 20), b""):
        digest.update(block)
    return digest.hexdigest()


def seal(folder, limit):
    """Pin every regular file the recipe left in its folder."""
    pinned = {}
    for path in sorted(folder.rglob("*")):
        name = path.relative_to(folder).as_posix()
        if path.is_symlink():
            raise IntegrityError(f"The recipe left a symbolic link: {name}.")
        if path.is_dir() or name in PRIVATE:
            continue
        if not regular(path) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*", name):
            raise IntegrityError(f"The recipe left an unsupported file name: {name}.")
        if len(pinned) >= limit:
            raise IntegrityError(f"The recipe left more than {limit} files.")
        pinned[name] = file_hash(path)
    return pinned


def read_report(folder, job):
    """The validated report of a run, or the reason it cannot be shown."""
    path = folder / "report.json"
    if not regular(path):
        return None, None
    limit = job["limits"]["max_report_bytes"]
    try:
        with open_native(path) as stream:
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("The report exceeds the configured size limit.")

        def constant(_):
            raise ValueError("Report numbers must be finite.")

        report = json.loads(raw, parse_constant=constant)
        return study_registry.validate_report(report, job["study_id"], job["phase"]), None
    except (OSError, ValueError, RecursionError) as exc:
        return None, str(exc) or "The report is unreadable."


def read_progress(folder):
    try:
        with open_native(folder / "progress.json") as stream:
            value = json.loads(stream.read(4096))
        if (isinstance(value, dict) and isinstance(value.get("stage"), str) and len(value["stage"]) <= 200
                and type(value.get("done")) is int and type(value.get("total")) is int
                and 0 <= value["done"] <= value["total"]):
            return {"stage": value["stage"], "done": value["done"], "total": value["total"]}
    except (OSError, ValueError):
        pass  # The recipe may be replacing the file, or has not reported yet.
    return None


def log_tail(folder, size):
    try:
        with open_native(folder / "log.txt") as stream:
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell() - size))
            return stream.read(size).decode("utf-8", "replace")
    except (OSError, ValueError):
        return ""


def detail(root, workspace, identity):
    folder, job = get(root, workspace, identity)
    report, problem = read_report(folder, job)
    files = []
    for name, digest in sorted((job.get("artifact_sha256") or {}).items()):
        try:
            files.append({"name": name, "sha256": digest, "bytes": (folder / name).stat().st_size})
        except OSError:
            files.append({"name": name, "sha256": digest, "bytes": None})
    return {**job, "progress": read_progress(folder), "report": report, "report_error": problem,
            "log_tail": log_tail(folder, job["limits"]["log_tail_bytes"]), "files": files}


def launch(root, workspace, actor, body):
    """Admit one phase. Returns the queued job; the supervisor runs detached."""
    root = Path(root)
    studies, limits, revision = study_registry.registry()
    if not isinstance(body, dict) or not {"study_id", "phase"} <= set(body) <= {"study_id", "phase", "params", "parents"}:
        raise ValueError("Send a study, a phase, and optionally parameters and parent runs.")
    entry = studies.get(body["study_id"]) if isinstance(body["study_id"], str) else None
    if entry is None:
        raise KeyError("Unknown study")
    phase = body["phase"]
    params = study_registry.resolve(entry, phase, body.get("params", {}), limits)
    needs = next(p for p in entry["phases"] if p["id"] == phase)["requires"]
    chosen = body.get("parents", {})
    if not isinstance(chosen, dict) or set(chosen) != set(needs):
        raise ValueError("Choose one completed run for each required phase: " + (", ".join(needs) or "none") + ".")
    python = interpreter(root)
    if not os.access(python, os.X_OK):
        raise ValueError("The study interpreter is not installed on this host.")
    base = directory(root)
    base.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        guard = stack.enter_context((base / "launch.lock").open("a"))
        fcntl.flock(guard, fcntl.LOCK_EX)
        active = [row for row in runs(root, workspace, entry["id"]) if row["state"] in ACTIVE]
        if len(active) >= limits["max_active_runs_per_study"]:
            raise ConfigChanged("This study already has an active run in the workspace. Wait for it or cancel it.")
        parents, parent_folders = {}, {}
        for needed, identity in chosen.items():
            try:
                folder, parent = get(root, workspace, identity)
            except KeyError:
                raise ValueError(f"The selected {needed} run is unavailable in this workspace.") from None
            if parent["study_id"] != entry["id"] or parent["phase"] != needed:
                raise ValueError(f"The selected run is not a {needed} run of this study.")
            parents[needed] = {"run_id": identity, "artifact_sha256": verify(folder, parent)}
            parent_folders[needed] = str(folder.resolve())
        env = dict(os.environ, PYTHONPATH=os.pathsep.join(
            filter(None, (str(PACKAGE_ROOT), os.environ.get("PYTHONPATH")))), PYTHONUNBUFFERED="1")
        lease = None
        if entry["needs_gpu"]:
            from dozo.training import gpu_devices
            (root / "logs").mkdir(exist_ok=True)
            lease = stack.enter_context((root / "logs/simulation-gpu.lock").open("a"))
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ConfigChanged("The research GPU is reserved by another run.") from None
            gpu, = gpu_devices.allocation(gpu_devices.inventory(refresh=True), [0], 0, distributed=False)
            env["CUDA_VISIBLE_DEVICES"] = gpu["uuid"]
        else:
            # A CPU study must not wait for, or disturb, a card another job is using.
            env["CUDA_VISIBLE_DEVICES"] = ""
        identity = "study-run-" + uuid.uuid4().hex
        target = run_folder(root, identity)
        target.mkdir(mode=0o700)
        now = time.time()
        job = {"id": identity, "study_id": entry["id"], "title": entry["title"], "phase": phase, "params": params,
               "parents": parents, "workspace": workspace, "actor": actor, "state": "queued", "reason": None,
               "message": None, "exit_code": None, "created_at": now, "started_at": None, "finished_at": None,
               "deadline": now + limits["run_timeout_s"], "registry_revision": revision,
               "entry_digest": study_registry.entry_digest(entry), "module": entry["module"],
               "needs_gpu": entry["needs_gpu"], "python": str(python), "code_revision": code_revision(),
               # The supervisor and later readers use the limits this run was admitted under.
               "limits": {key: limits[key] for key in ("max_report_bytes", "max_artifact_files", "log_tail_bytes")},
               "artifact_sha256": None}
        write_json(target / "request.json", {"study_id": entry["id"], "phase": phase, "params": params,
                                             "parents": parent_folders, "seed_note": SEED_NOTE})
        with (target / "worker.lock").open("a") as lock, (target / "supervisor.log").open("wb") as log:
            fcntl.flock(lock, fcntl.LOCK_EX)
            write_json(target / "job.json", job)
            fds = (lock.fileno(),) + ((lease.fileno(),) if lease else ())
            try:
                child = subprocess.Popen(
                    [sys.executable, "-m", "dozo.robot_learning.evaluation.study_runs", str(root), identity,
                     *map(str, fds)], pass_fds=fds, cwd=PACKAGE_ROOT, start_new_session=True,
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=env)
                threading.Thread(target=child.wait, daemon=True).start()
            except OSError:
                job.update(state="failed", reason="launch_failed", finished_at=time.time(),
                           message="Could not start the study supervisor.")
                write_json(target / "job.json", job)
                raise
        return job


def cancel(root, workspace, identity):
    folder, job = get(root, workspace, identity)
    if job["state"] in ACTIVE:
        (folder / "cancel").touch()
    return job


def _stop(child):
    try:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(5)
        finally:
            # A recipe's worker pool can outlive its leader.
            os.killpg(child.pid, signal.SIGKILL)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        pass
    child.wait()


def supervise(root, identity, lockfd, leasefd=None):
    """Run the recipe of an admitted job and close the job with what actually happened."""
    folder = run_folder(Path(root), identity)
    job = json.loads((folder / "job.json").read_bytes())
    child = None
    try:
        if (folder / "cancel").exists():
            job.update(state="cancelled", reason="cancelled", message="Cancelled before the recipe started.")
            return
        job.update(state="running", started_at=time.time())
        write_json(folder / "job.json", job)
        with (folder / "log.txt").open("ab") as log:
            child = subprocess.Popen(
                [job["python"], "-m", job["module"], "--phase", job["phase"], "--out", str(folder),
                 "--request", str(folder / "request.json")],
                cwd=PACKAGE_ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True, pass_fds=(leasefd,) if leasefd is not None else ())
            while child.poll() is None:
                if (folder / "cancel").exists():
                    _stop(child)
                    job.update(state="cancelled", reason="cancelled", message="Cancelled by an operator.")
                    return
                if time.time() >= job["deadline"]:
                    _stop(child)
                    job.update(state="failed", reason="timeout",
                               message="The run reached the configured wall-time limit.")
                    return
                time.sleep(0.2)
        job["exit_code"] = child.returncode
        if child.returncode:
            job.update(state="failed", reason="exit_code",
                       message=f"The recipe exited with status {child.returncode}.")
            return
        report, problem = read_report(folder, job)
        if report is None:
            job.update(state="failed", reason="invalid_report",
                       message=problem or "The recipe exited without writing report.json.")
            return
        job.update(state="completed", reason="completed", artifact_sha256=seal(folder, job["limits"]["max_artifact_files"]))
    except Exception as exc:  # The job record must always state why a run ended.
        if child is not None and child.poll() is None:
            _stop(child)
        job.update(state="failed", reason="supervisor_error", message=str(exc) or type(exc).__name__)
    finally:
        job["finished_at"] = time.time()
        write_json(folder / "job.json", job)
        if leasefd is not None:
            os.close(leasefd)
        os.close(lockfd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("identity")
    parser.add_argument("lockfd", type=int)
    parser.add_argument("leasefd", type=int, nargs="?")
    args = parser.parse_args()
    if not RUN_ID.fullmatch(args.identity):
        raise SystemExit("Invalid study run ID.")
    supervise(args.root, args.identity, args.lockfd, args.leasefd)
