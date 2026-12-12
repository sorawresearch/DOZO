"""Incrementally index native run metadata. Native files remain the source of truth."""
from collections import OrderedDict
from concurrent.futures import Future
from pathlib import Path
import re
import threading
import time

from workbench_native import PART, campaign, directory
from watchdog.events import FileSystemEventHandler
from watchdog.observers import Observer


def run_log(path, pattern):
    return path.suffix in (".log", ".json") and pattern.fullmatch(path.stem)


class Changes(FileSystemEventHandler):
    def __init__(self, pending, archives, logs, web_pattern):
        self.pending = pending
        self.archives = archives
        self.logs = logs
        self.web_pattern = web_pattern

    def on_any_event(self, event):
        if event.event_type not in ("created", "modified", "deleted", "moved"):
            return
        if event.is_directory and event.event_type == "modified":
            return
        for raw in (event.src_path, getattr(event, "dest_path", None)):
            if not raw:
                continue
            path = Path(raw)
            if path.parent == self.logs:
                if run_log(path, self.web_pattern):
                    self.pending(path.stem)
            elif path.is_relative_to(self.archives):
                parts = path.relative_to(self.archives).parts
                # Deeper camera/frame activity does not affect finalized run cards.
                if parts and len(parts) <= 3 and re.fullmatch(PART, parts[0]):
                    self.pending(parts[0])


class RunIndex:
    def __init__(self, root, pattern):
        root = root.resolve()
        self.logs = root / "logs"
        self.archives = root / "var/runs"
        self.pattern = re.compile(pattern)
        self.rows = {}
        self.groups = {}
        self.dirty = set()
        self.events_lock = threading.Lock()
        self.lock = threading.Lock()
        self.last_scan = None
        self.trash_stamp = None
        self.trash = set()
        self.cards = None
        self.views = OrderedDict()
        self.building = {}
        self.protected = None
        self.current = None
        self.volatile = set()
        self.observer = Observer()
        self.watched = set()
        self.events = Changes(self.invalidate, self.archives, self.logs, self.pattern)
        self.observer.start()

    def invalidate(self, group):
        with self.events_lock:
            self.dirty.add(group)

    def close(self):
        self.observer.stop()
        self.observer.join()

    def discover(self):
        names = {p.name for p in self.archives.glob("*") if re.fullmatch(PART, p.name)}
        names.update(p.stem for p in self.logs.glob("web-*") if run_log(p, self.pattern))
        return names | self.groups.keys()

    def identities(self, group):
        if self.pattern.fullmatch(group):
            return [group]
        parent = self.archives / group
        if group.startswith("web-") or not directory(parent):
            return []
        if campaign(parent):
            return ["cli~" + group + "~" + p.name for p in parent.iterdir()
                    if re.fullmatch(PART, p.name) and directory(p)]
        return ["cli~" + group]

    def snapshot(self, root, current, record, trash_ids, reconcile_seconds):
        with self.lock:
            for folder in (self.archives, self.logs):
                if folder not in self.watched and folder.is_dir():
                    self.observer.schedule(self.events, str(folder), recursive=(folder == self.archives))
                    self.watched.add(folder)
            now = time.monotonic()
            # Repair missed native events after overflow or an external archive copy.
            full = self.last_scan is None or now - self.last_scan >= reconcile_seconds
            dirty = self.discover() if full else set()
            with self.events_lock:
                dirty.update(self.dirty)
                self.dirty.clear()
            if self.current != current[:2]:
                for job in (self.current[0] if self.current else {}, current[0]):
                    if self.pattern.fullmatch(str(job.get("id", ""))):
                        dirty.add(job["id"])
            dirty.update(self.volatile)
            # Global lease protection is applied at read time so it never contaminates stored rows.
            neutral = (current[0], current[1], False)
            # Read every affected group before publishing any change. File events arriving
            # during these reads stay in the queue for the following snapshot.
            try:
                updates = {}
                for group in dirty:
                    updates[group] = {identity: row for identity in self.identities(group)
                                      if (row := record(root, identity, neutral)) is not None}
                try:
                    info = (self.logs / "web-run-trash").lstat()
                    stamp = (info.st_ino, info.st_ctime_ns)
                except FileNotFoundError:
                    stamp = None
                trash = self.trash if self.trash_stamp == stamp else trash_ids(root)
            except Exception:
                with self.events_lock:
                    self.dirty.update(dirty)
                raise

            changed = self.cards is None or self.protected != current[2] or self.trash != trash
            self.trash_stamp, self.trash = stamp, trash
            self.current = (dict(current[0]), current[1])
            if full:
                self.last_scan = now
            for group, rows in updates.items():
                previous = self.groups.get(group, ())
                if rows == {key: self.rows[key] for key in previous}:
                    continue
                changed = True
                self.volatile.discard(group)
                for key in self.groups.pop(group, ()):
                    del self.rows[key]
                if rows:
                    self.groups[group] = list(rows)
                    self.rows.update(rows)
                    if any(r["state"] == "unfinalized" and not r["can_trash"] for r in rows.values()):
                        self.volatile.add(group)
            if changed:
                self.protected = current[2]
                self.cards = sorted(({**row, "trashed": key in self.trash,
                                      "can_trash": row["can_trash"] and key not in self.trash and not current[2]}
                                     for key, row in self.rows.items()),
                                    key=lambda row: (row["updated_at"], row["id"]), reverse=True)
                self.views.clear()
            return self.cards

    def scoped(self, cards, key, build):
        with self.lock:
            if cards is self.cards and key in self.views:
                self.views.move_to_end(key)
                return self.views[key]
            pending = (id(cards), key)
            future = self.building.get(pending)
            if future is None:
                self.building[pending] = Future()
        if future is not None:
            return future.result()

        # The caller holds cards alive until the build finishes. Other scopes and
        # newer snapshots can build independently while this view is serialized.
        try:
            view = build()
        except BaseException as error:
            with self.lock:
                self.building.pop(pending).set_exception(error)
            raise
        with self.lock:
            if cards is self.cards:
                self.views[key] = view
                self.views.move_to_end(key)
                if len(self.views) > 32:
                    self.views.popitem(last=False)
            self.building.pop(pending).set_result(view)
        return view


# A service normally owns one root. Keep temporary fixture roots and their OS watches bounded.
_indexes = OrderedDict()
_index_lock = threading.Lock()


def for_root(root, pattern):
    with _index_lock:
        if root not in _indexes:
            if len(_indexes) >= 4:
                _indexes.popitem(last=False)[1].close()
            _indexes[root] = RunIndex(root, pattern)
        _indexes.move_to_end(root)
        return _indexes[root]
