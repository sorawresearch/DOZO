"""Run the fixture study through admission, supervision, cancellation and parent verification."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import uuid

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS))
import fixture_study_coin_flip as coin
from dozo.core import research_components
from dozo.core.records import write_json
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.robot_learning.evaluation import study_registry, study_runs
from dozo.robot_learning.rsi import store as rsi_store

OWNER = {"kind": "rsi", "line": "rsi-line-" + "1" * 32, "cap": 1}
RELEASE = TESTS.parent / "configs/robot_learning/studies.json"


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

    def enable(self, on=True):
        """Install or remove the rsi research component in the temporary root."""
        receipt = self.root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True, exist_ok=True)
        write_json(receipt, {"schema_version": 1, "enabled": ["rsi"] if on else []})

    def manage(self):
        """Register coin-flip as a study RSI starts, with the component installed."""
        self.register(managed_by="rsi")
        self.enable()

    def owned(self, workspace="alpha", files=None, cap=1, **params):
        body = {"study_id": "coin-flip", "phase": "pilot", "params": params, "request_id": "owned-" + uuid.uuid4().hex}
        return study_runs.launch_managed(self.root, workspace, "rsi-driver", body, {**OWNER, "cap": cap}, files or {})

    def wait(self, job, workspace="alpha", states=("completed", "failed", "cancelled")):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            folder, current = study_runs.get(self.root, workspace, job["id"])
            if current["state"] in states:
                # The supervisor publishes the final status before it finishes the notification.
                lock = folder / "worker.lock"
                if current["state"] in study_runs.ENDED and lock.is_file():
                    with lock.open("rb") as held:
                        fcntl.flock(held, fcntl.LOCK_SH)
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

    def test_public_admission_checks_the_resolved_catalog_and_dispatches_only_its_workspace(self):
        body = {"study_id": "coin-flip", "phase": "pilot"}
        sweep = {**body, "vary": {"seed": [1, 2]}}
        revision = study_registry.catalog(self.root, "alpha")[2]
        self.register(description="Updated during upload")
        for admit, payload in ((study_runs.launch, body), (study_runs.create_sweep, sweep)):
            with self.assertRaisesRegex(ConfigChanged, "catalog"):
                admit(self.root, "alpha", "alice", payload, request_revision=revision)
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")) as start:
            study_runs.launch(self.root, "beta", "bob", {**body, "queue": True})
            start.reset_mock()
            study_runs.create_sweep(self.root, "alpha", "alice", sweep)
            self.assertEqual([call.args[2]["workspace"] for call in start.call_args_list], ["alpha", "alpha"])

    def test_registry_lock_covers_first_publication_and_retries_keep_the_admitted_revision(self):
        study = dict(coin.STUDY, id="lab-study")
        study_registry.save_study(self.root, "alpha", "alice", study, None)
        revision = study_registry.catalog(self.root, "alpha")[2]
        lock = study_registry._store(self.root, "alpha").with_suffix(".lock")
        create, save_sweep = study_runs._create, study_runs._save_sweep

        def locked():
            with lock.open("a") as probe:
                try:
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return True
                return False

        def publish_run(*args, **kwargs):
            self.assertEqual(locked(), not kwargs.get("sweep"))
            return create(*args, **kwargs)

        def publish_sweep(root, path, sweep):
            self.assertEqual(locked(), sweep["state"] == "preparing")
            return save_sweep(root, path, sweep)

        def hold_slot(*args):
            self.assertFalse(locked())
            raise ConfigChanged("Slot occupied")

        body = {"study_id": study["id"], "phase": "pilot", "queue": True, "request_id": "study-retry-0001"}
        sweep = {**body, "vary": {"seed": [1, 2]}}
        requests = [(study_runs.launch, body), (study_runs.create_sweep, sweep)]
        with (patch.object(study_runs, "_create", side_effect=publish_run),
              patch.object(study_runs, "_save_sweep", side_effect=publish_sweep),
              patch.object(study_runs, "_start", side_effect=hold_slot)):
            ids = [admit(self.root, "alpha", "alice", payload, request_revision=revision)["id"] for admit, payload in requests]
        study_registry.archive_study(self.root, "alpha", study["id"], True, 1)
        for (admit, payload), identity in zip(requests, ids):
            replay = admit(self.root, "alpha", "alice", payload, request_revision=revision)
            self.assertEqual(replay["id"], identity)
        rows = study_runs.runs(self.root, "alpha")
        self.assertEqual([r["registry_revision"] for r in rows], [revision] * 3)

    def test_sweep_checks_failures_when_a_slot_opens_and_after_a_failed_start(self):
        body = {"study_id": "coin-flip", "phase": "pilot", "vary": {"seed": [1, 2, 3]},
                "max_parallel": 1, "stop_after_failures": 1}
        for during_scan in (True, False):
            with patch.object(study_runs, "dispatch"):
                sweep = study_runs.create_sweep(self.root, "alpha", "alice", body)
            folder = study_runs.run_folder(self.root, sweep["runs"][0])
            original = study_runs._live_records

            def fail_first():
                job = {**study_runs._read(folder), "state": "failed", "reason": "code_changed"}
                study_runs._save(folder, job)
                return job

            def live(*args, **kwargs):
                if during_scan:
                    fail_first()
                yield from original(*args, **kwargs)

            with patch.object(study_runs, "_live_records", live), \
                    patch.object(study_runs, "_start", side_effect=lambda *args: fail_first()) as start:
                self.assertEqual(study_runs.dispatch(self.root), [])
            self.assertEqual(start.call_count, 0 if during_scan else 1)
            detail = study_runs.sweep_detail(self.root, "alpha", sweep["id"])
            self.assertEqual((detail["state"], detail["counts"]), ("stopped", {"failed": 1, "cancelled": 2}))

    def test_interrupted_sweep_cannot_start_a_partial_batch(self):
        body = {"study_id": "coin-flip", "phase": "pilot", "vary": {"seed": [1, 2, 3]}, "request_id": "a" * 32}
        create = study_runs._create

        def interrupt(*args, **kwargs):
            if kwargs["position"] == 2:
                raise OSError("interrupted")
            return create(*args, **kwargs)

        with patch.object(study_runs, "_create", side_effect=interrupt), self.assertRaises(OSError):
            study_runs.create_sweep(self.root, "alpha", "alice", body)
        sweep, = study_runs.sweeps(self.root, "alpha")
        with self.assertRaisesRegex(ConfigChanged, "interrupted"):
            study_runs.create_sweep(self.root, "alpha", "alice", body)
        with self.assertRaises(ConfigChanged):
            study_runs.control_sweep(self.root, "alpha", sweep["id"], "resume")
        self.assertEqual(study_runs.dispatch(self.root), [])
        with self.assertRaisesRegex(ConfigChanged, "interrupted"):
            study_runs.create_sweep(self.root, "alpha", "alice", body)
        self.assertEqual(study_runs.sweep_detail(self.root, "alpha", sweep["id"])["counts"], {"cancelled": 1})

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

    def test_gpu_study_runs_on_the_card_the_operator_assigned_to_simulation(self):
        from dozo.training import gpu_devices
        self.register(needs_gpu=True)
        cards = [{"index": 0, "uuid": "GPU-busy-other-work", "name": "RTX", "memory_mib": 24564, "ready": False},
                 {"index": 1, "uuid": "GPU-free-for-simulation", "name": "RTX", "memory_mib": 24564, "ready": True}]
        with patch.object(gpu_devices, "inventory", return_value=cards):
            with patch.object(gpu_devices, "simulation_index", return_value=0):
                with self.assertRaisesRegex(ConfigChanged, "in use"):
                    self.launch()
            with patch.object(gpu_devices, "simulation_index", return_value=1):
                done = self.wait(self.launch())
        self.assertEqual(done["state"], "completed")
        self.assertIn("cuda 'GPU-free-for-simulation'", study_runs.detail(self.root, "alpha", done["id"])["log_tail"])


    # Runs a research component owns --------------------------------------------------------------------

    def test_owned_and_standalone_runs_of_one_study_do_not_count_toward_each_others_limit(self):
        self.manage()
        held = self.owned(behavior="slow", cap=2)
        self.assertEqual((held["state"], held["owner"]), ("queued", {**OWNER, "cap": 2}))
        self.register()  # The same study without managed_by: an operator may start it again.
        standalone = self.launch(flips=3)  # The owned run does not count toward max_active_runs_per_study.
        self.assertEqual(self.wait(standalone)["state"], "completed")
        self.assertNotIn("owner", standalone)
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            waiting = study_runs.launch(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot",
                                                                      "params": {"behavior": "slow"}, "queue": True})
        self.assertEqual(study_runs.dispatch(self.root), [waiting["id"]])  # Nor does the dispatcher count it.
        self.manage()
        # Two runs of this study are active, but only one is owned: a second owned run fits under cap 2.
        second = self.owned(flips=3, cap=2)
        self.assertEqual(second["state"], "queued")
        self.assertEqual(self.wait(second)["state"], "completed")
        for job in (held, waiting):
            study_runs.cancel(self.root, "alpha", job["id"])
            self.assertEqual(self.wait(job)["state"], "cancelled")

    def test_owned_runs_beyond_the_cap_wait_and_start_when_one_ends(self):
        self.manage()
        first = self.owned(behavior="slow")
        second = self.owned(flips=3)
        self.assertEqual((first["state"], second["state"]), ("queued", "waiting"))
        self.assertIn("RSI", second["message"])
        other = self.owned(workspace="beta", flips=3)  # Each workspace has its own cap.
        self.assertEqual(self.wait(other, "beta")["state"], "completed")
        self.assertEqual(study_runs.dispatch(self.root), [])
        study_runs.cancel(self.root, "alpha", first["id"])
        self.assertEqual(self.wait(first)["state"], "cancelled")
        self.assertEqual(study_runs.dispatch(self.root), [second["id"]])
        self.assertEqual(self.wait(second)["state"], "completed")

    def test_an_owned_run_waits_while_its_component_is_switched_off(self):
        self.manage()
        first = self.owned(behavior="slow")
        second = self.owned(flips=3)
        self.assertEqual(second["state"], "waiting")
        self.enable(False)  # A release switched RSI off: its queued generation must not start.
        study_runs.cancel(self.root, "alpha", first["id"])
        self.assertEqual(self.wait(first)["state"], "cancelled")
        self.assertEqual(study_runs.dispatch(self.root), [])
        _, held = study_runs.get(self.root, "alpha", second["id"])
        self.assertEqual(held["state"], "waiting")
        self.assertIn("switched off", held["message"])
        self.enable()
        self.assertEqual(study_runs.dispatch(self.root), [second["id"]])
        self.assertEqual(self.wait(second)["state"], "completed")

    def test_a_dispatch_scoped_to_an_owner_kind_leaves_other_waiting_runs_alone(self):
        self.manage()
        first = self.owned(behavior="slow")
        second = self.owned(flips=3)
        self.register()  # coin-flip without managed_by, so an operator can queue a run of it
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            standalone = study_runs.launch(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot",
                                                                         "params": {"flips": 3}, "queue": True})
        self.assertEqual((standalone["state"], standalone["message"]), ("waiting", "Waiting: held"))
        study_runs.cancel(self.root, "alpha", first["id"])
        self.assertEqual(self.wait(first)["state"], "cancelled")
        self.assertEqual(study_runs.dispatch(self.root, owner_kind="rsi"), [second["id"]])
        _, held = study_runs.get(self.root, "alpha", standalone["id"])
        self.assertEqual((held["state"], held["message"]), ("waiting", "Waiting: held"))
        self.assertEqual(self.wait(second)["state"], "completed")
        self.assertEqual(study_runs.dispatch(self.root), [standalone["id"]])
        self.assertEqual(self.wait(standalone)["state"], "completed")

    def test_scoped_dispatch_does_not_poll_an_unrelated_supervisor(self):
        folder = study_runs.directory(self.root) / ("study-run-" + "a"*32)
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "worker.lock").touch()
        row = dict(id=folder.name, workspace="alpha", state="running", study_id="coin-flip")
        write_json(folder / "job.json", row)
        for rebuild in (True, False):
            if not rebuild:
                hints = folder.parent.parent / "live-runs-v1"
                write_json(hints / "initialized", {"version": 1})
                write_json(hints / folder.name, {})
            self.assertEqual(study_runs.dispatch(self.root, owner_kind="rsi", reconcile=rebuild), [])
            self.assertEqual(study_runs._read(folder), row)
        study_runs.dispatch(self.root)
        self.assertEqual(study_runs._read(folder)["reason"], "supervisor_lost")

    def test_managed_launch_pins_requested_catalog_and_retries_after_a_failed_write(self):
        self.manage()
        body = {"study_id": "coin-flip", "phase": "pilot", "params": {"flips": 3}, "request_id": "pin-" + uuid.uuid4().hex}
        args = self.root, "alpha", "rsi-driver", body, OWNER, {"input.json": b"{}"}
        with self.assertRaisesRegex(ConfigChanged, "catalog"):
            study_runs.launch_managed(*args, request_revision="old")
        body["request_id"] = "pin-" + uuid.uuid4().hex
        def interrupted(path, value):
            if path.name == "request.json":
                raise OSError("interrupted")
            write_json(path, value)
        with patch.object(study_runs, "write_json", interrupted), self.assertRaisesRegex(OSError, "interrupted"):
            study_runs.launch_managed(*args)
        self.assertEqual(list(study_runs.directory(self.root).glob("study-run-*")), [])
        with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
            job = study_runs.launch_managed(*args)
        self.assertEqual(job["state"], "waiting")
        self.assertEqual(study_runs.launch_managed(*args)["id"], job["id"])

    def test_an_owned_launch_needs_a_request_id(self):
        self.manage()
        body = {"study_id": "coin-flip", "phase": "pilot", "params": {"flips": 3}}
        with self.assertRaisesRegex(ValueError, "request ID"):
            study_runs.launch_managed(self.root, "alpha", "rsi-driver", body, OWNER, {})
        self.assertEqual(study_runs.runs(self.root, "alpha"), [])

    def test_public_launch_and_sweep_refuse_a_study_rsi_starts(self):
        release = json.loads(RELEASE.read_text())
        document = coin.registry()
        document["studies"].append(next(row for row in release["studies"] if row["id"] == "rsi-generation"))
        self.source.write_text(json.dumps(document))
        body = {"study_id": "rsi-generation", "phase": "generation", "params": {}}
        with self.assertRaises(KeyError):  # With the component off, the study is not in the catalog.
            study_runs.launch(self.root, "alpha", "alice", body)
        self.enable()
        with self.assertRaisesRegex(ValueError, "This study is started by RSI."):
            study_runs.launch(self.root, "alpha", "alice", {**body, "request_id": "r" * 16})
        with self.assertRaisesRegex(ValueError, "This study is started by RSI."):
            study_runs.create_sweep(self.root, "alpha", "alice", {**body, "vary": {"generation": [0, 1]}})
        with self.assertRaisesRegex(ValueError, "research component"):
            self.owned()  # coin-flip is not a managed study.
        self.assertEqual(study_runs.runs(self.root, "alpha"), [])

    def test_managed_launch_is_local_idempotent_and_pins_its_input_files(self):
        self.manage()
        files = {"input.json": b'{"a":1}', "carried.json": b"[]"}
        body = {"study_id": "coin-flip", "phase": "pilot", "params": {"flips": 3}, "placement": "auto",
                "request_id": "rsi-" + "a" * 32}

        def place(entry, choice):
            raise AssertionError("An owned run is placed on this host.")

        job = study_runs.launch_managed(self.root, "alpha", "rsi-driver", body, OWNER, files, place)
        self.assertEqual((job["placement"], job.get("remote")), ("local", None))
        # A retry with the same request ID returns the run; the same ID with other inputs is a conflict.
        self.assertEqual(study_runs.launch_managed(self.root, "alpha", "rsi-driver", body, OWNER, files, place)["id"], job["id"])
        with self.assertRaises(ConfigChanged):
            study_runs.launch_managed(self.root, "alpha", "rsi-driver", body, OWNER, {**files, "input.json": b"{}"}, place)
        digests = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
        self.assertEqual(job["inputs_sha256"], digests)
        folder = study_runs.run_folder(self.root, job["id"])
        for name, data in files.items():
            self.assertEqual((folder / name).read_bytes(), data)
            self.assertEqual((folder / name).stat().st_mode & 0o777, 0o444)
        done = self.wait(job)
        self.assertEqual(done["state"], "completed", done)
        self.assertEqual({name: done["artifact_sha256"][name] for name in files}, digests)
        plain = {"study_id": "coin-flip", "phase": "pilot"}
        for bad in ({"request.json": b""}, {"job.json": b""}, {"report.json": b""}, {"progress.json": b""},
                    {"../input.json": b""}, {"sub/input.json": b""}, {".hidden": b""}, {"..": b""}, {"input.json": "{}"}):
            with self.assertRaises(ValueError, msg=bad):
                study_runs.launch_managed(self.root, "alpha", "rsi-driver", plain, OWNER, bad)
        for owner in ({**OWNER, "cap": 0}, {**OWNER, "cap": True}, {"kind": "rsi", "line": OWNER["line"]}, None):
            with self.assertRaises(ValueError, msg=owner):
                study_runs.launch_managed(self.root, "alpha", "rsi-driver", plain, owner, {})
        self.assertEqual([row["id"] for row in study_runs.runs(self.root, "alpha")], [job["id"]])

    def test_a_changed_owned_input_prevents_the_recipe_starting(self):
        self.manage()
        first = self.owned(behavior="slow")
        second = self.owned(files={"input.json": b"{}"}, flips=3)
        path = study_runs.run_folder(self.root, second["id"]) / "input.json"
        path.chmod(0o644)
        path.write_bytes(b'{"changed":true}')
        study_runs.cancel(self.root, "alpha", first["id"])
        self.wait(first)
        self.assertEqual(study_runs.dispatch(self.root), [second["id"]])
        failed = self.wait(second)
        self.assertEqual((failed["state"], failed["reason"], failed["artifact_sha256"]), ("failed", "input_changed", None))
        self.assertIn("input.json", failed["message"])
        self.assertIsNone(failed["started_at"])
        self.assertFalse((path.parent / "report.json").exists())

    def test_missing_or_linked_owned_inputs_fail_before_recipe_start(self):
        self.manage()
        for linked in (False, True):
            with self.subTest(linked=linked):
                with patch.object(study_runs, "_start", side_effect=ConfigChanged("held")):
                    job = self.owned(files={"input.json": b"{}", "other.json": b"{}"})
                folder = study_runs.run_folder(self.root, job["id"])
                path = folder / "other.json"
                path.unlink()
                if linked:
                    path.symlink_to(folder / "input.json")  # Even a link to identical bytes is not a pinned file.
                self.assertEqual(study_runs.dispatch(self.root), [job["id"]])
                failed = self.wait(job)
                self.assertEqual((failed["state"], failed["reason"], failed["started_at"]), ("failed", "input_changed", None))
                self.assertIn("other.json", failed["message"])
                self.assertFalse((folder / "report.json").exists())

    def revision_study(self):
        """Register coin-flip with an RSI revision parameter, with the component installed. Returns a revision ID."""
        document = coin.registry()
        document["studies"][0]["parameters"].append(
            {"name": "supervisor", "type": "rsi_revision", "default": "", "doc": "The revision to evaluate."})
        self.source.write_text(json.dumps(document))
        self.enable()
        return self.make_revision("alpha")

    def make_revision(self, workspace, artifact=None):
        line = rsi_store.create(self.root, workspace, "editor", {
            "plugin": "example", "title": "Tilted lift", "params": {"difficulty": "hard"}, "credit": "outcome",
            "proposer": "single_rule", "gate": "paired_sequential", "approval": "auto", "generations": 3, "seed": 7})
        made = rsi_store.add_revision(self.root, workspace, line["id"], artifact or {"kind": "rule_table_v1", "rules": []},
                                      parent=None, generation=0, kind="initial", decision=None)
        return made["id"]

    def test_a_launch_pins_the_revision_as_a_file_and_records_its_digest(self):
        revision = self.revision_study()
        content, digest, line = rsi_store.pin_revision(self.root, "alpha", revision)
        job = self.launch(supervisor=revision, flips=3)
        folder = study_runs.run_folder(self.root, job["id"])
        self.assertEqual((folder / "rsi-revision-supervisor.json").read_bytes(), content)
        self.assertEqual((folder / "rsi-revision-supervisor.json").stat().st_mode & 0o777, 0o444)
        self.assertEqual(job["params"]["supervisor"], revision)
        self.assertEqual(job["rsi_inputs"], {"supervisor": {"revision": revision, "sha256": digest, "line": line}})
        self.assertEqual(job["inputs_sha256"], {"rsi-revision-supervisor.json": hashlib.sha256(content).hexdigest()})
        self.assertNotIn("owner", job)
        done = self.wait(job)
        self.assertEqual(done["state"], "completed", done)
        self.assertEqual(done["artifact_sha256"]["rsi-revision-supervisor.json"], hashlib.sha256(content).hexdigest())

    def test_a_pinned_revision_that_changes_fails_the_run(self):
        revision = self.revision_study()
        first = self.launch(behavior="slow", supervisor=revision)
        second = study_runs.launch(self.root, "alpha", "alice", {"study_id": "coin-flip", "phase": "pilot", "queue": True,
                                                                 "params": {"supervisor": revision, "flips": 3}})
        path = study_runs.run_folder(self.root, second["id"]) / "rsi-revision-supervisor.json"
        path.chmod(0o644)
        path.write_bytes(b"{}")
        study_runs.cancel(self.root, "alpha", first["id"])
        self.wait(first)
        study_runs.dispatch(self.root)
        failed = self.wait(second)
        self.assertEqual((failed["state"], failed["reason"]), ("failed", "input_changed"))
        self.assertIsNone(failed["started_at"])
        self.assertFalse((path.parent / "report.json").exists())

    def test_a_revision_input_is_refused_for_an_empty_foreign_or_malformed_value_or_remote_placement(self):
        revision = self.revision_study()
        foreign = self.make_revision("beta")
        for value, message in (("", "Choose a revision for supervisor."), (foreign, "Choose a revision of this workspace."),
                               ("rsi-rev-" + "0" * 32, "Choose a revision of this workspace."), ("../x", "RSI revision ID")):
            with self.assertRaisesRegex(ValueError, message, msg=value):
                self.launch(supervisor=value)
        body = {"study_id": "coin-flip", "phase": "pilot", "params": {"supervisor": revision}}
        for placement in ("auto", "spread", "machine-1"):
            with self.assertRaisesRegex(ValueError, "RSI inputs run on the research host."):
                study_runs.launch(self.root, "alpha", "alice", {**body, "placement": placement})
        with self.assertRaisesRegex(ValueError, "Choose a revision of this workspace."):
            study_runs.launch(self.root, "beta", "alice", body)
        self.assertEqual(study_runs.runs(self.root, "alpha"), [])

    def test_a_revision_study_is_not_launchable_while_rsi_is_off_and_sweeps_refuse_it(self):
        revision = self.revision_study()
        body = {"study_id": "coin-flip", "phase": "pilot", "params": {"supervisor": revision}}
        with self.assertRaisesRegex(ValueError, "A sweep cannot take an RSI revision"):
            study_runs.create_sweep(self.root, "alpha", "alice", {**body, "vary": {"flips": [1, 2]}})
        self.enable(False)
        with self.assertRaises(KeyError):
            study_runs.launch(self.root, "alpha", "alice", body)
        self.assertEqual(study_runs.runs(self.root, "alpha"), [])

    def test_a_plain_launch_keeps_the_job_free_of_pinned_inputs(self):
        job = self.launch(flips=3)
        for key in ("owner", "inputs_sha256", "rsi_inputs"):
            self.assertNotIn(key, job)


if __name__ == "__main__":
    unittest.main()
