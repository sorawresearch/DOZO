"""Admit, supervise and read runs of a registered study.

One run is one phase of one study. Its folder under ``var/dozo/studies/runs`` holds the
admitted request, the recipe's files, the captured log and ``job.json``. A detached
supervisor owns the run through a file lock, so a reader can tell a live run from one whose
process died. A completed run pins the SHA-256 of every file it produced. A later phase may
only consume a completed parent run of the same study and workspace, after rehashing it.

A run is ``waiting`` (admitted and pinned, not started), ``queued`` (handed to a supervisor
or a registered machine), ``running``, then ``completed``, ``failed`` or ``cancelled``.
Sweeps live as one JSON file each under ``var/dozo/studies/sweeps``. The ``live-runs-v1``,
``live-sweeps-v1`` and ``machine-assignments-v1`` directories beside them are rebuildable
indexes of candidate records; the native ``job.json`` or sweep file is always authoritative.
All times are seconds since the epoch.

Callers: ``web/study_api.py`` (``/api/studies/...``, which resolves the workspace and
requires editor access for writes), ``web/compute_api.py`` (the machine agent routes under
``/api/compute/agent/jobs``, the Jobs list and machine removal), ``web/resource_catalog.py``,
``web/notification_api.py``, ``study_cli`` and the RSI driver and line store. Functions that
take a workspace scope every read and write to it and answer ``KeyError`` for a run of
another workspace, so a caller cannot tell it from a missing one. Run as a module, this file
is the detached supervisor of one local run (see ``supervise``).
"""

import argparse
import base64
from collections import Counter
from contextlib import ExitStack, contextmanager, nullcontext
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from dozo.core import notifications
from dozo.core.child_process import child_exit_code, signal_child_group
from dozo.core.paths import PACKAGE_ROOT
from dozo.core.records import sync_directory, write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError, check_object, file_hash
from dozo.data.native import native_directory, open_native, plain_directory, regular
from dozo.robot_learning.evaluation import study_registry

RUN_ID = re.compile(r"study-run-[0-9a-f]{32}")
# A run in ACTIVE holds a slot of its study, sweep or owner cap; ENDED states are final.
ACTIVE = {"queued", "running"}
ENDED = {"completed", "failed", "cancelled"}
# Files the platform writes itself. The log can receive output until the process group is gone.
PRIVATE = {".runtime-environment", "job.json", "log.txt", "supervisor.log", "worker.lock", "remote.lock", "cancel", "notes.json"}
WAITING = "waiting"  # Admitted, with its parameters and parents pinned, but not started: it waits for room.
SWEEP_ID = re.compile(r"study-sweep-[0-9a-f]{32}")
TAG = re.compile(r"[a-z0-9][a-z0-9_-]{0,23}")  # A run tag: a lowercase word of at most 24 characters.
# A file a recipe may leave: relative path segments that never start with a dot, so ".." and hidden files fail.
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*(?:/[A-Za-z0-9][A-Za-z0-9._-]*)*")
INPUT_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")  # An owner's input file: one plain name.
RESERVED = PRIVATE | {"request.json", "progress.json", "report.json"}  # Names the platform or every recipe writes.
MAX_REMOTE_LOG = 64 << 20  # Bytes of log.txt a remote run may deliver (64 MiB).
INTERPRETER_ENV = "DOZO_STUDY_PYTHON"  # Development override for the recipe interpreter.
SEED_NOTE = "Seeds are study parameters. The platform adds no randomness of its own."


def directory(root):
    """The folder that holds one subfolder per study run under the installation ``root``."""
    return Path(root) / "var/dozo/studies/runs"


def run_folder(root, identity):
    """The folder of run ``identity``, which need not exist yet.

    Raises KeyError for a value that is not a study run ID, so a request path never names another
    directory, and IntegrityError when the run folder is a symbolic link. Applies no workspace rule.
    """
    if not isinstance(identity, str) or not RUN_ID.fullmatch(identity):
        raise KeyError("Unknown study run")
    folder = directory(root) / identity
    if folder.is_symlink():
        raise IntegrityError("Invalid study run directory")
    return folder


def interpreter(root):
    """The Python that runs a recipe on the Simulation Computer.

    In order: the ``DOZO_STUDY_PYTHON`` development override, the installation's simulator venv
    (``.mujoco-venv``), or the interpreter running this module. The path is not checked to be executable.
    """
    override = os.environ.get(INTERPRETER_ENV)
    if override:
        return Path(override)
    native = Path(root) / ".mujoco-venv/bin/python"
    return native if native.is_file() else Path(sys.executable)


def code_revision(module=None):
    """The source revision of the installed ``dozo`` package plus the recipe ``module``'s package, or None.

    Admission records it on the run; a run whose revision changes before it starts fails with ``code_changed``.
    """
    from dozo.core.execution_revision import execution_revision
    return execution_revision(PACKAGE_ROOT, module)


def _read(folder):
    """Read ``job.json`` without following a symbolic link. Raises OSError or ValueError when unreadable."""
    with open_native(folder / "job.json") as stream:
        return json.load(stream)


def phase_title(job):
    """The display title of the run's phase from its pinned study entry, else the phase ID, else "study"."""
    phases =(job.get("study_entry") or {}).get("phases") or []
    return next((p.get("title") for p in phases if p.get("id") == job.get("phase")), None) or job.get("phase") or "study"


def _save(folder, job):
    """Write a run's record. A run that ends outside a sweep is announced once; its sweep announces the others.

    The live-run marker is published before ``job.json`` while the run is waiting or active, and removed
    after a terminal state is written, so a crash can only leave an extra candidate for the dispatcher.
    The notification goes to the run's workspace and links to the run on the Studies page.
    """
    live = folder.parent.parent / "live-runs-v1" / folder.name
    if job["state"] in ACTIVE or job["state"] == WAITING:
        _mark_candidate(live)
    machine = (job.get("remote") or {}).get("machine")
    if machine and job["state"] == "queued":
        # Publish the hint first. A crash can leave an extra candidate, never a hidden assignment.
        _mark_assignment(folder, machine)
    write_json(folder / "job.json", job)
    if job["state"] in ENDED:
        for marker in (live, _assignment_path(folder, machine)) if machine else (live,):
            try:
                marker.unlink(missing_ok=True)
            except OSError:
                pass  # A committed terminal state is authoritative; readers retry cleanup.
    if job["state"] not in ENDED or job.get("sweep"):
        return
    # An older record can lack the study's title or entry; the run ID always names it.
    state, title = job["state"], job.get("title") or job.get("study_id") or job["id"]
    where = (job.get("remote") or {}).get("machine") or "the Simulation Computer"
    detail = (f"{title} · {len(job.get('artifact_sha256') or {})} files pinned · {where}" if state == "completed"
              else f"{job.get('message') or job.get('reason') or state} · {title}")
    # folder is ROOT/var/dozo/studies/runs/<id>, so parents[4] is the installation root.
    notifications.emit(folder.parents[4],"study-run:" + job["id"], "finished" if state == "completed" else "failed",
                       {"completed": "success", "failed": "danger"}.get(state, "neutral"),
                       f"Run {state} · {phase_title(job)}", detail, job.get("workspace"), f"?run={job['id']}#studies",
                       {"type": "study-run", "id": job["id"]}, job.get("finished_at"))


def _save_sweep(root, path, sweep):
    """Write a sweep. A sweep that just ended is announced once with how its runs ended."""
    marker = path.parent.parent / "live-sweeps-v1" / path.stem
    if sweep["state"] in ("preparing", "running", "paused"):
        _mark_candidate(marker)
    write_json(path, sweep)
    if sweep["state"] not in ("completed", "stopped", "cancelled"):
        return
    try:
        marker.unlink(missing_ok=True)
    except OSError:
        pass  # A later dispatch will recheck the native terminal state and retry.
    jobs = []
    for run_id in sweep["runs"]:
        try:
            jobs.append(status(run_folder(Path(root), run_id)))
        except (OSError, ValueError, KeyError):
            continue
    states = [job["state"] for job in jobs]
    done, failed = states.count("completed"), states.count("failed")
    phase = phase_title(jobs[0]) if jobs else sweep["phase"]
    title = {"completed": "Sweep finished", "stopped": "Sweep stopped", "cancelled": "Sweep cancelled"}[sweep["state"]]
    tone = ("success" if not failed else "warn") if sweep["state"] == "completed" else "danger" if sweep["state"] == "stopped" else "neutral"
    detail = f"{done} completed, {failed} failed · {sweep['title']}" + (f" · {sweep['message']}" if sweep.get("message") else "")
    notifications.emit(root, "study-sweep:" + sweep["id"], "finished" if sweep["state"] == "completed" else "failed", tone,
                       f"{title} · {phase} × {len(sweep['runs'])}", detail, sweep["workspace"],
                       f"?study={sweep['study_id']}#studies", {"type": "study-sweep", "id": sweep["id"]}, sweep.get("ended_at"))


def status(folder):
    """Read a run. A run whose supervisor died is closed with that reason.

    A local active run is live while its supervisor holds ``worker.lock``; a free lock means the supervisor
    is gone and the run is closed as failed with ``supervisor_lost``. A remote run is checked against its
    deadline and its machine's report silence instead. Applies no workspace rule; raises OSError or
    ValueError when ``job.json`` is unreadable.
    """
    job = _read(folder)
    if job["state"] in ACTIVE and job.get("remote"):
        return _remote_liveness(folder)
    if job["state"] in ACTIVE:
        with (folder / "worker.lock").open("rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return job
            # Reread under the lock: the supervisor may have closed the run before releasing it.
            job = _read(folder)
            if job["state"] in ACTIVE:
                job.update(state="failed", reason="supervisor_lost", finished_at=time.time(),
                           message="The study supervisor stopped before the recipe finished. Its files are retained.")
                _save(folder, job)
    return job


def run_records(root, *, include_linked_root=False, owner_kind=None, poll=True):
    """Yield ``(folder, job)`` for every readable run of every workspace; callers apply the workspace rule.

    The runs directory is read only when it is a plain directory, unless ``include_linked_root`` is set:
    Compute also counts jobs on a linked storage volume, and then a missing link target raises
    FileNotFoundError instead of reading as an empty installation. A run folder that is itself a link is
    never followed. ``owner_kind`` keeps only runs a research component of that kind owns. With ``poll``
    each record goes through ``status``, which may close a run whose supervisor died; without it the
    record is read as stored. Unreadable or half-created runs are skipped.
    """
    folder = directory(root)
    if not include_linked_root and not plain_directory(folder):
        return
    try:
        entries = os.scandir(folder)
    except FileNotFoundError:
        if folder.is_symlink():
            raise  # Missing linked storage is not an empty installation.
        return
    with entries:
        for entry in entries:
            if not RUN_ID.fullmatch(entry.name):
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    path = run_folder(root, entry.name)
                    if owner_kind is None or (_read(path).get("owner") or {}).get("kind") == owner_kind:
                        yield path, status(path) if poll else _read(path)
            except (OSError, ValueError, KeyError, IntegrityError):
                continue  # A run being created or removed may have no readable record.


def has_records(root, workspace):
    """Check ownership without polling supervisors or changing the state of any run.

    True when any run or sweep record belongs to ``workspace``. The resource catalog uses it to tell
    whether a workspace still holds study records. Raises ValueError when the linked study volume is
    missing or a record names no workspace, so an unreadable store never reads as empty.
    """
    for base, ids in((sweep_directory(root), SWEEP_ID), (directory(root), RUN_ID)):
        try:
            entries = os.scandir(base)
        except FileNotFoundError:
            if base.is_symlink():
                raise ValueError("The linked study volume is unavailable.")
            continue
        with entries:
            for entry in entries:
                path = Path(entry.path)
                if ids is RUN_ID:
                    if not ids.fullmatch(entry.name) or not entry.is_dir(follow_symlinks=False):
                        continue
                    path /= "job.json"
                elif path.suffix != ".json" or not ids.fullmatch(path.stem):
                    continue
                try:
                    with open_native(path) as stream:
                        record = json.load(stream)
                except FileNotFoundError:
                    continue  # A refused launch may have withdrawn its waiting record.
                if not isinstance(record, dict) or not isinstance(record.get("workspace"), str):
                    raise ValueError("The study record has no workspace.")
                if record["workspace"] == workspace:
                    return True
    return False


def runs(root, workspace, study_id=None, *, poll=True):
    """Run records of ``workspace`` (every workspace when None), optionally of one study, newest first.

    With ``poll`` each row is checked through ``status`` and carries the ``tags`` of its note.
    """
    rows = []
    for folder, row in run_records(root, poll=poll):
        if workspace in (None, row["workspace"]) and (study_id is None or row["study_id"] == study_id):
            if poll:
                row["tags"] = read_notes(folder).get("tags", [])
            rows.append(row)
    return sorted(rows, key=lambda row: row["created_at"], reverse=True)


def get(root, workspace, identity):
    """Return ``(folder, job)`` for a run of ``workspace``, polled through ``status``.

    Raises KeyError for a malformed ID, a missing record or a run of another workspace alike, so the
    response never reveals that another workspace's run exists.
    """
    folder = run_folder(root, identity)
    if not regular(folder / "job.json"):
        raise KeyError("Unknown study run")
    job = status(folder)
    if job["workspace"] != workspace:
        raise KeyError("Unknown study run")
    return folder, job


def verify(folder, job):
    """Rehash every pinned file of a completed run and return its ``{name: sha256}`` map.

    Raises ValueError unless the run completed with a pinned ``report.json``, and IntegrityError when a
    pinned file is missing, unreadable or no longer has its recorded digest.
    """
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
    """The hex SHA-256 of a binary stream, read to its end in 8 MiB blocks."""
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(8 << 20), b""):
        digest.update(block)
    return digest.hexdigest()


def seal(folder, limit):
    """Pin every regular file the recipe left in its folder: ``{relative POSIX name: sha256}``.

    Platform files in PRIVATE are skipped; ``request.json`` and ``progress.json`` are pinned with the rest.
    Raises IntegrityError for a symbolic link, a special file, a name outside NAME, or more than ``limit``
    files, so a run with such output never completes.
    """
    pinned = {}
    for path in sorted(folder.rglob("*")):
        name = path.relative_to(folder).as_posix()
        if path.is_symlink():
            raise IntegrityError(f"The recipe left a symbolic link: {name}.")
        if path.is_dir() or name in PRIVATE:
            continue
        if not regular(path) or not NAME.fullmatch(name):
            raise IntegrityError(f"The recipe left an unsupported file name: {name}.")
        if len(pinned) >= limit:
            raise IntegrityError(f"The recipe left more than {limit} files.")
        pinned[name] = file_hash(path)
    return pinned


def read_report(folder, job):
    """The validated report of a run, or the reason it cannot be shown.

    Returns ``(report, None)`` for a valid report, ``(None, problem)`` for one that is too large, has a
    non-finite number or fails the study's report schema, and ``(None, None)`` when there is none yet.
    The size limit is the one the run was admitted under.
    """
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
    """The recipe's ``progress.json`` as ``{"stage", "done", "total"}`` with ``0 <= done <= total``, or None.

    Reads at most 4 KiB; a missing, partial or malformed file reads as None.
    """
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
    """The last ``size`` bytes of ``log.txt`` decoded as UTF-8 with replacement, or "" when unreadable."""
    try:
        with open_native(folder / "log.txt") as stream:
            stream.seek(0, os.SEEK_END)
            stream.seek(max(0, stream.tell() - size))
            return stream.read(size).decode("utf-8", "replace")
    except (OSError, ValueError):
        return ""


def detail(root, workspace, identity):
    """One run of ``workspace`` for ``GET /api/studies/runs/<run>``.

    Adds ``progress``, the validated ``report`` or ``report_error``, ``files`` (name, sha256 and current
    size in bytes, None when the file is gone), ``log_available``, ``log_tail`` and ``notes`` to the record.
    Raises KeyError for a run of another workspace.
    """
    folder, job = get(root, workspace, identity)
    report, problem = read_report(folder, job)
    files = []
    for name, digest in sorted((job.get("artifact_sha256") or {}).items()):
        try:
            files.append({"name": name, "sha256": digest, "bytes": (folder / name).stat().st_size})
        except OSError:
            files.append({"name": name, "sha256": digest, "bytes": None})
    tail_size = job["limits"]["log_tail_bytes"]
    capture = (job.get("remote") or {}).get("log_capture")
    if capture and capture["truncated"]:
        # A truncated remote log ends with the agent's reserved tail; show no more than that tail.
        tail_size = min(tail_size, capture["tail_bytes"])
    return {**job, "progress": read_progress(folder), "report": report, "report_error": problem,
            "log_available": regular(folder / "log.txt"),
            "log_tail": log_tail(folder, tail_size), "files": files, "notes": read_notes(folder)}


def read_notes(folder):
    """The run's note: ``{"note", "tags", "updated_by", "updated_at", "revision"}``.

    Returns {} when no note was saved and ``{"error": ...}`` when ``notes.json`` is malformed, so an
    editor is told to restore it rather than silently overwriting it.
    """
    try:
        with open_native(folder / "notes.json") as stream:
            notes = json.load(stream)
        if (isinstance(notes, dict) and isinstance(notes.get("note"), str)
                and isinstance(notes.get("tags"), list) and all(isinstance(t, str) for t in notes["tags"])
                and type(notes.get("revision", 0)) is int and notes.get("revision", 0) >= 0
                and isinstance(notes.get("updated_by", ""), str)
                and isinstance(notes.get("updated_at", 0), (int, float))):
            return notes
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, RecursionError):
        pass
    return {"error": "The saved note is unreadable. Restore it before editing."}


def save_notes(root, workspace, identity, actor, body):
    """An editor's note and tags on a run. They describe the run; they are not part of its pinned files.

    ``body`` is ``{"note", "tags", optional "base_revision"}``. The note is at most 2000 characters and
    is stored stripped; tags are deduplicated in order. Each save increments ``revision``. Returns the saved
    note. Raises KeyError for a run of another workspace, ValueError for a malformed body, IntegrityError
    when the stored note is unreadable, and ConfigChanged when ``base_revision`` is not the current
    revision. The HTTP caller checks editor access and refuses runs RSI owns.
    """
    folder, _ = get(root, workspace, identity)
    if not isinstance(body, dict) or set(body) - {"base_revision"} != {"note", "tags"}:
        raise ValueError("Send a note and a list of tags.")
    base = body.get("base_revision")
    if "base_revision" in body and (type(base) is not int or base < 0):
        raise ValueError("A note revision must be a nonnegative integer.")
    note, tags = body["note"], body["tags"]
    if not isinstance(note, str) or len(note) > 2000:
        raise ValueError("A note is text of at most 2000 characters.")
    if not isinstance(tags, list) or len(tags) > 8 or any(not isinstance(t, str) or not TAG.fullmatch(t) for t in tags):
        raise ValueError("Tags are up to 8 lowercase words of at most 24 characters.")
    with native_directory(folder) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = read_notes(folder)
        if current.get("error"):
            raise IntegrityError(current["error"])
        revision = current.get("revision", 0)
        note, tags = note.strip(), list(dict.fromkeys(tags))
        # A retry of the same author's save is answered with the stored note before the revision check.
        if (current.get("updated_by"), current.get("note"), current.get("tags")) == (actor, note, tags):
            return current
        if base is not None and base != revision:
            raise ConfigChanged("Another editor saved this note. Copy your draft, then cancel and reopen the note.")
        notes = {"note": note, "tags": tags, "updated_by": actor, "updated_at": time.time(), "revision": revision + 1}
        # Stage outside the run so neither local sealing nor remote delivery counts the temporary file.
        write_json(folder / "notes.json", notes, staging_dir=folder.parent)
        return notes


def _prepare(root, workspace, body, *, owner=None, request_revision=None):
    """Check a launch request against the workspace's catalog. Returns what admission needs.

    A study a research component starts (``managed_by``) is admitted only through ``launch_managed``.
    Returns ``(entry, limits, catalog_revision, phase, resolved_params, chosen_parents, placement)``.
    Raises KeyError for an unknown study, ValueError for a malformed request, and ConfigChanged (from
    the catalog) when ``request_revision`` is not the current catalog revision.
    """
    studies, limits, revision = study_registry.catalog(root, workspace, expected_revision=request_revision)
    keys = {"study_id", "phase", "params", "parents", "placement", "queue"}
    if not isinstance(body, dict) or not {"study_id", "phase"} <= set(body) <= keys:
        raise ValueError("Send a study, a phase, and optionally parameters and parent runs.")
    entry = studies.get(body["study_id"]) if isinstance(body["study_id"], str) else None
    if entry is None:
        raise KeyError("Unknown study")
    if entry.get("managed_by") != (owner or {}).get("kind"):
        raise ValueError("This study is started by RSI." if "managed_by" in entry
                         else "Only a study a research component starts is launched for an owner.")
    phase = body["phase"]
    params = study_registry.resolve(entry, phase, body.get("params", {}), limits)
    needs = next(p for p in entry["phases"] if p["id"] == phase)["requires"]
    chosen = body.get("parents", {})
    if not isinstance(chosen, dict) or set(chosen) != set(needs):
        raise ValueError("Choose one completed run for each required phase: " + (", ".join(needs) or "none") + ".")
    placement = body.get("placement", "local")
    if not isinstance(placement, str) or not 1 <= len(placement) <= 64:
        raise ValueError("Choose where the run goes.")
    if type(body.get("queue", False)) is not bool:
        raise ValueError("Send queue as true or false.")
    return entry, limits, revision, phase, params, chosen, placement


def _revision_inputs(root, workspace, entry, phase, params, placement):
    """Pin each RSI revision this phase takes: ``({file name: bytes}, {parameter: {"revision", "sha256", "line"}})``.

    Each revision is read from the workspace's RSI store and becomes a read-only input file of the run.
    Raises ValueError when RSI is not installed, the run would leave the Simulation Computer, or a
    revision parameter is empty.
    """
    names = [p["name"] for p in study_registry.applicable(entry, phase) if p["type"] == study_registry.REVISION_TYPE]
    if not names:
        return {}, {}
    from dozo.core import research_components
    from dozo.robot_learning.rsi import store
    if not research_components.enabled(root, "rsi"):
        raise ValueError("RSI is not installed.")
    if placement != "local":
        raise ValueError("RSI inputs run on the Simulation Computer.")
    files, pinned = {}, {}
    for name in names:
        if params[name] == "":
            raise ValueError(f"Choose a revision for {name}.")
        content, digest, line = store.pin_revision(root, workspace, params[name])
        files[f"rsi-revision-{name}.json"] = content
        pinned[name] = {"revision": params[name], "sha256": digest, "line": line}
    return files, pinned


def _parents(root, workspace, entry, chosen):
    """Verify each chosen parent run and return ``(pins, folders)`` keyed by the required phase.

    A parent must be a completed run of the same study, phase and workspace whose pinned files still
    hash to their digests. ``pins`` goes into ``job.json``; ``folders`` (absolute paths) goes into the
    recipe's ``request.json``. Raises ValueError or IntegrityError otherwise.
    """
    parents, folders = {}, {}
    for needed, identity in chosen.items():
        try:
            folder, parent = get(root, workspace, identity)
        except KeyError:
            raise ValueError(f"The selected {needed} run is unavailable in this workspace.") from None
        if parent["study_id"] != entry["id"] or parent["phase"] != needed:
            raise ValueError(f"The selected run is not a {needed} run of this study.")
        parents[needed] = {"run_id": identity, "artifact_sha256": verify(folder, parent)}
        folders[needed] = str(folder.resolve())
    return parents, folders


def _create(root, workspace, actor, entry, limits, revision, phase, params, parents, parent_folders, placement,
            *, admitted_code, sweep=None, position=None, identity=None, owner=None, files=None, rsi_inputs=None):
    """Write a run that is admitted and pinned but not started. Pinned input files are in place before job.json.

    The folder is staged under a temporary name and renamed into place, so the run appears whole or not
    at all. Returns ``(folder, job)`` with the job in the ``waiting`` state. Raises FileExistsError when
    the identity is already taken.
    """
    identity = identity or "study-run-" + uuid.uuid4().hex
    target = run_folder(root, identity)
    pinned = study_registry.pure(entry)
    job = {"id": identity, "study_id": entry["id"], "title": entry["title"], "phase": phase, "params": params,
           "parents": parents, "workspace": workspace, "actor": actor, "state": WAITING, "reason": None,
           "message": "Waiting to start.", "exit_code": None, "created_at": time.time(), "started_at": None,
           "finished_at": None, "deadline": None, "registry_revision": revision,
           "entry_digest": study_registry.entry_digest(entry), "module": entry["module"],
           "needs_gpu": entry["needs_gpu"], "python": None, "code_revision": admitted_code,
           # The study as it was when the run was admitted: a later revision of a workspace study
           # changes neither this run nor what a rerun of it means.
           "study_source": entry.get("source", "release"), "study_revision": entry.get("revision"), "study_entry": pinned,
           "placement": placement, "sweep": sweep, "position": position,
           # The supervisor and later readers use the limits this run was admitted under.
           "limits": {key: limits[key] for key in ("max_report_bytes", "max_artifact_files", "log_tail_bytes")},
           "run_timeout_s": limits["run_timeout_s"], "artifact_sha256": None}
    if owner:
        job["owner"] = dict(owner)
    if owner or files:
        job["inputs_sha256"] = {name: hashlib.sha256(data).hexdigest() for name, data in (files or {}).items()}
    if rsi_inputs:
        job["rsi_inputs"] = rsi_inputs
    # Publish the inputs and waiting record together. An interrupted write must leave
    # the reserved name free for a retry with the same request ID.
    if target.exists():
        raise FileExistsError(target)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".admit-") as tmp:
        staged = Path(tmp)
        for name, data in sorted((files or {}).items()):
            fd = os.open(staged / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o444)
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(fd)
        write_json(staged / "request.json", {"study_id": entry["id"], "phase": phase, "params": params,
                                            "parents": parent_folders, "seed_note": SEED_NOTE})
        write_json(staged / "job.json", job)
        _mark_candidate(target.parent.parent / "live-runs-v1" / identity)
        staged.rename(target)
        sync_directory(target.parent)
    return target, job


def _start(root, folder, job, place):
    """Start a waiting run where its placement allows, or raise ConfigChanged/ValueError and leave it waiting.

    Placement "local" runs on the Simulation Computer, a machine ID on that machine, and "spread" on the
    least busy registered machine that can take it, else on the Simulation Computer. The caller holds the
    launch lock. A run whose recipe sources changed since admission is closed as failed and returned.
    A remote run is marked ``queued`` with a deadline and waits for its machine's agent; a local run gets
    a detached supervisor process that inherits the run's ``worker.lock`` and, for a GPU study, the
    simulation GPU lease. Returns the updated job.
    """
    entry = job["study_entry"]
    expected = job.get("code_revision") or {}
    if expected.get("source") in ("checkout-runtime", "installed-runtime"):
        observed = code_revision(job["module"]) or {}
        if expected["revision"] != observed.get("revision"):
            job.update(state="failed", reason="code_changed", execution_code_revision=observed,
                       finished_at=time.time(), message="The recipe sources changed after admission. Submit a new experiment.")
            _save(folder, job)
            return job
    placement, remote = job.get("placement") or "local", None
    if placement != "local":
        try:
            if place is None:
                raise ValueError("Registered machines are unavailable on this Simulation Computer.")
            remote = place(entry, "auto" if placement == "spread" else placement)
        except ValueError:
            if placement != "spread":
                raise
    now = time.time()
    if remote is not None:
        job.update(state="queued", message=None, started_at=None, deadline=now + job["run_timeout_s"], python=None,
                   remote={"machine": remote["machine"], "silence_s": remote["silence_s"], "assigned_at": now, "reported_at": None})
        _save(folder, job)
        return job
    python = interpreter(root)
    if not os.access(python, os.X_OK):
        raise ValueError("The study interpreter is not installed on this Simulation Computer.")
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(
        filter(None, (str(PACKAGE_ROOT), os.environ.get("PYTHONPATH")))), PYTHONUNBUFFERED="1")
    with ExitStack() as stack:
        lease = None
        if entry["needs_gpu"]:
            # Simulation runs and other GPU work share this lease on the simulation card. The supervisor
            # and the recipe inherit the descriptor, so the lease lasts until the recipe's process group ends.
            from dozo.training import gpu_devices
            (root / "logs").mkdir(exist_ok=True)
            lease = stack.enter_context((root / "logs/simulation-gpu.lock").open("a"))
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ConfigChanged("The research GPU is reserved by another run.") from None
            index = gpu_devices.simulation_index()
            gpu, = gpu_devices.allocation(gpu_devices.inventory(refresh=True), [index], index, distributed=False)
            env["CUDA_VISIBLE_DEVICES"] = gpu["uuid"]
        else:
            # A CPU study must not wait for, or disturb, a card another job is using.
            env["CUDA_VISIBLE_DEVICES"] = ""
        job.update(state="queued", message=None, deadline=now + job["run_timeout_s"], python=str(python))
        with (folder / "worker.lock").open("a") as lock, (folder / "supervisor.log").open("wb") as log:
            # Take worker.lock before writing "queued", so status() never sees an active run with a free lock.
            fcntl.flock(lock, fcntl.LOCK_EX)
            _save(folder, job)
            fds = (lock.fileno(),) + ((lease.fileno(),) if lease else ())
            try:
                child = subprocess.Popen(
                    [sys.executable, "-m", "dozo.robot_learning.evaluation.study_runs", str(root), job["id"],
                     *map(str, fds)], pass_fds=fds, cwd=PACKAGE_ROOT, start_new_session=True,
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=env)
                # Reap the detached supervisor when it exits so it does not linger as a zombie.
                threading.Thread(target=child.wait, daemon=True).start()
            except OSError:
                job.update(state="failed", reason="launch_failed", finished_at=time.time(),
                           message="Could not start the study supervisor.")
                _save(folder, job)
                raise
    return job


@contextmanager
def _launch_lock(root, stop=None):
    """Hold ``launch.lock``, which serializes admission, dispatch, sweep control and cancellation.

    Yields True once held. With a ``stop`` event the lock is polled every 0.1 s and the context yields
    False without the lock if ``stop`` is set first, so a stopping dispatcher never blocks.
    """
    base = directory(root)
    base.mkdir(parents=True, exist_ok=True)
    with (base / "launch.lock").open("a") as guard:
        if stop is None:
            fcntl.flock(guard, fcntl.LOCK_EX)
        else:
            while not stop.is_set():
                try:
                    fcntl.flock(guard, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    stop.wait(0.1)
            else:
                yield False
                return
        yield True


def _standalone_active(root, workspace, study_id):
    """Active runs of a study in a workspace that count toward ``max_active_runs_per_study``.

    Runs of a sweep or of an owning component have their own limits and are not counted.
    """
    return sum(1 for _, row in _live_records(root)
               if row["workspace"] == workspace and row["study_id"] == study_id
               and row["state"] in ACTIVE and not row.get("sweep") and not row.get("owner"))


def _owner_active(root, workspace, kind):
    """Active runs a research component of ``kind`` owns in a workspace, checked against its cap."""
    return sum(1 for _, row in _live_records(root, owner_kind=kind)
               if row["workspace"] == workspace and row["state"] in ACTIVE)


def launch(root, workspace, actor, body, place=None, *, request_revision=None, ownership=nullcontext()):
    """Admit one phase of a study for ``POST /api/studies/runs`` and ``study_cli launch``.

    ``body`` holds ``study_id``, ``phase`` and optional ``params``, ``parents`` (``{phase: run ID}``),
    ``placement``, ``queue`` and ``request_id``. A repeated ``request_id`` from the same workspace and
    actor with the same request returns the run it already admitted; with a different request it raises
    ConfigChanged. ``request_revision`` is the catalog revision the client reviewed (None from the CLI).
    ``ownership`` is the gateway's workspace write grant, held while the run is first published. The
    caller has already checked editor access. Returns the run record (see ``_launch``).
    """
    from dozo.core.submissions import submit
    if not isinstance(body, dict):
        raise ValueError("Send a study request object.")
    body = dict(body)
    key = body.pop("request_id", None)
    return submit(root, "study-run-", workspace, actor, key, [body, request_revision], lambda i: run_folder(root, i),
                  status, lambda i: _launch(root, workspace, actor, body, place, i, ownership=ownership,
                                            request_revision=request_revision))


class ExecutionChanged(ConfigChanged):
    """A managed run no longer has the source revision accepted by its owner."""


def recover_managed(root, workspace, actor, key, study_id, phase, kind, line, generation):
    """Look up the exact RSI attempt, including a publication interrupted before the handoff.

    Returns the run admitted under request ID ``key``, or None when no run was published for it.
    Raises IntegrityError when the reserved run belongs to another line or generation, and
    ConfigChanged when it does not match its reservation.
    """
    from dozo.core.submissions import published

    def original_request(folder):
        job = _read(folder)
        params = {"line": line, "generation": generation, "input_sha256": job["inputs_sha256"]["input.json"]}
        owner = {"kind": kind, "line": line}
        if (job["study_id"] != study_id or job["phase"] != phase or job["params"] != params
                or any(job["owner"].get(k) != v for k, v in owner.items())):
            raise IntegrityError("The reserved study run belongs to a different generation.")
        body = {"study_id": study_id, "phase": phase, "params": params, "placement": "local"}
        return job, [body, None, owner, job["inputs_sha256"]]

    return published(root, "study-run-", workspace, actor, key, lambda i: run_folder(root, i), original_request)


def launch_managed(root, workspace, actor, body, owner, files, place=None, *, request_revision=None,
                   expected_code=None, ownership=nullcontext()):
    """Admit a run of a study a research component starts. Internal: no HTTP route reaches it.

    `owner = {"kind", "line", "cap"}`: `kind` is the study's `managed_by`, and at most `cap` runs of that kind
    are active per workspace. A run beyond the cap, or one that cannot start now, waits for the dispatcher.
    Owned runs never count toward `max_active_runs_per_study`, nor standalone runs toward a cap. `files` maps
    plain names to bytes; each is written read-only into the run folder before the run can start and pinned
    in `inputs_sha256`, and a run whose input changed before it closed fails with `input_changed`. The run
    is placed on the Simulation Computer. `body["request_id"]` is required: a repeated ID with the same request returns
    the same run, so an owner that crashes between admitting a run and recording it finds that run again.
    The ownership context validates and holds the owner under the launch lock through publication.
    """
    from dozo.core.submissions import submit
    if not isinstance(body, dict):
        raise ValueError("Send a study request object.")
    if (not isinstance(owner, dict) or set(owner) != {"kind", "line", "cap"} or not isinstance(owner["kind"], str)
            or not isinstance(owner["line"], str) or not 0 < len(owner["line"]) <= 128
            or type(owner["cap"]) is not int or owner["cap"] < 1):
        raise ValueError("An owned run needs its owner's kind, line and a cap of at least 1.")
    if not isinstance(files, dict) or any(not isinstance(name, str) or not INPUT_NAME.fullmatch(name) or name in RESERVED
                                          or not isinstance(data, bytes) for name, data in files.items()):
        raise ValueError("Input files are bytes under plain names that the platform and recipes do not write.")
    if not isinstance(body.get("request_id"), str):
        raise ValueError("An owned run needs a request ID, so a repeated admission returns the same run.")
    body = {**body, "placement": "local"}
    key = body.pop("request_id", None)
    # The cap schedules the run; it is not part of what the request asks for.
    request = [body, request_revision, {"kind": owner["kind"], "line": owner["line"]},
               {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}]
    return submit(root, "study-run-", workspace, actor, key, request, lambda i: run_folder(root, i), status,
                  lambda i: _launch(root, workspace, actor, body, place, i, dict(owner), dict(files),
                                    request_revision=request_revision, expected_code=expected_code, ownership=ownership))


def _launch(root, workspace, actor, body, place, identity, owner=None, files=None, *, ownership=nullcontext(),
            request_revision=None, expected_code=None):
    """Admit one phase. Returns the run; a started run's supervisor runs detached.

    `body["placement"]` is "local" (default), "spread" or a registered machine's ID, resolved by
    `place(entry, choice)`. With `body["queue"]` true a run that cannot start now waits instead of being
    refused, and the dispatcher starts it when its study and placement have room. An owned run always waits.
    Without `queue`, a busy study raises ConfigChanged, and a run `_start` refuses with ConfigChanged or
    ValueError is removed before that error is raised. Raises ExecutionChanged when `expected_code` no
    longer matches the recipe sources.
    """
    root = Path(root)
    entry, limits, revision, phase, params, chosen, placement = _prepare(
        root, workspace, body, owner=owner, request_revision=request_revision)
    pinned_files, rsi_inputs = _revision_inputs(root, workspace, entry, phase, params, placement)
    files = {**(files or {}), **pinned_files}
    queue = body.get("queue", False) or owner is not None
    with _launch_lock(root):
        parents, parent_folders = _parents(root, workspace, entry, chosen)
        busy = (_owner_active(root, workspace, owner["kind"]) >= owner["cap"] if owner
                else _standalone_active(root, workspace, entry["id"]) >= limits["max_active_runs_per_study"])
        if busy and not queue:
            raise ConfigChanged("This study already has an active run in the workspace. Wait for it, cancel it, or queue this run.")
        admitted_code = code_revision(entry["module"])
        if expected_code is not None and expected_code.get("revision") != (admitted_code or {}).get("revision"):
            raise ExecutionChanged("The study code changed during admission.")
        with ownership, study_registry.admission(root, workspace, request_revision):
            folder, job = _create(root, workspace, actor, entry, limits, revision, phase, params, parents, parent_folders,
                                  placement, admitted_code=admitted_code, identity=identity, owner=owner, files=files, rsi_inputs=rsi_inputs)
        if busy:
            job["message"] = (f"Waiting for another {owner['kind'].upper()} run in this workspace to end." if owner
                              else "Waiting for the active run of this study to end.")
            _save(folder, job)
            return job
        try:
            return _start(root, folder, job, place)
        except (ConfigChanged, ValueError) as error:
            if queue:
                job["message"] = f"Waiting: {error}"
                _save(folder, job)
                return job
            shutil.rmtree(folder, ignore_errors=True)  # Never started: nothing of it is kept.
            raise


def check_module(root, module, timeout=30):
    """Checks for registering a recipe: it imports with the Simulation Computer's study interpreter, and its
    entry point accepts the platform's arguments. The module is code an administrator installed; nothing new
    is fetched.

    Each check runs the interpreter with the GPU hidden and stops after ``timeout`` seconds. Returns
    ``{"module", "interpreter", "ok", "checks": [{"label", "ok", "detail"}]}`` where ``detail`` holds up to
    the last 600 characters of output from a failed check. Raises ValueError for a name that is not a
    dotted Python identifier. Serves the registry's ``check`` action, which requires editor access."""
    if not isinstance(module, str) or not module or len(module) > 200 or not all(part.isidentifier() for part in module.split(".")):
        raise ValueError("Name an importable module, for example my_package.my_study.")
    python = interpreter(root)
    env = dict(os.environ, PYTHONPATH=os.pathsep.join(filter(None, (str(PACKAGE_ROOT), os.environ.get("PYTHONPATH")))),
               CUDA_VISIBLE_DEVICES="", PYTHONDONTWRITEBYTECODE="1")
    def run(args):
        try:
            done = subprocess.run([str(python), *args], capture_output=True, text=True, timeout=timeout, env=env,
                                  cwd=PACKAGE_ROOT, stdin=subprocess.DEVNULL)
            return done.returncode, (done.stdout + done.stderr)[-600:]
        except subprocess.TimeoutExpired:
            return None, f"No answer within {timeout} s."
        except OSError as error:
            return None, str(error)
    imported, output = run(["-c", "import importlib, sys; importlib.import_module(sys.argv[1])", module])
    checks = [{"label": "Module imports on the Simulation Computer", "ok": imported == 0, "detail": None if imported == 0 else output.strip()}]
    if imported == 0:
        code, output = run(["-m", module, "--help"])
        accepts = code == 0 and all(flag in output for flag in ("--phase", "--out", "--request"))
        checks.append({"label": "Entry point accepts --phase --out --request", "ok": accepts,
                       "detail": None if accepts else (output.strip() or "The help text names none of the three arguments.")})
    return {"module": module, "interpreter": str(python), "ok": all(c["ok"] for c in checks), "checks": checks}


# Sweeps --------------------------------------------------------------------------------------------------
# A sweep admits one waiting run per combination of the values to vary. Each run is ordinary: its own
# parameters, parents, placement and pinned files. The dispatcher starts them in order, at most
# `max_parallel` at a time, and stops the sweep after `stop_after_failures` failed runs.

def sweep_directory(root):
    """The folder that holds one ``<sweep ID>.json`` per sweep under the installation ``root``."""
    return Path(root) / "var/dozo/studies/sweeps"


def _sweep_path(root, identity):
    """The record path of sweep ``identity``; KeyError for a value that is not a sweep ID."""
    if not isinstance(identity, str) or not SWEEP_ID.fullmatch(identity):
        raise KeyError("Unknown sweep")
    return sweep_directory(root) / f"{identity}.json"


def _read_sweep(root, identity):
    """Read a sweep record of any workspace; KeyError when it is missing or not a regular file."""
    path = _sweep_path(root, identity)
    if not regular(path):
        raise KeyError("Unknown sweep")
    return json.loads(path.read_bytes())


def create_sweep(root, workspace, actor, body, place=None, *, request_revision=None, ownership=nullcontext()):
    """Admit a sweep for ``POST /api/studies/sweeps``. Returns its detail (see ``sweep_detail``).

    ``body`` is a launch request plus ``vary`` (``{parameter: [values]}``), ``max_parallel`` (1 to 16)
    and ``stop_after_failures`` (0 means never), and an optional ``request_id``. A repeated request ID
    with the same request returns the existing sweep unless its admission was interrupted, which raises
    ConfigChanged. The caller has already checked editor access and the catalog revision.
    """
    from dozo.core.submissions import submit
    if not isinstance(body, dict):
        raise ValueError("Send a sweep request object.")
    body = dict(body)
    key = body.pop("request_id", None)

    def replay(path):
        sweep = sweep_detail(root, workspace, path.stem)
        if sweep["state"] == "preparing" or sweep.get("admission_interrupted"):
            raise ConfigChanged("Sweep admission was interrupted. Start a new sweep.")
        return sweep

    return submit(root, "study-sweep-", workspace, actor, key, [body, request_revision],
                  lambda i: _sweep_path(root, i), replay,
                  lambda i: _create_sweep(root, workspace, actor, body, place, i, ownership, request_revision), record_name="")


def _create_sweep(root, workspace, actor, body, place, identity, ownership, request_revision):
    """Admit every combination of `vary` as a waiting run, then let the dispatcher start what fits."""
    root = Path(root)
    extra = {"vary", "max_parallel", "stop_after_failures"}
    base = {k: v for k, v in body.items() if k not in extra}
    entry, limits, revision, phase, _, chosen, placement = _prepare(
        root, workspace, base, request_revision=request_revision)
    vary, parallel, stop = body.get("vary"), body.get("max_parallel", 1), body.get("stop_after_failures", 0)
    declared = {p["name"]: p for p in study_registry.applicable(entry, phase)}
    if any(p["type"] == study_registry.REVISION_TYPE for p in declared.values()):
        raise ValueError("A sweep cannot take an RSI revision. Launch each run on its own.")
    if not isinstance(vary, dict) or not vary or any(name not in declared for name in vary):
        raise ValueError("Choose at least one parameter of this phase to vary.")
    if any(not isinstance(values, list) or not values or len(set(map(json.dumps, values))) != len(values) for values in vary.values()):
        raise ValueError("Give each varied parameter a list of distinct values.")
    if type(parallel) is not int or not 1 <= parallel <= 16 or type(stop) is not int or not 0 <= stop <= limits["max_sweep_runs"]:
        raise ValueError("Runs at once is 1 to 16; stop after 0 (never) or more failures.")
    count = math.prod(len(values) for values in vary.values())
    if count > limits["max_sweep_runs"]:
        raise ValueError(f"A sweep starts at most {limits['max_sweep_runs']} runs; this one would start {count}.")
    combos = [{}]
    for name, values in vary.items():
        combos = [{**c, name: v} for c in combos for v in values]
    fixed = body.get("params", {})
    if not isinstance(fixed, dict) or set(fixed) & set(vary):
        raise ValueError("A parameter is either fixed or varied.")
    resolved = [study_registry.resolve(entry, phase, {**fixed, **combo}, limits) for combo in combos]
    identity = identity or "study-sweep-" + uuid.uuid4().hex
    with _launch_lock(root):
        parents, parent_folders = _parents(root, workspace, entry, chosen)
        admitted_code = code_revision(entry["module"])
        ids = ["study-run-" + uuid.uuid4().hex for _ in resolved]
        sweep = {"id": identity, "workspace": workspace, "actor": actor, "study_id": entry["id"], "title": entry["title"],
                 "phase": phase, "fixed": fixed, "vary": vary, "placement": placement, "max_parallel": parallel,
                 "stop_after_failures": stop, "state": "preparing", "created_at": time.time(), "runs": ids,
                 "message": None}
        sweep_directory(root).mkdir(parents=True, exist_ok=True)
        path = _sweep_path(root, identity)
        # The preparing record protects the workspace while we pin the individual runs.
        with ownership, study_registry.admission(root, workspace, request_revision):
            _save_sweep(root, path, sweep)
        for position, (run_id, params) in enumerate(zip(ids, resolved), 1):
            _create(root, workspace, actor, entry, limits, revision, phase, params, parents, parent_folders,
                    placement, admitted_code=admitted_code, sweep=identity, position=position, identity=run_id)
        sweep["state"] = "running"
        _save_sweep(root, path, sweep)
    dispatch(root, lambda _workspace: place, workspace=workspace)
    return sweep_detail(root, workspace, identity)


def sweep_detail(root, workspace, identity):
    """A sweep of ``workspace`` with ``counts`` per run state and ``run_rows``, one summary per readable run.

    Raises KeyError for an unknown sweep or one of another workspace.
    """
    sweep = _read_sweep(root, identity)
    if sweep["workspace"] != workspace:
        raise KeyError("Unknown sweep")
    rows = []
    for run_id in sweep["runs"]:
        try:
            job = status(run_folder(Path(root), run_id))
        except (OSError, ValueError, KeyError):
            continue
        rows.append({k: job.get(k) for k in ("id", "position", "params", "state", "reason", "message", "remote",
                                               "started_at", "finished_at")})
    counts = {}
    for row in rows:
        counts[row["state"]] = counts.get(row["state"], 0) + 1
    return {**sweep, "counts": counts, "run_rows": rows}


def sweeps(root, workspace, study_id=None):
    """Sweeps of ``workspace``, optionally of one study, newest first, each as ``sweep_detail`` returns it."""
    folder = sweep_directory(root)
    out = []
    for path in sorted(folder.glob("study-sweep-*.json")) if folder.is_dir() else []:
        try:
            sweep = json.loads(path.read_bytes())
        except (OSError, ValueError):
            continue
        if sweep["workspace"] == workspace and study_id in (None, sweep["study_id"]):
            out.append(sweep_detail(root, workspace, sweep["id"]))
    return sorted(out, key=lambda s: s["created_at"], reverse=True)


def control_sweep(root, workspace, identity, action):
    """pause · resume · cancel (the runs that have not started) · stop (also cancel the running ones).

    Pause keeps waiting runs from starting; runs already active continue. Both cancel and stop end the
    sweep as ``cancelled``. Returns the sweep detail. Raises KeyError for a sweep of another workspace and
    ConfigChanged while admission is unfinished or after the sweep has ended.
    """
    if action not in ("pause", "resume", "cancel", "stop"):
        raise ValueError("Pause, resume, cancel or stop a sweep.")
    with _launch_lock(root):
        sweep = _read_sweep(root, identity)
        if sweep["workspace"] != workspace:
            raise KeyError("Unknown sweep")
        if sweep["state"] == "preparing":
            raise ConfigChanged("Sweep admission was interrupted. Wait for the dispatcher to close it.")
        if sweep["state"] in ("completed", "cancelled", "stopped"):
            raise ConfigChanged("This sweep has ended.")
        if action in ("pause", "resume"):
            sweep["state"] = "paused" if action == "pause" else "running"
        else:
            _end_sweep(root, sweep, "cancelled", "Cancelled by an operator.", stop_running=action == "stop")
        _save_sweep(root, _sweep_path(root, identity), sweep)
    return sweep_detail(root, workspace, identity)


def _end_sweep(root, sweep, state, message, stop_running=False):
    """Cancel the sweep's waiting runs (and active ones with ``stop_running``) and mark it ended in memory.

    The caller holds the launch lock and saves the sweep record.
    """
    for run_id in sweep["runs"]:
        folder = run_folder(Path(root), run_id)
        try:
            job = status(folder)
        except (OSError, ValueError, KeyError):
            continue
        if job["state"] == WAITING or stop_running and job["state"] in ACTIVE:
            _cancel_run(folder, job, message)
    sweep.update(state=state, message=message, ended_at=time.time())


def dispatch(root, placer=None, *, reconcile=False, stop=None, owner_kind=None, workspace=None):
    """Start waiting runs, oldest first, while their sweep or study has room. Returns the started run IDs.

    `placer(workspace)` returns that workspace's `place(entry, choice)`, or None without registered machines.
    With `owner_kind`, only waiting runs that owner kind started are considered, sweeps are left as they are,
    and no other run is started or rewritten: a component's shell command can start its own runs on a host
    whose gateway places the others.

    The gateway's dispatcher thread calls this when the live-run index changes, when woken by a write and
    on a short retry cadence, with ``reconcile`` set periodically to rebuild the indexes from the native
    records. ``stop`` makes a shutting-down dispatcher return early without the lock. ``workspace`` limits
    the pass to one workspace's waiting runs, as when a sweep has just been admitted. A run that cannot
    start keeps waiting with the reason in its message. Sweeps that reach their failure limit or finish
    are settled in the same pass.
    """
    root, started = Path(root), []
    with _launch_lock(root, stop) as locked:
        if not locked:
            return started
        active_sweeps = {} if owner_kind else _live_sweeps(root, reconcile, stop)
        if stop is not None and stop.is_set():
            return started
        waiting = []
        standalone, sweep_counts, owned = Counter(), Counter(), Counter()
        for source, row in _live_records(root, reconcile=reconcile, stop=stop, owner_kind=owner_kind):
            # Older native writers and a restored run directory may predate the assignment index.
            if row["state"] in ACTIVE and (row.get("remote") or {}).get("machine"):
                _mark_assignment(source, row["remote"]["machine"])
            if row["state"] == WAITING:
                waiting.append(row)
            elif row["state"] in ACTIVE:
                if row.get("sweep"):
                    sweep_counts[row["sweep"]] += 1
                elif row.get("owner"):
                    owned[row["workspace"], row["owner"]["kind"]] += 1
                else:
                    standalone[row["workspace"], row["study_id"]] += 1
        # A failure observed during the scan can free a slot and reach the stop limit together.
        _settle_sweeps(root, active_sweeps, stop_only=True)
        waiting.sort(key=lambda row: (row["created_at"], row.get("position") or 0))
        limits = study_registry.registry()[1]
        for job in waiting:
            # Immediate sweep admission supplies only the submitting workspace's placement rules.
            if workspace is not None and job["workspace"] != workspace:
                continue
            if stop is not None and stop.is_set():
                return started
            folder, sweep_id, owner = run_folder(root, job["id"]), job.get("sweep"), job.get("owner")
            if sweep_id:
                sweep = active_sweeps.get(sweep_id)
                if not sweep or sweep["state"] != "running" or sweep_counts[sweep_id] >= sweep["max_parallel"]:
                    continue
            elif owner:
                if not study_registry.listed(root, job.get("study_entry") or {}):
                    # The component that owns the run is switched off: a queued generation must not start.
                    message = "Waiting: the research component that starts this study is switched off."
                    if job.get("message") != message:
                        job["message"] = message
                        _save(folder, job)
                    continue
                if owned[job["workspace"], owner["kind"]] >= owner["cap"]:
                    continue
            elif standalone[job["workspace"], job["study_id"]] >= limits["max_active_runs_per_study"]:
                continue
            try:
                updated = _start(root, folder, job, placer(job["workspace"]) if placer else None)
                if updated["state"] in ACTIVE:
                    started.append(job["id"])
                    if sweep_id:
                        sweep_counts[sweep_id] += 1
                    elif owner:
                        owned[job["workspace"], owner["kind"]] += 1
                    else:
                        standalone[job["workspace"], job["study_id"]] += 1
                elif sweep_id and updated["state"] == "failed":
                    _settle_sweeps(root, {sweep_id: sweep}, stop_only=True)
            except (ConfigChanged, ValueError) as error:
                if job.get("message") != f"Waiting: {error}":
                    job["message"] = f"Waiting: {error}"
                    _save(folder, job)
        if stop is None or not stop.is_set():
            _settle_sweeps(root, active_sweeps)
    return started


def _live_sweeps(root, reconcile, stop):
    """Read each current sweep once under launch.lock. Periodically recover legacy and restored files."""
    folder = sweep_directory(root)
    base = folder.parent / "live-sweeps-v1"
    ready = base / "initialized"
    rebuild = reconcile or not ready.is_file()
    if rebuild:
        _index_directory(base)
    files = folder.glob("study-sweep-*.json") if rebuild else base.glob("study-sweep-*")
    active = {}
    for file in files:
        if stop is not None and stop.is_set():
            return active
        identity = file.stem if rebuild else file.name
        if not SWEEP_ID.fullmatch(identity):
            continue
        marker = base / identity
        try:
            sweep = _read_sweep(root, identity)
        except KeyError:
            marker.unlink(missing_ok=True)
            continue
        except (OSError, ValueError):
            continue
        # Admission and dispatch share launch.lock. A preparing sweep here lost its writer.
        if sweep.get("state") == "preparing":
            sweep["admission_interrupted"] = True
            _end_sweep(root, sweep, "cancelled", "Sweep admission was interrupted before any run started.")
            _save_sweep(root, _sweep_path(root, identity), sweep)
        elif sweep.get("state") in ("running", "paused"):
            if rebuild:
                _mark_candidate(marker)
            active[identity] = sweep
        elif not rebuild or marker.exists():
            marker.unlink(missing_ok=True)
    if rebuild and not ready.is_file():
        write_json(ready, {"version": 1})
    return active


def _settle_sweeps(root, active, stop_only=False):
    """Settle active sweeps under launch.lock, reusing the sweep records from this dispatch."""
    for identity, sweep in active.items():
        if sweep["state"] not in ("running", "paused") or stop_only and not sweep["stop_after_failures"]:
            continue
        states = [_state(root, r) for r in sweep["runs"]]
        failed = states.count("failed")
        if sweep["stop_after_failures"] and failed >= sweep["stop_after_failures"] and WAITING in states:
            _end_sweep(root, sweep, "stopped", f"Stopped after {failed} failed run{'s' if failed != 1 else ''}.")
        elif not stop_only and not any(s == WAITING or s in ACTIVE for s in states):
            sweep.update(state="completed", ended_at=time.time())
        else:
            continue
        _save_sweep(root, _sweep_path(root, identity), sweep)


def _state(root, run_id):
    """The polled state of a run, or None when its record is unreadable."""
    try:
        return status(run_folder(Path(root), run_id))["state"]
    except (OSError, ValueError, KeyError):
        return None


def live_managed_ids(root, workspace, kind, line):
    """Find an owner's live runs under the launch lock held by cancellation."""
    return {job["id"] for _, job in _live_records(root, owner_kind=kind)
            if job["workspace"] == workspace and job["owner"]["line"] == line}


@contextmanager
def cancellation(root, workspace):
    """Reserve dispatch before a cancellation takes workspace authority or an owning line lock.

    Yields ``stop(identity)``, which cancels a run of ``workspace`` (KeyError for another workspace's run)
    while the launch lock keeps the dispatcher from starting it in between.
    """
    def stop(identity):
        folder, job = get(root, workspace, identity)
        return _cancel_run(folder, job, "Cancelled before the recipe started.")

    with _launch_lock(root):
        yield stop


def cancel(root, workspace, identity):
    """Cancel one run of ``workspace`` for ``POST /api/studies/runs/<run>/cancel`` and ``study_cli cancel``.

    Returns the run record. A waiting run, or a remote run its machine has not taken, closes at once; an
    active run gets a ``cancel`` request that its supervisor or machine acts on. Raises KeyError for a run
    of another workspace. The HTTP caller checks editor access and refuses runs RSI owns.
    """
    with cancellation(root, workspace) as stop:
        return stop(identity)


def _cancel_run(folder, job, message):
    """Request cancellation through the ``cancel`` file and close the run here when nothing else would."""
    if job["state"] in ACTIVE:
        (folder / "cancel").touch()
    if job["state"] == WAITING or job["state"] == "queued" and job.get("remote"):
        # No supervisor watches a run that has not started or still waits for its machine: close it here.
        with (folder / "remote.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            job = _read(folder)
            if job["state"] in ("queued", WAITING):
                job.update(state="cancelled", reason="cancelled", finished_at=time.time(), message=message)
                _save(folder, job)
    return job


def _stop(child):
    """Stop the recipe's process group: SIGTERM, up to 5 s to exit, then SIGKILL and reap the leader."""
    signal_child_group(child.pid, signal.SIGTERM)
    deadline = time.monotonic() + 5
    while child_exit_code(child.pid, block=False) is None and time.monotonic() < deadline:
        time.sleep(.05)
    signal_child_group(child.pid, signal.SIGKILL)
    child.wait()


def _close(folder, job, returncode):
    """Record how a finished recipe ended: its exit status, then its report, then its pinned files.

    Updates ``job`` in memory; the caller saves it. Only a zero exit with a valid report, sealable files
    and unchanged pinned inputs completes the run. Raises IntegrityError from ``seal``.
    """
    job["exit_code"] = returncode
    if returncode:
        job.update(state="failed", reason="exit_code", message=f"The recipe exited with status {returncode}.")
        return
    report, problem = read_report(folder, job)
    if report is None:
        job.update(state="failed", reason="invalid_report", message=problem or "The recipe exited without writing report.json.")
        return
    pinned = seal(folder, job["limits"]["max_artifact_files"])
    changed = sorted(name for name, digest in (job.get("inputs_sha256") or {}).items() if pinned.get(name) != digest)
    if changed:
        job.update(state="failed", reason="input_changed", message=f"A pinned input changed before the run closed: {changed[0]}.")
        return
    job.update(state="completed", reason="completed", artifact_sha256=pinned)


# Remote runs ---------------------------------------------------------------------------------------------
# A run placed on a registered machine has no local supervisor. Its machine's agent starts it, reports
# progress and log, uploads every file it produced with its digest and states the exit status. The
# gateway then closes it with the same report validation and file pinning as a local run.

def _remote_liveness(folder, machine=None):
    """Read a remote run under ``remote.lock`` and close it when its deadline passed or its machine went silent.

    With ``machine``, a run placed elsewhere is returned unchanged. Silence is measured from the last
    report against ``silence_s`` (seconds, 120 for an older record without it).
    """
    with (folder / "remote.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        job = _read(folder)
        remote, now = job.get("remote") or {}, time.time()
        if job["state"] not in ACTIVE or (machine is not None and remote.get("machine") != machine):
            return job
        if job["state"] == "running" and remote.get("delivery_claim"):
            # An offline worker may already hold finished results. Keep its slot until it
            # acknowledges cancellation/timeout or the operator explicitly abandons the run.
            if now - remote["reported_at"] > remote["silence_s"]:
                if (folder / "cancel").exists():
                    job.update(state="cancelled", reason="cancelled", finished_at=now,
                               message="Cancelled while disconnected. Remote execution and delivery were not confirmed.")
                    _save(folder, job)
                elif remote.get("connection") != "offline":
                    remote["connection"] = "offline"
                    job["message"] = "Waiting for the machine to reconnect and reconcile this run."
                    _save(folder, job)
            return job
        if now >= job["deadline"]:
            job.update(state="failed", reason="timeout", finished_at=now, message="The run reached the configured wall-time limit.")
        elif job["state"] == "running" and now - (remote.get("reported_at") or job["started_at"] or now) > remote.get("silence_s", 120):
            job.update(state="failed", reason="supervisor_lost", finished_at=now,
                       message=f"Machine {remote.get('machine')} stopped reporting. Files received so far are retained.")
        else:
            return job
        _save(folder, job)
        return job


def _owned(root, machine, identity):
    """``(folder, job)`` of a run placed on ``machine``; KeyError for any other run, so an agent reaches only its own."""
    folder = run_folder(Path(root), identity)
    if not regular(folder / "job.json"):
        raise KeyError("Unknown study run")
    job = _read(folder)
    if (job.get("remote") or {}).get("machine") != machine:
        raise KeyError("Unknown study run")
    return folder, job


def _assignment_path(folder, machine):
    # Opaque registry IDs and legacy names must never become filesystem path components.
    digest = hashlib.sha256(machine.encode()).hexdigest()
    return folder.parent.parent / "machine-assignments-v1" / digest / folder.name


def _index_directory(path):
    """Create an index directory and fsync its parent so the new entry survives a crash."""
    try:
        path.mkdir()
    except FileExistsError:
        return
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _mark_candidate(path):
    """Publish an empty index marker; its name is the record ID and its content carries nothing."""
    if not path.is_file():
        _index_directory(path.parent)
        write_json(path, {})


def _mark_assignment(folder, machine):
    """Mark the run as a candidate in ``machine``'s assignment index, creating the index levels it needs."""
    path = _assignment_path(folder, machine)
    if not path.is_file():
        _index_directory(path.parent.parent)
        _mark_candidate(path)


def _live_records(root, *, reconcile=False, stop=None, owner_kind=None):
    """Under the launch lock, repair from native records once and then verify only live candidates.

    Yields ``(folder, job)`` for waiting and active runs. A rebuild (``reconcile`` or a missing
    ``initialized`` marker) scans every run; afterward only the markers in ``live-runs-v1`` are read, and
    a marker whose run has ended or vanished is removed. A filtered rebuild (``owner_kind``) never marks the
    index ready, because it did not visit every run.
    """
    base = directory(root).parent / "live-runs-v1"
    ready = base / "initialized"
    if reconcile or not ready.is_file():
        _index_directory(base)
        for folder, job in run_records(root, owner_kind=owner_kind):
            if stop is not None and stop.is_set():
                return  # The incomplete rebuild cannot publish its ready record.
            marker = base / folder.name
            if job["state"] == WAITING or job["state"] in ACTIVE:
                _mark_candidate(marker)
                yield folder, job
            elif marker.exists():
                marker.unlink(missing_ok=True)
        if owner_kind is None and not ready.is_file():
            write_json(ready, {"version": 1})
        return
    for marker in base.glob("study-run-*"):
        if stop is not None and stop.is_set():
            return
        if not RUN_ID.fullmatch(marker.name):
            continue
        try:
            folder = run_folder(root, marker.name)
            if owner_kind is not None and (_read(folder).get("owner") or {}).get("kind") != owner_kind:
                continue
            job = status(folder)
        except FileNotFoundError:
            marker.unlink(missing_ok=True)
            continue
        except (OSError, ValueError, KeyError, IntegrityError):
            continue
        if job["state"] == WAITING or job["state"] in ACTIVE:
            yield folder, job
        else:
            marker.unlink(missing_ok=True)


def _initialize_assignments(root):
    """Build the per-machine assignment index from the native records once, under the launch lock.

    Returns the index directory. Later writers keep it current through ``_save``.
    """
    base = directory(root).parent / "machine-assignments-v1"
    ready = base / "initialized"
    if not ready.is_file():
        with _launch_lock(root):
            if not ready.is_file():
                _index_directory(base)
                for folder, job in run_records(root):
                    machine = (job.get("remote") or {}).get("machine")
                    if machine and job["state"] in ACTIVE:
                        _mark_assignment(folder, machine)
                write_json(ready, {"version": 1})
    return base


def _discard_stale_assignment(folder, machine, marker):
    """Remove ``machine``'s marker for a run that is gone, ended or placed elsewhere."""
    # A queued writer publishes the hint while holding launch.lock. Do not drop its in-flight hint.
    with (folder.parent / "launch.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        try:
            job = _read(folder)
        except FileNotFoundError:
            marker.unlink(missing_ok=True)
            return
        if job["state"] not in ACTIVE or (job.get("remote") or {}).get("machine") != machine:
            marker.unlink(missing_ok=True)


def remote_assignments(root, machine):
    """Read this machine's candidates; the native run, deadline, cancellation and owner remain authoritative.

    Returns the IDs of queued runs placed on ``machine`` that no one has asked to cancel, in ID order.
    The agent's heartbeat (``POST /api/compute/agent/heartbeat``) lists them; ``machine`` is the ID its key
    authenticated. Each candidate is checked for timeout and silence first, and stale markers are removed.
    """
    base = _initialize_assignments(root) / hashlib.sha256(machine.encode()).hexdigest()
    out = []
    for marker in sorted(base.glob("study-run-*")):
        if not RUN_ID.fullmatch(marker.name):
            continue
        try:
            folder = run_folder(root, marker.name)
            if not regular(folder / "job.json"):
                _discard_stale_assignment(folder, machine, marker)
                continue
            job = _remote_liveness(folder, machine)
            if (job.get("remote") or {}).get("machine") != machine or job["state"] not in ACTIVE:
                _discard_stale_assignment(folder, machine, marker)
            elif job["state"] == "queued" and not (folder / "cancel").exists():
                out.append(job["id"])
        except (OSError, ValueError, KeyError, IntegrityError):
            continue
    return out


def remote_removed(root, machine):
    """Revoked credentials can never deliver again. Release the removed machine's active reservations.

    Called by Compute after an administrator removes a machine. Every active run placed on it, in any
    workspace, fails with ``machine_removed``.
    """
    for row in runs(root, None):
        if row["state"] not in ACTIVE or (row.get("remote") or {}).get("machine") != machine:
            continue
        folder, _ = _owned(root, machine, row["id"])
        with (folder / "remote.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            job = _read(folder)
            if job["state"] in ACTIVE:
                job.update(state="failed", reason="machine_removed", finished_at=time.time(),
                           message="The machine was removed. Remote execution and any undelivered files are unconfirmed.")
                _save(folder, job)


def _tail_reserve(job):
    """Bytes at the end of a remote log the agent keeps when the log exceeds MAX_REMOTE_LOG."""
    return min(job["limits"]["log_tail_bytes"], MAX_REMOTE_LOG // 2)


def remote_start(root, machine, identity, claim=None):
    """The agent takes a queued run. Returns what it needs to run the registered recipe.

    Serves ``POST /api/compute/agent/jobs/<run>/start``. ``claim`` (32 hex digits) opts into outbox
    delivery: a later start with the same claim on a running run is a replay and returns the same spec,
    so an agent that restarted can resume delivery. The spec names the module, phase, parameters,
    deadline (seconds since the epoch) and remaining ``timeout_s``, the parent runs' pinned files and the
    log limits. Raises KeyError for a run not placed on ``machine``, ValueError for a malformed claim,
    and ConfigChanged when the run is no longer queued or was cancelled (which closes it).
    """
    folder, _ = _owned(root, machine, identity)
    with (folder / "remote.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        job = _read(folder)
        if claim is not None and (not isinstance(claim, str) or not re.fullmatch(r"[0-9a-f]{32}", claim)):
            raise ValueError("Invalid delivery claim.")
        replay = claim and job["state"] == "running" and claim == job["remote"].get("delivery_claim")
        if job["state"] != "queued" and not replay:
            raise ConfigChanged("This run is no longer waiting for a machine.")
        if (folder / "cancel").exists():
            job.update(state="cancelled", reason="cancelled", finished_at=time.time(), message="Cancelled before the recipe started.")
            _save(folder, job)
            raise ConfigChanged("This run was cancelled before it started.")
        now = time.time()
        if not replay:
            job.update(state="running", started_at=now)
        if claim:
            job["remote"]["delivery_claim"] = claim
        job["remote"]["reported_at"] = now
        _save(folder, job)
    return {"id": identity, "delivery": "outbox-v1" if claim else None, "max_log_bytes": MAX_REMOTE_LOG,
            "log_tail_reserve": _tail_reserve(job), "module": job["module"], "phase": job["phase"], "params": job["params"], "needs_gpu": job["needs_gpu"],
            "deadline": job["deadline"], "timeout_s": max(0.0, job["deadline"] - now), "seed_note": SEED_NOTE, "study_id": job["study_id"],
            "admitted_code": job.get("code_revision"), "pinned_bundle": job["remote"].get("code_sha256"),
            "parents": {phase: {"run_id": p["run_id"], "files": p["artifact_sha256"]} for phase, p in job["parents"].items()}}


def remote_code(root, machine, identity, sha):
    """Bind dispatch to the archive before any recipe receives it; replay must use that same archive.

    ``sha`` is the SHA-256 of the code bundle Compute built for the run. Returns the bound digest, which
    is the first one recorded when a digest was already bound.
    """
    folder, _ = _owned(root, machine, identity)
    with (folder / "remote.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        job = _read(folder)
        previous = job["remote"].get("code_sha256")
        if previous:
            return previous
        job["remote"]["code_sha256"] = sha
        _save(folder, job)
        return sha


def remote_parent_file(root, machine, identity, phase, name):
    """A pinned file of one of the run's parents, rehashed before it is sent.

    Returns ``(path, sha256)``; the HTTP caller streams the file through a verified copy that checks the
    digest. Raises KeyError unless the run is placed on ``machine`` and ``name`` is pinned by its parent
    for ``phase``.
    """
    folder, job = _owned(root, machine, identity)
    parent = job["parents"].get(phase)
    if not parent or name not in parent["artifact_sha256"]:
        raise KeyError(name)
    parent_folder = run_folder(Path(root), parent["run_id"])
    return parent_folder / name, parent["artifact_sha256"][name]


def remote_report(root, machine, identity, progress=None, log=None, offset=None, log_b64=None):
    """Append or confirm the same log bytes at their native byte offset.

    Serves ``POST /api/compute/agent/jobs/<run>/report``. Either ``offset`` with ``log_b64`` (at most
    1 MiB per block; bytes already stored at that offset must match, so a retried block is idempotent) or
    a legacy ``log`` string appended as UTF-8. ``progress`` replaces ``progress.json``. Each report renews
    the machine's liveness. Returns ``{"stop": bool, "reason"?, "log_offset"?}``: ``stop`` asks the agent to
    end the recipe because of cancellation, the deadline or a run that already ended. Raises ValueError
    for a malformed or oversized block and ConfigChanged when the bytes disagree with the stored log.
    """
    folder, _ = _owned(root, machine, identity)
    with (folder / "remote.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        job = _read(folder)
        if job["state"] != "running":
            return {"stop": True, "reason": job.get("reason") or job["state"]}
        if offset is not None or log_b64 is not None:
            if type(offset) is not int or not 0 <= offset <= MAX_REMOTE_LOG or not isinstance(log_b64, str) or log is not None:
                raise ValueError("Send a byte offset and base64 log bytes.")
            data = base64.b64decode(log_b64, validate=True)
            if len(data) > 1 << 20 or offset + len(data) > MAX_REMOTE_LOG:
                raise ValueError("Log block exceeds its limit.")
            with (folder / "log.txt").open("a+b") as stream:
                # Compare any bytes already stored at offset, then append only the new suffix. A gap
                # (offset past the end) is refused, so the stored log never has holes.
                end = stream.tell()
                stream.seek(offset)
                overlap = min(len(data), end - offset)
                if overlap < 0 or stream.read(overlap) != data[:overlap]:
                    raise ConfigChanged("Remote log offset or bytes disagree.")
                if overlap < len(data):
                    stream.write(data[overlap:])
                    stream.flush()
                    os.fsync(stream.fileno())
        elif isinstance(log, str) and log:
            with (folder / "log.txt").open("ab") as stream:
                stream.write(log.encode("utf-8", "replace")[:max(0, min(1 << 20, MAX_REMOTE_LOG - stream.tell()))])
        if isinstance(progress, dict):
            write_json(folder / "progress.json", progress)
        job["remote"]["reported_at"] = time.time()
        # A report from a machine marked offline clears the "waiting to reconnect" message.
        if job["remote"].pop("connection", None) == "offline":
            job["message"] = ""
        _save(folder, job)
        reason = "cancelled" if (folder / "cancel").exists() else "timeout" if time.time() >= job["deadline"] else None
        reply = {"stop": bool(reason), **({"reason": reason} if reason else {})}
        if offset is not None:
            reply["log_offset"] = offset + len(data)
        return reply


def remote_file(root, machine, identity, name, stream, length, expected, max_bytes):
    """Verify the body before publishing once or acknowledging an identical retry.

    Serves ``PUT /api/compute/agent/jobs/<run>/files/<name>``. Reads exactly ``length`` bytes (at most
    ``max_bytes``) from ``stream`` and requires their SHA-256 to equal ``expected``. ``name`` is a relative
    path that stays inside the run folder and is not a platform file. A repeat upload with the same
    contents succeeds without writing; different contents raise ConfigChanged. Raises IntegrityError for a
    short or corrupted body or when the run would exceed its file limit, and ConfigChanged unless the run
    is running.
    """
    folder, job = _owned(root, machine, identity)
    if job["state"] != "running":
        raise ConfigChanged("This run is not running.")
    if not isinstance(name, str) or not NAME.fullmatch(name) or name in PRIVATE or name == "request.json" or ".." in name.split("/"):
        raise ValueError("Use a plain relative file name.")
    if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected) or not 0 <= length <= max_bytes:
        raise ValueError("Send the file's SHA-256 and a size within the limit.")
    target = folder / name
    if target.parent.resolve() != folder.resolve() and folder.resolve() not in target.parent.resolve().parents:
        raise ValueError("Use a plain relative file name.")
    # Keep an incomplete upload outside the evidence directory so finish can never seal a partial file.
    with tempfile.NamedTemporaryFile(dir=folder.parent) as partial:
        digest, remaining = hashlib.sha256(), length
        while remaining:
            block = stream.read(min(remaining, 1 << 20))
            if not block:
                break
            digest.update(block)
            partial.write(block)
            remaining -= len(block)
        if remaining or digest.hexdigest() != expected:
            raise IntegrityError(f"{name} did not arrive intact.")
        partial.flush()
        os.fsync(partial.fileno())
        # Recheck the state under remote.lock: the run may have closed while the body was streaming.
        with (folder / "remote.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            job = _read(folder)
            if job["state"] != "running":
                raise ConfigChanged("This run is not running.")
            if target.exists() or target.is_symlink():
                if not regular(target) or target.stat().st_size != length or file_hash(target) != expected:
                    raise ConfigChanged(f"{name} already has different contents.")
                return
            if sum(1 for p in folder.rglob("*") if p.is_file() and p.name not in PRIVATE) >= job["limits"]["max_artifact_files"]:
                raise IntegrityError(f"The recipe left more than {job['limits']['max_artifact_files']} files.")
            target.parent.mkdir(parents=True, exist_ok=True)
            # A hard link publishes the verified bytes under their final name in one step.
            os.link(partial.name, target)
            parent = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)


def remote_finish(root, machine, identity, exit_code, stopped=None, problem=None, artifacts=None, runtime=None, log_bytes=None):
    """Close once after verifying all expected outputs. Replays return the same receipt.

    Serves ``POST /api/compute/agent/jobs/<run>/finish`` and closes a run whose code bundle could not be
    built. ``stopped`` is "cancelled" or "timeout" when the agent stopped the recipe on request;
    ``problem`` is the agent's own failure. With ``artifacts`` (``{name: sha256}``) the uploaded files
    must match the manifest exactly, ``log_bytes`` (the original log size) must match what was stored up to
    MAX_REMOTE_LOG, and ``runtime`` must name the dispatched code bundle; the receipt is the SHA-256 of
    this request. A run that is no longer running is returned as is, unless a different manifest is sent,
    which raises ConfigChanged. Otherwise the run is closed like a local one and the job is returned.
    """
    folder, _ = _owned(root, machine, identity)
    if log_bytes is not None and (artifacts is None or type(log_bytes) is not int or not 0 <= log_bytes < 2**53):
        raise ValueError("Send the original log byte count with the delivery manifest.")
    if artifacts is not None:
        if not isinstance(artifacts, dict) or any(not isinstance(h, str) or not re.fullmatch(r"[0-9a-f]{64}", h)
                                                  for h in artifacts.values()):
            raise ValueError("Send an artifact digest map.")
        if runtime is not None:
            if (not isinstance(runtime, dict) or set(runtime) != {"code_sha256", "python", "os", "kernel", "architecture", "dependencies"}
                    or not re.fullmatch(r"[0-9a-f]{64}", str(runtime["code_sha256"]))
                    or any(not isinstance(runtime[k], str) or len(runtime[k]) > 128 for k in ("python", "os", "kernel", "architecture"))
                    or not isinstance(runtime["dependencies"], dict) or len(runtime["dependencies"]) > 32
                    or any(not isinstance(v, str) or len(k) > 80 or len(v) > 128 for k, v in runtime["dependencies"].items())):
                raise ValueError("Invalid remote runtime record.")
        payload = dict(run_id=identity, exit_code=exit_code, stopped=stopped, problem=problem, artifacts=artifacts, runtime=runtime)
        if log_bytes is not None:
            payload["log_bytes"] = log_bytes
        receipt = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    with (folder / "remote.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        job = _read(folder)
        if job["state"] != "running":
            if artifacts is not None and job["remote"].get("delivery_receipt") != receipt:
                raise ConfigChanged("A different result already closed this run.")
            return job
        if artifacts is not None:
            if log_bytes is not None:
                path = folder / "log.txt"
                stored = path.stat().st_size if regular(path) else 0
                if stored != min(log_bytes, MAX_REMOTE_LOG):
                    raise ConfigChanged("Received log length does not match the delivery manifest.")
                job["remote"]["log_capture"] = {"original_bytes": log_bytes, "stored_bytes": stored,
                                               "truncated": stored < log_bytes,
                                               "tail_bytes": _tail_reserve(job) if stored < log_bytes else 0}
            actual = seal(folder, job["limits"]["max_artifact_files"])
            for platform_file in ("request.json", "progress.json"):
                actual.pop(platform_file, None)
            if actual != artifacts:
                raise ConfigChanged("Received files do not match the delivery manifest.")
            if runtime is not None:
                if runtime["code_sha256"] != job["remote"].get("code_sha256"):
                    raise ConfigChanged("The executed code bundle differs from the dispatched one.")
                job["remote"]["runtime"] = runtime
            job["remote"]["delivery_receipt"] = receipt
        try:
            if stopped == "cancelled" or (folder / "cancel").exists():
                job.update(state="cancelled", reason="cancelled", message="Cancelled by an operator.")
            elif stopped == "timeout":
                job.update(state="failed", reason="timeout", message="The run reached the configured wall-time limit.")
            elif problem or type(exit_code) is not int:
                job.update(state="failed", reason="supervisor_error", message=problem or "The machine did not report an exit status.")
            else:
                _close(folder, job, exit_code)
        except Exception as exc:
            job.update(state="failed", reason="supervisor_error", message=str(exc) or type(exc).__name__)
        job["finished_at"] = time.time()
        _save(folder, job)
        return job


def supervise(root, identity, lockfd, leasefd=None):
    """Run the recipe of an admitted job and close the job with what actually happened.

    Runs in the detached supervisor process ``_start`` launches. ``lockfd`` is the inherited descriptor
    that holds the run's ``worker.lock`` and ``leasefd`` the simulation GPU lease, if any; both pass on to
    the recipe guard and are closed when the run is recorded. Pinned inputs are rehashed before the recipe
    starts. The recipe runs under ``recipe_guard`` in its own process group with ``--phase``, ``--out``
    (the run folder) and ``--request``. Every outcome, including an exception here, ends in a terminal
    record with ``finished_at``.
    """
    folder = run_folder(Path(root), identity)
    job = json.loads((folder / "job.json").read_bytes())
    child = None
    try:
        if (folder / "cancel").exists():
            job.update(state="cancelled", reason="cancelled", message="Cancelled before the recipe started.")
            return
        for name, digest in sorted((job.get("inputs_sha256") or {}).items()):
            try:
                check_object(folder / name, digest, 8 << 20)
            except IntegrityError:
                job.update(state="failed", reason="input_changed", message=f"A pinned input changed before the recipe started: {name}.")
                return
        job.update(state="running", started_at=time.time(), supervisor_pid=os.getpid())
        _save(folder, job)
        with (folder / "log.txt").open("ab") as log:
            child = subprocess.Popen(
                [job["python"], "-m", "dozo.robot_learning.evaluation.recipe_guard", str(os.getpid()), str(folder),
                 "-m", job["module"], "--phase", job["phase"], "--out", str(folder),
                 "--request", str(folder / "request.json")],
                cwd=PACKAGE_ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True, pass_fds=(lockfd, leasefd) if leasefd is not None else (lockfd,))
            # Poll every 0.2 s for an operator's cancel request and the admitted wall-time deadline.
            while child_exit_code(child.pid, block=False) is None:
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
        # Keep the leader unreaped until its whole process group has received cleanup.
        signal_child_group(child.pid, signal.SIGKILL)
        _close(folder, job, child.wait())
    except Exception as exc:  # The job record must always state why a run ended.
        if child is not None and child.returncode is None:
            _stop(child)
        job.update(state="failed", reason="supervisor_error", message=str(exc) or type(exc).__name__)
    finally:
        # The recipe guard records the interpreter and resolved sources; a source change overrides any result.
        environment = folder / ".runtime-environment"
        if regular(environment):
            with open_native(environment) as stream:
                job["runtime_environment"] = json.load(stream)
            if job["runtime_environment"].get("code_changed"):
                job.update(state="failed", reason="code_changed", message="The executing interpreter resolved different recipe sources.")
        job["finished_at"] = time.time()
        _save(folder, job)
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
