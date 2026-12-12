"""Exercise configuration changes through the store, queue, worker and persistent records."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.data import DatasetStore
from dozo.core.research_config import CONFIG_PATH, ArchivedConfigError, ConfigChanged, ConfigError, archived_config, research_config
from dozo.core.research_config import save_research_defaults
from dozo.training import TrainingQueue
from numerical_gpu_fixture import gpu_double
from dozo.training.worker import run_once


class ResearchSettingsTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.path = self.root / "research.json"
        self.doc = json.loads(CONFIG_PATH.read_text())
        self.doc["dataset"].update(preview_page_size=1, max_preview_page_size=2, max_sources=2)
        self.doc["training"].update(default_epochs=2, max_epochs=3, default_learning_rate=0.15,
                                    finetune_learning_rate=0.04, workers=1)
        self.write()
        path_patch = patch("dozo.core.research_config.CONFIG_PATH", self.path)
        path_patch.start()
        self.addCleanup(path_patch.stop)

    def write(self):
        self.path.write_text(json.dumps(self.doc))

    def source(self, i):
        run = str(i)
        folder = self.root / run
        folder.mkdir()
        (folder / "result.json").write_text('{"status":"grasp_passed"}')
        rows = [dict(sim_time=t / 10, lift_mm=i+t, pads=2, table=False) for t in range(4)]
        (folder / "trajectory.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows))
        return dict(id=run, simulator="isaac", task="yellow_cube_grasp", state="finished"), folder

    @gpu_double()
    def test_revision_fences_and_pinned_parameters(self):
        cfg = research_config()
        store, queue = DatasetStore(self.root), TrainingQueue(self.root)
        version = store.create("Trial", [self.source(1), self.source(2)])
        self.assertEqual(cfg.public(), archived_config(self.root, version["config_revision"]))
        self.assertEqual(len(store.preview(version["id"])["preview"]), 1)
        with self.assertRaisesRegex(ValueError, "page size"):
            store.preview(version["id"], limit=3)
        base = queue.enqueue(version["id"])
        self.assertEqual((base["epochs"], base["learning_rate"], base["config_revision"]), (2, 0.15, cfg.revision))
        self.assertTrue(run_once(queue, "before-edit"))
        child = queue.enqueue(version["id"], parent_job_id=base["id"])
        self.assertEqual(child["learning_rate"], 0.04)
        with self.assertRaisesRegex(ValueError, "epochs"):
            queue.enqueue(version["id"], epochs=4)
        queue.heartbeat("before-edit")
        self.doc["training"].update(default_epochs=1, default_learning_rate=0.2)
        self.write()
        self.assertNotEqual(research_config().revision, cfg.revision)
        with self.assertRaises(ConfigChanged):
            queue.claim("before-edit")
        fresh = TrainingQueue(self.root)
        self.assertEqual(fresh.health()["online_workers"], 0)
        self.assertTrue(run_once(fresh, "after-edit"))
        self.assertEqual(fresh.checkpoint(child["id"])["config_revision"], cfg.revision)
        self.assertEqual(fresh.get(child["id"])["epoch"], 2)
        self.assertEqual(archived_config(self.root, cfg.revision)["training"]["default_epochs"], 2)
        self.assertEqual(fresh.enqueue(version["id"])["epochs"], 1)

    def test_missing_revision_blocks_direct_reads_claims_and_resubmission(self):
        store, queue = DatasetStore(self.root), TrainingQueue(self.root)
        version = store.create("Source", [self.source(1)])
        job = queue.enqueue(version["id"])
        self.assertEqual(job["config_revision"], version["config_revision"])
        (self.root / "var/dozo/config/research" / (job["config_revision"] + ".json")).unlink()
        for read in (lambda: store.get(version["id"]), store.list, lambda: queue.get(job["id"]),
                     lambda: queue.claim("worker"), lambda: queue.enqueue(version["id"]), lambda: queue.retry(job["id"])):
            with self.assertRaises(ArchivedConfigError):
                read()
        self.assertEqual(TrainingQueue(self.root).health()["counts"], {"failed": 1})

    def test_bad_archive_isolated_across_claim_training_and_retry(self):
        from dozo.training import worker
        from dozo.core.node_policy import read_policy, save_policy
        version = DatasetStore(self.root).create("Old", [self.source(1)])
        original = TrainingQueue(self.root).enqueue(version["id"])
        self.doc["training"]["default_epochs"] = 1
        self.write()
        queue = TrainingQueue(self.root)
        old_data = queue.enqueue(version["id"])
        fresh = DatasetStore(self.root).create("Fresh", [self.source(2)])
        healthy = queue.enqueue(fresh["id"])
        archive = self.root / "var/dozo/config/research" / (original["config_revision"] + ".json")
        saved = archive.rename(self.root / "original.json")
        save_policy(self.root, read_policy(self.root)["revision"], {"cpu_keep_warm_s": 0, "studio_idle_s": 2})
        with patch.object(worker, "shutdown_requested", return_value=lambda: False):
            worker.consume(self.root, queue.config.revision, "worker")
        reopened = TrainingQueue(self.root)
        self.assertEqual(reopened.health()["counts"], {"failed": 2, "completed": 1})
        ended = reopened.terminal_events(0)
        self.assertEqual([(event["id"], event["state"]) for event in ended],
                         [(original["id"], "failed"), (old_data["id"], "failed"), (healthy["id"], "completed")])
        self.assertEqual(reopened.terminal_events(ended[-1]["at"]), ended[-1:])
        for rows in (reopened.jobs(), reopened.overview()["jobs"], reopened.compute_jobs(0)):
            by_id = {job["id"]: job for job in rows}
            for job in (original, old_data):
                failed = by_id[job["id"]]
                self.assertEqual((failed["state"], failed["attempts"], failed["worker_id"]), ("failed", 1, None))
                self.assertIn("recorded research settings", failed["error"])
            self.assertIn("missing", by_id[original["id"]]["archive_error"])
            self.assertEqual(by_id[healthy["id"]], reopened.get(healthy["id"]))
        self.assertEqual(reopened.overview((True, [healthy["id"]]))["jobs"], [reopened.get(healthy["id"])])
        with self.assertRaises(ArchivedConfigError):
            reopened.detail(original["id"])
        saved.rename(archive)
        for job in (original, old_data):
            reopened.retry(job["id"])
            self.assertTrue(run_once(reopened, "replacement"))
            detail = reopened.detail(job["id"])
            self.assertEqual([event["event"] for event in detail["events"]],
                             ["submitted", "claimed", "failed", "retried", "claimed", "completed"])
            self.assertEqual(detail["events"][2]["worker"], "worker")
            self.assertEqual(detail["config_revision"], job["config_revision"])
            self.assertIsNone(detail["error"])
        events = reopened.terminal_events(0)
        self.assertEqual(events[:3], ended)
        self.assertEqual([event["attempt"] for event in events[3:]], [2, 2])

    @gpu_double()
    def test_archive_lost_after_cuda_claim_fails_only_the_current_owner(self):
        from dozo.training import worker
        queue = TrainingQueue(self.root)
        version = DatasetStore(self.root).create("Source", [self.source(1)])
        parent = queue.enqueue(version["id"])
        self.assertTrue(run_once(queue, "cpu"))
        child = queue.enqueue(version["id"], parent_job_id=parent["id"])
        queue.claim("gpu", device="CUDA", identity=child["id"])
        archive = self.root / "var/dozo/config/research" / (child["config_revision"] + ".json")
        archive.unlink()
        for owner, expected in (("stale", "running"), ("gpu", "failed")):
            args = ["worker", "--root", str(self.root), "--cuda-job", child["id"], "--owner", owner]
            with patch.object(worker.sys, "argv", args):
                worker.main()
            self.assertEqual(queue.health()["counts"], {"completed": 1, expected: 1})

    def test_unavailable_current_config_cannot_fail_a_queued_job(self):
        queue = TrainingQueue(self.root)
        job = queue.enqueue(DatasetStore(self.root).create("Source", [self.source(1)])["id"])
        before = queue.detail(job["id"])
        self.path.unlink()
        with self.assertRaises(ConfigError):
            run_once(queue, "worker")
        self.write()
        self.assertEqual(queue.detail(job["id"]), before)

    def test_concurrent_manual_saves_and_overlay_survives_base_updates(self):
        original = research_config()
        original.pin(self.root)
        def save(epochs):
            try:
                return save_research_defaults(original.revision, {"training": {"default_epochs": epochs}})
            except ConfigChanged:
                return None
        with ThreadPoolExecutor(max_workers=2) as pool:
            accepted = [s for s in pool.map(save, (1, 3)) if s]
        self.assertEqual(len(accepted), 1)
        current = research_config()
        self.assertEqual(current, accepted[0])
        self.assertEqual(archived_config(self.root, original.revision), original.public())
        overlay = self.path.with_name("workbench.overrides.json")
        self.assertEqual(json.loads(overlay.read_bytes()), {"training": {"default_epochs": current.training.default_epochs}})
        self.doc["ui"]["jobs_poll_ms"] += 100
        self.write()
        refreshed = research_config()
        self.assertEqual(refreshed.training.default_epochs, current.training.default_epochs)
        self.assertEqual(refreshed.ui.jobs_poll_ms, self.doc["ui"]["jobs_poll_ms"])
        for invalid_change in ({"network": {}}, {"training": {"workers": 99}}, {"training": {"default_epochs": 99}},
                      {"ui": {"jobs_poll_ms": 1}}, {"loader": {"pin_memory": 1}}, {"dataset": {"validation_fraction": 1}}):
            with self.assertRaises((ValueError, TypeError)):
                save_research_defaults(refreshed.revision, invalid_change)
            self.assertEqual(research_config(), refreshed)
        restored = save_research_defaults(refreshed.revision, {"training": {"default_epochs": original.training.default_epochs}})
        self.assertEqual(restored.training, original.training)
        self.assertEqual(json.loads(overlay.read_bytes()), {})

    def test_missing_invalid_and_corrupt_history(self):
        cfg = research_config()
        self.path.write_text(self.path.read_text().replace('"max_sources": 2', '"max_sources": 2, "max_sources": 3'))
        with self.assertRaisesRegex(ConfigError, "duplicate"):
            research_config()
        self.doc["dataset"]["preview_page_size"] = 1000
        self.write()
        with self.assertRaisesRegex(ConfigError, "preview"):
            research_config()
        self.doc["dataset"]["preview_page_size"] = True
        self.write()
        with self.assertRaisesRegex(ConfigError, "preview_page_size"):
            research_config()
        self.doc["dataset"]["preview_page_size"] = 1
        self.doc["training"]["default_recipe"] = "absent"
        self.write()
        with self.assertRaisesRegex(ConfigError, "default_recipe"):
            research_config()
        self.doc["training"]["default_recipe"] = cfg.training.default_recipe
        self.write()
        cfg.pin(self.root)
        archive = self.root / "var/dozo/config/research" / (cfg.revision + ".json")
        archive.chmod(0o600)
        archive.write_bytes(b"{}")
        with self.assertRaisesRegex(ConfigError, "SHA-256"):
            cfg.pin(self.root)
        self.path.unlink()
        with self.assertRaises(ConfigError):
            research_config()
