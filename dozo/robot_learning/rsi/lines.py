"""The RSI line state machine and the editor actions on it.

``act`` is the one entry point for pause, resume, cancel, approve, decline, retry and rollback. Every
action runs inside ``store.update``'s callback, so the state check, the write-once files and the new
``line.json`` happen under one hold of ``line.lock`` and one revision check. Nothing here takes the lock
itself, because ``flock`` would deadlock on a second hold by the same process.

Rollback. An editor's rollback makes the chosen artifact current, clears a pending approval and sets the
next verdict to ``manual``. The chosen revision must be on the line's chain (``store.chain``): a revision
that a superseded generation run wrote is refused. It counts a new attempt of the current generation,
because the next run's inputs differ from any run admitted before, and a line that was awaiting approval
becomes ``paused``: there is nothing left to approve, and the editor resumes it.

Crash safety. An action may write a write-once file (an approval, a revision) and then replace
``line.json``. A crash between the two leaves the file and the old line, so the same action can be sent
again. The revision ID is derived from ``(line, generation, kind, n)``: the repeated action mints the same
ID, ``add_revision`` accepts the identical existing record, and ``record_approval`` is tolerated when the
same verdict is already on file. ``n`` does not move until ``line.json`` is replaced, which is what makes
the ID stable.
"""

from contextlib import nullcontext
import hashlib
import json

from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_runs
from dozo.robot_learning.rsi import profile, records, recipe, store

ACTIONS = ("pause", "resume", "cancel", "approve", "decline", "retry", "rollback")
ALLOWED = {
    "pause": ("running", "awaiting_approval"),
    "resume": ("paused",),
    "cancel": ("running", "awaiting_approval", "paused", "failed"),
    "approve": ("awaiting_approval",),
    "decline": ("awaiting_approval",),
    "retry": ("failed",),
    "rollback": ("paused", "awaiting_approval", "failed"),
}


def _revision_id(line, generation, kind):
    seed = f"{line['id']}:{generation}:{kind}:{line['n']}"
    return "rsi-rev-" + hashlib.sha256(seed.encode()).hexdigest()[:32]


def _revalidate(line, document):
    """Check the line's pinned settings against the plug-in entry in the accepted catalog."""
    try:
        entry = profile.plugin(line["plugin"], document=document)
    except KeyError:
        raise ValueError("The plug-in of this line is no longer registered, so it cannot resume.") from None
    body = {**line["settings"], "plugin": line["plugin"], "title": line["title"]}
    store._resolve(document, entry, body)  # raises ValueError when the settings no longer fit
    return entry


def _approval(root, workspace, line, generation, actor, verdict):
    try:
        return store.record_approval(root, workspace, line["id"], generation, actor, verdict)
    except FileExistsError:
        path = store._line_dir(root, workspace, line["id"]) / "approvals" / f"{generation}.json"
        receipt = json.loads(path.read_bytes())
        if receipt["verdict"] != verdict:
            raise ConfigChanged("Another editor already answered this approval. Reload the line.") from None
        return receipt


def _legacy_digest(root, workspace, line):
    """An older pending record has no digest. Recover it only from its original pinned Studies output."""
    g, kind = line["pending"]["generation"], line["pending"]["kind"]
    run = next((row.get("run") for row in reversed(line["history"]) if row.get("action") == "generation"
                and row.get("generation") == g and row.get("outcome") == kind), None)
    try:
        folder, job = study_runs.get(root, workspace, run)
        if (job["study_id"] != "rsi-generation" or job["owner"]["line"] != line["id"]
                or job["params"]["generation"] != g):
            raise IntegrityError("This approval names a different generation run.")
        pins = study_runs.verify(folder, job)
        decision = records.read_verified(folder / "decision.json", pins["decision.json"])
        carried = records.read_verified(folder / "next-carried.json", pins["next-carried.json"])
        if decision["generation"] != g or decision["outcome"] != kind or decision["approval"] != "editor":
            raise IntegrityError("The scored decision does not match this approval.")
        return records.scored_digest(decision, carried["pending"])
    except (KeyError, OSError, TypeError, ValueError) as error:
        raise IntegrityError("This approval has no verifiable artifact digest. Decline it or roll back the line.") from error


def pending_artifact(root, workspace, line):
    """Verify the scored artifact for display or for a fresh read under the approval lock."""
    pending = line["pending"]
    generation = pending["generation"]
    name = "candidate.json" if pending["kind"] == "promote" else "rollback.json"
    path = store.generation_dir(root, workspace, line["id"], generation) / name
    expected = pending["sha256"] if "sha256" in pending else _legacy_digest(root, workspace, line)
    try:
        artifact = records.read_verified(path, expected)
    except FileNotFoundError:
        raise ValueError(f"Generation {generation} has no {name} to apply.") from None
    if not isinstance(artifact, dict) or records.digest(artifact) != expected:
        raise IntegrityError(f"Generation {generation} does not contain a canonical artifact.")
    return artifact


def _set_current(line, record):
    line["current"] = record["id"]
    line["current_sha256"] = record["sha256"]


def _apply(root, workspace, line, actor, action, body, stop, document):
    state = line["state"]
    if state not in ALLOWED[action]:
        raise ValueError(f"A line that is {state} cannot {action}.")
    if action == "pause":
        line["state"] = "paused"
    elif action == "resume":
        if line.get("reason") == "code_changed":
            entry = _revalidate(line, document if document is not None else profile.load())
            line["plugin_digest"] = records.digest(entry)
            line["code_revision"] = study_runs.code_revision(recipe.__name__)
            line["reason"] = None
        line["state"] = "awaiting_approval" if line.get("pending") else "running"
    elif action == "cancel":
        # The launch lock excludes new publications while we include any interrupted handoff.
        runs = study_runs.live_managed_ids(root, workspace, "rsi", line["id"])
        if line["active_run"]:
            runs.add(line["active_run"])
        for run_id in runs:
            try:
                stop(run_id)
            except KeyError:
                pass  # the run is gone; nothing is left to cancel
        line["active_run"] = None
        line["state"] = "cancelled"
    elif action in ("approve", "decline"):
        pending = line.get("pending")
        if not pending:
            raise ValueError("The line has no pending approval.")
        generation, kind = pending["generation"], pending["kind"]
        artifact = None
        if action == "approve":
            artifact = pending_artifact(root, workspace, line)
            # Resolve the ancestor before recording the verdict, as a damaged revision can fail verification.
            restored = (store.restored(root, workspace, line["id"], line["current"], records.digest(artifact))
                        if kind == "rollback" else None)
        actor = _approval(root, workspace, line, generation, actor, action)["actor"]
        if action == "approve":
            record = store.add_revision(
                root, workspace, line["id"], artifact, parent=line["current"], generation=generation,
                kind="approve" if kind == "promote" else "rollback", decision=action, restored=restored,
                revision_id=_revision_id(line, generation, kind))
            _set_current(line, record)
        line["next_verdict"] = action
        line["pending"] = None
        line["state"] = "running"
    elif action == "retry":
        key = str(line["generation"])
        attempts = dict(line.get("attempts") or {})
        attempts[key] = attempts.get(key, 0) + 1
        line["attempts"] = attempts
        line["reason"] = None
        line["active_run"] = None
        line["state"] = "running"
    elif action == "rollback":
        if line["active_run"]:
            raise ValueError(f"A line that is {state} with a run still active cannot rollback.")
        chosen = body.get("revision")
        try:
            source, _ = store.revision(root, workspace, line["id"], chosen)
        except KeyError:
            raise ValueError("Choose a revision of this line.") from None
        if source["id"] not in store.chain(store.revisions(root, workspace, line["id"]), line["current"]):
            raise ValueError("That revision is not on this line.")  # a superseded run wrote it
        record = store.add_revision(
            root, workspace, line["id"], source["artifact"], parent=line["current"], generation=line["generation"],
            kind="rollback", decision="rollback", restored=source["id"],
            revision_id=_revision_id(line, line["generation"], "rollback"))
        _set_current(line, record)
        line["pending"] = None
        line["next_verdict"] = "manual"
        # The next admission of this generation has other inputs, so it needs its own request identity.
        key = str(line["generation"])
        line["attempts"] = {**(line.get("attempts") or {}), key: (line.get("attempts") or {}).get(key, 0) + 1}
        if state == "awaiting_approval":
            line["state"] = "paused"  # nothing is left to approve; the editor resumes explicitly
    line["history"].append({"state": line["state"], "action": action, "actor": actor, "at": store._now()})


def act(root, workspace, line_id, actor, action, body, *, expected_revision=None, ownership=nullcontext()):
    """Apply one editor action to a line and return the saved line.

    ``body["base_revision"]`` is the line's ``n``. HTTP callers also pass the catalog revision the editor saw
    as ``expected_revision``. A stale revision raises ``ConfigChanged`` before any side effects.
    """
    if action not in ACTIONS:
        raise ValueError(f"An action is one of {', '.join(ACTIONS)}.")
    if not isinstance(actor, str) or not actor:
        raise ValueError("An action needs its actor.")
    if not isinstance(body, dict):
        raise ValueError("Send the action as a JSON object.")
    base = body.get("base_revision")
    if type(base) is not int:
        raise ValueError("Send base_revision, the line's n as a whole number.")
    if action == "rollback" and not isinstance(body.get("revision"), str):
        raise ValueError("A rollback names the revision to restore.")

    def change(line):
        document = None
        if expected_revision is not None:
            document, revision = profile.snapshot()
            if revision != expected_revision:
                raise ConfigChanged("Reload the RSI catalog and review the current settings.")
        _apply(root, workspace, line, actor, action, body, stop, document)
        return line

    # Match Studies admission order. Never wait for dispatch while holding the account writer.
    reservation = study_runs.cancellation(root, workspace) if action == "cancel" else nullcontext()
    with reservation as stop, ownership:
        return store.update(root, workspace, line_id, base, change)
