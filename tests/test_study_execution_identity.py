import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from dozo.robot_learning.evaluation import study_runs
import test_study_runs as fixtures


class StudyIdentityTest(unittest.TestCase):
    def test_installed_identity_changes_with_backend_and_retains_release_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            package = root / "runtime"
            source = package / "dozo/recipe.py"
            source.parent.mkdir(parents=True)
            receipt = root / "var/dozo/releases/simulation.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            with patch.object(study_runs, "PACKAGE_ROOT", package):
                source.write_text("x=1")
                before = study_runs.code_revision()
                self.assertEqual(before, study_runs.code_revision())
                source.write_text("x=2")
                after = study_runs.code_revision()
                self.assertNotEqual(before["revision"], after["revision"])
                self.assertEqual(before["release_receipt_sha256"], after["release_receipt_sha256"])

    def test_guard_loss_cleans_its_actual_recipe_before_reporting_terminal(self):
        fixture = fixtures.StudyRunTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        job = fixture.launch(behavior="slow")
        folder = study_runs.run_folder(fixture.root, job["id"])
        for _ in range(160):
            if (folder / "progress.json").is_file():
                break
            time.sleep(.05)
        self.assertTrue((folder / "progress.json").is_file())
        supervisor = study_runs.status(folder)["supervisor_pid"]
        def processes():
            lines = subprocess.check_output(["ps", "-A", "-o", "pid=,ppid=,stat="], text=True).splitlines()
            return {int(pid): (int(parent), state) for pid, parent, state in (r.split() for r in lines)}
        table = processes()
        guard, = [p for p, (parent, _) in table.items() if parent == supervisor]
        recipe, = [p for p, (parent, _) in table.items() if parent == guard]
        os.kill(guard, signal.SIGKILL)
        self.assertEqual(fixture.wait(job)["state"], "failed")
        for _ in range(120):
            row = processes().get(recipe)
            if not row or row[1].startswith("Z"):
                break
            time.sleep(.02)
        else:
            self.fail("Recipe outlived a failed guard")

    def test_dispatch_rejects_sources_that_changed_while_waiting(self):
        fixture = fixtures.StudyRunTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        with patch.object(study_runs, "_standalone_active", return_value=[{}]):
            job = study_runs.launch(fixture.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot", "queue": True})
        self.assertEqual(job["state"], "waiting")
        with patch.object(study_runs, "code_revision", return_value={"source": "checkout-runtime", "revision": "changed"}):
            self.assertEqual(study_runs.dispatch(fixture.root), [])
        self.assertEqual(fixture.wait(job)["reason"], "code_changed")
        self.assertFalse((study_runs.run_folder(fixture.root, job["id"]) / "flips.json").exists())

    def test_guard_releases_lock_after_supervisor_dies(self):
        fixture = fixtures.StudyRunTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        job = fixture.launch(behavior="slow")
        folder = study_runs.run_folder(fixture.root, job["id"])
        for _ in range(100):
            if (folder / "progress.json").is_file():
                break
            time.sleep(.05)
        self.assertTrue((folder / "progress.json").is_file())
        running = study_runs.status(folder)
        self.assertEqual(running["state"], "running")
        self.assertGreater(running["supervisor_pid"], 1)
        os.kill(running["supervisor_pid"], signal.SIGKILL)
        self.assertEqual(fixture.wait(job)["reason"], "supervisor_lost")
        self.assertFalse((folder / "report.json").exists())
