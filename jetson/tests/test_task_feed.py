import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from task_feed import event, hardware, runs  # noqa: E402


class TaskFeedTests(unittest.TestCase):
    def test_independent_runs_failure_and_stale_stage(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            a, b = "a" * 32, "b" * 32
            event(a, "preview", "capture", {}, path)
            event(b, "observe", "capture", {}, path)
            event(a, "preview", "model", {}, path)
            event(a, "preview", "failed", {}, path)
            rows = {r["id"]: r for r in runs(path, time.time() + 241)}
            self.assertEqual(rows[a]["stage"], "model")
            self.assertEqual(rows[a]["state"], "failed")
            self.assertFalse(rows[b]["fresh"])
            with self.assertRaises(ValueError):
                event(a, "preview", "complete", {}, path)

    def test_custom_method_and_stages_preserve_provenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            key = "c" * 32
            event(
                key,
                "experiment",
                "estimate_pose",
                {"frames": 2},
                path,
                name="Block tracking",
                method="Color baseline",
                domain="Camera",
            )
            event(key, "experiment", "complete", {"targets": 1}, path)
            row = runs(path, time.time())[0]
            self.assertEqual(row["method"], "Color baseline")
            self.assertEqual(row["result"], {"frames": 2, "targets": 1})
            self.assertEqual(row["stage"], "estimate_pose")

    def test_recent_comparison_survives_newer_unpaired_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pair = "a" * 32
            event(pair, "matched", "capture", {}, root, name="Locate", method="Test", domain="Sim / real")
            event(pair, "matched", "complete", {}, root)
            for domain in ("sim", "real"):
                folder = root / pair / domain
                folder.mkdir(parents=True)
                (folder / "cloud-rgb.jpg").touch()
            os.utime(root / (pair + ".json"), (1, 1))
            for i in range(5):
                key = f"{i:032x}"
                event(key, "preview", "capture", {}, root)
                event(key, "preview", "complete", {}, root)
            rows = runs(root, time.time())
            self.assertEqual([r["id"] for r in rows if r["paired_images"]], [pair])
            self.assertEqual(len(rows), 5)

    def test_historical_index_incremental_events_late_images_and_rebuild(self):
        from concurrent.futures import ProcessPoolExecutor
        import multiprocessing
        from unittest.mock import patch
        import task_feed
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            now = time.time()
            keys = [f"{i:032x}" for i in range(40)]
            for i, key in enumerate(keys):
                path = root / (key + ".json")
                state = "capture" if i == 1 else "complete"
                row = dict(id=key, mode="matched" if i == 0 else "observe", state=state,
                           started=now-20, updated=now-1, history=[{"state": state, "at": now-1}])
                path.write_text(json.dumps(row))
                os.utime(path, (now+i, now+i))
            expected = task_feed._catalogless_runs(root, now)
            self.assertEqual(runs(root, now), expected)
            import sqlite3
            from contextlib import closing
            with closing(sqlite3.connect(root / ".feed-index/tasks.sqlite")) as db:
                columns = db.execute("SELECT sql FROM sqlite_master WHERE name='task_active'").fetchone()
                self.assertIn("WHERE terminal=0", columns[0])
            with patch.object(task_feed, "read", wraps=task_feed.read) as decoded:
                self.assertEqual(runs(root, now), expected)
                self.assertEqual(decoded.call_count, len(expected))
            # Both image folders already exist when the second file arrives without an event.
            for domain in ("sim", "real"):
                (root / keys[0] / domain).mkdir(parents=True)
            def pair():
                return [row["id"] for row in runs(root, now) if row["paired_images"]]
            self.assertEqual(pair(), [])
            (root / keys[0] / "sim/cloud-rgb.jpg").touch()
            self.assertEqual(pair(), [])
            late = root / keys[0] / "real/cloud-rgb.jpg"
            late.touch()
            self.assertEqual(pair(), [keys[0]])
            late.unlink()
            self.assertEqual(pair(), [])
            # The writer is an independent SSH process. It must update a warm reader's catalog.
            with ProcessPoolExecutor(1, mp_context=multiprocessing.get_context("spawn")) as worker:
                worker.submit(event, keys[1], "observe", "complete", {"model": "offline"}, root).result()
            self.assertEqual(runs(root, now+2), task_feed._catalogless_runs(root, now+2))
            self.assertEqual(runs(root, now+241), task_feed._catalogless_runs(root, now+241))
            # Simulate a corrupt local index and an old writer publishing with atomic rename.
            (root / ".feed-index/tasks.sqlite").write_bytes(b"damaged catalog")
            self.assertEqual(runs(root, now), task_feed._catalogless_runs(root, now))
            changed = root / (keys[2] + ".json")
            row = json.loads(changed.read_bytes())
            row.update(state="capture", updated=now)
            staging = root / ".legacy-event"
            staging.write_text(json.dumps(row))
            staging.replace(changed)
            self.assertEqual(runs(root, now), task_feed._catalogless_runs(root, now))
            # Read-only archives still serve native rows even when no index can be written.
            with patch.object(Path, "mkdir", side_effect=PermissionError):
                self.assertEqual(runs(root, now), task_feed._catalogless_runs(root, now))

    def test_stale_hardware_does_not_show_live(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "captures/monitor"
            folder.mkdir(parents=True)
            data = {
                "updated_unix_s": 100,
                "scene": {"registered_arms": ["arm_A"]},
                "arms": {"arm_A": {"received_at": 99.9, "online": True}},
            }
            (folder / "monitor-status.json").write_text(json.dumps(data))
            self.assertTrue(hardware(root, 100)["arms"]["arm_A"]["live"])
            self.assertFalse(hardware(root, 110)["arms"]["arm_A"]["live"])
            self.assertIsNone(hardware(root, 110)["registered"])
