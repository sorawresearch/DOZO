"""The RSI driver: chain the generations of every running line through Studies.

:func:`step` visits each line in ``running`` and each ``paused`` line that still holds a generation run.
When the line's generation run completed, the run's records are copied into ``generations/<g>/`` and its
revisions written; when the run failed or was cancelled, the line moves to ``failed`` with the run's reason
(``paused`` with ``code_changed`` when the recipe sources changed under it); when a running line has no
run, the next generation is admitted through ``study_runs.launch_managed`` unless the drain marker is
present. A paused line records its run's result and stays paused: a pending approval waits for Resume, the
last generation completes after Resume, and nothing is admitted until then. The gateway thread and
``python -m dozo.robot_learning.rsi.cli --root ROOT step`` call it. With the component off it does nothing.

Locks. Admissions share ``admission.lock`` through publication in Studies. Drain takes it exclusively
before publishing the marker, so a successful drain includes every in-flight admission.
``lines.act("cancel")`` takes the Studies launch lock, then workspace authority, then the line lock.
Studies takes the launch lock before the driver's shared line lock through publication. The driver
records the run in a later update. Everything that depends on the line (generation files, revisions, the new
state) is written inside one update callback, after the callback has checked that the line is still
running that run, so an editor's pause or cancel in between leaves the result for later or for nobody.

Crashes. Every write can be repeated. The request ID ``sha256("<line>:<g>:<attempt>")[:64]`` makes
``launch_managed`` return the same run, and the inputs are rebuilt byte for byte from the line, so a crash
between admission and the update finds that run again. Rollback and a code change count a new attempt. The
admission update records the run only if the line still has the pins, revision and verdict its inputs were built
from; otherwise the run is cancelled. Once a run is recorded, every other live run of the line is cancelled,
so a crash never leaves two generation runs of one line running.

Records. A result is checked completely before anything is written: pinned digests, the incumbent, every
revision of the chain and the digest the run says the next generation starts from. ``generations/<g>/``
belongs to one run, named in its ``run.json``, which is written first. Its files are write-once and an
identical existing file is accepted; revision IDs derive from ``<line>:<g>:<kind>:<run>`` and
``add_revision`` accepts the identical record. A crash therefore repeats to the same records and the line
advances once. When a write fails part way and the line later applies another run of ``g`` (after a retry,
perhaps with a rollback), the earlier run's folder moves to ``generations/<g>.superseded-<run>/``; nothing is
removed or overwritten, and its revisions keep their own IDs.

Inputs. The run folder pins ``input.json`` and the files it names; ``input.json`` is copied into
``generations/<g>/`` with the other records of the run whose result is applied. A retry rebuilds the same
bytes, since they depend only on the line. An editor's rollback of a failed line, or an accepted code change,
changes the input of the next attempt, which is why the store keeps the input of the applied run.
"""

from contextlib import contextmanager
import hashlib
import json
import logging
from pathlib import Path

from dozo.core import research_components
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.data.native import open_native
from dozo.robot_learning.evaluation import study_registry, study_runs
from dozo.robot_learning.rsi import loop, profile, recipe, records, store

ACTOR = "rsi"  # Every admission uses one actor: the Studies submission slot is keyed by it.
KIND = "rsi"  # The owner kind of generation runs, the study's managed_by.
STUDY = "rsi-generation"
PHASE = "generation"
# Not var/dozo/rsi/drain: a workspace may be named "drain", and a dot never appears in a workspace ID.
DRAIN = Path(store.STORE) / "drain.json"
ADMISSION_LOCK = Path(store.STORE) / "admission.lock"
REQUIRED = ("input.json", "decision.json", "next-carried.json", "cases.jsonl")
ARTIFACTS = tuple(name for _, name in recipe.ARTIFACTS)
LIVE = study_runs.ACTIVE | {study_runs.WAITING}

log = logging.getLogger(__name__)


class _Stale(Exception):
    """The line changed between reading it and the update; the next step looks again."""


# ---- drain marker ---------------------------------------------------------------------------------

def drain(root):
    """Admit no new generation until :func:`undrain` (the gateway undrains when it starts)."""
    with store._locked(Path(root) / ADMISSION_LOCK):
        write_json(Path(root) / DRAIN, {"drained_at": store._now()})


def undrain(root):
    with store._locked(Path(root) / ADMISSION_LOCK):
        (Path(root) / DRAIN).unlink(missing_ok=True)


def drained(root):
    return (Path(root) / DRAIN).is_file()


# ---- the step -------------------------------------------------------------------------------------

def workspaces(root):
    """Workspaces that hold RSI lines."""
    base = Path(root) / store.STORE
    if not base.is_dir():
        return []
    return sorted(p.name for p in base.iterdir() if p.is_dir() and study_registry.WORKSPACE.fullmatch(p.name))


def request_id(line_id, generation, attempt):
    return hashlib.sha256(f"{line_id}:{generation}:{attempt}".encode()).hexdigest()[:64]


def _revision_id(line_id, generation, kind, run_id):
    return "rsi-rev-" + hashlib.sha256(f"{line_id}:{generation}:{kind}:{run_id}".encode()).hexdigest()[:32]


def step(root, place=None, *, placer=None):
    """Move every running line, and every paused line that holds a run, one step; return short event strings.

    One line's failure never stops the others: the line moves to ``failed`` (reason ``integrity`` for a
    record that does not match, else ``driver``) with the error in its history, and the step goes on. A
    ``line.json`` that cannot be read is logged and skipped; the other lines of its workspace still step.
    ``placer(workspace)`` returns that workspace's ``place``, as the Studies dispatcher's placer does, and
    takes precedence over ``place``. ``launch_managed`` admits every generation run on this host, so neither
    is consulted until remote placement exists.
    """
    root = Path(root)
    if not research_components.enabled(root, "rsi"):
        return []
    events, code = [], {}
    for workspace in workspaces(root):
        here = place if placer is None else placer(workspace)
        try:
            rows, unreadable = store.scan(root, workspace)
        except Exception:
            log.exception("RSI driver could not list the lines of workspace %s", workspace)
            continue
        for line_id, _ in unreadable:
            log.warning("RSI driver skipped line %s of workspace %s: unreadable record", line_id, workspace)
        for line in rows:
            try:
                if not _visits(line):
                    continue
            except (KeyError, TypeError):
                log.warning("RSI driver skipped line %s of workspace %s: its record lacks the state",
                            line.get("id"), workspace)
                continue
            try:
                if line["active_run"]:
                    events += _settle(root, workspace, line)
                    # A subsequent failure belongs to the next admission, not the run just settled.
                    line = store.read(root, workspace, line["id"])
                if line["state"] == "running" and not line["active_run"]:
                    events += _advance(root, workspace, line, here, code)
            except Exception as error:
                log.exception("RSI driver failed on line %s", line["id"])
                reason = "integrity" if isinstance(error, IntegrityError) else "driver"
                try:
                    events += _fail(root, workspace, line, reason, error)
                except Exception:
                    log.exception("RSI driver could not record the failure of line %s", line["id"])
    return events


def _visits(line):
    """A running line, or a paused one whose generation run the line still records."""
    return line["state"] == "running" or (line["state"] == "paused" and bool(line["active_run"]))


def _operation(line):
    g = line["generation"]
    return g, line["active_run"], line["attempts"].get(str(g), 0), line["plugin_digest"], line.get("code_revision")


def _advance(root, workspace, line, place, code):
    if line["pending"]:
        return []
    if line["generation"] >= line["settings"]["generations"]:
        return _complete(root, workspace, line)
    return _admit(root, workspace, line, place, code)


def _update(root, workspace, line_id, change):
    """``store.update`` by the driver; None when the line moved on."""
    try:
        return store.update(root, workspace, line_id, None, change)
    except _Stale:
        return None


def _history(line, action, **fields):
    line["history"].append({"state": line["state"], "action": action, "actor": ACTOR, "at": store._now(), **fields})


def _expect(line, run_id, g):
    """The line still follows ``run_id`` for generation ``g``; a pause keeps the run and its result."""
    if line["state"] not in ("running", "paused") or line["active_run"] != run_id or line["generation"] != g:
        raise _Stale()


# ---- a finished run -------------------------------------------------------------------------------

def _settle(root, workspace, line):
    line_id, run_id, g = line["id"], line["active_run"], line["generation"]
    folder, job = study_runs.get(root, workspace, run_id)
    if job["state"] in LIVE:
        return []
    if ((job.get("owner") or {}).get("line"), job.get("study_id"), (job.get("params") or {}).get("generation")) \
            != (line_id, STUDY, g):
        raise IntegrityError(f"Run {run_id} is not generation {g} of line {line_id}.")
    if job["state"] == "completed":
        return _apply(root, workspace, line, folder, job)
    reason = job.get("reason") or job["state"]
    paused = reason == "code_changed"

    def change(current):
        _expect(current, run_id, g)
        current.update(active_run=None, state="paused" if paused else "failed", reason=reason)
        if paused:  # The run is spent: resuming admits a new attempt, not this run again.
            attempts = dict(current["attempts"])
            attempts[str(g)] = attempts.get(str(g), 0) + 1
            current["attempts"] = attempts
        _history(current, "run_ended", generation=g, run=run_id, reason=reason, message=job.get("message"))
        return current

    if _update(root, workspace, line_id, change) is None:
        return []
    return [f"{line_id} g{g} {'paused' if paused else 'failed'} {reason}"]


def _outputs(folder, job, g):
    """The run's records as bytes, each checked against its pinned SHA-256, and the parsed decision."""
    pinned = study_runs.verify(folder, job)
    data = {}
    for name in REQUIRED + ARTIFACTS:
        if name not in pinned:
            if name in REQUIRED:
                raise IntegrityError(f"Run {job['id']} has no {name}.")
            continue
        with open_native(folder / name) as stream:
            content = stream.read()
        if hashlib.sha256(content).hexdigest() != pinned[name]:
            raise IntegrityError(f"Run {job['id']} changed after completion: {name}.")
        data["carried.json" if name == "next-carried.json" else name] = content
    if hashlib.sha256(data["input.json"]).hexdigest() != job["params"].get("input_sha256"):
        raise IntegrityError(f"Run {job['id']} ran another input than it was admitted with.")
    decision = json.loads(data["decision.json"])
    if decision.get("generation") != g:
        raise IntegrityError(f"Run {job['id']} decided generation {decision.get('generation')}, not {g}.")
    return data, decision, json.loads(data["carried.json"])


def _keep(root, workspace, line_id, g, name, content):
    """Copy one record into ``generations/<g>/``; an identical existing file is the same copy."""
    try:
        store.write_generation_file(root, workspace, line_id, g, name, content)
    except FileExistsError:
        existing = (store.generation_dir(root, workspace, line_id, g) / name).read_bytes()
        if existing != content:
            raise IntegrityError(f"Generation {g} already holds a different {name}.") from None


def _claim(root, workspace, line_id, g, run_id):
    """Make ``generations/<g>/`` this run's: another run's records there move aside, never removed."""
    folder = store.generation_dir(root, workspace, line_id, g)
    try:
        owner = json.loads((folder / "run.json").read_bytes()).get("run")
    except FileNotFoundError:
        return  # run.json is written first, so a folder without it holds no record yet
    if owner == run_id:
        return
    if not isinstance(owner, str) or not study_runs.RUN_ID.fullmatch(owner):
        raise IntegrityError(f"Generation {g} names an unreadable run.")
    folder.rename(folder.with_name(f"{g}.superseded-{owner}"))


def _decision(kind, decision):
    """What a revision records as its cause: this generation's outcome, except for one adjustment.

    An ``adjust`` revision made from the editor's decline of the previous promotion records ``decline``,
    unless a reject in this generation adjusted the incumbent further (the adjusted artifact then differs
    from the incumbent the generation started from).
    """
    if kind == "initial":
        return None
    previous = decision.get("previous") or {}
    if (kind == "adjust" and previous.get("verdict") == "decline"
            and decision.get("adjusted_sha256") == decision.get("incumbent_sha256")):
        return "decline"
    return decision["outcome"]


def _apply(root, workspace, line, folder, job):
    line_id, run_id, g = line["id"], job["id"], line["generation"]
    data, decision, carried = _outputs(folder, job, g)
    outcome = decision["outcome"]
    editor = line["settings"]["approval"] == "editor"
    awaits = editor and outcome in ("promote", "rollback")
    pending = carried.get("pending") or {}
    if awaits and outcome == "rollback":
        # Editor mode stops before the rollback; the parent it proposes waits here for lines.act approve.
        data["rollback.json"] = records.canonical(pending.get("parent"))

    chain = [(kind, name) for kind, name, wanted in (
        ("initial", "initial.json", g == 0),
        ("rollback", "rollback.json", not editor),
        ("adjust", "adjusted.json", True),
        ("promote", "candidate.json", not editor and outcome == "promote")) if wanted and name in data]
    if (g == 0) != ("initial.json" in data) or (outcome == "promote" and "candidate.json" not in data):
        raise IntegrityError(f"Run {run_id} lacks the artifacts its decision names.")
    if awaits:
        name = "candidate.json" if outcome == "promote" else "rollback.json"
        scored = records.scored_digest(decision, pending)
        if hashlib.sha256(data[name]).hexdigest() != scored or not isinstance(json.loads(data[name]), dict):
            raise IntegrityError(f"Run {run_id} proposes an artifact that does not match its {outcome} decision.")
    # The revision the next generation must start from, as the run itself recorded it.
    expected = pending.get("applied_sha256" if not editor and outcome == "promote" else "kept_sha256")
    data = {"run.json": records.canonical({"run": run_id}), **data}  # the owner record is written first

    def change(current):
        _expect(current, run_id, g)
        # Everything is checked before the first write, so a refused result leaves nothing behind.
        incumbent = None if g == 0 else {"revision": current["current"], "sha256": current["current_sha256"]}
        if json.loads(data["input.json"]).get("incumbent") != incumbent:
            raise IntegrityError(f"Run {run_id} did not start from the line's current revision.")
        planned, parent, sha256 = [], current["current"], current["current_sha256"]
        for kind, name in chain:
            artifact = json.loads(data[name])
            if not isinstance(artifact, dict):
                raise IntegrityError(f"Run {run_id} wrote {name} that is not an artifact.")
            sha256 = records.digest(artifact)
            restored = store.restored(root, workspace, line_id, parent, sha256) if kind == "rollback" else None
            planned.append({"artifact": artifact, "parent": parent, "generation": g, "kind": kind, "restored": restored,
                            "decision": _decision(kind, decision),
                            "revision_id": _revision_id(line_id, g, kind, run_id)})
            parent = planned[-1]["revision_id"]
        if sha256 != expected:
            raise IntegrityError(f"Run {run_id} leaves another revision current than its decision expects.")
        _claim(root, workspace, line_id, g, run_id)
        for name, content in data.items():
            _keep(root, workspace, line_id, g, name, content)
        for revision in planned:
            store.add_revision(root, workspace, line_id, **revision)
        current.update(current=parent, current_sha256=sha256, generation=g + 1, active_run=None, next_verdict=None,
                       reason=None)
        # A paused line stays paused: Resume goes to awaiting_approval when an approval is pending, and a
        # line whose last generation this was completes in the step after Resume.
        paused = current["state"] == "paused"
        if awaits:
            current["pending"] = {"generation": g, "kind": outcome, "sha256": scored}
            if not paused:
                current["state"] = "awaiting_approval"
        elif not paused and g + 1 >= current["settings"]["generations"]:
            current["state"] = "completed"
        # Pin the two verified outputs the next admission uses, even if the Studies run is later archived.
        _history(current, "generation", generation=g, run=run_id, outcome=outcome,
                 replay_sha256={name: job["artifact_sha256"][name] for name in ("next-carried.json", "decision.json")})
        return current

    saved = _update(root, workspace, line_id, change)
    if saved is None:
        return []
    events = [f"{line_id} g{g} {outcome}" + (", awaiting approval" if awaits else "")
              + (", paused" if saved["state"] == "paused" else "")]
    return events + ([f"{line_id} completed"] if saved["state"] == "completed" else [])


def _complete(root, workspace, line):
    """A line whose last generation was approved or declined completes."""
    def change(current):
        if (current["state"] != "running" or current["active_run"] or current["pending"]
                or current["generation"] < current["settings"]["generations"]):
            raise _Stale()
        current["state"] = "completed"
        _history(current, "complete")
        return current

    return [f"{line['id']} completed"] if _update(root, workspace, line["id"], change) else []


def _fail(root, workspace, line, reason, error):
    run_id = None

    def change(current):
        nonlocal run_id
        # A paused line that holds a run fails too: the driver was recording that run's result.
        if not _visits(current) or _operation(current) != _operation(line):
            raise _Stale()
        run_id = current["active_run"]
        current.update(state="failed", reason=reason, active_run=None)
        _history(current, reason, generation=current["generation"], run=run_id,
                 message=str(error) or type(error).__name__)
        return current

    saved = _update(root, workspace, line["id"], change)
    if saved is None:
        return []
    if run_id:  # The line no longer follows that run; a crash here leaves it to the next admission.
        _cancel(root, workspace, run_id)
    return [f"{line['id']} g{saved['generation']} failed {reason}"]


def _cancel(root, workspace, run_id):
    """Stop a run the line does not follow. Best effort, outside any line lock."""
    try:
        study_runs.cancel(root, workspace, run_id)
    except (KeyError, ValueError, OSError, IntegrityError):
        log.warning("RSI driver could not cancel run %s", run_id, exc_info=True)


# ---- admission ------------------------------------------------------------------------------------

def _previous(root, workspace, line, g):
    """Read the previous generation's copies against the pins of the run that settled it."""
    folder = store.generation_dir(root, workspace, line["id"], g)
    event = next((row for row in reversed(line["history"]) if row.get("action") == "generation"
                  and row.get("generation") == g), {})
    verdict = line["next_verdict"] or "auto"
    try:
        if "replay_sha256" in event:
            pins = event["replay_sha256"]
        else:  # Older lines recorded only the run ID. Never derive pins from the copies themselves.
            _, job = study_runs.get(root, workspace, event["run"])
            if (job["state"] != "completed" or job["study_id"] != STUDY or job["owner"]["line"] != line["id"]
                    or job["params"]["generation"] != g):
                raise IntegrityError(f"Generation {g} names a different run.")
            pins = job["artifact_sha256"]
        carried = records.read_verified(folder / "carried.json", pins["next-carried.json"])
        try:
            decision = records.read_verified(folder / "decision.json", pins["decision.json"])
        except FileNotFoundError:
            if verdict != "manual":
                raise
            decision = None
        return loop.Carried.from_json(carried), loop.Previous(decision, verdict)
    except (KeyError, OSError, TypeError, ValueError) as error:
        raise IntegrityError(f"Cannot verify the inputs from generation {g}.") from error


def _inputs(root, workspace, line, entry):
    """The files of the line's next generation, rebuilt from the line alone."""
    g, settings = line["generation"], line["settings"]
    incumbent = carried = previous = None
    if g > 0:
        record, _ = store.revision(root, workspace, line["id"], line["current"])
        if record["sha256"] != line["current_sha256"]:
            raise IntegrityError(f"Revision {record['id']} is not the revision the line made current.")
        incumbent = (record["id"], record["artifact"])
        carried, previous = _previous(root, workspace, line, g - 1)
    return recipe.inputs(line=line["id"], workspace=workspace, generation=g, seed=settings["seed"],
                         stream_key=settings["stream_key"], plugin=entry, settings=settings,
                         incumbent=incumbent, carried=carried, previous=previous)


def _code_changed(line, entry, revision):
    if entry is None or records.digest(entry) != line["plugin_digest"]:
        return True
    pinned = line.get("code_revision")
    return bool(pinned) and pinned.get("revision") != (revision or {}).get("revision")


def _pause(root, workspace, line):
    g = line["generation"]

    def change(current):
        if current["state"] != "running" or _operation(current) != _operation(line):
            raise _Stale()
        current.update(state="paused", reason="code_changed")
        # Another driver may already have reserved or published this attempt with the old pins.
        current["attempts"][str(g)] = current["attempts"].get(str(g), 0) + 1
        _history(current, "code_changed", generation=g)
        return current

    return [f"{line['id']} g{g} paused code_changed"] if _update(root, workspace, line["id"], change) else []


def _listed(root, workspace):
    """Whether this workspace's study catalog holds the generation study that RSI starts."""
    return (study_registry.catalog(root, workspace)[0].get(STUDY) or {}).get("managed_by") == KIND


def _hold(root, workspace, line, message):
    """Admit nothing and say why in the history, once: every later step finds the same entry last."""
    g = line["generation"]

    def change(current):
        if current["state"] != "running" or _operation(current) != _operation(line):
            raise _Stale()
        last = current["history"][-1] if current["history"] else {}
        if (last.get("action"), last.get("message")) == ("not_admitted", message):
            raise _Stale()
        _history(current, "not_admitted", generation=g, message=message)
        return current

    held = _update(root, workspace, line["id"], change)
    return [f"{line['id']} g{g} held, {STUDY} is not listed"] if held else []


def _check_admission(current, line):
    if (_operation(current) != _operation(line)
            or any(current[key] != line[key] for key in ("current", "current_sha256", "next_verdict"))):
        raise _Stale()


@contextmanager
def _publication(root, workspace, line):
    """Check the inputs under the Studies launch lock and keep them current through publication."""
    folder = store._line_dir(root, workspace, line["id"])
    with store._locked(folder / "line.lock", shared=True):
        current = store.read(root, workspace, line["id"])
        if current["state"] != "running":
            raise _Stale()
        _check_admission(current, line)
        yield


def _admit(root, workspace, line, place, code):
    line_id, g = line["id"], line["generation"]
    attempt = line["attempts"].get(str(g), 0)
    key = request_id(line_id, g, attempt)

    def recover():
        """Only an absent publication lets this attempt proceed to launch."""
        try:
            job = study_runs.recover_managed(root, workspace, ACTOR, key, STUDY, PHASE, KIND, line_id, g)
        except FileNotFoundError:
            raise  # A marked publication with a missing job needs intervention.
        except OSError:
            log.exception("RSI driver will retry checking publication for line %s generation %s", line_id, g)
            return []
        return None if job is None else _record_admission(root, workspace, line, job)

    recovered = recover()
    if recovered is not None:
        return recovered
    if drained(root):
        return []
    if "revision" not in code:  # once per step: it hashes the recipe sources
        code["revision"] = study_runs.code_revision(recipe.__name__)
    try:
        entry = profile.plugin(line["plugin"])
    except KeyError:
        entry = None  # the plug-in left the profile; resuming refuses until it returns
    if _code_changed(line, entry, code["revision"]):
        return _pause(root, workspace, line)
    files = _inputs(root, workspace, line, entry)
    body = {"study_id": STUDY, "phase": PHASE, "request_id": key,
            "params": {"line": line_id, "generation": g, "input_sha256": hashlib.sha256(files["input.json"]).hexdigest()}}
    owner = {"kind": KIND, "line": line_id, "cap": profile.load()["limits"]["max_active_lines_per_workspace"]}
    try:
        with store._locked(Path(root) / ADMISSION_LOCK, shared=True):
            if drained(root):
                return []
            job = study_runs.launch_managed(root, workspace, ACTOR, body, owner, files, place,
                                            expected_code=code["revision"], ownership=_publication(root, workspace, line))
    except _Stale:
        return []
    except OSError:
        # The waiting job can already be visible when syncing its directory or reservation fails.
        recovered = recover()
        if recovered is None:
            raise
        log.warning("RSI driver encountered a storage error during admission of line %s generation %s",
                    line_id, g, exc_info=True)
        return recovered
    except study_runs.ExecutionChanged:
        return _pause(root, workspace, line)
    except KeyError:
        if _listed(root, workspace):
            raise  # another error than the catalog: the step fails the line with it
        # The component was switched off during this step, or the release does not list the study.
        return _hold(root, workspace, line, f"Studies does not list {STUDY} in this workspace, so the line admits "
                                            "no generation until it does.")
    except (ConfigChanged, ValueError) as error:
        # An incomplete or conflicting reservation does not heal by itself; an editor retries.
        return _fail(root, workspace, line, "admission", error)

    return _record_admission(root, workspace, line, job)


def _record_admission(root, workspace, line, job):
    line_id, g = line["id"], line["generation"]
    attempt = line["attempts"].get(str(g), 0)

    def change(current):
        # A pause alone keeps the run; a rollback, a retry or a cancel in between supersedes its inputs.
        if current["state"] not in ("running", "paused"):
            raise _Stale()
        _check_admission(current, line)
        current.update(active_run=job["id"], code_revision=job["code_revision"])
        _history(current, "admit", generation=g, run=job["id"], attempt=attempt)
        return current

    try:
        saved = _update(root, workspace, line_id, change)
    except OSError:
        # The next step recovers this same published attempt if line.json was not replaced.
        log.exception("RSI driver could not record published run %s for line %s", job["id"], line_id)
        return []
    if saved is None:
        if store.read(root, workspace, line_id)["active_run"] != job["id"]:
            _cancel(root, workspace, job["id"])  # nobody records this run
        return []
    # Snapshot crash leftovers before checking ownership again. A later admission can never be
    # in this snapshot while the line still follows this run, even if it is a retry of the same generation.
    leftovers = [row["id"] for row in study_runs.runs(root, workspace, STUDY, poll=False)
                 if (row.get("owner") or {}).get("line") == line_id and row["state"] in LIVE and row["id"] != job["id"]]
    if leftovers and store.read(root, workspace, line_id)["active_run"] == job["id"]:
        for run_id in leftovers:
            _cancel(root, workspace, run_id)
    return [f"{line_id} g{g} admitted {job['id']}"]
