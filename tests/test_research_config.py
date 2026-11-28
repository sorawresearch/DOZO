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

    def test_missing_revision_blocks_reads_claims_and_resubmission(self):
        store, queue = DatasetStore(self.root), TrainingQueue(self.root)
        version = store.create("Source", [self.source(1)])
        job = queue.enqueue(version["id"])
        self.assertEqual(job["config_revision"], version["config_revision"])
        (self.root / "var/dozo/config/research" / (job["config_revision"] + ".json")).unlink()
        for read in (lambda: store.get(version["id"]), store.list, lambda: queue.get(job["id"]),
                     queue.jobs, lambda: queue.claim("worker"), lambda: queue.enqueue(version["id"])):
            with self.assertRaises(ArchivedConfigError):
                read()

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
