"""Resident maintenance runs without a browser and rechecks current resource grants at read time."""
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import patch

from dozo.model_arena import snapshot as arena_snapshot


class SnapshotTest(unittest.TestCase):
    def test_background_refresh_is_durable_and_reads_do_not_inspect_runs_or_sources(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            snap = arena_snapshot.ArenaSnapshot(root)
            local = dict(lab=[dict(run_id="r", checkpoint="p")], checkpoints=[dict(id="p")],
                         lab_attempts=[dict(run_id="x", checkpoint="p")], lab_suites=[])
            refreshed = threading.Event()
            with patch.object(arena_snapshot.lab, "overview", return_value=local), patch.object(
                    arena_snapshot.leaderboards, "start_pull", side_effect=lambda root, by: refreshed.set()):
                snap.start()
                self.assertTrue(refreshed.wait(5))
                snap.stop.set()
            restored = arena_snapshot.ArenaSnapshot(root)
            with patch.object(arena_snapshot.lab, "overview", side_effect=AssertionError), patch.object(
                    arena_snapshot.leaderboards, "start_pull", side_effect=AssertionError):
                self.assertEqual(restored.view(include={"r","p"}.__contains__)["lab"], local["lab"])
                hidden = restored.view(include={"r","x"}.__contains__)
                self.assertFalse(hidden["lab"] or hidden["checkpoints"] or hidden["lab_attempts"])
                self.assertTrue(hidden["lab_snapshot_ready"])
