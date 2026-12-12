"""Immutable workspace wheel sets. Only the sandbox opens or installs the uploaded packages."""

import base64
from contextlib import contextmanager
import fcntl
import hashlib
import json
from functools import lru_cache
from pathlib import Path
import re

from dozo.core.paths import CONFIG_DIR
from dozo.data.integrity import digest_json, IntegrityError
from . import adapters, catalog

SHA = re.compile("[a-f0-9]{64}")
PREFIX = "workspace-wheel:"


@lru_cache(maxsize=1)
def settings():
    cfg = json.loads((CONFIG_DIR / "project/workspace-wheels.json").read_bytes())
    if not re.fullmatch(r"[a-z0-9][a-z0-9./:_-]+", cfg["image"]) or not all(
        type(cfg[k]) is int and cfg[k] > 0 for k in cfg if k != "image"
    ):
        raise ValueError("Invalid workspace wheel runtime profile.")
    return cfg


def payload(files, *, enforce_quota=True):
    if not isinstance(files, list) or not 1 <= len(files) <= 32:
        raise ValueError("Supply one plugin wheel followed by its dependency wheels.")
    names = set()
    size = 0
    pins = []
    for f in files:
        adapters.keys(f, ("name", "data"), "Wheel file")
        name = f["name"]
        if (
            not isinstance(name, str)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.+!-]{1,220}\.whl", name)
            or name in names
            or not isinstance(f["data"], str)
        ):
            raise ValueError(
                "Use distinct wheel filenames without directory components."
            )
        names.add(name)
        raw = base64.b64decode(f["data"], validate=True)
        size += len(raw)
        if not raw or (enforce_quota and size > settings()["max_bundle_bytes"]):
            raise ValueError(
                "The uploaded wheel set exceeds the configured size limit or contains an empty file."
            )
        pins.append(
            dict(name=name, bytes=len(raw), sha256=hashlib.sha256(raw).hexdigest())
        )
    return [pins[0], *sorted(pins[1:], key=lambda p: p["name"])]


def inventory(db, workspace):
    return [
        json.loads(row[0])
        for row in db.execute(
            "SELECT metadata FROM wheel_sets WHERE workspace=? ORDER BY rowid",
            (workspace,),
        )
    ]


def get(db, workspace, digest, *, files=False):
    if not isinstance(digest, str) or not SHA.fullmatch(digest):
        raise ValueError("Select an exact workspace wheel set.")
    columns = "metadata,files" if files else "metadata"
    row = db.execute(
        "SELECT " + columns + " FROM wheel_sets WHERE workspace=? AND digest=?",
        (workspace, digest),
    ).fetchone()
    if row is None:
        raise KeyError("Unknown workspace wheel set.")
    info = json.loads(row[0])
    if (
        info["digest"] != digest
        or digest_json([info["image"], info["files"]]) != digest
    ):
        raise IntegrityError("Stored wheel metadata failed its integrity check.")
    if not files:
        return info
    content = json.loads(row[1])
    if payload(content, enforce_quota=False) != info["files"]:
        raise IntegrityError("Stored wheel bytes differ from the installation.")
    return info, content


def save(db, workspace, info, files):
    if db.execute(
        "SELECT 1 FROM wheel_sets WHERE workspace=? AND digest=?",
        (workspace, info["digest"]),
    ).fetchone():
        return False
    count, size = db.execute(
        "SELECT count(*),coalesce(sum(bytes),0) FROM wheel_sets WHERE workspace=?",
        (workspace,),
    ).fetchone()
    addition = sum(f["bytes"] for f in info["files"])
    cfg = settings()
    if count >= cfg["max_bundles"] or size + addition > cfg["max_workspace_bytes"]:
        raise catalog.Conflict("This workspace has reached its installed wheel quota.")
    db.execute(
        "INSERT INTO wheel_sets VALUES(?,?,?,?,?)",
        (
            workspace,
            info["digest"],
            addition,
            json.dumps(info, allow_nan=False),
            json.dumps(files, separators=(",", ":")).encode(),
        ),
    )
    return True


@contextmanager
def lease(db, workspace, digest, *, exclusive=False):
    """Acquire under the catalog writer lock. A scene passes the shared descriptor to its worker."""
    get(db, workspace, digest)
    database = Path(db.execute("PRAGMA database_list").fetchone()["file"])
    path = database.parent / ("wheel-" + digest_json([workspace, digest]) + ".lock")
    with path.open("a") as handle:
        try:
            mode = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
            fcntl.flock(handle, mode | fcntl.LOCK_NB)
        except BlockingIOError:
            raise catalog.Conflict("A running scene still requires this wheel set.") from None
        yield handle.fileno()
        if exclusive:
            path.unlink()


def remove(db, workspace, digest):
    if db.execute(
        "SELECT 1 FROM adapters WHERE workspace=? AND json_extract(metadata,'$.runtime_release')=? LIMIT 1",
        (workspace, PREFIX + digest),
    ).fetchone():
        raise catalog.Conflict(
            "Registered adapter versions still reference this wheel set."
        )
    with lease(db, workspace, digest, exclusive=True):
        db.execute(
            "DELETE FROM wheel_sets WHERE workspace=? AND digest=?", (workspace, digest)
        )
