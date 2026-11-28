"""Check frozen learning contracts independently of the optional GPU/runtime."""
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_policy import world_learning_observation, predict_world_learning_trajectory
from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_protocol import commit, digest, layouts, prior_procedure, write_once

ROOT = Path(__file__).resolve().parents[1]


class WorldLearningPolicyTest(unittest.TestCase):
    def setUp(self):
        self.profile = json.loads((ROOT / "configs/robot_learning/policies/agentic_robotics/world_learning/world-learning.json").read_text())

    def test_independent_split_streams_and_write_once_commitment(self):
        split = layouts(self.profile)
        seeds = [world["seed"] for layouts_in_split in split.values() for world in layouts_in_split]
        self.assertEqual(len(set(seeds)), len(seeds))
        self.assertEqual(layouts(self.profile), split)
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            record = commit(self.profile, {"example": "reference"}, folder)
            sealed = record.pop("sha256")
            self.assertEqual(digest(record), sealed)
            with self.assertRaises(FileExistsError):
                write_once(folder / "commitment.json", {})

    def test_prior_card_is_pinned_and_only_development_procedure_is_projected(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            card = {"schema":"astra_experience_card_v1","status":"verified","id":"repair-1",
                    "finding":"Acquire more visible target positions.","applicability":"Stationary yellow cube.",
                    "extra_evidence":"Private material outside the model prompt"}
            write_once(folder/"prior-skill.json",card)
            artifact = commit(self.profile,{},folder)
            self.assertEqual(artifact["prior_skill"]["source_sha256"],digest(card))
            self.assertNotIn("extra_evidence",prior_procedure(folder))
            card["status"] = "candidate"
            (folder/"prior-skill.json").write_text(json.dumps(card))
            with self.assertRaisesRegex(ValueError,"verified"):
                prior_procedure(folder)

    def test_observation_and_prediction_use_sensor_inputs_only(self):
        mask = {"min_red":90, "min_green":65, "max_blue_green_ratio":0.60, "min_green_red_ratio":0.58,
                "area_px":[4, 64]}
        rgb = np.zeros((20,40,3), np.uint8)
        rgb[4:8,8:12] = [200,160,20]
        q = np.array([0.2,0,0,0,0,0])
        obs = world_learning_observation(rgb,q,mask)
        np.testing.assert_allclose(obs, [.25,.3,.2])
        weights = {"mean":np.zeros(3),"scale":np.ones(3),"weights":np.zeros((4,5,6))}
        weights["weights"][1,:,0] = 2
        trajectory = predict_world_learning_trajectory(weights,obs)
        self.assertEqual(trajectory.shape,(5,6))
        np.testing.assert_allclose(trajectory[:,0],.5)
        with self.assertRaisesRegex(ValueError,"absent"):
            world_learning_observation(np.zeros_like(rgb),q,mask)
