import concurrent.futures
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from telemetry_archive import TelemetryArchive


class TelemetryArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cfg = dict(retention_s=30, interval_s=1, chart_window_s=20, page_size=3)
        self.store = TelemetryArchive(self.root, "research", self.cfg)

    def record(self, t, state="online", seen=None):
        self.store.record({"time":t, "gpu_percent":None}, {"arm_B":(state, seen)})

    def test_role_label_follows_site_without_rewriting_saved_measurements(self):
        labels = {"research": "Training server", "workcell": "Bench 3"}
        for role, label in labels.items():
            with self.subTest(role=role):
                store = TelemetryArchive(self.root / role, role, self.cfg)
                sample = {"time": 100, "gpu_percent": 0}
                store.record(sample, {role: ("online", 100)})
                with patch("telemetry_archive.site", return_value={"labels": labels}):
                    self.assertEqual(store.snapshot("status_only=1", now=100)["host"], label)
                    result = store.snapshot(now=100)
                self.assertEqual(result["host"], label)
                self.assertEqual(result["samples"], [sample])
                self.assertEqual(set(result["devices"]), {role})

    def test_restart_nulls_ordered_pages_retention_and_timing(self):
        self.record(100, seen=99.8)
        self.record(101, seen=100.8)
        self.record(102, "offline")
        self.record(103, "offline")
        reopened = TelemetryArchive(self.root, "research", self.cfg)
        result = reopened.snapshot(now=103)
        self.assertEqual(result["devices"]["arm_B"], dict(state="offline",state_since=102,last_seen=100.8,observed_at=103))
        self.assertTrue(result["has_more"])
        self.assertEqual([r["time"] for r in result["samples"]], [100,101,102])
        self.assertEqual(reopened.snapshot("after=102", now=103)["samples"], [{"time":103,"gpu_percent":None}])
        self.record(101.5, seen=101)
        self.assertEqual(reopened.snapshot(now=103)["devices"], result["devices"])
        stale = reopened.snapshot(now=139)["devices"]["arm_B"]
        self.assertEqual((stale["state"],stale["state_since"],stale["last_observed_state_since"]), ("stale",None,102))
        self.record(140, "offline")
        self.assertEqual([r["time"] for r in reopened.snapshot("seconds=30", now=140)["samples"]], [140])
        self.assertEqual(reopened.snapshot("status_only=1", now=140)["devices"]["arm_B"],
                         dict(state="offline", state_since=140, last_seen=100.8, observed_at=140))
        self.assertEqual(reopened.snapshot("status_only=1", now=140)["samples"], [])
        with sqlite3.connect(reopened.path) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM samples").fetchone()[0],1)

    def test_journal_changes_resumed_collection_keyset_pages_and_expiration(self):
        store = TelemetryArchive(self.root, "workcell", self.cfg)
        def record(t, state):
            store.record({"time":t},{"arm_B":(state,t if state == "online" else None)})
        record(100,"online");record(101,"online");record(102,"offline");record(103,"online");record(119,"online")
        page=store.snapshot("device=arm_B&limit=2", now=120)
        self.assertTrue(page["has_more"])
        self.assertEqual([(r["at"],r["reason"]) for r in page["transitions"]],[(119,"resumed"),(103,"changed")])
        self.assertEqual(page["transitions"][0]["previous_observed_at"],103)
        next_page=store.snapshot("device=arm_B&before=103&limit=2",now=120)
        self.assertFalse(next_page["has_more"])
        self.assertEqual([(r["at"],r["state"]) for r in next_page["transitions"]],[(102,"offline"),(100,"online")])
        record(146,"offline")
        again=TelemetryArchive(self.root,"workcell",self.cfg)
        self.assertEqual([e["at"] for e in again.snapshot("device=arm_B",now=146)["transitions"]],[146,119])
        self.assertEqual(again.snapshot("device=camera", now=146)["transitions"],[])
        with self.assertRaises(ValueError):
            again.snapshot("device=bob",now=146)

    def test_one_atomic_write_and_concurrent_readers(self):
        self.record(100,"offline")
        with self.assertRaises(ValueError):
            self.record(101,"broken",101)
        def read(_):
            for _ in range(8):
                r = self.store.snapshot("seconds=30", now=101)
                self.assertEqual(r["devices"]["arm_B"]["observed_at"],r["samples"][-1]["time"])
        with concurrent.futures.ThreadPoolExecutor(max_workers=7) as pool:
            reads = [pool.submit(read, i) for i in range(6)]
            self.record(101,seen=100.8)
            for future in reads:future.result()
        for q in ("after=nan", "before=-1", "seconds=999", "seconds=1&seconds=2","status_only=false"):
            with self.subTest(q=q), self.assertRaises(ValueError):
                self.store.snapshot(q, now=101)

    def test_recorder_runs_without_requests(self):
        recorded = threading.Event()
        def sample():
            recorded.set()
            return {"time":100,"gpu_percent":0}, {"research":("online",100)}
        stop = self.store.start(sample)
        try:
            self.assertTrue(recorded.wait(2))
        finally:
            stop.set()
        import time
        for i in range(100):
            if self.store.snapshot(now=100)["samples"]: break
            time.sleep(.01)
        self.assertEqual(self.store.snapshot(now=100)["samples"], [{"time":100, "gpu_percent":0}])
