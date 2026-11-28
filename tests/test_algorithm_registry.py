"""Exercise an independently packaged RGB policy through the research catalog and decision boundary."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from importlib import import_module
import json
from pathlib import Path
from shutil import copytree, ignore_patterns
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from PIL import Image

from dozo.core.paths import CONFIG_DIR, PACKAGE_ROOT
from dozo.robot_learning import registry
from dozo.robot_learning.deployment.policy import load_policy
from dozo.robot_learning.training.finetune import finetune
from dozo.training import vla_runs


class RobotLearningRegistryTests(unittest.TestCase):
    def setUp(self):
        area = TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.root = Path(area.name)
        self.config = self.root / "configs"
        copytree(CONFIG_DIR, self.config, symlinks=True, ignore=ignore_patterns("*.local.json", "extensions"))
        example = PACKAGE_ROOT / "examples/policies/rgb_linear/extension.json"
        self.bundle = json.loads(example.read_bytes())

    def test_independent_wheel_is_discovered_and_used_by_training_and_inference(self):
        with ThreadPoolExecutor(2) as pool:
            paths = list(pool.map(lambda _: registry.register(self.bundle, self.config), range(2)))
        self.assertEqual(paths[0], paths[1])
        before = vla_runs.catalog(self.config)
        spec = before[1]["rgb-linear-scene"]["robot_policy"]
        self.assertEqual((spec["kind"], spec["direction"]), ("policy", "vla"))
        plugin = registry.implementation(spec)
        with patch.object(registry, "methods", return_value=registry.methods(self.config)):
            protocol = before[1]["rgb-linear-scene"]
            with patch.object(plugin, "finetune", return_value=None) as trainer:
                finetune(protocol, self.root)
                trainer.assert_called_once_with(protocol, self.root)
            checkpoint = self.root / "checkpoint"
            checkpoint.mkdir()
            (checkpoint / "rgb_linear.json").write_text(json.dumps({
                "weights": [[0.0] * 7] * 3 + [[0.01] + [0.0] * 5 + [-1.0]], "instruction": "move"}))
            image = Image.new("RGB", (8, 6))
            result = load_policy(protocol, self.root)(image, "move")
            self.assertEqual(result, {"action": [0.01] + [0.0] * 5 + [-1.0]})
            with self.assertRaisesRegex(ValueError, "deploy"):
                load_policy(protocol, self.root, physical=True)
            with self.assertRaisesRegex(ValueError, "saved release"):
                load_policy({**protocol, "robot_policy": {**spec, "version": "9.0.0"}}, self.root)
            for output in ([0] * 7, [True] * 7, [float("nan")] * 7, [0.0]):
                with self.subTest(output=output), patch.object(plugin, "load_policy", return_value=lambda *_: {"action": output}):
                    with self.assertRaises(ValueError):
                        load_policy(protocol, self.root)(image, "move")
        with self.assertRaisesRegex(ValueError, "installed release"):
            registry.external_entry({**spec, "version": "9.0.0"})
        other = deepcopy(self.bundle)
        other["training"]["steps"] += 1
        with self.assertRaisesRegex(ValueError, "different site registration"):
            registry.register(other, self.config)
        self.assertEqual(before[2], vla_runs.catalog(self.config)[2])

    def test_directions_capabilities_and_registered_modules(self):
        for name in ("agentic_robotics", "vla", "world_model", "evaluation"):
            self.assertFalse((PACKAGE_ROOT / name).is_dir(), name)
        catalog = registry.methods()
        self.assertEqual({row["direction"] for row in catalog.values()}, {"agentic_robotics", "vla", "world_action_model"})
        self.assertEqual(catalog["residual_linear"]["kind"], "world_model")
        self.assertEqual(catalog["wall-oss-1"]["capabilities"], [])
        self.assertEqual(vla_runs.benchmark_suites({"kind":"finetune", "scene_input": True, "policy_id":"rgb_linear"},
                                                  [{"id":"openvla-only", "input":"scene_demonstrations"}]), [])
        for module in (
            "policies.vla.openvla.openvla_inference",
            "policies.vla.pi05.pi05_adapter",
            "policies.agentic_robotics.world_learning.world_learning_agent",
            "world_models.residual_linear.residual_linear_dynamics",
        ):
            self.assertTrue(import_module("dozo.robot_learning." + module).__file__)
