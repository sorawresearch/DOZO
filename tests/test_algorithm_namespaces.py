"""Exercise canonical launch paths and numerical checkpoint contracts after the track move."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from dozo.robot_learning.world_models.residual_linear.residual_linear_dynamics import RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT, predict_residual_linear, prepare_linear


ROOT = Path(__file__).resolve().parents[1]


class AlgorithmNamespaceTests(unittest.TestCase):
    def run_python(self, *args):
        # A workstation launcher can start in a run directory outside the source checkout.
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(
                [sys.executable, *args], cwd=directory, capture_output=True, text=True,
                env={**os.environ, "PYTHONPATH": str(ROOT)}, timeout=30,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_scripted_episode_from_an_external_run_directory(self):
        after = self.run_python("-m", "dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example",
                                "--provider", "scripted")
        *events, result = after.splitlines()
        feedback = [item["data"] for item in map(json.loads, events) if item["event"] == "feedback"]
        self.assertEqual(feedback, [{"hit": False}, {"hit": True}])
        self.assertEqual(result, "('target_verified', 2)")

    def test_grasp_launcher_can_be_inspected_without_native_dependencies(self):
        module = "dozo.robot_learning.policies.agentic_robotics.grasp_target"
        self.run_python("-c", f"from {module} import main; assert callable(main)")
        self.assertIn("Overhead RGB observation", self.run_python("-m", module, "--help"))



class DynamicsCheckpointTests(unittest.TestCase):
    def test_invalid_resume_rejects_weights_before_reading_dataset(self):
        with self.assertRaisesRegex(ValueError, "weight rows"):
            prepare_linear(RESIDUAL_LINEAR_GRASP, lambda: self.fail("unexpected dataset read"), {"weights": []}, lambda: None)

    def test_native_axis_count_and_invalid_weight_matrices(self):
        for spec in (RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT):
            state = [0.25] * len(spec.components)
            action = state if spec.use_control else None
            checkpoint = {"recipe": spec.name, "schema": spec.schema, "weights": spec.weights()}
            self.assertEqual(predict_residual_linear(checkpoint, state, spec.dt_scale_s, action), state)
            wrong_shapes = [spec.weights()[:-1], [row[:-1] for row in spec.weights()], spec.weights()]
            wrong_shapes[-1][0][0] = float("nan")
            for weights in wrong_shapes:
                with self.subTest(recipe=spec.name), self.assertRaises(ValueError):
                    predict_residual_linear({**checkpoint, "weights": weights}, state, spec.dt_scale_s, action)


if __name__ == "__main__":
    unittest.main()
