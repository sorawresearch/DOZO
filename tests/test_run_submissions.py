"""An ambiguous POST can be retried without starting another computation."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import unittest

import test_study_runs as fixtures
from dozo.core.research_config import ConfigChanged
from dozo.core.records import write_json
from dozo.core.submissions import submit
from dozo.robot_learning.evaluation import study_runs


class RunSubmissionTest(unittest.TestCase):
    def test_concurrent_study_replays_and_explicit_repeat(self):
        fixture = fixtures.StudyRunTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        body = {"request_id": "a" * 32, "study_id": "coin-flip", "phase": "pilot", "params": {"seed": 11}}
        def launch(_):
            return study_runs.launch(fixture.root, "alpha", "alice", body)
        with ThreadPoolExecutor(max_workers=8) as pool:
            ids = {r["id"] for r in pool.map(launch, range(20))}
        self.assertEqual(len(ids), 1)
        job = fixture.wait({"id": ids.pop()})
        self.assertEqual(job["state"], "completed")
        self.assertEqual(launch(None)["id"], job["id"])
        with self.assertRaises(ConfigChanged):
            study_runs.launch(fixture.root, "alpha", "alice", {**body, "params": {"seed": 12}})
        fresh = study_runs.launch(fixture.root, "alpha", "alice", {**body, "request_id": "b" * 32})
        self.assertNotEqual(fixture.wait(fresh)["id"], job["id"])

    def test_storage_boundary_preserves_reserved_id(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            starts = []
            def create(identity):
                starts.append(identity)
                folder = root / identity
                folder.mkdir()
                record = {"id": identity}
                write_json(folder / "job.json", record)
                raise OSError("response lost")
            import json
            def call(actor):
                return submit(root, "test-", "alpha", actor, "r" * 24, {"seed": 1},
                              lambda i: root / i, lambda f: json.loads((f / "job.json").read_bytes()), create)
            with self.assertRaises(OSError):
                call("alice")
            self.assertEqual(call("alice")["id"], starts[0])
            self.assertEqual(len(starts), 1)
            with self.assertRaises(OSError):
                call("bob")
            self.assertNotEqual(*starts)
