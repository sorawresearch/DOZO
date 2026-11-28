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
