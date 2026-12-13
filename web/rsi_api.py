"""RSI lines over HTTP, partitioned by workspace, and the gateway's RSI driver thread.

Every route needs a signed-in session with an active workspace. While the rsi research component is off,
every path returns 404 {"error": "Unknown research route."}. A write (POST) needs workspace editor access, a
same-origin request with ``X-Workcell-Action: rsi`` and the profile revision of the catalog in
``X-Dozo-RSI-Config`` (missing 428, stale 409). A write on a line also needs ``base_revision``, the line's
``n`` (missing 428, stale 409). Errors are {"error": message}: 400 an invalid request or a transition the
line's state does not allow, 403 role or origin, 404 a line or revision the workspace does not hold, 409 a
stale revision, a reused request ID, a full workspace or a record that does not match its digest, 503 storage.

GET  /api/rsi/catalog
     200 {"revision", "workspace", "can_edit", "plugins": [profile plug-in entry], "gate_defaults",
          "line_defaults", "limits"}
GET  /api/rsi/lines
     200 {"lines": [ROW]}, newest first; ended lines are included. A line whose records cannot be read is
     still listed, with ``integrity_error`` set and ``revisions`` empty (fields of an unreadable
     ``line.json`` are null and the row sorts last); its detail answers 409. The other rows are unaffected.
POST /api/rsi/lines                                   body: the line settings (store.create)
     202 ROW; the same request_id with the same body returns the same line, with another body 409
GET  /api/rsi/lines/<line>
     200 DETAIL
     ?part=line         line, revisions, active_run and pending, without reading any generation
     ?part=generations  line_id, n, generations, credit, gains and calibration
POST /api/rsi/lines/<line>/<action>                   pause, resume, cancel, approve, decline, retry, rollback
     body {"base_revision"}, rollback {"base_revision", "revision"}
     200 ROW of the saved line
GET  /api/rsi/lines/<line>/revisions/<revision>.json
     200 the revision's canonical artifact JSON (application/json, attachment), checked against the
     revision's SHA-256 before the first byte; HEAD sends the headers only

ROW = {"id", "title", "plugin", "state", "reason", "generation", "generations", "approval", "current",
       "current_sha256", "pending": null | {"generation", "kind": "promote" | "rollback"}, "active_run", "n",
       "created_by", "created_at", "updated_at", "last_decision": null | {"generation", "outcome"},
       "revisions": [{"id", "kind", "generation", "sha256", "superseded"}], "integrity_error": null | message}
DETAIL = {"line": line.json as stored (settings, history, attempts, next_verdict, ...),
          "revisions": [{"id", "kind", "generation", "sha256", "parent", "restored", "decision", "at", "superseded"}],
          "generations": [{"generation", "run", "run_state", "completed", "verdict", "decision", "approval"}],
          "active_run": null | {"id", "state", "message", "progress"},
          "pending": null | {"generation", "kind", "sha256"},
          "credit": null | {"generation", "rows": [{"rule", "score"}]},
          "gains": [{"generation", "rule", "predicted_gain", "interval", "measured_gain", "outcome"}],
          "calibration": {"generations": [{"generation", "cases", "predicted", "observed"}], "residuals": [number]}}

``last_decision`` is the newest generation result the line applied, read from its history (the driver's
``generation`` entry): the generation and its gate outcome (``promote``, ``reject``, ``skip``, ``rollback`` or
``none``), whatever the editor's verdict on it; null before any result.

Revisions are listed oldest first. ``superseded`` is true for a revision that cannot be reached from
``current`` through ``parent`` and ``restored`` links: a generation run whose result the line did not apply
wrote it. It can be downloaded but not restored ("That revision is not on this line.").

``generations`` lists the folders ``generations/<g>/`` by their integer name, oldest first, never a
``<g>.superseded-<run>`` folder. ``run`` is the run named in its ``run.json``, ``run_state`` that run's Studies
state (null when the record is gone), ``completed`` whether the run's result was read into the line (the line
has moved past ``g``), ``decision`` the decision record ``dozo.rsi.decision.v1`` without ``schema``,
``replay`` and ``credit`` (null before it is copied), ``approval`` the editor's ``{"generation", "actor",
"verdict", "at"}`` or null. ``verdict`` is the verdict that settled the generation's outcome: ``auto`` (auto
mode, or an outcome that needs no editor), ``approve`` or ``decline`` (the editor's action), ``manual`` (an
editor's rollback superseded it), or null while it awaits an editor or before it is completed. It is read
from the next completed generation's ``decision.previous.verdict``, and for the newest completed generation
from the line (null while ``pending`` names it, else ``next_verdict``, else ``auto``). ``active_run`` is the
run of the generation in progress, with its Studies progress. ``pending.sha256`` is the SHA-256 of the
artifact awaiting a verdict, or null when verification failed. ``credit``, ``gains`` and ``calibration`` read completed generations only:
``credit`` is the newest credit table, score descending; ``measured_gain`` is ``candidate / assigned -
incumbent / assigned`` of the gate, null when no pair was assigned; ``residuals`` are forecast minus observed
deployment success of every submitted case so far, from the newest generation's carried state.

Generation runs are Studies runs. Read them through /api/studies/runs/<run>; Studies refuses to launch,
cancel or annotate them.

The thread ``rsi-driver`` (:func:`start_driver`, :func:`stop_driver`) runs ``driver.step`` beside the study
dispatcher, every 2 s and whenever a write here sets ``server.rsi_driver_wake``.
"""
import hashlib
from io import BytesIO
import json
import logging
import re
import threading
from urllib.parse import parse_qs, urlsplit

import study_api
from research_api import read_body, send_snapshot
from workspace_scope import ownership_write
from dozo.core import research_components
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_runs
from dozo.robot_learning.rsi import driver, lines, profile, records, store

BASE = "/api/rsi"
ACTION_HEADER = "rsi"
REVISION_HEADER = "X-Dozo-RSI-Config"
COMPONENT = "rsi"
LINE = re.compile(re.escape(BASE) + r"/lines/(rsi-line-[0-9a-f]{32})"
                  r"(?:/(" + "|".join(lines.ACTIONS) + r")|/revisions/(rsi-rev-[0-9a-f]{32})\.json)?\Z")
MAX_LINE_BYTES = 65536
MAX_ACTION_BYTES = 4096
WAKE_S = 2.0
ROW = ("id", "title", "plugin", "state", "reason", "generation", "current", "current_sha256", "pending",
       "active_run", "n", "created_by", "created_at")
REVISION = ("id", "kind", "generation", "sha256", "parent", "restored", "decision", "at")
LISTED = ("id", "kind", "generation", "sha256", "superseded")
EXTRA = ("generations", "approval", "updated_at", "last_decision")
HIDDEN = ("schema", "replay", "credit")
UNKNOWN = {"error": "Unknown research route."}
log = logging.getLogger(__name__)
_lock = threading.Lock()


def installed(root):
    """Whether the ``rsi`` research component is switched on in this installation's receipt."""
    try:
        return root is not None and research_components.enabled(root, COMPONENT)
    except (OSError, ValueError):
        return False  # an unreadable receipt switches nothing on


# ---- reading lines --------------------------------------------------------------------------------

def _revisions(root, workspace, line, *, require_all=False):
    """The line's revisions, oldest first, each marked ``superseded`` when ``current`` cannot reach it.

    With ``require_all`` a damaged revision record raises IntegrityError; otherwise the verified
    ancestry of ``current`` stands in so the listing can still show the line.
    """
    try:
        rows = store.revisions(root, workspace, line["id"])
    except IntegrityError:
        # Flag the damaged history in the directory. Detail and action responses still need the verified chain.
        if require_all:
            raise
        rows = sorted(store.ancestry(root, workspace, line).values(), key=lambda row: (row["generation"], row["at"], row["id"]))
    reachable = store.chain(rows, line["current"])
    return [{**{key: row.get(key) for key in REVISION}, "superseded": row["id"] not in reachable} for row in rows]


def _last_decision(line):
    """``{generation, outcome}`` of the newest generation result in the line's history, or None before any."""
    for entry in reversed(line["history"]):
        if entry.get("action") == "generation":
            return {"generation": entry.get("generation"), "outcome": entry.get("outcome")}
    return None


def _fields(line):
    """The ROW fields read from ``line.json`` alone; raises KeyError or IndexError for a malformed record."""
    settings = line["settings"]
    return {**{key: line.get(key) for key in ROW}, "generations": settings["generations"],
            "approval": settings["approval"], "updated_at": line["history"][-1]["at"],
            "last_decision": _last_decision(line)}


def _row(root, workspace, line):
    """The ROW a write returns for a line it just saved."""
    return {**_fields(line), "revisions": [{key: row[key] for key in LISTED} for row in _revisions(root, workspace, line)],
            "integrity_error": None}


def _listing(root, workspace):
    """Every line's row, newest first. One unreadable record flags its own row and hides nothing else."""
    rows = []
    for line_id in store.line_ids(root, workspace):
        try:
            line = store.read(root, workspace, line_id)
        except KeyError:
            continue  # the folder was made, but creation stopped before line.json
        except (IntegrityError, OSError) as exc:
            message = str(exc) if isinstance(exc, IntegrityError) else f"The record of line {line_id} is unreadable."
            rows.append({**dict.fromkeys(ROW + EXTRA), "id": line_id, "revisions": [], "integrity_error": message})
            continue
        try:
            fields = _fields(line)
        except (KeyError, IndexError, TypeError, AttributeError):
            message = f"The record of line {line_id} is unreadable."
            rows.append({**dict.fromkeys(ROW + EXTRA), "id": line_id, "revisions": [], "integrity_error": message})
            continue
        try:
            listed = [{key: row[key] for key in LISTED} for row in _revisions(root, workspace, line, require_all=True)]
        except (IntegrityError, OSError, ValueError, KeyError, TypeError) as exc:
            message = str(exc) if isinstance(exc, IntegrityError) else f"A revision record of line {line_id} is unreadable."
            rows.append({**fields, "revisions": [], "integrity_error": message})
            continue
        rows.append({**fields, "revisions": listed, "integrity_error": None})
    return sorted(rows, key=lambda row: (row["created_at"] if isinstance(row["created_at"], str) else "", row["id"]),
                  reverse=True)


def _record(path):
    """A write-once JSON record, or None before it is written."""
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return None
    except ValueError as exc:
        raise IntegrityError(f"{path.parent.name}/{path.name} of this line is unreadable.") from exc


def _run(root, workspace, run_id):
    """``(folder, job)`` of a generation run, or None when its record is gone."""
    if not run_id:
        return None
    try:
        return study_runs.get(root, workspace, run_id)
    except (KeyError, OSError, ValueError):
        return None


def _verdict(line, g, decision, following, approval):
    """The verdict that settled completed generation ``g``'s outcome, or None while an editor has not given it."""
    if decision is None:
        return None
    previous = following.get("previous") if isinstance(following, dict) else None
    if isinstance(previous, dict) and previous.get("verdict"):
        return previous["verdict"]  # what the next generation applied
    if g == line["generation"] - 1:
        if (line.get("pending") or {}).get("generation") == g:
            return None
        return line.get("next_verdict") or "auto"
    if isinstance(approval, dict) and approval.get("verdict"):
        return approval["verdict"]
    awaits = decision.get("approval") == "editor" and decision.get("outcome") in ("promote", "rollback")
    return None if awaits else "auto"


def _detail(root, workspace, line_id, part=""):
    """The whole line, or the part one group of panels reads: the line page draws its head from part=line
    while every generation is read for part=generations."""
    line = store.read(root, workspace, line_id)
    base = store.generation_dir(root, workspace, line_id, 0).parent
    if part == "line":
        return _head(root, workspace, line)
    if part == "generations":
        return {"line_id": line["id"], "n": line["n"], **_generations(root, workspace, line, base)}
    return {**_head(root, workspace, line), **_generations(root, workspace, line, base)}


def _head(root, workspace, line):
    """The ``part=line`` view: the stored line, its revisions, the active run's Studies state and progress,
    and the pending artifact with its digest (null when verification fails)."""
    active = None
    if line["active_run"]:
        found = _run(root, workspace, line["active_run"])
        active = {"id": line["active_run"], "state": found[1]["state"] if found else None,
                  "message": found[1].get("message") if found else None,
                  "progress": study_runs.read_progress(found[0]) if found else None}
    pending = line.get("pending")
    if pending:
        try:
            digest = records.digest(lines.pending_artifact(root, workspace, line))
        except (IntegrityError, ValueError, OSError):
            # Keep the verified revisions and recovery actions available, including Decline.
            digest = None
        pending = {**pending, "sha256": digest}
    return {"line": line, "revisions": _revisions(root, workspace, line), "active_run": active, "pending": pending}


def _generations(root, workspace, line, base):
    """The ``part=generations`` view: per-generation rows, then credit, gains and calibration from
    completed generations (see the module docstring for each field). ``base`` is ``generations/``."""
    approvals = base.parent / "approvals"
    # Only canonical integer folder names; ``<g>.superseded-<run>`` folders and "07"-style names are skipped.
    numbers = sorted(int(path.name) for path in base.iterdir()
                     if path.is_dir() and path.name.isdecimal() and str(int(path.name)) == path.name) if base.is_dir() else []
    folders = [(g, base / str(g), _record(base / str(g) / "decision.json")) for g in numbers]
    completed = {g: decision for g, _, decision in folders if g < line["generation"] and decision is not None}
    generations, settled, carried = [], [], None
    for g, folder, decision in folders:
        owner = _record(folder / "run.json")
        run_id = owner.get("run") if isinstance(owner, dict) else None
        found = _run(root, workspace, run_id)
        approval = _record(approvals / f"{g}.json")
        done = g < line["generation"]
        generations.append({"generation": g, "run": run_id, "run_state": found[1]["state"] if found else None,
                            "completed": done,
                            "verdict": _verdict(line, g, decision, completed.get(g + 1), approval) if done else None,
                            "decision": None if decision is None else {k: v for k, v in decision.items() if k not in HIDDEN},
                            "approval": approval})
        if done:
            if decision is not None:
                settled.append(decision)
            carried = _record(folder / "carried.json") or carried
    latest = next((d for d in reversed(settled) if isinstance(d.get("credit"), dict)), None)
    credit = None if latest is None else {
        "generation": latest["generation"],
        "rows": [{"rule": rule, "score": score}
                 for rule, score in sorted(latest["credit"].items(), key=lambda item: (-item[1], item[0]))]}
    gains = []
    for decision in settled:
        proposal, gate = decision.get("proposal"), decision.get("gate") or {}
        if not proposal:
            continue
        assigned, candidate, incumbent = (gate.get(name) for name in ("assigned", "candidate", "incumbent"))
        measured = (candidate / assigned - incumbent / assigned
                    if assigned and all(type(v) in (int, float) for v in (assigned, candidate, incumbent)) else None)
        gains.append({"generation": decision["generation"], "rule": proposal.get("rule"),
                      "predicted_gain": proposal.get("predicted_gain"), "interval": proposal.get("interval"),
                      "measured_gain": measured, "outcome": decision.get("outcome")})
    calibration = {"generations": [{"generation": d["generation"], **{k: d["calibration"].get(k)
                                                                      for k in ("cases", "predicted", "observed")}}
                                   for d in settled if isinstance(d.get("calibration"), dict)],
                   "residuals": (carried or {}).get("residuals", [])}
    return {"generations": generations, "credit": credit, "gains": gains, "calibration": calibration}


# ---- routes ---------------------------------------------------------------------------------------

def _changed(handler, status, value):
    """Reply with ``value`` after waking the driver thread so it reacts to the write immediately."""
    wake = getattr(handler.server, "rsi_driver_wake", None)
    if wake is not None:
        wake.set()  # the driver admits or stops a generation now instead of at its next 2 s tick
    return handler.json_reply(status, value)


def _act(handler, root, workspace, user, line_id, action, expected_revision):
    """Apply a line action (pause, resume, cancel, approve, decline, retry, rollback) for ``user``.

    ``base_revision`` must be the line's ``n`` the editor loaded (missing 428, stale 409 through
    ``lines.act``); rollback also names the target ``revision``. The write runs under
    ``ownership_write``, so editor access is re-checked at commit time.
    """
    store.read(root, workspace, line_id)  # a line of another workspace is unknown before the body is read
    body = read_body(handler, MAX_ACTION_BYTES)
    allowed = {"base_revision", "revision"} if action == "rollback" else {"base_revision"}
    unknown = sorted(set(body) - allowed)
    if unknown:
        raise ValueError(f"{action} takes only {' and '.join(sorted(allowed))}, not {', '.join(unknown)}.")
    if "base_revision" not in body:
        return handler.json_reply(428, {"error": "Reload the line and send its n as base_revision."})
    saved = lines.act(root, workspace, line_id, user, action, body, expected_revision=expected_revision,
                      ownership=ownership_write(handler))
    return _changed(handler, 200, _row(root, workspace, saved))


def serve_rsi(handler, path, writing=False):
    """Serve every ``/api/rsi`` route for the session's workspace (contract in the module docstring).

    ``writing`` is set for a POST. Lines live under the session's workspace, so a line ID from another
    workspace reads as unknown (404). A revision download goes through Studies' download authorization
    after its digest is checked.
    """
    root = handler.server.launch_root
    if not installed(root):
        return handler.json_reply(404, dict(UNKNOWN))
    session = study_api._session(handler)
    if session is None:
        return handler.json_reply(403, {"error": "Select an authenticated research workspace."})
    workspace, user, editor = session
    try:
        line = LINE.fullmatch(path)
        if writing:
            if handler.command != "POST" or not editor or not handler.operator_request(ACTION_HEADER):
                return handler.json_reply(403, {"error": "RSI lines require workspace editor access and a same-origin request."})
            sent = handler.headers.get(REVISION_HEADER)
            if sent != profile.revision():
                return handler.json_reply(409 if sent else 428, {"error": "Reload the RSI catalog and review the current settings."})
            if path == BASE + "/lines":
                body = read_body(handler, MAX_LINE_BYTES)
                with ownership_write(handler):
                    created = store.create(root, workspace, user, body, expected_revision=sent)
                return _changed(handler, 202, _row(root, workspace, created))
            if line and line[2]:
                return _act(handler, root, workspace, user, line[1], line[2], sent)
            return handler.json_reply(404, {"error": "Unknown RSI operation."})
        if path == BASE + "/catalog":
            document, revision = profile.snapshot()
            return handler.json_reply(200, {"revision": revision, "workspace": workspace, "can_edit": editor,
                                            "plugins": document["plugins"], "gate_defaults": document["gate_defaults"],
                                            "line_defaults": document["line_defaults"], "limits": document["limits"]})
        if path == BASE + "/lines":
            return handler.json_reply(200, {"lines": _listing(root, workspace)})
        if not line or line[2]:
            return handler.json_reply(404, {"error": "Unknown RSI resource."})
        if not line[3]:
            part = parse_qs(urlsplit(handler.path).query).get("part", [""])[0]
            if part not in ("", "line", "generations"):
                raise ValueError("Read part=line, part=generations or the whole line.")
            return handler.json_reply(200, _detail(root, workspace, line[1], part))
        # store.revision checks the artifact against the recorded SHA-256 before any byte is sent.
        record, content = store.revision(root, workspace, line[1], line[3])
        if hashlib.sha256(content).hexdigest() != record["sha256"]:
            raise IntegrityError(f"Revision {line[3]} does not match its recorded SHA-256.")
        if not study_api.authorize_download(handler):
            return
        return send_snapshot(handler, BytesIO(content), "application/json", 1 << 16, filename=f"{line[3]}.json")
    except (KeyError, FileNotFoundError):
        return handler.json_reply(404, {"error": "Unknown RSI line or revision in this workspace."})
    except (ConfigChanged, IntegrityError) as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except (ValueError, TypeError) as exc:
        return handler.json_reply(400, {"error": str(exc)})
    except PermissionError:
        return handler.json_reply(403, {"error": "The Simulation Computer refused access to an RSI record."})
    except OSError as exc:
        return handler.json_reply(503, {"error": "RSI is unavailable: " + str(exc)})


# ---- the driver thread ----------------------------------------------------------------------------

def start_driver(server):
    """Start the one ``rsi-driver`` thread of this gateway; nothing while the component is off.

    The thread removes the drain marker a release left (this gateway admits generations again), then runs
    ``driver.step`` with the Studies dispatcher's placer every 2 s and whenever ``server.rsi_driver_wake`` is
    set, and wakes the study dispatcher after an admission so a waiting run starts at once. A failing step is
    logged and the thread goes on.
    """
    root = getattr(server, "launch_root", None)
    if not installed(root):
        return
    with _lock:
        if getattr(server, "rsi_driver", None):
            return
        driver.undrain(root)
        placer = study_api._placer(server)
        stop = server.rsi_driver_stop = threading.Event()
        wake = server.rsi_driver_wake = threading.Event()

        def loop():
            while not stop.is_set():
                wake.clear()
                try:
                    events = driver.step(root, placer=placer)
                    if any(" admitted " in event for event in events):
                        dispatch = getattr(server, "study_dispatch_wake", None)
                        if dispatch is not None:
                            dispatch.set()
                except Exception:
                    log.exception("RSI driver step failed")
                wake.wait(WAKE_S)

        server.rsi_driver = threading.Thread(target=loop, daemon=True, name="rsi-driver")
        server.rsi_driver.start()


def stop_driver(server):
    """Stop the ``rsi-driver`` thread at shutdown and wait for its current step to finish."""
    thread = getattr(server, "rsi_driver", None)
    if thread:
        server.rsi_driver_stop.set()
        server.rsi_driver_wake.set()
        thread.join()
