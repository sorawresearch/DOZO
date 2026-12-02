"""Immutable workspace settings with a compare-and-swap head per named record."""
from contextlib import closing
import json
import sqlite3

from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError, digest_json


class WorkspaceSettings:
    def __init__(self, root, workspace):
        if not isinstance(workspace, str) or not workspace:
            raise ValueError("Select a workspace.")
        self.workspace = workspace
        self.path = root / "var/dozo/settings/versions.sqlite3"

    def connect(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.path)
        db.executescript("""
            CREATE TABLE IF NOT EXISTS versions(
                workspace TEXT, kind TEXT, revision TEXT, name TEXT, value TEXT,
                PRIMARY KEY(workspace,kind,revision));
            CREATE TABLE IF NOT EXISTS heads(
                workspace TEXT, kind TEXT, name TEXT, revision TEXT,
                PRIMARY KEY(workspace,kind,name));
        """)
        return db

    def heads(self, kind):
        if not self.path.exists():
            return {}
        with closing(self.connect()) as db:
            return dict(db.execute("SELECT name,revision FROM heads WHERE workspace=? AND kind=? ORDER BY name",
                                   (self.workspace, kind)))

    def get(self, kind, revision):
        if not self.path.exists():
            raise KeyError("Unknown settings revision")
        with closing(self.connect()) as db:
            row = db.execute("SELECT name,value FROM versions WHERE workspace=? AND kind=? AND revision=?",
                             (self.workspace, kind, revision)).fetchone()
        if row is None:
            raise KeyError("Unknown settings revision")
        name, raw = row
        value = json.loads(raw)
        if digest_json([kind, name, value]) != revision:
            raise IntegrityError("Stored settings differ from their revision.")
        return value

    def save(self, kind, name, value, expected):
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80 or not name.isprintable():
            raise ValueError("Enter a name of 1 to 80 characters.")
        name = name.strip()
        revision = digest_json([kind, name, value])
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            scope = (self.workspace, kind, name)
            row = db.execute("SELECT revision FROM heads WHERE workspace=? AND kind=? AND name=?", scope).fetchone()
            if (row[0] if row else None) != expected:
                raise ConfigChanged("This setting changed. Reload before saving.")
            db.execute("INSERT OR IGNORE INTO versions VALUES(?,?,?,?,?)",
                       (self.workspace, kind, revision, name, json.dumps(value, allow_nan=False)))
            db.execute("INSERT OR REPLACE INTO heads VALUES(?,?,?,?)", (*scope, revision))
        return revision
