"""Keep authored algorithm settings and published protocol inputs compatible."""
import json
from pathlib import Path
import unittest
from tempfile import TemporaryDirectory

from dozo.robot_learning.policies.agentic_robotics.profile import site_policy

from dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_transport import make_decider


CONFIGS = Path(__file__).resolve().parents[1] / "configs"


class AlgorithmProfileTests(unittest.TestCase):
    def test_track_profiles_are_authored_in_their_policy_directory(self):
        tracks = {
            "agentic_robotics": ("world-learning.json",),
            "vla": ("openvla.json", "finetune.json", "scene-finetune.json", "world-finetune.json"),
        }
        for track, profiles in tracks.items():
            for name in profiles:
                with self.subTest(track=track, profile=name):
                    policy = "openvla" if track == "vla" else "world_learning"
                    canonical = CONFIGS / "robot_learning/policies" / track / policy / name
                    self.assertTrue(canonical.is_file())
                    self.assertFalse(canonical.is_symlink())

    def test_model_provider_requires_operator_selection_before_a_request(self):
        profile = json.loads((CONFIGS / "robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json").read_text())
        self.assertIsNone(profile["model"])
        with self.assertRaisesRegex(ValueError, "Select a model"):
            make_decider(profile, "Select one", {}, {})

    def test_private_settings_override_policy_defaults(self):
        default = Path("robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json")
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / default.parent).mkdir(parents=True)
            (root / default).write_bytes((CONFIGS / default).read_bytes())
            self.assertIsNone(site_policy(root)["model"])
            (root / default.with_name("policy.local.json")).write_text('{"model":"new-site-vision"}')
            self.assertEqual(site_policy(root)["model"], "new-site-vision")

    def test_catalog_selects_existing_canonical_vla_profiles(self):
        recipes = json.loads((CONFIGS / "research/vla-monitor.json").read_text())["recipes"]
        for recipe in recipes:
            for field in ("config", "scene_profile"):
                if field in recipe:
                    with self.subTest(recipe=recipe["id"], field=field):
                        path = CONFIGS / recipe[field]
                        self.assertEqual(path.parent, CONFIGS / "robot_learning/policies/vla/openvla")
                        self.assertTrue(path.is_file())
