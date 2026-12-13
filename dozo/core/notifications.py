"""Notifications: finished work, silent machines and review requests, with per-account read state and preferences.

A writer calls `emit` where the state changes. Each event belongs to one workspace, or to the platform when it
has none (a registered machine). Its key names the transition: a key that was already emitted is ignored, so a
retried write or a second writer of the same transition records it once. Keys outlive pruned events, for at least
`max_age_days`. The log keeps the newest `max_events_per_workspace` events of each workspace, none older than
`max_age_days`. Read state, dismissal and preferences belong to an account; the gateway decides which workspaces it
reads. A dismissed event leaves the list, its counts and its unread count until the account restores it.
"""
from contextlib import closing
import json
import logging
import math
from pathlib import Path
import re
import sqlite3
import time

from dozo.core.paths import CONFIG_DIR

# Each kind has its own preference and belongs to one list filter.
KINDS = {"finished": "runs", "failed": "runs", "machine": "compute", "review": "reviews"}
FILTERS = ("all", "runs", "compute", "reviews")
TONES = ("neutral", "accent", "success", "warn", "danger", "info")
CLOCK = re.compile(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]\Z")
SCHEMA = """
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, tone TEXT NOT NULL,
 title TEXT NOT NULL, detail TEXT NOT NULL, workspace TEXT, href TEXT NOT NULL, resource TEXT NOT NULL, at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS events_workspace ON events(workspace, id);
CREATE TABLE IF NOT EXISTS emitted(key TEXT PRIMARY KEY, at REAL NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reads(user TEXT NOT NULL, event INTEGER NOT NULL, PRIMARY KEY(user, event)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS dismissed(user TEXT NOT NULL, event INTEGER NOT NULL, PRIMARY KEY(user, event)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS preferences(user TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY, value REAL NOT NULL);
"""


class Conflict(ValueError):
    pass


def clean_preferences(value):
    """In app and browser delivery for each kind, and quiet hours in UTC."""
    if not isinstance(value, dict) or set(value) != {"kinds", "quiet_hours"}:
        raise ValueError("Send kinds and quiet_hours.")
    kinds, quiet = value["kinds"], value["quiet_hours"]
    if (not isinstance(kinds, dict) or set(kinds) != set(KINDS)
            or any(not isinstance(v, dict) or set(v) != {"app", "browser"} or any(type(x) is not bool for x in v.values())
                   for v in kinds.values())):
        raise ValueError("Give every kind in app and browser delivery as true or false.")
    if (not isinstance(quiet, dict) or set(quiet) != {"enabled", "start", "end"} or type(quiet["enabled"]) is not bool
            or not all(isinstance(quiet[k], str) and CLOCK.fullmatch(quiet[k]) for k in ("start", "end"))
            or quiet["start"] == quiet["end"]):
        raise ValueError("Quiet hours need enabled true or false and different start and end times as HH:MM.")
    return {"kinds": {k: {"app": kinds[k]["app"], "browser": kinds[k]["browser"]} for k in KINDS},
            "quiet_hours": {"enabled": quiet["enabled"], "start": quiet["start"], "end": quiet["end"]}}


def settings(path=None):
    data = json.loads(Path(path or CONFIG_DIR / "project/notifications.json").read_text())
    for key in ("max_events_per_workspace", "max_age_days", "page_size", "watch_s"):
        if type(data.get(key)) is not int or data[key] < 1:
            raise ValueError(f"Invalid notification setting: {key}.")
    if data["max_age_days"] < 2:
        raise ValueError("Invalid notification setting: max_age_days is at least 2.")
    data["defaults"] = clean_preferences(data.get("defaults"))
    return data


def _visible(workspaces, admin):
    """Events of the given workspaces; platform events only for an administrator."""
    marks = ",".join("?" * len(workspaces))
    return f"(e.workspace IN ({marks})" + (" OR e.workspace IS NULL)" if admin else ")"), list(workspaces)


def _of(filter_):
    if filter_ not in FILTERS:
        raise ValueError("Filter by all, runs, compute or reviews.")
    kinds = [k for k, f in KINDS.items() if filter_ in ("all", f)]
    return f"e.kind IN ({','.join('?' * len(kinds))})", kinds


class Notifications:
    def __init__(self, root, config=None):
        self.config = config or settings()
        self.path = Path(root) / "var/dozo/notifications/notifications.sqlite3"
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with closing(self._db()) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(SCHEMA)
            db.execute("INSERT OR IGNORE INTO meta VALUES('since', ?)", (time.time(),))

    def _db(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    @property
    def since(self):
        """When this log was created: earlier transitions are history, not news."""
        with closing(self._db()) as db:
            return db.execute("SELECT value FROM meta WHERE name='since'").fetchone()[0]

    def add(self, key, kind, tone, title, detail, workspace, href, resource, at=None):
        """Record one event. Returns its ID, or None when the key was already emitted."""
        if not isinstance(key, str) or not key or kind not in KINDS or tone not in TONES:
            raise ValueError("Unknown notification kind or tone.")
        now = time.time()
        with closing(self._db()) as db, db:
            if db.execute("INSERT OR IGNORE INTO emitted VALUES(?,?)", (key, now)).rowcount == 0:
                return None
            event = db.execute("INSERT INTO events(kind,tone,title,detail,workspace,href,resource,at) VALUES(?,?,?,?,?,?,?,?)",
                               (kind, tone, str(title)[:200], str(detail)[:400], workspace, href, json.dumps(resource),
                                now if at is None else at)).lastrowid
            cutoff = now - self.config["max_age_days"] * 86400
            db.execute("DELETE FROM events WHERE at < ?", (cutoff,))
            db.execute("DELETE FROM emitted WHERE at < ?", (cutoff,))
            db.execute("DELETE FROM events WHERE workspace IS ? AND id NOT IN "
                       "(SELECT id FROM events WHERE workspace IS ? ORDER BY id DESC LIMIT ?)",
                       (workspace, workspace, self.config["max_events_per_workspace"]))
            for table in ("reads", "dismissed"):
                db.execute(f"DELETE FROM {table} WHERE event NOT IN (SELECT id FROM events)")
            return event

    def unseen(self, keys):
        """Skip already recorded transitions before resolving their owners. add still arbitrates races."""
        with closing(self._db()) as db:
            return {row[0] for row in db.execute("SELECT value FROM json_each(?) WHERE value NOT IN (SELECT key FROM emitted)",
                                                 (json.dumps(list(keys)),))}

    def recorded_failures(self, since):
        """Match legacy failed attempts recorded before training keys included an attempt number."""
        with closing(self._db()) as db:
            rows = db.execute("SELECT resource, at FROM events WHERE kind='failed' AND at>=?", (since,))
            return {(item["id"], at) for raw, at in rows if (item := json.loads(raw)).get("type") == "training"}

    def listing(self, user, workspaces, admin, filter_="all", after=None, limit=None, cursor=None, dismissed=False):
        """The events this account may read, newest first, with counts and unread counts for every filter.
        `dismissed` lists the events the account dismissed instead, with their own counts."""
        visible, args = _visible(workspaces, admin)
        visible = f"{visible} AND d.user IS {'NOT ' if dismissed else ''}NULL"
        joins = "LEFT JOIN reads r ON r.event=e.id AND r.user=? LEFT JOIN dismissed d ON d.event=e.id AND d.user=?"
        kinds, kind_args = _of(filter_)
        limit = min(limit or self.config["page_size"], self.config["page_size"])
        anchor = ""
        params = []
        if cursor is not None:
            try:
                at, identity = cursor.split(":")
                if after is not None or not math.isfinite(float(at)) or not 0 < int(identity) < 2**63:
                    raise ValueError
            except (ValueError, TypeError) as exc:
                raise ValueError("Use the previous page's notification cursor.") from exc
            anchor = "AND (e.at, e.id) < (?, ?)"
            params = [float(at), int(identity)]
        # Poll in commit order so a burst larger than one page cannot skip an event.
        order = "e.at DESC, e.id DESC" if after is None else "e.id"
        with closing(self._db()) as db:
            db.execute("BEGIN")
            rows = db.execute(f"SELECT e.*, r.user IS NOT NULL AS read FROM events e {joins} "
                              f"WHERE {visible} AND {kinds} AND e.id > ? {anchor} ORDER BY {order} LIMIT ?",
                              [user, user, *args, *kind_args, after or 0, *params, limit + 1]).fetchall()
            totals = db.execute(f"SELECT e.kind, count(*) AS n, sum(r.user IS NULL) AS unread, max(e.id) AS latest FROM events e "
                                f"{joins} WHERE {visible} GROUP BY e.kind",
                                [user, user, *args]).fetchall()
        counts, unread = dict.fromkeys(FILTERS, 0), dict.fromkeys(FILTERS, 0)
        for row in totals:
            for f in ("all", KINDS[row["kind"]]):
                counts[f] += row["n"]
                unread[f] += row["unread"]
        more = len(rows) > limit
        rows = rows[:limit]
        if after is not None:
            rows.reverse()
        return {"next_cursor": f"{rows[-1]['at']}:{rows[-1]['id']}" if more and after is None else None,
                "next_after": rows[0]["id"] if after is not None and more else None,
                "items": [{"id": r["id"], "kind": r["kind"], "filter": KINDS[r["kind"]], "tone": r["tone"], "title": r["title"],
                           "detail": r["detail"], "workspace": r["workspace"], "href": r["href"], "resource": json.loads(r["resource"]),
                           "at": r["at"], "read": bool(r["read"]), "dismissed": dismissed} for r in rows],
                "counts": counts, "unread": unread, "latest": max((r["latest"] for r in totals), default=0)}

    def mark_read(self, user, workspaces, admin, ids=None, filter_=None, read=True):
        """Mark the listed events, or every event of a filter, read (or the listed events unread).
        Events this account cannot read are ignored."""
        return self._mark("reads", user, workspaces, admin, ids, filter_, read)

    def dismiss(self, user, workspaces, admin, ids, dismissed=True):
        """Dismiss the listed events for this account, or restore them to the list."""
        return self._mark("dismissed", user, workspaces, admin, ids, None, dismissed)

    def _mark(self, table, user, workspaces, admin, ids, filter_, on):
        visible, args = _visible(workspaces, admin)
        if type(on) is not bool:
            raise ValueError("Send true or false.")
        if ids is not None:
            if not isinstance(ids, list) or len(ids) > 1000 or any(type(i) is not int or not 0 < i < 2**63 for i in ids):
                raise ValueError("Send up to 1000 notification IDs.")
            chosen, chosen_args = f"e.id IN ({','.join('?' * len(ids))})", ids
        elif on:
            chosen, chosen_args = _of(filter_)
        else:
            raise ValueError("Send the notification IDs.")
        events = f"SELECT e.id FROM events e WHERE {visible} AND {chosen}"
        with closing(self._db()) as db, db:
            if on:
                return db.execute(f"INSERT OR IGNORE INTO {table}(user,event) SELECT ?, id FROM ({events})",
                                  [user, *args, *chosen_args]).rowcount
            return db.execute(f"DELETE FROM {table} WHERE user=? AND event IN ({events})", [user, *args, *chosen_args]).rowcount

    def preferences(self, user):
        with closing(self._db()) as db:
            row = db.execute("SELECT value,revision FROM preferences WHERE user=?", (user,)).fetchone()
        if row is None:
            return {"preferences": self.config["defaults"], "revision": 0}
        return {"preferences": json.loads(row["value"]), "revision": row["revision"]}

    def save_preferences(self, user, value, revision):
        """Replace this account's preferences when `revision` is still the saved one."""
        value = clean_preferences(value)
        if type(revision) is not int:
            raise ValueError("Send the revision you edited.")
        with closing(self._db()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT revision FROM preferences WHERE user=?", (user,)).fetchone()
            if (row["revision"] if row else 0) != revision:
                raise Conflict("Your notification preferences changed in another window. Reload them before saving.")
            db.execute("INSERT INTO preferences VALUES(?,?,?) ON CONFLICT(user) DO UPDATE SET value=excluded.value, "
                       "revision=excluded.revision", (user, json.dumps(value), revision + 1))
        return {"preferences": value, "revision": revision + 1}


def emit(root, key, kind, tone, title, detail, workspace, href, resource, at=None):
    """Record an event for the transition that just happened. A failure to notify never fails the transition."""
    try:
        return Notifications(root).add(key, kind, tone, title, detail, workspace, href, resource, at)
    except (OSError, ValueError, sqlite3.Error) as exc:
        logging.getLogger(__name__).warning("Notification write failed (%s)", type(exc).__name__)
        return None
