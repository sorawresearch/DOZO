"""The persistent store of RSI lines under ``var/dozo/rsi/<workspace>/<line id>/``.

Nothing here writes under ``dozo/`` or ``configs/``, because the Studies execution revision hashes those
trees. ``line.json`` is replaced atomically under ``line.lock`` and carries a revision counter ``n``.
Revisions, generation files and approvals are write-once, so a retried or raced write never replaces
previous good data. The line state machine lives in a later module and writes ``line.json``
only through :func:`update`.
"""

import copy
import fcntl
import json
import os
import re
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_registry
from dozo.robot_learning.rsi import profile, records

STORE = "var/dozo/rsi"
ENDED = frozenset({"completed", "cancelled"})
KINDS = ("initial", "promote", "approve", "rollback", "adjust")
VERDICTS = ("approve", "decline")
APPROVALS = ("auto", "editor")
REQUEST_ID = re.compile(r"[a-zA-Z0-9_-]{16,96}")
FILE_NAME = re.compile(r"[a-z0-9_-]+(\.[a-z0-9_-]+)*(/[a-z0-9_-]+(\.[a-z0-9_-]+)*)*\.jsonl?")
REQUIRED = ("plugin", "title", "credit", "proposer", "gate", "approval", "generations", "seed")
OPTIONAL = ("params", "gate_params", "request_id") + profile.LINE_KEYS
MAX_STRING_CHARS = 256


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _workspace_dir(root, workspace):
    if not isinstance(workspace, str) or not study_registry.WORKSPACE.fullmatch(workspace):
        raise ValueError("Select a workspace.")
    return Path(root) / STORE / workspace


def _line_dir(root, workspace, line_id):
    base = _workspace_dir(root, workspace)
    if not isinstance(line_id, str) or not records.LINE_ID.fullmatch(line_id):
        raise KeyError(line_id)
    return base / line_id


@contextmanager
def _locked(path, *, shared=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
        yield


def _sync_directory(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _replace_line(folder, line):
    """Publish ``line.json`` atomically; a crash leaves the previous file."""
    with NamedTemporaryFile(dir=folder, prefix=".line-", suffix=".tmp", delete=False) as staging:
        try:
            staging.write(records.canonical(line))
            staging.flush()
            os.fsync(staging.fileno())
            os.replace(staging.name, folder / "line.json")
        except BaseException:
            Path(staging.name).unlink(missing_ok=True)
            raise
    _sync_directory(folder)


def _line_shape(folder, line):
    """Check the persisted fields readers rely on independently of today's plug-in catalog."""
    if not isinstance(line, dict) or line.get("id") != folder.name or line.get("workspace") != folder.parent.name:
        return False
    settings, history = line.get("settings"), line.get("history")
    if not isinstance(settings, dict) or not isinstance(history, list) or not history:
        return False
    # Older pending approvals recover their digest from the original Studies run.
    pending = line.get("pending")
    if pending is not None and (not isinstance(pending, dict) or pending.get("kind") not in ("promote", "rollback")
                                or type(pending.get("generation")) is not int or pending["generation"] < 0):
        return False
    if "current" not in line or "active_run" not in line:
        return False
    current = line["current"]
    if current is not None and (not isinstance(current, str) or not records.REVISION_ID.fullmatch(current)):
        return False
    return (
        all(isinstance(line.get(key), str) and line[key] for key in ("created_at", "title", "plugin", "plugin_digest"))
        and line.get("state") in ("running", "paused", "awaiting_approval", "failed", "completed", "cancelled")
        and type(line.get("n")) is int and line["n"] > 0
        and type(line.get("generation")) is int and line["generation"] >= 0
        and (line["active_run"] is None or isinstance(line["active_run"], str))
        and isinstance(line.get("attempts"), dict)
        and all(type(value) is int and value >= 0 for value in line["attempts"].values())
        and type(settings.get("generations")) is int and settings["generations"] > 0
        and type(settings.get("seed")) is int
        and all(isinstance(settings.get(key), str) and settings[key] for key in ("credit", "proposer", "gate"))
        and settings.get("approval") in APPROVALS
        and all(isinstance(entry, dict) and isinstance(entry.get("at"), str) for entry in history)
    )


def _read_line(folder):
    path = folder / "line.json"
    try:
        line = json.loads(path.read_bytes())
    except FileNotFoundError:
        raise KeyError(folder.name) from None
    except ValueError as exc:
        raise IntegrityError(f"The record of line {folder.name} is unreadable.") from exc
    if not _line_shape(folder, line):
        raise IntegrityError(f"The record of line {folder.name} is unreadable.")
    return line


# ---- creation -------------------------------------------------------------------------------------

def _gate_params(gate, given, defaults):
    if not isinstance(given, dict):
        raise ValueError("gate_params must be an object.")
    names = tuple(defaults[gate])
    unknown = sorted(set(given) - set(names))
    if unknown:
        raise ValueError(f"{gate} has no setting {', '.join(map(str, unknown))}.")
    merged = {**defaults[gate], **given}
    missing = [name for name in names if merged[name] is None]
    if missing:
        raise ValueError(f"{gate} needs the numbers {', '.join(missing)}.")
    if any(not profile._is_number(merged[name]) for name in names):
        raise ValueError(f"Every {gate} setting is a finite number.")
    # The profile's own check of a gate block: ranges and ordering.
    profile._gates({**defaults, gate: merged})
    return {name: merged[name] for name in names}


def _params(entry, given):
    if not isinstance(given, dict):
        raise ValueError("params must be an object.")
    specs = {spec["name"]: spec for spec in entry["parameters"]}
    unknown = sorted(set(given) - set(specs))
    if unknown:
        raise ValueError(f"Unknown parameter for this plug-in: {', '.join(map(str, unknown))}.")
    return {name: study_registry.check_value(spec, given.get(name, spec["default"]), MAX_STRING_CHARS)
            for name, spec in specs.items()}


def _resolve(document, entry, body):
    if not isinstance(body, dict):
        raise ValueError("Send the line as a JSON object.")
    unknown = sorted(set(body) - set(REQUIRED) - set(OPTIONAL))
    missing = [name for name in REQUIRED if name not in body]
    if unknown or missing:
        raise ValueError("The line has missing or unknown fields: " + ", ".join(map(str, unknown + missing)) + ".")
    limits = document["limits"]
    title = body["title"]
    if not isinstance(title, str) or not title.strip() or len(title) > 120 or "\n" in title or "\t" in title:
        raise ValueError("The title is one line of 1 to 120 characters.")
    for field, allowed in (("credit", entry["credit"]), ("proposer", entry["proposers"]), ("gate", entry["gates"])):
        if body[field] not in allowed:
            raise ValueError(f"{field} must be one of {', '.join(allowed)} for plug-in {entry['id']}.")
    if body["gate"] == "paired_sequential" and entry["predictor"] is not True:
        raise ValueError(f"Plug-in {entry['id']} has no predictor, so it cannot use paired_sequential.")
    if body["proposer"] == "search" and entry["predictor"] is not True:
        raise ValueError("The search proposer needs a plug-in predictor.")
    if body["approval"] not in APPROVALS:
        raise ValueError("approval is auto or editor.")
    generations = body["generations"]
    if type(generations) is not int or not 1 <= generations <= limits["max_generations"]:
        raise ValueError(f"generations is a whole number from 1 to {limits['max_generations']}.")
    if type(body["seed"]) is not int:
        raise ValueError("seed must be an integer.")
    request_id = body.get("request_id")
    if request_id is not None and (not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id)):
        raise ValueError("Use a request ID of 16 to 96 letters, digits, underscores or hyphens.")
    settings = {
        "params": _params(entry, body.get("params", {})),
        "credit": body["credit"], "proposer": body["proposer"], "gate": body["gate"],
        "gate_params": _gate_params(body["gate"], body.get("gate_params", {}), document["gate_defaults"]),
        "approval": body["approval"], "generations": generations, "seed": body["seed"],
    }
    for name in profile.LINE_KEYS:
        settings[name] = profile.check_line_value(name, body.get(name, document["line_defaults"][name]), limits)
    return title, settings, request_id


def create(root, workspace, actor, settings, *, expected_revision=None):
    """Create a running line from the body, with every default resolved and pinned.

    A repeated ``request_id`` with the same body returns the existing line; with a different body it
    raises ``ConfigChanged``, as does a full workspace (``max_lines_per_workspace`` lines that have not
    ended), which is the Studies pattern for a state-dependent refusal. Invalid settings raise ``ValueError``.
    """
    if not isinstance(actor, str) or not actor:
        raise ValueError("A line needs the actor that created it.")
    base = _workspace_dir(root, workspace)
    document, revision = profile.snapshot()
    if expected_revision is not None and revision != expected_revision:
        raise ConfigChanged("Reload the RSI catalog and review the current settings.")
    request_id = settings.get("request_id") if isinstance(settings, dict) else None
    with _locked(base / "workspace.lock"):
        line_id = records.new_line_id()
        slot = None
        if isinstance(request_id, str) and REQUEST_ID.fullmatch(request_id):
            fingerprint = records.digest(settings)
            slot = base / "requests" / (records.digest([actor, request_id]) + ".json")
            if slot.exists():
                reservation = json.loads(slot.read_bytes())
                if reservation["fingerprint"] != fingerprint:
                    raise ConfigChanged("This request ID already belongs to a different line.")
                line_id = reservation["line"]
                slot = None
                try:
                    return _read_line(_line_dir(root, workspace, line_id))
                except KeyError:
                    pass  # Reserved but never published. Validate before completing creation.
        plugin_id = settings.get("plugin") if isinstance(settings, dict) else None
        try:
            entry = profile.plugin(plugin_id, document=document)
        except KeyError:
            raise ValueError("Choose a registered RSI plug-in.") from None
        title, resolved, request_id = _resolve(document, entry, settings)
        limit = document["limits"]["max_lines_per_workspace"]
        # An unreadable record is skipped: one damaged line must not close the workspace to new lines.
        if len([row for row in scan(root, workspace)[0] if row.get("state") not in ENDED]) >= limit:
            raise ConfigChanged(f"This workspace already has {limit} lines that have not ended. "
                                "Cancel or finish one before creating another.")
        if slot is not None:
            records.write_once(slot, {"fingerprint": fingerprint, "line": line_id})
        now = _now()
        line = {
            "id": line_id, "workspace": workspace, "title": title.strip(), "plugin": entry["id"],
            "plugin_digest": records.digest(entry), "profile_revision": revision, "settings": resolved,
            "state": "running", "generation": 0, "current": None, "active_run": None,
            "pending": None, "next_verdict": None, "current_sha256": None, "code_revision": None,
            "reason": None, "attempts": {},
            "created_by": actor, "created_at": now, "request_id": request_id, "n": 1,
            "history": [{"state": "running", "actor": actor, "at": now}],
        }
        folder = base / line_id
        folder.mkdir(parents=True, exist_ok=True)
        _replace_line(folder, line)
        return copy.deepcopy(line)


# ---- reading --------------------------------------------------------------------------------------

def read(root, workspace, line_id):
    """One line, or ``KeyError`` when it is absent or belongs to another workspace."""
    return _read_line(_line_dir(root, workspace, line_id))


def line_ids(root, workspace):
    """IDs of the line folders of a workspace, unordered; a folder may not hold its ``line.json`` yet."""
    base = _workspace_dir(root, workspace)
    return [folder.name for folder in base.iterdir() if records.LINE_ID.fullmatch(folder.name)] if base.is_dir() else []


def has_lines(root, workspace):
    """Count published lines even when RSI is disabled or a record is damaged."""
    return any((_line_dir(root, workspace, identity) / "line.json").is_file()
               for identity in line_ids(root, workspace))


def lines(root, workspace):
    """Every line of a workspace, newest first. Ended lines stay readable; only the cap ignores them.

    An unreadable ``line.json`` raises ``IntegrityError``; a reader that must list the others uses
    :func:`scan`.
    """
    base = _workspace_dir(root, workspace)
    rows = []
    for line_id in line_ids(root, workspace):
        try:
            rows.append(_read_line(base / line_id))
        except KeyError:
            continue
    return sorted(rows, key=lambda row: (row["created_at"], row["id"]), reverse=True)


def scan(root, workspace):
    """``(lines, unreadable)``: the readable lines newest first, as :func:`lines` returns them, and
    ``[(line id, message)]`` for each ``line.json`` that cannot be read, so one damaged record hides nothing else.
    """
    base = _workspace_dir(root, workspace)
    rows, unreadable = [], []
    for line_id in sorted(line_ids(root, workspace)):
        try:
            rows.append(_read_line(base / line_id))
        except KeyError:
            continue  # the folder was made, but creation stopped before line.json
        except (IntegrityError, OSError) as exc:
            unreadable.append((line_id, str(exc) or type(exc).__name__))
    rows.sort(key=lambda row: (row["created_at"], row["id"]), reverse=True)
    return rows, unreadable


def update(root, workspace, line_id, base_revision, change):
    """Apply ``change`` to the line under its lock and return the saved line.

    ``base_revision`` None is the driver's own write. A stale revision raises ``ConfigChanged``. The
    counter ``n`` rises by one. A failing ``change`` leaves the previous file.
    """
    folder = _line_dir(root, workspace, line_id)
    if not (folder / "line.json").is_file():
        raise KeyError(line_id)
    with _locked(folder / "line.lock"):
        current = _read_line(folder)
        if base_revision is not None and current["n"] != base_revision:
            raise ConfigChanged("Reload the line.")
        changed = change(copy.deepcopy(current))
        if not isinstance(changed, dict) or changed.get("id") != line_id or changed.get("workspace") != workspace:
            raise ValueError("A change returns the same line.")
        changed["n"] = current["n"] + 1
        _replace_line(folder, changed)
        return copy.deepcopy(changed)


# ---- revisions ------------------------------------------------------------------------------------

def add_revision(root, workspace, line_id, artifact, *, parent, generation, kind, decision, restored=None,
                 revision_id=None):
    """Write one immutable revision and return its record. A rollback passes the earlier artifact.

    ``restored`` names the revision a rollback copied. A caller that must be able to repeat the write after
    a crash passes its own ``revision_id``; when that file already holds the same revision, the existing
    record is returned instead of a ``FileExistsError``.
    """
    folder = _line_dir(root, workspace, line_id)
    if not (folder / "line.json").is_file():
        raise KeyError(line_id)
    if kind not in KINDS:
        raise ValueError(f"A revision kind is one of {', '.join(KINDS)}.")
    if not isinstance(artifact, dict):
        raise ValueError("A revision artifact is a JSON object.")
    if parent is not None and not (isinstance(parent, str) and records.REVISION_ID.fullmatch(parent)):
        raise ValueError("parent must be a revision ID or None.")
    if type(generation) is not int or generation < 0:
        raise ValueError("generation is a whole number of at least 0.")
    if decision is not None and not isinstance(decision, str):
        raise ValueError("decision is a name or None.")
    if restored is not None and not (isinstance(restored, str) and records.REVISION_ID.fullmatch(restored)):
        raise ValueError("restored must be a revision ID or None.")
    if revision_id is not None and not (isinstance(revision_id, str) and records.REVISION_ID.fullmatch(revision_id)):
        raise ValueError("revision_id must be a revision ID or None.")
    sha256 = records.digest(artifact)  # also refuses NaN and infinity
    record = {"id": revision_id or records.new_revision_id(), "line": line_id, "artifact": artifact, "sha256": sha256,
              "parent": parent, "generation": generation, "kind": kind, "decision": decision, "at": _now()}
    if restored is not None:
        record["restored"] = restored
    path = folder / "revisions" / (record["id"] + ".json")
    try:
        records.write_once(path, record)
    except FileExistsError:
        if revision_id is None:
            raise
        existing, _ = _verified(path, line_id, record["id"])
        if {k: v for k, v in existing.items() if k != "at"} != {k: v for k, v in record.items() if k != "at"}:
            raise IntegrityError(f"Revision {record['id']} already exists with different content.") from None
        _sync_directory(path.parent)  # A previous write may have stopped just after linking the file.
        return existing
    return record


def _revision_file(folder, revision_id):
    if not isinstance(revision_id, str) or not records.REVISION_ID.fullmatch(revision_id):
        raise KeyError(revision_id)
    path = folder / "revisions" / (revision_id + ".json")
    if not path.is_file():
        raise KeyError(revision_id)
    return path


def _check_metadata(record, revision_id):
    if (type(record.get("generation")) is not int or record["generation"] < 0
            or not isinstance(record.get("at"), str) or not record["at"] or "parent" not in record):
        raise IntegrityError(f"Revision {revision_id} has invalid history metadata.")
    for field in ("parent", "restored"):
        link = record.get(field)
        if link is not None and (not isinstance(link, str) or not records.REVISION_ID.fullmatch(link)):
            raise IntegrityError(f"Revision {revision_id} has an invalid {field}.")


def _verified(path, line_id, revision_id):
    try:
        record = json.loads(path.read_bytes())
        content = records.canonical(record["artifact"])
        valid = (record["id"] == revision_id and record["line"] == line_id
                 and records.digest(record["artifact"]) == record["sha256"])
    except (ValueError, KeyError, TypeError) as exc:
        raise IntegrityError(f"Revision {revision_id} is unreadable.") from exc
    if not valid:
        raise IntegrityError(f"Revision {revision_id} does not match its recorded SHA-256.")
    _check_metadata(record, revision_id)
    return record, content


def revision(root, workspace, line_id, revision_id):
    """``(record, canonical artifact bytes)`` of one revision, verified against its digest."""
    folder = _line_dir(root, workspace, line_id)
    return _verified(_revision_file(folder, revision_id), line_id, revision_id)


def revisions(root, workspace, line_id):
    """Every revision record of a line, oldest first (generation, then time of writing).

    The records are read as written; :func:`revision` checks an artifact against its digest before it is
    used. A record that is not JSON, or that names another ID or line, raises ``IntegrityError``.
    """
    folder = _line_dir(root, workspace, line_id)
    if not (folder / "line.json").is_file():
        raise KeyError(line_id)
    rows = []
    for path in (folder / "revisions").glob("rsi-rev-*.json"):
        if not records.REVISION_ID.fullmatch(path.stem):
            continue
        try:
            record = json.loads(path.read_bytes())
        except ValueError as exc:
            raise IntegrityError(f"Revision {path.stem} is unreadable.") from exc
        if not isinstance(record, dict) or record.get("id") != path.stem or record.get("line") != line_id:
            raise IntegrityError(f"Revision {path.stem} names another revision or line.")
        _check_metadata(record, path.stem)
        rows.append(record)
    return sorted(rows, key=lambda row: (row["generation"], row["at"], row["id"]))


def restored(root, workspace, line_id, revision_id, sha256):
    """The nearest ancestor of ``revision_id`` whose artifact has ``sha256``: what a rollback after it restores.

    ``revision_id`` itself is not considered; None when no ancestor holds that artifact.
    """
    cursor, seen = revision_id, set()
    while cursor is not None:
        try:
            record = revision(root, workspace, line_id, cursor)[0]
            parent = record["parent"]
        except KeyError as exc:
            raise IntegrityError(f"Revision {revision_id} has incomplete ancestry.") from exc
        seen.add(cursor)
        if parent is not None and (not isinstance(parent, str) or not records.REVISION_ID.fullmatch(parent)):
            raise IntegrityError(f"Revision {cursor} has an invalid parent.")
        if parent in seen:
            raise IntegrityError(f"Revision {cursor} has a cycle in its ancestry.")
        if cursor != revision_id and record["sha256"] == sha256:
            return cursor
        cursor = parent
    return None


def ancestry(root, workspace, line):
    """Read only reachable revisions so a damaged superseded record cannot block rollback."""
    rows, todo = {}, [line["current"]]
    while todo:
        key = todo.pop()
        if key is None or key in rows:
            continue
        try:
            record, _ = revision(root, workspace, line["id"], key)
        except KeyError as exc:
            raise IntegrityError(f"Revision {key} is missing from the line's history.") from exc
        rows[key] = record
        todo.extend((record["parent"], record.get("restored")))
    return rows


def chain(rows, current):
    """IDs of the revisions reachable from ``current`` through ``parent`` and ``restored``: the line's history.

    A revision outside it was written by a generation run whose result the line did not apply (its folder
    moved to ``generations/<g>.superseded-<run>/``); it stays readable but is never restored.
    """
    by_id = {row["id"]: row for row in rows}
    seen, todo = set(), [current]
    while todo:
        key = todo.pop()
        if key is None or key in seen or key not in by_id:
            continue
        seen.add(key)
        todo += [by_id[key].get("parent"), by_id[key].get("restored")]
    return seen


def pin_revision(root, workspace, revision_id):
    """``(canonical artifact bytes, sha256, line id)`` of a revision of this workspace, for Studies."""
    if not isinstance(revision_id, str) or not records.REVISION_ID.fullmatch(revision_id):
        raise ValueError("Choose a revision of this workspace.")
    readable, _ = scan(root, workspace)
    for line in readable:
        path = _line_dir(root, workspace, line["id"]) / "revisions" / (revision_id + ".json")
        if path.is_file():
            record, content = _verified(path, line["id"], revision_id)
            return content, record["sha256"], line["id"]
    raise ValueError("Choose a revision of this workspace.")


# ---- generations and approvals --------------------------------------------------------------------

def _generation(g):
    if type(g) is not int or g < 0:
        raise ValueError("A generation is a whole number of at least 0.")
    return g


def generation_dir(root, workspace, line_id, g):
    return _line_dir(root, workspace, line_id) / "generations" / str(_generation(g))


def write_generation_file(root, workspace, line_id, g, name, value):
    """Write one write-once file of a generation and return its SHA-256.

    ``value`` is a JSON value, written canonically, or ``bytes`` written as given (``cases.jsonl``).
    """
    if not isinstance(name, str) or not FILE_NAME.fullmatch(name):
        raise ValueError("A generation file is a relative .json or .jsonl path of lowercase names.")
    if not (_line_dir(root, workspace, line_id) / "line.json").is_file():
        raise KeyError(line_id)
    return records.write_once(generation_dir(root, workspace, line_id, g) / name, value)


def record_approval(root, workspace, line_id, g, actor, verdict):
    """Record the editor's verdict for generation ``g``. A second record raises ``FileExistsError``."""
    if verdict not in VERDICTS:
        raise ValueError(f"A verdict is one of {', '.join(VERDICTS)}.")
    if not isinstance(actor, str) or not actor:
        raise ValueError("An approval needs its actor.")
    folder = _line_dir(root, workspace, line_id)
    if not (folder / "line.json").is_file():
        raise KeyError(line_id)
    record = {"generation": _generation(g), "actor": actor, "verdict": verdict, "at": _now()}
    records.write_once(folder / "approvals" / f"{g}.json", record)
    return record
