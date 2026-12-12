"""Training queue, checkpoint publication and physics-data regression tests."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np

from dozo.data import DatasetStore
from dozo.data.integrity import IntegrityError, digest_json
from dozo.training import TrainingQueue
from dozo.robot_learning.world_models.residual_linear.residual_linear_dynamics import (
    RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT, collect_moments, predict_residual_linear,
)
from dozo.training.queue import LeaseLost
from dozo.training.worker import run_once
from numerical_gpu_fixture import gpu_double


def _supervise_with_long_fallback(root, ready):
    from dozo.training import worker
    original = worker._file_event_wait
    def explicitly_wait(path, handles):
        native = original(path, handles)
        def long_wait(interval):
            ready.touch()
            native(30)
        return long_wait
    with patch.object(worker, "_file_event_wait", explicitly_wait):
        worker.supervise(TrainingQueue(root), 2)


def _submit_from_gateway(root, version, receipt):
    receipt.write_text(TrainingQueue(root).enqueue(version, epochs=1)["id"])


class TrainingTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = DatasetStore(self.root)
        self.queue = TrainingQueue(self.root)

    def version(self, count=1):
        sources = []
        for i in range(count):
            folder = self.root / f"source-{i}"
            folder.mkdir(exist_ok=True)
            identifier = folder.name
            row = {"id": identifier, "state": "finished", "task": "yellow_cube_grasp", "simulator": "isaac"}
            (folder/"result.json").write_text('{"status":"grasp_passed"}')
            readings = [dict(sim_time=j*0.1, lift_mm=j*4+i, pads=2, table=False) for j in range(1,42)]
            (folder/"trajectory.jsonl").write_text("".join(json.dumps(x)+"\n" for x in readings))
            sources.append((row, folder))
        return self.store.create("unit", sources)["id"]

    def test_workspace_defaults_replay_and_one_run_override(self):
        from dozo.core.workspace_settings import WorkspaceSettings
        versions = WorkspaceSettings(self.root, "alpha")
        first = versions.save("training", "defaults", {"default_epochs":2,"default_learning_rate":0.04}, None)
        version = self.version(2)
        def enqueue(key, **options):
            return self.queue.enqueue(version, request_scope=("alpha","alice"), request_id=key, **options)
        original = enqueue("one", learning_rate=0.02)
        self.assertEqual((original["epochs"], original["learning_rate"]), (2, 0.02))
        self.assertEqual(original["launch_settings"]["overrides"], {"learning_rate":0.02})
        versions.save("training", "defaults", {"default_epochs":3}, first)
        self.assertEqual(enqueue("one", learning_rate=0.02)["id"], original["id"])
        with self.assertRaisesRegex(ValueError, "different training configuration"):
            enqueue("one", learning_rate=0.03)
        repeated = enqueue("two", workspace_revision=first, learning_rate=0.02)
        for job in (original, repeated):
            self.assertTrue(run_once(self.queue, "cpu"))
            self.assertEqual(self.queue.get(job["id"])["state"], "completed")
        def measurements(job):
            return [{k:v for k,v in row.items() if k != "recorded_at"} for row in self.queue.metrics(job["id"])]
        self.assertEqual(measurements(original), measurements(repeated))
        self.assertEqual(enqueue("three")["epochs"], 3)

    def test_pre_workspace_request_keeps_site_defaults_after_upgrade(self):
        from dozo.core.workspace_settings import WorkspaceSettings
        version = self.version()
        submitted = self.queue.enqueue(version,request_scope=("alpha","alice"),request_id="before-upgrade")
        with self.queue._db(write=True) as db:
            db.execute("UPDATE jobs SET launch_settings=NULL WHERE id=?", (submitted["id"],))
        WorkspaceSettings(self.root,"alpha").save("training","defaults",{"default_epochs":2},None)
        replay = self.queue.enqueue(version,request_scope=("alpha","alice"),request_id="before-upgrade")
        self.assertEqual(replay["id"], submitted["id"])
        self.assertEqual(replay["epochs"], self.queue.config.training.default_epochs)

    def test_cpu_zero_keep_warm_retires_after_job(self):
        from dozo.core.node_policy import read_policy, save_policy
        from dozo.training import worker
        save_policy(self.root, read_policy(self.root)["revision"], {"cpu_keep_warm_s":0,"studio_idle_s":2})
        job = self.queue.enqueue(self.version(), epochs=1)
        with patch.object(worker, "shutdown_requested", return_value=lambda:False):
            worker.consume(self.root, self.queue.config.revision, "retire")
        self.assertEqual(self.queue.get(job["id"])["state"], "completed")

    @gpu_double()
    def test_measured_training_holdout_and_parent_weights(self):
        version = self.version(2)
        job = self.queue.enqueue(version, epochs=5, learning_rate=0.1, request_id="experiment-01")
        self.assertEqual(job, self.queue.enqueue(version, epochs=5, learning_rate=0.1, request_id="experiment-01"))
        with self.assertRaises(ValueError):
            self.queue.enqueue(version, epochs=6, request_id="experiment-01")
        self.assertTrue(run_once(self.queue, "w1"))
        done = self.queue.get(job["id"])
        self.assertEqual((done["state"],done["epoch"],done["metrics"]["validation_samples"]), ("completed",5,40))
        history = self.queue.metrics(job["id"])
        self.assertLess(history[-1]["train_loss"], history[0]["train_loss"])
        self.assertLess(history[-1]["validation_loss"], history[-1]["validation_persistence_loss"])
        ckpt = self.queue.checkpoint(job["id"])
        self.assertGreater(predict_residual_linear(ckpt,[10,2,0],0.1)[0], 10)
        tuned = self.queue.enqueue(version, parent_job_id=job["id"], epochs=1, learning_rate=0.1)
        self.assertTrue(run_once(self.queue, "w2"))
        child = self.queue.checkpoint(tuned["id"])
        self.assertEqual(child["parent_job_id"], job["id"])
        self.assertLess(self.queue.metrics(tuned["id"])[-1]["train_loss"], history[-1]["train_loss"])
        self.assertEqual(TrainingQueue(self.root).checkpoint(job["id"]), ckpt)

    def test_gpu_unavailable_preserves_queued_finetune_and_allows_cpu_work(self):
        version = self.version()
        parent = self.queue.enqueue(version, epochs=1)
        self.assertTrue(run_once(self.queue, "local"))
        self.assertEqual(self.queue.get(parent["id"])["compute_device"], "CPU")
        from dozo.core.research_config import ConfigChanged
        with self.assertRaisesRegex(ConfigChanged, "busy"):
            self.queue.enqueue(version, parent_job_id=parent["id"], gpu_status=lambda: {"ready":False,"message":"busy"})
        child = self.queue.enqueue(version, parent_job_id=parent["id"], epochs=1)
        base = self.queue.enqueue(version, epochs=1)
        with patch("dozo.training.numerical_cuda.readiness", return_value={"ready":False}):
            self.assertTrue(run_once(self.queue, "local"))
            self.assertFalse(run_once(self.queue, "local"))
        self.assertEqual((self.queue.get(child["id"])["compute_device"], self.queue.get(child["id"])["state"]), ("CUDA", "queued"))
        self.assertEqual(self.queue.get(base["id"])["state"], "completed")

    def test_finetune_card_is_pinned_idempotent_and_used_at_claim(self):
        from dozo.training import gpu_devices, numerical_cuda, worker
        version = self.version()
        parent = self.queue.enqueue(version, epochs=1)
        self.assertTrue(run_once(self.queue, "local"))
        cards = [dict(index=i, uuid=f"GPU-fixture-{i}", ready=True) for i in (0,2)]
        selection = dict(parent_job_id=parent["id"], epochs=1, gpu_indices=[2], request_id="selected-card")
        with patch.object(gpu_devices, "inventory", return_value=cards):
            child = self.queue.enqueue(version, **selection)
            self.assertEqual((child["gpu_index"], child["gpu_uuid"]), (2,"GPU-fixture-2"))
            self.assertEqual(self.queue.enqueue(version, **selection)["id"], child["id"])
            with self.assertRaisesRegex(ValueError, "different training configuration"):
                self.queue.enqueue(version, **{**selection, "gpu_indices":[0]})
            with self.assertRaisesRegex(ValueError, "exactly one GPU"):
                self.queue.enqueue(version, **{**selection, "gpu_indices":[0,2]})
        with patch.object(numerical_cuda, "readiness", side_effect=lambda probe: probe()), \
                patch.object(numerical_cuda, "device_status", return_value={"ready":True}) as available, \
                patch.object(worker, "run_cuda_claim") as claim:
            self.assertTrue(run_once(self.queue, "local"))
        available.assert_called_once_with("GPU-fixture-2")
        args = claim.call_args.args
        self.assertEqual(args[2]["id"], child["id"])
        # Use the native worker launcher with a completed, disposable child double.
        with (self.root/"dummy-lease").open("w") as lease, patch.object(worker.subprocess, "Popen") as child_process:
            child_process.return_value.__enter__.return_value.poll.return_value = 0
            child_process.return_value.__enter__.return_value.returncode = 0
            worker.run_cuda_claim(self.queue, "local", args[2], (lease.fileno(),), None)
            self.assertEqual(child_process.call_args.kwargs["env"]["CUDA_VISIBLE_DEVICES"], "GPU-fixture-2")

    def test_legacy_jobs_get_one_observed_snapshot(self):
        job = self.queue.enqueue(self.version(), epochs=1)
        self.queue.claim("original")
        self.queue.fail("original", job["id"], "original failure")
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            db.execute("DROP TRIGGER job_submitted")
            db.execute("DROP TRIGGER job_state_changed")
            db.execute("DROP TABLE job_events")
            db.execute("PRAGMA user_version=6")
        migrated = TrainingQueue(self.root)
        migrated.retry(job["id"])
        events = TrainingQueue(self.root).detail(job["id"])["events"]
        self.assertEqual([e["event"] for e in events], ["legacy_snapshot", "retried"])
        self.assertEqual((events[0]["state"], events[0]["detail"], events[0]["attempt"]),
                         ("failed", "original failure", 1))

    def test_failed_attempt_survives_retry_and_restart(self):
        identity = self.queue.enqueue(self.version(), epochs=1)["id"]
        self.queue.claim("first-worker")
        self.queue.fail("first-worker", identity, "fixture recorder closed")
        self.queue.retry(identity)
        self.assertTrue(run_once(self.queue, "second-worker"))
        job = TrainingQueue(self.root).detail(identity)
        self.assertEqual([e["event"] for e in job["events"]],
                         ["submitted", "claimed", "failed", "retried", "claimed", "completed"])
        self.assertEqual([(e["attempt"], e["epoch"]) for e in job["events"]],
                         [(0, 0), (1, 0), (1, 0), (1, 0), (2, 0), (2, 1)])
        self.assertEqual((job["events"][2]["detail"], job["events"][2]["worker"]),
                         ("fixture recorder closed", "first-worker"))
        self.assertEqual(job["events"][-1]["worker"], "second-worker")
        self.assertIsNone(job["error"])

    def test_concurrent_enqueue_claim_and_recovery(self):
        version = self.version()
        def submit(i):
            return TrainingQueue(self.root).enqueue(version,epochs=3,request_id="duplicate")["id"]
        with ThreadPoolExecutor(5) as pool:
            ids = list(pool.map(submit, range(8)))
        self.assertEqual(len(set(ids)), 1)
        first, other = ids[0], self.queue.enqueue(version)["id"]
        third = self.queue.enqueue(version)["id"]
        with ThreadPoolExecutor(4) as pool:
            claimed = list(pool.map(self.queue.claim, ["worker1","worker2","worker3","worker4"]))
        active = [j for j in claimed if j]
        self.assertEqual({j["id"] for j in active},{first,other})
        self.assertEqual(self.queue.get(third)["state"],"queued")
        # Lose the original worker after one committed epoch. Another owner resumes at 1,
        # and an old worker cannot publish even a syntactically valid checkpoint.
        prev = next(x for x in active if x["id"]==first)
        weights = [[0.0]*5 for _ in range(3)]
        pins = sorted({s["channel_sha256"] for s in self.store.get(version)["sources"] if s["split"] == "train"})
        self.queue.save_epoch(prev["worker_id"],prev,{"epoch":1},weights,pins)
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            db.execute("UPDATE jobs SET lease_until=0 WHERE id=?",(first,))
        with self.assertRaises(LeaseLost):
            # A reclaimed job fences the previous owner's late write.
            recovered = self.queue.claim("replacement")
            self.assertEqual((recovered["id"],recovered["epoch"],recovered["attempts"]),(first,1,2))
            self.queue.save_epoch(prev["worker_id"],prev,{"epoch":2},weights,[])
        from dozo.training.worker import train_claim
        train_claim(self.queue,"replacement",recovered)
        self.assertIn("lease_expired", [e["event"] for e in self.queue.detail(first)["events"]])
        self.assertEqual(len(self.queue.metrics(first)),3)
        self.assertIsNone(self.queue.get(first)["metrics"]["validation_loss"])
        self.queue.cancel(other)
        self.assertEqual(self.queue.retry(other)["state"], "queued")
        self.assertEqual(self.queue.get(other)["epoch"], 0)

    @gpu_double()
    def test_ancestor_training_data_cannot_be_child_validation(self):
        joint_version = self.version(2)
        manifest = self.store.get(joint_version)
        previous_job_id = None
        # The grandparent trains on the child's validation run; the immediate
        # parent trains on a distinct run. Either ancestor makes that split leaky.
        for split in ("validation", "train"):
            source = next(s for s in manifest["sources"] if s["split"] == split)
            run_id = source["run_id"]
            row = {"id": run_id, "state": "finished", "task": "yellow_cube_grasp", "simulator": "isaac"}
            single = self.store.create(split, [(row, self.root / run_id)])
            job = self.queue.enqueue(single["id"], epochs=1, parent_job_id=previous_job_id)
            run_once(self.queue, "w")
            previous_job_id = job["id"]
        with self.assertRaisesRegex(ValueError, "Validation overlaps"):
            self.queue.enqueue(joint_version, parent_job_id=previous_job_id)

    @gpu_double()
    def test_declared_session_is_local_to_the_workspace_dataset_across_plans(self):
        self.version(3)
        def source(i):
            folder = self.root / f"source-{i}"
            return dict(id=folder.name, state="finished", task="yellow_cube_grasp", simulator="isaac"), folder

        groups = {"source-0": "a", "source-1": "b"}
        child = self.store.create("trial", [source(0), source(1)], split_seed=17, split_groups=groups)
        label = next(s["group_label"] for s in child["sources"] if s["split"] == "validation")
        parent = self.store.create("trial", [source(2)], split_seed=11, split_groups={"source-2": label})
        job = self.queue.enqueue(parent["id"], epochs=1)["id"]
        self.assertTrue(run_once(self.queue, "worker"))
        with self.assertRaisesRegex(ValueError, "capture session"):
            self.queue.enqueue(child["id"], parent_job_id=job)
        other = self.store.create("unrelated", [source(0), source(1)], split_seed=17, split_groups=groups)
        self.queue.enqueue(other["id"], parent_job_id=job)

    @gpu_double()
    def test_recorded_session_stays_out_of_descendant_validation_across_split_plans(self):
        self.version(4)
        def source(index, session):
            folder = self.root / f"source-{index}"
            return dict(id=folder.name, state="finished", task="yellow_cube_grasp", simulator="isaac",
                        capture_session_id=session), folder

        child = self.store.create("trial", [source(0, "a"), source(1, "b")], split_seed=17)
        held = next(s for s in child["sources"] if s["split"] == "validation")
        ancestor = self.store.create("trial", [source(2, held["group_label"])], split_seed=11)
        self.assertNotEqual(ancestor["sources"][0]["channel_sha256"], held["channel_sha256"])
        self.assertNotEqual(ancestor["split_policy"]["plan_id"], child["split_policy"]["plan_id"])
        parent = self.store.create("trial", [source(3, "other")], split_seed=12)
        previous = None
        for version in (ancestor, parent):
            previous = self.queue.enqueue(version["id"], parent_job_id=previous, epochs=1)["id"]
            self.assertTrue(run_once(self.queue, "worker"))
        with self.assertRaisesRegex(ValueError, "capture session"):
            self.queue.enqueue(child["id"], parent_job_id=previous)

        # Reconstruct a job admitted under the earlier shard-only rule, before and after its first epoch.
        old = self.queue.enqueue(child["id"], epochs=1)["id"]
        with self.queue._db(write=True) as db:
            db.execute("UPDATE jobs SET parent_job_id=? WHERE id=?", (previous, old))
        self.assertTrue(run_once(self.queue, "worker"))
        self.assertIn("capture session", self.queue.get(old)["error"])
        self.assertEqual(self.queue.get(old)["epoch"], 0)
        self.queue.retry(old)
        job = self.queue.claim("worker", device="CUDA")
        shards = self.queue.checkpoint(previous)["training_shards"] + [
            s["channel_sha256"] for s in child["sources"] if s["split"] == "train"]
        self.queue.save_epoch("worker", job, {"epoch": 1}, [[0.0] * 5 for _ in range(3)], sorted(shards))
        with self.assertRaisesRegex(IntegrityError, "capture session"):
            self.queue.checkpoint_bytes(old)
        self.assertEqual(self.queue.detail(old)["epoch"], 1)

    def test_block_moments_match_per_sample_loss_and_gradient_on_each_split(self):
        for spec in (RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT):
            with self.subTest(spec=spec.name):
                random = np.random.default_rng(91)
                n, d = 783, len(spec.components)
                state, target, command = random.normal(size=(3, n, d))
                dt = random.uniform(.01, .1, size=n)
                train = np.arange(n) % 3 != 0

                def samples():
                    # Some native readers reuse their row object between frames.
                    row = {}
                    for i in range(n):
                        row.update(state=state[i], next_state=target[i], dt_s=dt[i],
                                   split="train" if train[i] else "validation")
                        if spec.use_control:
                            row["action"] = command[i]
                        yield row

                split_stats = collect_moments(spec, samples)
                columns = [np.ones(n), state / spec.scales]
                if spec.use_control:
                    columns.append(command / spec.scales)
                features = np.column_stack([*columns, dt / spec.dt_scale_s])
                targets = (target - state) / spec.scales
                w = random.normal(size=(d, features.shape[1]))
                for split, mask in (("train", train), ("validation", ~train)):
                    x, y = features[mask], targets[mask]
                    stats = split_stats[split]
                    self.assertEqual(stats.count, len(x))
                    residual = x @ w.T - y
                    self.assertAlmostEqual(stats.loss(w), np.mean(residual ** 2), places=11)
                    expected = w - .1 * (residual.T @ x) / max(len(x), np.sum(x ** 2))
                    np.testing.assert_allclose(stats.gradient_step(w, .1), expected, atol=1e-13, rtol=1e-13)

    def test_controls_change_joint_model_predictions(self):
        rows = []
        for val in (-1, 1):
            action = [0.0] * 14
            action[0] = val
            rows.append({"split": "train", "state": [0]*14, "action": action, "next_state": action, "dt_s": 0.04})
        model = collect_moments(RESIDUAL_LINEAR_JOINT, lambda: iter(rows))["train"]
        weights = RESIDUAL_LINEAR_JOINT.weights()
        for _ in range(9):
            weights = model.gradient_step(weights, 0.5)
        ckpt = {"recipe": RESIDUAL_LINEAR_JOINT.name, "schema": RESIDUAL_LINEAR_JOINT.schema, "weights": weights}
        y = predict_residual_linear(ckpt, [0]*14, 0.04, [1]+[0]*13)
        self.assertGreater(y[0], 0.7)
        self.assertEqual(y[1:], [0]*13)
        with self.assertRaises(ValueError):
            predict_residual_linear(ckpt, [0]*14, 0.04)
        v = self.version()
        with self.assertRaisesRegex(ValueError, "incompatible"):
            self.queue.enqueue(v, recipe=RESIDUAL_LINEAR_JOINT.name)

    def test_changed_native_pin_after_enqueue_fails_before_any_epoch(self):
        version = self.version()
        job = self.queue.enqueue(version)
        native = self.store.source_file(version, "source-0", "native")
        native.chmod(0o644)
        native.write_bytes(native.read_bytes() + b" ")
        self.assertTrue(run_once(self.queue, "integrity-check"))
        result = self.queue.get(job["id"])
        self.assertEqual((result["state"], result["epoch"], result["has_checkpoint"]), ("failed", 0, False))
        self.assertIn("damaged or missing", result["error"])
        with self.assertRaises(IntegrityError):
            self.queue.enqueue(version)

    def test_readonly_queue_can_list_verified_weights_without_creating_an_index(self):
        from contextlib import contextmanager
        self.queue.enqueue(self.version(), epochs=1)
        run_once(self.queue, "w")
        @contextmanager
        def readonly():
            with closing(sqlite3.connect(self.queue.path.as_uri() + "?mode=ro", uri=True, isolation_level=None)) as db:
                db.row_factory = sqlite3.Row
                yield db
        with patch.object(self.queue, "_db", readonly):
            row, = self.queue.checkpoint_rows()
        self.assertGreater(row["bytes"], 0)
        with self.queue._db(write=True):
            self.assertEqual(self.queue.checkpoint_rows(), [row])
        with readonly() as db:
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='checkpoint_files_v1'").fetchone())

    def test_checkpoint_weight_edit_cannot_be_downloaded_or_inherited(self):
        version = self.version()
        job = self.queue.enqueue(version, epochs=1)
        run_once(self.queue, "w")
        rows = self.queue.checkpoint_rows()
        with patch.object(TrainingQueue, "_checked_checkpoint", side_effect=AssertionError("reopened weights")):
            self.assertEqual(TrainingQueue(self.root).checkpoint_rows(), rows)
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            db.execute("UPDATE checkpoint_files_v1 SET bytes=1,sha256='damaged'")
        self.assertEqual(self.queue.checkpoint_rows(), rows)
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            db.execute("UPDATE jobs SET checkpoint=json_set(checkpoint,'$.weights[0][0]',42)")
        with self.assertRaises(IntegrityError):
            self.queue.checkpoint_rows()
        with self.assertRaises(IntegrityError):
            self.queue.checkpoint(job["id"])
        with self.assertRaises(IntegrityError):
            self.queue.enqueue(version, parent_job_id=job["id"])

    @gpu_double()
    def test_checkpoint_retention_matches_cpu_ancestry_and_sqlite_bytes(self):
        from dozo.training import checkpoints
        from dozo.core.research_config import ConfigChanged
        version = self.version(2)
        config = self.queue.config
        def fit(**kw):
            job = self.queue.enqueue(version, epochs=1, **kw)
            run_once(self.queue,"test")
            return job["id"]
        parent = fit()
        child = fit(parent_job_id=parent)
        rows = {c["id"]:c for c in checkpoints.index(self.root,config)}
        for identity in (parent,child):
            self.assertEqual(rows[identity]["bytes"],len(self.queue.checkpoint_bytes(identity)))
            checkpoints.update(self.root,config,identity,{"revision":0,"digest":rows[identity]["digest"],
                                                         "changes":{"trashed":True}})
            self.assertFalse(self.queue.get(identity)["has_checkpoint"])
            with self.assertRaises(KeyError):
                self.queue.checkpoint(identity)
        def purge(identity):
            r=rows[identity]
            return checkpoints.update(self.root,config,identity,dict(action="purge",confirmation=identity,
                                        revision=1,bytes=r["bytes"],digest=r["digest"]))
        with self.assertRaisesRegex(ConfigChanged,child):
            purge(parent)
        receipt = purge(child)
        self.assertEqual(receipt["removed_bytes"],rows[child]["bytes"])
        self.assertEqual(receipt,purge(child))
        reopened = TrainingQueue(self.root)
        self.assertEqual(reopened.detail(child)["metrics"],rows[child]["metrics"])
        self.assertTrue(reopened.get(child)["checkpoint_card"]["purged"])
        with reopened._db() as db:
            self.assertIsNone(db.execute("SELECT checkpoint FROM jobs WHERE id=?", (child,)).fetchone()[0])
        tombstone = next(r for r in checkpoints.index(self.root,config) if r["id"] == child)
        self.assertEqual((tombstone["bytes"], tombstone["files"]), (0,[]))
        with self.assertRaises(ValueError):
            self.queue.enqueue(version, parent_job_id=child)

    def test_legacy_job_augmentation_is_read_only_and_preserves_missing_history(self):
        version = self.version()
        job = self.queue.enqueue(version, request_id="old-record")
        missing = self.queue.enqueue(version, request_id="old-missing")
        recipe = {"copies": 4}
        with closing(sqlite3.connect(self.store.database)) as catalog, catalog:
            catalog.execute("""CREATE TABLE job_augmentations (job_id TEXT PRIMARY KEY, version_id TEXT NOT NULL,
                               recipe TEXT NOT NULL, digest TEXT NOT NULL, recorded_at REAL NOT NULL)""")
            catalog.execute("INSERT INTO job_augmentations VALUES(?,?,?,?,?)",
                            (job["id"], version, json.dumps(recipe), digest_json(recipe), 123.0))
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            db.execute("ALTER TABLE jobs DROP COLUMN augmentation_snapshot")
            db.execute("PRAGMA user_version=3")
        migrated = TrainingQueue(self.root)
        persisted = migrated.detail(job["id"])["augmentation"]
        self.assertEqual((persisted["recipe"], persisted["recorded_at"]), (recipe, 123.0))
        self.assertEqual(migrated.enqueue(version, request_id="old-record")["augmentation"], persisted)
        self.assertEqual(migrated.detail(missing["id"])["augmentation_status"], "unrecorded")

    def test_failed_augmentation_capture_never_exposes_a_job(self):
        version = self.version()
        with patch.object(DatasetStore, "augmentation", side_effect=IntegrityError("Unverified recipe")):
            with self.assertRaisesRegex(IntegrityError, "Unverified recipe"):
                self.queue.enqueue(version, request_id="atomic")
        self.assertEqual(self.queue.jobs(), [])
        self.assertEqual(self.queue.enqueue(version, request_id="atomic")["augmentation_status"], "none")

    def test_v1_queue_upgrade_preserves_legacy_bytes_and_history(self):
        job = self.queue.enqueue(self.version(), epochs=1)
        run_once(self.queue, "w")
        legacy = self.queue.checkpoint(job["id"])
        legacy.pop("config_revision", None)
        # Rebuild the installed v1 layout in place in this isolated fixture.
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            db.execute("UPDATE jobs SET checkpoint=?", (json.dumps(legacy),))
            for table, col in [("jobs", "checkpoint_sha256"), ("jobs", "config_revision"),
                               ("workers", "config_revision")]:
                db.execute(f"ALTER TABLE {table} DROP COLUMN {col}")
            db.execute("PRAGMA user_version=1")
        with ThreadPoolExecutor(3) as pool:
            stores = list(pool.map(lambda _: TrainingQueue(self.root), range(3)))
        for store in stores:
            self.assertEqual(store.checkpoint(job["id"]), legacy)
            self.assertEqual(store.detail(job["id"])["history"][-1]["epoch"], 1)
            self.assertIsNone(store.get(job["id"])["config_revision"])
        with closing(sqlite3.connect(self.queue.path)) as db, db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], TrainingQueue.schema_version)

    def test_interrupted_training_releases_lease_for_immediate_restart(self):
        job = self.queue.enqueue(self.version(), epochs=3)
        run_once(self.queue, "old", should_stop=lambda: True)
        self.queue.disconnect("old")
        self.assertEqual(self.queue.get(job["id"])["state"], "queued")
        run_once(self.queue, "new")
        done = self.queue.get(job["id"])
        self.assertEqual((done["state"], done["epoch"], done["attempts"]), ("completed", 3, 2))
        self.assertIn("worker_released", [e["event"] for e in self.queue.detail(job["id"])["events"]])

    def check_worker_shutdown(self, whole_group):
        proc = subprocess.Popen([sys.executable, "-m", "dozo.training.worker",
                                 "--workers", "2", "--root", str(self.root)], start_new_session=True)
        try:
            deadline = time.monotonic() + 10
            while self.queue.health()["online_workers"] < 2 and time.monotonic() < deadline:
                time.sleep(0.05)
            workers = self.queue.health()["workers"]
            self.assertEqual(len(workers), 2)
            if whole_group:
                os.killpg(proc.pid, signal.SIGTERM)
            else:
                proc.terminate()
            self.assertEqual(proc.wait(timeout=8), 0)
            self.assertEqual(self.queue.health()["online_workers"], 0)
            for worker in workers:
                with self.assertRaises(ProcessLookupError):
                    os.kill(worker["pid"], 0)
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=3)

    def test_notifications_follow_commit_and_skip_failed_or_duplicate_writes(self):
        from dozo.training import worker
        version = self.version()
        states = []
        # An independent connection sees the committed state when the hint is sent.
        def observed():
            with self.queue._db() as db:
                states.append(tuple(r[0] for r in db.execute("SELECT state FROM jobs")))
        with patch.object(self.queue, "_signal_demand", side_effect=observed):
            job = self.queue.enqueue(version, request_id="one", epochs=1)
            self.queue.enqueue(version, request_id="one", epochs=1)
            def rollback(_):
                raise RuntimeError("caller rejected publication")
            with self.assertRaises(RuntimeError):
                self.queue.enqueue(version, on_create=rollback)
            self.queue.cancel(job["id"])
            self.queue.retry(job["id"])
            self.queue.claim("local-owner")
            self.queue.disconnect("local-owner")
        self.assertEqual(states, [("queued",)] * 3)
        with (patch.object(worker, "_file_event_wait", side_effect=OSError("listener unavailable")),
              patch.object(worker.time, "sleep") as sleep, worker.demand_wait(self.queue.lock_path) as wait):
            wait(0.25)
            sleep.assert_called_once_with(0.25)

    def test_two_gateway_processes_wake_a_parked_supervisor_before_its_fallback(self):
        from contextlib import ExitStack
        import multiprocessing
        import stat
        from dozo.training import worker
        try:
            with ExitStack() as handles:
                if worker._file_event_wait(self.queue.lock_path, handles) is time.sleep:
                    self.skipTest("Native filesystem events unavailable")
        except (OSError, AttributeError):
            self.skipTest("Native filesystem events unavailable")
        ctx = multiprocessing.get_context("spawn")
        version = self.version()
        ready = self.root / "supervisor-waiting"
        supervisor = ctx.Process(target=_supervise_with_long_fallback, args=(self.root, ready))
        supervisor.start()
        writers = []
        try:
            end = time.monotonic() + 10
            while not ready.exists() and time.monotonic() < end:
                time.sleep(.02)
            self.assertTrue(ready.is_file())
            receipts = [self.root / f"receipt-{i}" for i in range(2)]
            for receipt in receipts:
                process = ctx.Process(target=_submit_from_gateway, args=(self.root, version, receipt))
                process.start()
                writers.append(process)
            for process in writers:
                process.join(10)
                self.assertEqual(process.exitcode, 0)
            ids = [p.read_text() for p in receipts]
            end = time.monotonic() + 8
            while time.monotonic() < end and not all(self.queue.get(i)["state"] == "completed" for i in ids):
                time.sleep(.02)
            self.assertEqual([self.queue.get(i)["state"] for i in ids], ["completed", "completed"])
            self.assertTrue(all(stat.S_ISREG(p.lstat().st_mode) for p in self.queue.path.parent.iterdir() if not p.is_dir()))
        finally:
            for process in writers:
                if process.is_alive():
                    process.terminate()
                    process.join(5)
            supervisor.terminate()
            os.utime(self.queue.lock_path)
            supervisor.join(5)
            if supervisor.is_alive():
                supervisor.kill()
                supervisor.join(5)

    def test_adjacent_jobs_reuse_cpu_pid_then_reclaim_it_and_restart(self):
        version = self.version()
        proc = subprocess.Popen([sys.executable, "-m", "dozo.training.worker",
                                 "--workers", "1", "--root", str(self.root)])
        def wait_for(predicate):
            deadline = time.monotonic() + 10
            while not predicate() and time.monotonic() < deadline:
                time.sleep(.03)
            self.assertTrue(predicate())
        def parked():
            return [row["pid"] for row in self.queue.health()["workers"]] == [proc.pid]
        def submit(notify):
            with patch.object(self.queue, "_signal_demand", notify):
                job = self.queue.enqueue(version, epochs=1)
            wait_for(lambda: self.queue.get(job["id"])["state"] == "completed")
            worker, = self.queue.health()["workers"]
            self.assertIsNone(worker["job_id"])
            self.assertNotEqual(worker["pid"], proc.pid)
            return worker["pid"]
        try:
            wait_for(parked)
            first = submit(self.queue._signal_demand)
            time.sleep(.15)
            self.assertEqual(submit(self.queue._signal_demand), first)
            wait_for(parked)
            with self.assertRaises(ProcessLookupError):
                os.kill(first, 0)
            # A fresh child must still start when a legacy writer omits the native hint.
            self.assertNotEqual(submit(lambda: None), first)
        finally:
            proc.terminate()
            proc.wait(timeout=8)

    def test_empty_executor_probe_is_read_only_and_busy_gpu_still_backs_off(self):
        from unittest.mock import Mock
        from dozo.training import worker
        with patch.object(self.queue, "_db", wraps=self.queue._db) as connection:
            self.assertEqual(worker._run_one(self.queue, "parked"), "empty")
            self.assertTrue(all(not call.kwargs.get("write") for call in connection.call_args_list))
        with (patch.object(worker, "TrainingQueue", return_value=self.queue),
              patch.object(worker, "shutdown_requested", return_value=lambda: False),
              patch.object(worker, "_run_one", side_effect=["completed_cpu", "busy"]),
              patch.object(worker, "_file_event_wait", return_value=Mock(side_effect=AssertionError("waited for busy GPU"))),
              self.assertRaises(SystemExit) as backoff):
            worker.consume(self.root, self.queue.config.revision, "parked")
        self.assertEqual(backoff.exception.code, os.EX_TEMPFAIL)

    def test_worker_service_stops_after_two_processes_heartbeat(self):
        self.check_worker_shutdown(whole_group=False)

    def test_worker_service_group_term_reaps_both_workers(self):
        self.check_worker_shutdown(whole_group=True)

    @gpu_double()
    def test_registered_lookup_recipe_trains_and_fine_tunes_without_linear_state(self):
        from dozo.training.recipes import REGISTERED, TrainingRecipe, recipe_catalog

        def prepare(samples, checkpoint, heartbeat):
            # Piecewise-constant height prediction, binned in 25 mm intervals.
            # A fresh train/validation scan every epoch exercises multi-pass access.
            heights = dict(checkpoint.get("mean_height_by_bin", {}))

            def step(epoch, rate):
                for row in samples("train"):
                    key = str(int(row["state"][0] // 25))
                    current = heights.get(key, 0.0)
                    heights[key] = current + rate * (row["next_state"][0] - current)
                heartbeat()
                errors = []
                for row in samples("validation"):
                    key = str(int(row["state"][0] // 25))
                    errors.append((row["next_state"][0] - heights.get(key, 0.0)) ** 2)
                return {"validation_loss": sum(errors) / len(errors)}, dict(heights)

            return step

        recipe = TrainingRecipe("binned-height", "Height table", "Predict height by bin.",
                                "grasp-telemetry-v1", "test.height.v1", prepare,
                                lambda table: {"mean_height_by_bin": table}, prepare_cuda=prepare)
        version = self.version(2)
        with patch.dict(REGISTERED, {recipe.id: recipe}):
            self.assertTrue(any(r["id"] == recipe.id for r in recipe_catalog()))
            job = self.queue.enqueue(version, recipe=recipe.id, epochs=2)
            self.assertTrue(run_once(self.queue, "table-worker"))
            first = self.queue.checkpoint(job["id"])
            self.assertEqual(first["schema"], recipe.schema)
            self.assertNotIn("weights", first)
            self.assertNotIn("inputs", first)
            self.assertGreater(len(first["mean_height_by_bin"]), 1)
            self.assertEqual(len(self.queue.metrics(job["id"])), 2)
            child = self.queue.enqueue(version, recipe=recipe.id, epochs=1, parent_job_id=job["id"])
            self.assertTrue(run_once(self.queue, "table-worker"))
            tuned = self.queue.checkpoint(child["id"])
            self.assertEqual(tuned["parent_job_id"], job["id"])
            self.assertGreater(tuned["mean_height_by_bin"]["0"], first["mean_height_by_bin"]["0"])
            self.assertEqual(self.queue.get(child["id"])["metrics"]["validation_samples"], 40)

    def test_invalid_jobs_do_not_enter_the_queue(self):
        v=self.version()
        for options in ({"epochs":0},{"parent_job_id":"missing"},{"recipe":"openvla-lora"},{"learning_rate":float("nan")}):
            with self.assertRaises(ValueError):
                self.queue.enqueue(v,**options)
        self.assertFalse(self.queue.jobs())

if __name__=="__main__":
    unittest.main()
