"""Pin real-shaped authored observations, keep episode splits intact, and reject modified inputs."""
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

from dozo.data.integrity import IntegrityError
from dozo.training.vla_runs import pin_scene_recording, file_digest, catalog
from dozo.robot_learning.policies.vla.openvla.openvla_finetune import openvla_dataset
from dozo.scenes.action_schema import ACTION_SCHEMA
from dozo.scenes.tasks import SweepLeftReturn


class SceneTrainingTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.run_id = "scene-run-" + "a" * 32
        self.scene_id = "scene-" + "b" * 64
        self.source = self.root / "var/dozo/scenes/runs" / self.run_id
        (self.source / "episodes").mkdir(parents=True)
        self.job = self.root / "training"
        self.inputs = self.job / "inputs"
        self.inputs.mkdir(parents=True)
        self.manifest = {"schema_version": 1, "scene_id": self.scene_id, "scene_revision": self.scene_id[6:],
                         "action_schema": ACTION_SCHEMA, "instruction": SweepLeftReturn.instruction, "episodes": []}
        for i, split in enumerate(("train", "validation")):
            rgb = np.zeros((4, 6, 8, 3), dtype=np.uint8)
            rgb[:, 0, 0] = (12, 34, 56)
            action = np.full((4, 7), .01 + i)
            action[:, 6] = -1
            name = f"episodes/episode_{i}.npz"
            np.savez_compressed(self.source/name, rgb=rgb, action=action)
            self.manifest["episodes"].append(dict(id=f"episode_{i}", split=split, frames=4, file=name,
                                                  sha256=file_digest(self.source / name)))
        self.publish()

    def publish(self):
        path = self.source / "demonstrations.json"
        path.write_text(json.dumps(self.manifest))
        (self.source / "job.json").write_text(json.dumps(dict(id=self.run_id, state="completed", mode="demonstrate",
            scene_id=self.scene_id, scene_revision=self.scene_id[6:], demonstrations_sha256=file_digest(path))))

    def test_scene_snapshot_and_action_alignment(self):
        cfg = {**catalog()[1]["openvla-scene-lora"],
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        (self.source / "episodes/episode_0.npz").unlink()
        ds = openvla_dataset(cfg, self.job)
        image, target, _ = ds.read(ds.samples("validation")[0])
        self.assertEqual(image.getpixel((0, 0)), (12, 34, 56))
        self.assertEqual(target.tolist(), [1.01] * 6 + [-1.0])
        self.assertEqual(ds.stats["q99"][:6], [.01] * 6)
        self.assertTrue(set(ds.samples("train")).isdisjoint(ds.samples("validation")))
        ds.verify_sources()
        (self.inputs / "episodes/episode_1.npz").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "changed"):
            ds.verify_sources()

    def test_training_rejects_labels_that_disagree_with_the_trace_digest(self):
        self.manifest["episodes"][0]["action_sha256"] = "0" * 64
        self.publish()
        cfg = {**catalog()[1]["openvla-scene-lora"],
               "scene_input": pin_scene_recording(self.root, self.run_id, self.inputs)}
        with self.assertRaisesRegex(ValueError, "measured demonstration actions"):
            openvla_dataset(cfg, self.job)

    def test_changed_episode_not_accepted(self):
        (self.source / "episodes/episode_1.npz").write_bytes(b"modified")
        with self.assertRaises(IntegrityError):
            pin_scene_recording(self.root, self.run_id, self.inputs)

    def test_refuse_non_episode_path_and_incomplete_recording(self):
        self.manifest["episodes"][0]["file"] = "../other.npz"
        self.publish()
        with self.assertRaises(IntegrityError):
            pin_scene_recording(self.root, self.run_id, self.inputs)
        (self.source / "job.json").write_text('{"state":"running"}')
        with self.assertRaises(ValueError):
            pin_scene_recording(self.root, self.run_id, self.inputs)
