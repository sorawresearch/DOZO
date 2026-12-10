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

import hashlib
import json

from dozo.core.research_config import ConfigChanged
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


def _revalidate(line):
    """Check the line's pinned settings against today's plug-in entry; return the entry."""
    try:
        entry = profile.plugin(line["plugin"])
    except KeyError:
        raise ValueError("The plug-in of this line is no longer registered, so it cannot resume.") from None
    body = {**line["settings"], "plugin": line["plugin"], "title": line["title"]}
    store._resolve(profile.load(), entry, body)  # raises ValueError when the settings no longer fit
    return entry


def _approval(root, workspace, line, generation, actor, verdict):
    try:
        store.record_approval(root, workspace, line["id"], generation, actor, verdict)
    except FileExistsError:
        path = store._line_dir(root, workspace, line["id"]) / "approvals" / f"{generation}.json"
        if json.loads(path.read_bytes()).get("verdict") != verdict:
            raise ConfigChanged("Another editor already answered this approval. Reload the line.") from None


def _generation_artifact(root, workspace, line, generation, name):
    path = store.generation_dir(root, workspace, line["id"], generation) / name
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        raise ValueError(f"Generation {generation} has no {name} to apply.") from None


def _set_current(line, record):
    line["current"] = record["id"]
    line["current_sha256"] = record["sha256"]


def _apply(root, workspace, line, actor, action, body):
    state = line["state"]
    if state not in ALLOWED[action]:
        raise ValueError(f"A line that is {state} cannot {action}.")
    if action == "pause":
        line["state"] = "paused"
    elif action == "resume":
        if line.get("reason") == "code_changed":
            entry = _revalidate(line)
            line["plugin_digest"] = records.digest(entry)
            line["code_revision"] = study_runs.code_revision(recipe.__name__)
            line["reason"] = None
        line["state"] = "awaiting_approval" if line.get("pending") else "running"
    elif action == "cancel":
        if line["active_run"]:
            try:
                study_runs.cancel(root, workspace, line["active_run"])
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
            name = "candidate.json" if kind == "promote" else "rollback.json"
            artifact = _generation_artifact(root, workspace, line, generation, name)
        _approval(root, workspace, line, generation, actor, action)
        if action == "approve":
            # An approved rollback names the revision it restores, as an editor's or an automatic one does.
            restored = (store.restored(root, workspace, line["id"], line["current"], records.digest(artifact))
                        if kind == "rollback" else None)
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


def act(root, workspace, line_id, actor, action, body):
    """Apply one editor action to a line and return the saved line.

    ``body["base_revision"]`` is the ``n`` the editor saw; a stale one raises ``ConfigChanged`` and changes
    nothing. A transition the state does not allow raises ``ValueError`` naming the state.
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
        _apply(root, workspace, line, actor, action, body)
        line["history"].append({"state": line["state"], "action": action, "actor": actor, "at": store._now()})
        return line

    return store.update(root, workspace, line_id, base, change)
