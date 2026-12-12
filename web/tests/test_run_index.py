"""Measure archive polling, changed records and scope-aware cursors with disposable native records."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import statistics
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "web"), str(ROOT)]
from run_index import RunIndex
import workbench_runs as runs


class Request:
    command = "GET"

    def __init__(self, root, scope, query=""):
        self.server = SimpleNamespace(launch_root=root)
        self.path = "/api/runs/library" + query
        self.resource_scope = scope

    def json_reply(self, status, data, *, etag=None):
        self.status, self.data, self.tag = status, data, etag


class RunIndexTest(unittest.TestCase):
    def test_concurrent_reads_share_only_the_same_snapshot_and_scope(self):
        with tempfile.TemporaryDirectory() as folder, ThreadPoolExecutor(3) as pool:
            index = RunIndex(Path(folder), runs.RUN)
            self.addCleanup(index.close)
            cards = index.cards = []
            started, release = threading.Event(), threading.Event()

            def build():
                started.set()
                self.assertTrue(release.wait(5))
                return "old"

            first = pool.submit(index.scoped, cards, "alpha", build)
            self.assertTrue(started.wait(5))
            try:
                shared = pool.submit(index.scoped, cards, "alpha", lambda: self.fail("Duplicate build"))
                other = pool.submit(index.scoped, cards, "beta", lambda: "other")
                self.assertEqual(other.result(timeout=5), "other")
            finally:
                release.set()
            self.assertEqual(first.result(), shared.result())
            # Match snapshot() publishing a new card generation.
            index.cards = []
            index.views.clear()

            def interrupted():
                raise OSError("retry")
            with self.assertRaisesRegex(OSError, "retry"):
                index.scoped(index.cards, "alpha", interrupted)
            self.assertEqual(index.scoped(index.cards, "alpha", lambda: "new"), "new")

    def test_failed_refresh_retries_and_preserves_the_previous_group(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            index = RunIndex(root, runs.RUN)
            self.addCleanup(index.close)
            group = "web-mujoco-000000000001"
            index.invalidate(group)
            def snapshot(record):
                return index.snapshot(root, ({}, False, False), record, lambda root: set(), 300)
            row = {"id": group, "updated_at": 1, "state": "finished", "can_trash": True}
            first = snapshot(lambda *_: row)
            index.invalidate(group)
            def interrupted(*_):
                raise OSError("mount busy")
            with self.assertRaises(OSError):
                snapshot(interrupted)
            self.assertEqual(index.rows[group], row)
            self.assertIs(index.cards, first)
            self.assertEqual(snapshot(lambda *_: {**row, "updated_at": 2})[0]["updated_at"], 2)

    def test_decision_log_keeps_complete_records_across_corrupt_lines(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "turns.jsonl"
            path.write_bytes(b'{"event":"decision","data":{"name":"observe"}}\n'
                             b'bad\n\xff\nnull\n{"event": "decision"}\n'
                             b'{"event": "decision", "data": {"name": "wait"}}\n'
                             b'{"event":"decision","data":{"name":"partial"}}')
            self.assertEqual(runs.decision_summary(path), {"decisions": 2, "last_tool": "wait"})

    def test_unchanged_reads_change_events_scope_and_cursor(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            archive = root / "var/runs"
            logs = root / "logs"
            logs.mkdir()
            archive.mkdir(parents=True)
            size = int(os.environ.get("DOZO_ACCEPTANCE_ARCHIVE_SIZE", "100"))
            self.assertGreaterEqual(size, 4)
            keys = [f"web-mujoco-{n:012x}" for n in range(size)]
            for key in keys:
                (archive / key).mkdir()
                (archive / key / "result.json").write_text('{"status":"grasp_passed"}')
            a = SimpleNamespace(workspace="alpha", user="alice", editor=True, admin=False,
                                selection=lambda kind: (True, keys[:-1]))
            b = SimpleNamespace(workspace="beta", user="bob", editor=False, admin=False,
                                selection=lambda kind: (True, keys[-1:]))
            index = RunIndex(root, runs.RUN)
            self.addCleanup(index.close)
            def page(scope, query="?limit=3"):
                req = Request(root, scope, query)
                runs.serve_library(req, root)
                return req
            with patch("run_index.for_root", return_value=index), patch.object(runs, "record", wraps=runs.record) as read:
                first = page(a)
                self.assertEqual((first.status, len(first.data["records"]), first.data["total"]), (200, 3, size - 1))
                self.assertEqual(read.call_count, size)
                other = page(b)
                self.assertEqual([r["id"] for r in other.data["records"]], keys[-1:])
                self.assertNotEqual(other.tag, first.tag)
                from dozo.data import DatasetStore
                with patch.object(DatasetStore, "channel_for", wraps=DatasetStore.channel_for) as channel:
                    picker = page(a, "?view=selector&limit=2")
                    self.assertEqual((picker.status, picker.data["total"], len(picker.data["records"])), (200, size - 1, 2))
                    outside = next(key for key in keys[:-1] if key not in [r["id"] for r in picker.data["records"]])
                    pinned = page(a, "?view=selector&limit=2&selected=" + outside)
                    self.assertEqual([r["id"] for r in pinned.data["records"]], [r["id"] for r in picker.data["records"]] + [outside])
                    self.assertEqual(set(pinned.data["records"][0]), {"id", "name", "source", "preset", "simulator", "task", "method", "model"})
                    hidden_selection = page(b, "?view=selector&limit=1&selected=" + outside)
                    self.assertEqual([r["id"] for r in hidden_selection.data["records"]], keys[-1:])
                    self.assertEqual(hidden_selection.data["latest"], keys[-1])
                    self.assertEqual(page(a, "?view=selector&limit=0").status, 400)
                    self.assertEqual(page(a, "?view=selector&page=-1").status, 400)
                    self.assertEqual(channel.call_count, 0)
                    archived = page(a, "?view=history&location=runs&limit=3&page=1&q=mujoco")
                    self.assertEqual(archived.status, 200)
                    self.assertEqual(len(archived.data["records"]), 3)
                    self.assertEqual(archived.data["total"], size - 1)
                    self.assertEqual(archived.data["counts"], {"runs": size - 1, "trash": 0})
                    self.assertEqual(archived.data["page"], 1)
                    self.assertEqual(channel.call_count, 3)
                    hidden = page(b, "?view=history&limit=3&q=" + keys[0])
                    self.assertEqual((hidden.data["total"], hidden.data["counts"]["runs"]), (0, 1))
                    self.assertEqual(channel.call_count, 3)
                    beyond = page(a, "?view=history&limit=1&page=99&q=" + keys[0])
                    self.assertEqual(beyond.data["page"], 0)
                    self.assertEqual([r["id"] for r in beyond.data["records"]], keys[:1])
                    self.assertEqual(channel.call_count, 4)
                    self.assertEqual(page(a, "?view=history&limit=999").status, 400)
                cursor = first.data["next_cursor"]
                second = page(a, "?limit=3&cursor=" + cursor)
                self.assertTrue({r["id"] for r in second.data["records"]}.isdisjoint(r["id"] for r in first.data["records"]))
                self.assertEqual(page(b, "?limit=3&cursor=" + cursor).status, 409)
                def timed(_):
                    start = time.monotonic()
                    self.assertEqual(page(a).tag, first.tag)
                    return 1000 * (time.monotonic() - start)
                # Allow queued create notifications from watcher initialization to settle.
                time.sleep(0.1)
                page(a)
                before = read.call_count
                with ThreadPoolExecutor(max_workers=8) as pool:
                    durations = list(pool.map(timed, range(40)))
                self.assertEqual(read.call_count, before)
                result = archive / keys[0] / "result.json"
                result.write_text('{"status":"new_outcome"}')
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    updated = page(a, "?limit=1")
                    if updated.data["revision"] != first.data["revision"]:
                        break
                    time.sleep(0.03)
                self.assertEqual(updated.data["records"][0]["outcome"], "new_outcome")
                self.assertEqual(page(a, "?limit=3&cursor=" + cursor).status, 409)
                self.assertEqual(page(b).tag, other.tag)
                self.assertEqual({call.args[1] for call in read.call_args_list[before:]}, {keys[0]})
                print(json.dumps({"native_records": size, "clients": 8, "warm_requests": 40,
                                  "unchanged_record_reads": 0, "changed_ids_read": 1,
                                  "median_ms": round(statistics.median(durations), 3),
                                  "p95_ms": round(statistics.quantiles(durations, n=20)[18], 3)}))
