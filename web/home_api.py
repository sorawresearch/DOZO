"""The Home layout of the signed-in account: sections of widgets, kept per account with a revision.

GET  /api/home/layout   {"layout": {"sections": [...]} | null, "revision": n}; null is the role default
POST /api/home/layout   {"layout", "revision"}; 409 when another window saved first
Every POST needs a same-origin request and X-Workcell-Action: home.
"""
from contextlib import closing
import json
import re
import sqlite3
import threading
import unicodedata

from json_request import request_body

ACTION = "home"
MAX_BODY = 16384
MAX_SECTIONS = 12
SECTION_ID = re.compile(r"[a-z0-9-]{1,32}")
WIDGET_ID = re.compile(r"[a-z][a-z0-9-]{0,31}")
SIZES = ("S", "M", "L")
_lock = threading.Lock()


class Conflict(ValueError):
    pass


def _keys(value, names, what):
    if not isinstance(value, dict) or set(value) != names:
        raise ValueError(f"A {what} has exactly these fields: {', '.join(sorted(names))}.")


def clean_layout(value):
    """The layout as it is stored, or None for the role default. Raises ValueError for anything else."""
    if value is None:
        return None
    _keys(value, {"sections"}, "layout")
    if not isinstance(value["sections"], list) or len(value["sections"]) > MAX_SECTIONS:
        raise ValueError(f"A layout has at most {MAX_SECTIONS} sections.")
    sections, section_ids, widget_ids = [], set(), set()
    for item in value["sections"]:
        _keys(item, {"id", "title", "widgets"}, "section")
        identity, title = item["id"], item["title"]
        if not isinstance(identity, str) or not SECTION_ID.fullmatch(identity) or identity in section_ids:
            raise ValueError("Each section needs its own ID of lowercase letters, digits and hyphens.")
        section_ids.add(identity)
        if not isinstance(title, str) or not 1 <= len(title := title.strip()) <= 40 \
                or any(unicodedata.category(c) == "Cc" for c in title):
            raise ValueError("A section title is 1 to 40 characters without control characters.")
        if not isinstance(item["widgets"], list):
            raise ValueError("A section lists its widgets.")
        widgets = []
        for widget in item["widgets"]:
            _keys(widget, {"id", "size"}, "widget")
            if not isinstance(widget["id"], str) or not WIDGET_ID.fullmatch(widget["id"]) or widget["id"] in widget_ids:
                raise ValueError("Each widget has a valid ID and appears once.")
            if widget["size"] not in SIZES:
                raise ValueError("A widget size is S, M or L.")
            widget_ids.add(widget["id"])
            widgets.append({"id": widget["id"], "size": widget["size"]})
        sections.append({"id": identity, "title": title, "widgets": widgets})
    return {"sections": sections}


class HomeLayouts:
    def __init__(self, root):
        folder = root / "var/dozo/home"
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = folder / "layouts.sqlite3"
        with closing(self._db()) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE IF NOT EXISTS layouts(user TEXT PRIMARY KEY, value TEXT, revision INTEGER NOT NULL)")

    def _db(self):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)  # Transactions are explicit.
        db.row_factory = sqlite3.Row
        return db

    def read(self, user):
        with closing(self._db()) as db:
            row = db.execute("SELECT value,revision FROM layouts WHERE user=?", (user,)).fetchone()
        if row is None:
            return {"layout": None, "revision": 0}
        return {"layout": None if row["value"] is None else json.loads(row["value"]), "revision": row["revision"]}

    def save(self, user, layout, revision):
        """Replace this account's layout when `revision` is still the saved one. None resets to the role default."""
        layout = clean_layout(layout)
        if type(revision) is not int:
            raise ValueError("Send the revision you edited.")
        with closing(self._db()) as db:
            db.execute("BEGIN IMMEDIATE")  # The check and the write hold one lock, so two saves cannot both win.
            try:
                row = db.execute("SELECT revision FROM layouts WHERE user=?", (user,)).fetchone()
                if (row["revision"] if row else 0) != revision:
                    raise Conflict("Home changed in another window. Reload it before saving.")
                db.execute("INSERT INTO layouts VALUES(?,?,?) ON CONFLICT(user) DO UPDATE SET value=excluded.value, "
                           "revision=excluded.revision", (user, None if layout is None else json.dumps(layout), revision + 1))
                db.execute("COMMIT")
            except BaseException:
                db.execute("ROLLBACK")
                raise
        return {"layout": layout, "revision": revision + 1}


def _store(server):
    """One store per gateway: opening it creates the schema, which a read should not repeat."""
    with _lock:
        if getattr(server, "home_layouts", None) is None:
            server.home_layouts = HomeLayouts(server.launch_root)
        return server.home_layouts


def serve(h, path, actor):
    try:
        if path != "/api/home/layout":
            return h.json_reply(404, {"error": "Unknown Home route."})
        store = _store(h.server)
        if h.command in ("GET", "HEAD"):
            return h.json_reply(200, store.read(actor["user"]))
        if h.command != "POST":
            return h.json_reply(405, {"error": "Use GET or POST."})
        if h.headers.get("X-Workcell-Action") != ACTION:
            return h.json_reply(403, {"error": "Use Home to change its layout."})
        body = request_body(h, MAX_BODY)
        if set(body) != {"layout", "revision"}:
            raise ValueError("Send the layout and the revision you edited.")
        return h.json_reply(200, store.save(actor["user"], body["layout"], body["revision"]))
    except Conflict as error:
        return h.json_reply(409, {"error": str(error)})
    except (ValueError, TypeError) as error:
        return h.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return h.json_reply(503, {"error": "Home layouts are unavailable."})
