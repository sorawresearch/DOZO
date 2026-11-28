"""Process durable Hub requests in a single bounded downloader on the research host."""

import fcntl
import hashlib
import json
import logging
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import threading
import time

from . import provider
from .imports import CORRUPT


class Interrupted(Exception):
    """Cancellation or graceful shutdown; neither is a provider failure."""


class Worker(threading.Thread):
    def __init__(self, store, authority):
        super().__init__(name="dozo-hub-import", daemon=True)
        self.store = store
        self.authority = authority
        self.wake = threading.Event()
        self.stopping = threading.Event()

    def stop(self):
        self.stopping.set()
        self.wake.set()

    def recover(self):
        # The process lock guarantees that no live worker owns these partial writes.
        with self.store.db(True) as db:
            db.execute(
                """UPDATE imports SET state='queued', downloaded_bytes=0, updated=?
                          WHERE state='downloading'""",
                (time.time(),),
            )
        staging = self.store.base / "staging"
        if staging.is_dir():
            shutil.rmtree(staging)
        for path in self.store.base.glob("removed-*"):
            shutil.rmtree(path, ignore_errors=True)
        for folder in (self.store.base / "snapshots").glob("*/*"):
            self.store.drop_unused(folder.parent.name, folder.name)

    def run(self):
        with (self.store.base / "worker.lock").open("a") as lock:
            while not self.stopping.is_set():
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    self.stopping.wait(self.store.limits["worker_poll_s"])
            else:
                return
            recovered = False
            while not self.stopping.is_set():
                self.wake.clear()
                try:
                    if not recovered:
                        self.recover()
                        recovered = True
                    if self.run_one():
                        continue
                except (sqlite3.Error, OSError):
                    logging.exception("Hub worker could not process its queue")
                self.wake.wait(self.store.limits["worker_poll_s"])

    def run_one(self):
        with self.store.db(True) as db:
            row = db.execute("SELECT * FROM imports WHERE state='queued' ORDER BY created LIMIT 1").fetchone()
            if row is None:
                return False
            db.execute(
                "UPDATE imports SET state='downloading', updated=? WHERE id=?", (time.time(), row["id"])
            )
        try:
            self.transfer(row)
        except Interrupted:
            pass
        except Exception as error:
            # Network exceptions may contain private signed CDN URLs. Keep provider details local.
            if isinstance(error, (ValueError, PermissionError)):
                message = str(error)[:400]
            else:
                message = (
                    f"Hub transfer failed ({type(error).__name__}). Check connectivity and available storage."
                )
            with self.store.db(True) as db:
                db.execute(
                    "UPDATE imports SET state='failed', error=?, updated=? WHERE id=? AND state='downloading'",
                    (message, time.time(), row["id"]),
                )
        return True

    def active(self, db, identity):
        if (
            self.stopping.is_set()
            or not db.execute(
                "SELECT 1 FROM imports WHERE id=? AND state='downloading'", (identity,)
            ).fetchone()
        ):
            raise Interrupted()

    def transfer(self, row):
        store, identity = self.store, row["id"]
        workspace, owner = row["workspace"], row["owner"]
        with self.authority.ownership_write(workspace, owner, owner), store.db() as db:
            self.active(db, identity)
        record = store.view(row)
        commit, files = provider.plan(record, json.loads(row["selection"]), store.limits)
        record["commit"] = commit
        total = sum(size for size, _ in files.values())
        cache_key = hashlib.sha256(
            json.dumps([row["kind"], row["repository"], commit, sorted(files)]).encode()
        ).hexdigest()
        # Reconcile a previous rename whose SQLite publication failed, also on a live retry.
        store.drop_unused(workspace, cache_key)
        destination = store.base / "snapshots" / workspace / cache_key
        with self.authority.ownership_write(workspace, owner, owner), store.db(True) as db:
            self.active(db, identity)
            db.execute(
                "UPDATE imports SET commit_sha=?, total_bytes=?, file_count=?, updated=? WHERE id=?",
                (commit, total, len(files), time.time(), identity),
            )
            cached = db.execute(
                "SELECT 1 FROM imports WHERE state='ready' AND workspace=? AND cache=? LIMIT 1",
                (workspace, cache_key),
            ).fetchone()
            used = db.execute(
                """SELECT COALESCE(SUM(bytes),0) FROM
                (SELECT MAX(total_bytes) AS bytes FROM imports WHERE workspace=? AND state='ready' AND cache<>? GROUP BY cache)""",
                (workspace, cache_key),
            ).fetchone()[0]
        if cached and store.intact(workspace, cache_key, len(files)):
            with self.authority.ownership_write(workspace, owner, owner), store.db(True) as db:
                self.active(db, identity)
                if db.execute("SELECT 1 FROM imports WHERE workspace=? AND cache=? AND state='ready'",
                              (workspace, cache_key)).fetchone():
                    self.publish(db, identity, cache_key, total)
                    return
        if used + total > store.limits["workspace_storage_bytes"]:
            raise ValueError("The verified snapshot would exceed the workspace storage quota.")
        if shutil.disk_usage(store.base).free < total + store.limits["min_free_disk_bytes"]:
            raise ValueError(
                "There is insufficient disk space for this import and the configured free-space reserve."
            )

        stage_parent = store.base / "staging"
        stage_parent.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=stage_parent) as temp:
            stage = Path(temp) / "snapshot"
            stage.mkdir()
            completed, last_report, manifest = 0, 0.0, []

            def progress(current):
                nonlocal last_report
                now = time.monotonic()
                if self.stopping.is_set():
                    raise Interrupted()
                if now - last_report >= store.limits["progress_interval_s"]:
                    with store.db(True) as db:
                        self.active(db, identity)
                        if shutil.disk_usage(store.base).free < store.limits["min_free_disk_bytes"]:
                            raise ValueError("Free space fell below the configured reserve during import.")
                        db.execute(
                            "UPDATE imports SET downloaded_bytes=?, updated=? WHERE id=?",
                            (completed + current, time.time(), identity),
                        )
                    last_report = now

            for name, spec in sorted(files.items()):
                progress(0)
                manifest.append(
                    provider.download_file(
                        record, name, spec, stage / name, store.limits["network_timeout_s"], progress
                    )
                )
                completed += spec[0]
            with self.authority.ownership_write(workspace, owner, owner), store.db(True) as db:
                self.active(db, identity)
                destination.parent.mkdir(parents=True, exist_ok=True)
                if destination.is_symlink():
                    raise ValueError("Invalid snapshot destination.")
                if destination.exists():
                    # No reader can open a failed snapshot. Detach it only after all new bytes are verified.
                    os.rename(destination, Path(temp) / "replaced-snapshot")
                os.rename(stage, destination)
                # An operator can restore a missing content directory by re-importing its revision.
                # The immutable key identifies the same files for all earlier ready records.
                db.execute("DELETE FROM snapshot_files WHERE workspace=? AND cache=?", (workspace, cache_key))
                store.index_files(db, workspace, cache_key, manifest)
                db.execute("UPDATE imports SET state='ready',error=NULL,updated=? "
                           "WHERE workspace=? AND cache=? AND state='failed' AND error=?",
                           (time.time(), workspace, cache_key, CORRUPT))
                self.publish(db, identity, cache_key, total)

    @staticmethod
    def publish(db, identity, cache_key, total):
        db.execute(
            """UPDATE imports SET state='ready', cache=?, downloaded_bytes=?, updated=?
                      WHERE id=? AND state='downloading'""",
            (cache_key, total, time.time(), identity),
        )
