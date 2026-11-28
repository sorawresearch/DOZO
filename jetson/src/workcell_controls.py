"""Persistent handoff from the research workbench to an on-site wrist supervisor.

HTTP can prepare and withdraw a fixed test. Only the separate local supervisor can
claim a pending request or contact the serial owner's opt-in control socket.
"""

from contextlib import contextmanager
import json
from pathlib import Path
import re
import sqlite3
import time

from arm_a_probe import SOCKET

STATE_DIR = Path("/var/lib/dozo-workcell")
ID = re.compile(r"[0-9a-f]{32}\Z")
PREFIX = "/api/workcell-controls"
PENDING_SECONDS = 300
RUNNING_SECONDS = 120


class Conflict(ValueError):
    pass


@contextmanager
def store(directory=None):
    db = sqlite3.connect(
        (STATE_DIR if directory is None else Path(directory)) / "requests.sqlite3", timeout=5
    )
    db.row_factory = sqlite3.Row
    try:
        db.execute(
            """CREATE TABLE IF NOT EXISTS requests (
            id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at REAL NOT NULL,
            updated_at REAL NOT NULL, expires_at REAL NOT NULL, result TEXT)"""
        )
        db.execute("BEGIN IMMEDIATE")
        now = time.time()
        db.execute(
            "UPDATE requests SET state='expired', updated_at=? WHERE state IN ('pending','preparing') AND expires_at<=?",
            (now, now),
        )
        db.execute(
            "UPDATE requests SET state='interrupted', updated_at=? WHERE state='running' AND updated_at<?",
            (now, now - RUNNING_SECONDS),
        )
        yield db
        db.commit()
    finally:
        db.close()


def change_request(db, key, action):
    if not ID.fullmatch(key):
        raise ValueError("Invalid request ID.")
    item = db.execute("SELECT * FROM requests WHERE id=?", (key,)).fetchone()
    now = time.time()
    if action == "prepare":
        if item:
            return
        if db.execute("SELECT 1 FROM requests WHERE state IN ('running','pending','preparing')").fetchone():
            raise Conflict("Another wrist request is active. Refresh the controls.")
        db.execute(
            "INSERT INTO requests VALUES(?, 'pending', ?, ?, ?, NULL)",
            (key, now, now, now + PENDING_SECONDS),
        )
    elif action == "cancel" and item and item["state"] == "cancelled":
        return
    elif action in ("cancel", "review", "claim"):
        allowed = {"cancel": ("pending", "preparing"), "review": ("pending",), "claim": ("preparing",)}
        if not item or item["state"] not in allowed[action]:
            raise Conflict("The request changed or expired. Refresh the workcell controls.")
        state = {"cancel": "cancelled", "review": "preparing", "claim": "running"}[action]
        db.execute("UPDATE requests SET state=?, updated_at=? WHERE id=?", (state, now, key))
    else:
        raise ValueError("Unknown wrist operation.")


def finish(db, key, result):
    state = "completed" if result.get("ok") is True else "failed"
    if not db.execute(
        "UPDATE requests SET state=?, updated_at=?, result=? WHERE id=? AND state='running'",
        (state, time.time(), json.dumps(result, allow_nan=False), key),
    ).rowcount:
        raise Conflict("The supervised request is no longer running.")


def snapshot(root, db):
    rows = []
    for row in db.execute("SELECT * FROM requests ORDER BY created_at DESC LIMIT 50"):
        item = dict(row)
        result = json.loads(item["result"]) if item["result"] else None
        item["has_feedback"] = bool(result and result.get("trace_file"))
        item["result"] = {k: v for k, v in result.items() if k != "trace_file"} if result else None
        rows.append(item)
    try:
        status = json.loads((root / "captures/monitor/monitor-status.json").read_text())
        arm = status["arms"]["arm_A"]
        online = bool(arm["online"] and 0 <= time.time() - arm["received_at"] < 2)
    except (OSError, KeyError, ValueError, TypeError):
        online = False
    try:
        listening = any(
            line.split()[-1:] == [str(SOCKET)] for line in Path("/proc/net/unix").read_text().splitlines()
        )
    except OSError:
        listening = False
    return {"requests": rows, "arm_online": online, "supervisor_armed": listening}


def serve(handler, root, path):
    if not getattr(handler, "actor", {}).get("admin"):
        return handler.json_reply(403, {"error": "Platform administrator access required."})
    try:
        if path == PREFIX and handler.command in ("GET", "HEAD"):
            with store() as db:
                state = snapshot(root, db)
            return handler.json_reply(200, state)
        match = re.fullmatch(PREFIX + r"/([0-9a-f]{32})/(prepare|cancel|feedback)", path)
        if not match:
            return handler.json_reply(404, {"error": "Unknown workcell control."})
        key, action = match.groups()
        if action == "feedback" and handler.command in ("GET", "HEAD"):
            with store() as db:
                row = db.execute("SELECT result FROM requests WHERE id=?", (key,)).fetchone()
                name = json.loads(row[0]).get("trace_file") if row and row[0] else None
            if not name:
                return handler.json_reply(404, {"error": "No feedback trace is available."})
            trace = Path(name)
            if (
                trace.parent.resolve() != (root / "logs").resolve()
                or not re.fullmatch(r"arm-a-feedback-[\w-]+\.jsonl", trace.name)
                or trace.is_symlink()
            ):
                raise ValueError("Invalid trace reference.")
            from workbench_http import send_file

            return send_file(handler, trace, mime="application/x-ndjson")
        if handler.command != "POST" or action not in ("prepare", "cancel"):
            return handler.json_reply(405, {"error": "Unsupported request method."})
        if (
            handler.headers.get("X-Workcell-Action") != "wrist-request"
            or handler.headers.get("Content-Length", "0") != "0"
        ):
            return handler.json_reply(400, {"error": "Send the wrist action with an empty body."})
        with store() as db:
            change_request(db, key, action)
            state = snapshot(root, db)
        return handler.json_reply(200, state)
    except Conflict as error:
        return handler.json_reply(409, {"error": str(error)})
    except ValueError as error:
        return handler.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return handler.json_reply(503, {"error": "Workcell request storage is unavailable."})
