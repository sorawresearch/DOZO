"""Maintain the native evaluation index on the research host, independently of browser sessions."""
import json
import logging
import threading
import time
from pathlib import Path

from . import lab, leaderboards
from dozo.core.records import write_json
from dozo.core.paths import CONFIG_DIR
from dozo.training import vla_runs


class ArenaSnapshot:
    def __init__(self, root):
        self.root = Path(root)
        self.stop = threading.Event()
        self.settings = json.loads((CONFIG_DIR / "model_arena/matrix.json").read_bytes())
        self.path = self.root / "var/dozo/arena/lab-overview-v1.json"
        for key in ("local_snapshot_seconds", "source_refresh_seconds"):
            if type(self.settings.get(key)) is not int or self.settings[key] <= 0:
                raise ValueError(f"{key} must be a positive number of seconds.")
        self.state_revision = None
        self.public_lock = threading.Lock()
        self.public()
        self.lab = None
        try:
            cached = json.loads(self.path.read_bytes())
            if all(isinstance(cached[key], list) for key in ("lab", "lab_suites", "checkpoints", "lab_attempts")):
                self.lab = cached
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def public(self):
        try:
            stat = leaderboards._state_path(self.root).stat()
            revision = (stat.st_ino, stat.st_mtime_ns)
        except FileNotFoundError:
            revision = ()
        with self.public_lock:
            if revision != self.state_revision:
                self.published = leaderboards.published_overview(self.root)
                self.state_revision = revision
            return self.published

    def refresh_local(self):
        local = lab.overview(self.root, self.public()["models"])
        if local != self.lab:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            write_json(self.path, local)
            self.lab = local

    def start(self):
        def maintain():
            while not self.stop.is_set():
                try:
                    self.refresh_local()
                    pull = self.public()["pull"] or {}
                    if time.time() - pull.get("started_at", 0) >= self.settings["source_refresh_seconds"]:
                        try:
                            leaderboards.start_pull(self.root, "Scheduled refresh")
                        except RuntimeError:  # Another gateway or an editor holds the pull lease.
                            pass
                except Exception:
                    logging.exception("Arena background refresh failed")
                self.stop.wait(self.settings["local_snapshot_seconds"])
        def maintain_imports():
            from .imports import index_archived_columns, refresh_due_boards
            interval = self.settings["source_refresh_seconds"]
            while not self.stop.is_set():
                try:
                    index_archived_columns(self.root)
                    refresh_due_boards(self.root, interval, self.stop)
                except Exception:
                    logging.exception("Arena import refresh failed")
                self.stop.wait(min(interval, 3600))

        threading.Thread(target=maintain_imports, daemon=True, name="arena-import-maintenance").start()
        threading.Thread(target=maintain, daemon=True, name="arena-maintenance").start()

    def view(self, operator=False, include=None):
        data = self.public()
        saved = self.lab
        local = dict(saved) if saved is not None else dict(lab=[], lab_attempts=[], checkpoints=[],
                                                           lab_suites=vla_runs.catalog()[0]["suites"])
        if include:
            local["checkpoints"] = [r for r in local["checkpoints"] if include(r["id"])]
            for key in ("lab", "lab_attempts"):
                local[key] = [r for r in local[key] if include(r["run_id"]) and include(r["checkpoint"])]
        return dict(data, operator=operator, lab_snapshot_ready=saved is not None, **local)
