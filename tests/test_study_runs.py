"""Run the fixture study through admission, supervision, cancellation and parent verification."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
import fixture_study_coin_flip as coin
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_registry, study_runs


class StudyRunTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root / "studies.json"
        self.register()
        for started in (
            patch.object(study_registry, "SOURCE", self.source),
            patch.dict(os.environ, {"PYTHONPATH": str(TESTS), study_runs.INTERPRETER_ENV: sys.executable}),
        ):
            started.start()
            self.addCleanup(started.stop)

    def register(self, limits=None, **changes):
        document = coin.registry(limits)
        document["studies"][0].update(changes)
        self.source.write_text(json.dumps(document))

    def launch(self, phase="pilot", workspace="alpha", parents=None, **params):
        body = {"study_id": "coin-flip", "phase": phase, "params": params}
        if parents is not None:
            body["parents"] = parents
        return study_runs.launch(self.root, workspace, "alice", body)

    def wait(self, job, workspace="alpha", states=("completed", "failed", "cancelled")):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            _, current = study_runs.get(self.root, workspace, job["id"])
            if current["state"] in states:
                return current
            time.sleep(0.05)
        self.fail("The study run did not reach " + "/".join(states))

    def test_dispatch_reads_history_once_and_reserves_each_workspace_slot_in_fifo_order(self):
        rows = []
        for i, (workspace, state) in enumerate((("alpha", "waiting"), ("alpha", "waiting"),
                                               ("beta", "waiting"), ("history", "completed"))):
            identity = "study-run-" + format(i, "032x")
            folder = study_runs.run_folder(self.root, identity)
            folder.mkdir(parents=True)
            row = dict(id=identity, workspace=workspace, study_id="coin-flip", state=state, created_at=i)
            write_json(folder / "job.json", row)
            rows.append(row)
        def started(root, folder, job, place):
            return {**job, "state": "queued"}
        with (patch.object(study_runs, "_read", wraps=study_runs._read) as read,
              patch.object(study_runs, "read_notes", side_effect=AssertionError("dispatch fetched display tags")),
              patch.object(study_runs, "_start", side_effect=started)):
            self.assertEqual(study_runs.dispatch(self.root), [rows[0]["id"], rows[2]["id"]])
            self.assertEqual(read.call_count, len(rows))

    def test_sweep_limit_is_checked_before_expanding_parameter_combinations(self):
        class SinglePass(list):
            visits = 0

            def __iter__(self):
                self.visits += 1
                if self.visits > 1:
                    raise AssertionError("oversized sweep expanded after validating its input values")
                return super().__iter__()

        vary = {name: SinglePass(range(256)) for name in ("flips", "seed", "bias")}
        with self.assertRaisesRegex(ValueError, "would start 16777216"):
            study_runs.create_sweep(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot", "vary": vary})
        self.assertFalse(study_runs.directory(self.root).exists())

    def test_sweep_index_recovers_old_paused_sweep_and_drops_stale_or_unpublished_candidates(self):
        sweeps = study_runs.sweep_directory(self.root)
        sweeps.mkdir(parents=True)
        ended = "study-sweep-" + "0" * 32
        paused = "study-sweep-" + "1" * 32
        missing = "study-sweep-" + "2" * 32
        run = "study-run-" + "7" * 32
        path = study_runs.run_folder(self.root, run)
        path.mkdir(parents=True)
        write_json(path / "job.json", dict(id=run, sweep=paused, state="waiting", created_at=1))
        write_json(sweeps / (ended + ".json"), {"state": "completed"})
        write_json(sweeps / (paused + ".json"), {"id": paused, "state": "paused", "runs": [run], "stop_after_failures": 0})
        self.assertEqual(study_runs.dispatch(self.root), [])
        index = sweeps.parent / "live-sweeps-v1"
        self.assertEqual({p.name for p in index.iterdir()}, {"initialized", paused})
        with patch.object(study_runs, "_read_sweep", wraps=study_runs._read_sweep) as read:
            self.assertEqual(study_runs.dispatch(self.root), [])
            self.assertEqual([args.args[1] for args in read.call_args_list], [paused])
        (index / paused).unlink()
        self.assertEqual(study_runs.dispatch(self.root, reconcile=True), [])
        self.assertTrue((index / paused).is_file())
        write_json(index / ended, {})  # Restore interrupted after terminal publication.
        write_json(index / missing, {})  # Candidate written, sweep publication interrupted.
        self.assertEqual(study_runs.dispatch(self.root), [])
        self.assertEqual({p.name for p in index.iterdir()}, {"initialized", paused})

    def test_two_dispatchers_share_one_claim_and_recover_a_missing_live_marker(self):
        opts = {"study_id": "coin-flip", "phase": "pilot", "queue": True}
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            first = study_runs.launch(self.root, "alpha", "alice", opts)
            second = study_runs.launch(self.root, "alpha", "alice", opts)
        self.assertEqual(first["state"], "waiting")
        study_runs.cancel(self.root, "alpha", second["id"])
        live = study_runs.directory(self.root).parent / "live-runs-v1" / first["id"]
        live.unlink()  # Operator restored native files without the index entry.
        self.assertEqual(study_runs.dispatch(self.root), [])
        with ThreadPoolExecutor(2) as callers:
            decisions = list(callers.map(lambda _: study_runs.dispatch(self.root, reconcile=True), (0, 1)))
        self.assertEqual([identity for batch in decisions for identity in batch], [first["id"]])
        self.assertEqual(self.wait(first)["state"], "completed")
        self.assertFalse(live.exists())
        self.assertEqual(self.wait(second)["state"], "cancelled")

    def test_pilot_then_confirm_pins_artifacts_and_parent(self):
        queued = self.launch(seed=11, flips=20)
        self.assertEqual(queued["state"], "queued")
        self.assertEqual(queued["params"]["bias"], 0.7)
        pilot = self.wait(queued)
        self.assertEqual((pilot["state"], pilot["reason"], pilot["exit_code"]), ("completed", "completed", 0))
        self.assertEqual(set(pilot["artifact_sha256"]), {"request.json", "progress.json", "report.json", "flips.json"})
        self.assertLessEqual(pilot["created_at"], pilot["started_at"])
        self.assertLessEqual(pilot["started_at"], pilot["finished_at"])
        self.assertEqual(pilot["registry_revision"], study_registry.registry()[2])
        view = study_runs.detail(self.root, "alpha", pilot["id"])
        self.assertEqual(view["progress"], {"stage": "Flipping", "done": 20, "total": 20})
        self.assertEqual(view["report"]["pins"]["seed"], 11)
        self.assertIsNone(view["report_error"])
        self.assertIn("cuda ''", view["log_tail"])
        self.assertEqual({row["name"] for row in view["files"]}, set(pilot["artifact_sha256"]))
        with self.assertRaisesRegex(ValueError, "required phase"):
            self.launch("confirm")
        confirm = self.wait(self.launch("confirm", parents={"pilot": pilot["id"]}, seed=11))
        self.assertEqual(confirm["state"], "completed", confirm)
        self.assertEqual(confirm["parents"], {"pilot": {"run_id": pilot["id"], "artifact_sha256": pilot["artifact_sha256"]}})
        folder = study_runs.run_folder(self.root, confirm["id"])
        request = json.loads((folder / "request.json").read_text())
        self.assertEqual(request["parents"], {"pilot": str(study_runs.run_folder(self.root, pilot["id"]))})
        self.assertEqual(set(request), {"study_id", "phase", "params", "parents", "seed_note"})
        # The same seed and phase reproduce the same flips.
        again = self.wait(self.launch(seed=11, flips=20))
        self.assertEqual(again["artifact_sha256"]["flips.json"], pilot["artifact_sha256"]["flips.json"])
        self.assertEqual([row["id"] for row in study_runs.runs(self.root, "alpha")], [again["id"], confirm["id"], pilot["id"]])
        self.assertEqual(study_runs.runs(self.root, "beta"), [])

    def test_parent_must_be_a_completed_unchanged_run_of_this_workspace(self):
        pilot = self.wait(self.launch(flips=5))
        failed = self.wait(self.launch(behavior="exit_nonzero"))
        self.assertEqual((failed["state"], failed["reason"], failed["exit_code"]), ("failed", "exit_code", 3))
        self.assertIsNone(failed["artifact_sha256"])
        self.assertIn("failed on purpose", study_runs.detail(self.root, "alpha", failed["id"])["log_tail"])
        for parents, workspace in (({"pilot": failed["id"]}, "alpha"), ({"pilot": pilot["id"]}, "beta"),
                                   ({"pilot": "study-run-" + "0" * 32}, "alpha"), ({"confirm": pilot["id"]}, "alpha"),
                                   ({"pilot": "../" + pilot["id"]}, "alpha")):
            with self.assertRaises(ValueError, msg=parents):
                self.launch("confirm", workspace, parents=parents)
        confirm = self.wait(self.launch("confirm", parents={"pilot": pilot["id"]}))
        with self.assertRaisesRegex(ValueError, "not a pilot run"):
            self.launch("confirm", parents={"pilot": confirm["id"]})
        (study_runs.run_folder(self.root, pilot["id"]) / "flips.json").write_text("{}")
        with self.assertRaisesRegex(IntegrityError, "changed after completion"):
            self.launch("confirm", parents={"pilot": pilot["id"]})
        # The rejected admissions created no run, and the earlier results are still readable.
        self.assertEqual(len(study_runs.runs(self.root, "alpha")), 3)
        self.assertEqual(study_runs.detail(self.root, "alpha", confirm["id"])["report"]["phase"], "confirm")

    def test_malformed_report_fails_the_run_and_keeps_its_files(self):
        job = self.wait(self.launch(behavior="malformed_report"))
        self.assertEqual((job["state"], job["reason"], job["exit_code"]), ("failed", "invalid_report", 0))
        view = study_runs.detail(self.root, "alpha", job["id"])
        self.assertIsNone(view["report"])
        self.assertIn("missing or unknown fields", view["report_error"])
        self.assertTrue((study_runs.run_folder(self.root, job["id"]) / "flips.json").is_file())

    def test_cancel_duplicate_submit_and_retry_preserve_completed_runs(self):
        good = self.wait(self.launch(flips=4))
        results = []

        def submit():
            try:
                results.append(self.launch(behavior="slow"))
            except ConfigChanged as exc:
                results.append(exc)

        threads = [threading.Thread(target=submit) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        admitted = [row for row in results if isinstance(row, dict)]
        self.assertEqual(len(admitted), 1, results)
        self.assertEqual(sum(isinstance(row, ConfigChanged) for row in results), 3)
        slow = admitted[0]
        # Another workspace has its own allowance for the same study.
        self.assertEqual(self.wait(self.launch(workspace="beta", flips=2), "beta")["state"], "completed")
        self.wait(slow, states=("running",))
        with self.assertRaises(KeyError):
            study_runs.cancel(self.root, "beta", slow["id"])
        study_runs.cancel(self.root, "alpha", slow["id"])
        cancelled = self.wait(slow)
        self.assertEqual((cancelled["state"], cancelled["reason"]), ("cancelled", "cancelled"))
        self.assertIsNone(cancelled["artifact_sha256"])
        self.assertEqual(study_runs.cancel(self.root, "alpha", slow["id"])["state"], "cancelled")
        retried = self.wait(self.launch(flips=4))
        self.assertEqual(retried["state"], "completed")
        folder, current = study_runs.get(self.root, "alpha", good["id"])
        self.assertEqual(current, good)
        self.assertEqual(study_runs.verify(folder, current), good["artifact_sha256"])

    def test_dead_supervisor_and_wall_time_limit_are_reported(self):
        identity = "study-run-" + "a" * 32
        folder = study_runs.directory(self.root) / identity
        folder.mkdir(parents=True)
        (folder / "worker.lock").touch()
        (folder / "partial.json").write_text("{}")
        write_json(folder / "job.json", {"id": identity, "study_id": "coin-flip", "phase": "pilot", "workspace": "alpha",
                                         "state": "running", "created_at": 1.0, "reason": None})
        with (folder / "worker.lock").open("a") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.assertEqual(study_runs.status(folder)["state"], "running")
        lost = study_runs.status(folder)
        self.assertEqual((lost["state"], lost["reason"]), ("failed", "supervisor_lost"))
        self.assertTrue((folder / "partial.json").is_file())
        self.register({"run_timeout_s": 1})
        expired = self.wait(self.launch(behavior="slow"))
        self.assertEqual((expired["state"], expired["reason"]), ("failed", "timeout"))

    def test_gpu_study_needs_the_simulation_lease_and_unknown_inputs_are_rejected(self):
        with self.assertRaises(KeyError):
            study_runs.launch(self.root, "alpha", "alice", {"study_id": "missing", "phase": "pilot"})
        with self.assertRaises(ValueError):
            study_runs.launch(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot", "extra": 1})
        with patch.dict(os.environ, {study_runs.INTERPRETER_ENV: str(self.root / "missing-python")}):
            with self.assertRaisesRegex(ValueError, "interpreter"):
                self.launch()
        self.register(needs_gpu=True)
        (self.root / "logs").mkdir()
        with (self.root / "logs/simulation-gpu.lock").open("a") as lease:
            fcntl.flock(lease, fcntl.LOCK_EX)
            with self.assertRaisesRegex(ConfigChanged, "GPU is reserved"):
                self.launch()
        self.assertEqual(study_runs.runs(self.root, "alpha"), [])


if __name__ == "__main__":
    unittest.main()
