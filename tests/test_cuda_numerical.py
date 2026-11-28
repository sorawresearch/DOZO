"""Compare the deployed CUDA optimizer with the CPU reference on both channel shapes."""
import unittest

from dozo.training import numerical_cuda
from dozo.robot_learning.world_models.residual_linear.residual_linear_dynamics import RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT, prepare_linear


class NumericalCudaTest(unittest.TestCase):
    def test_cuda_updates_and_losses_match_reference(self):
        try:
            import torch
        except ImportError:
            self.skipTest("CUDA PyTorch runtime required")
        if not torch.cuda.is_available():
            self.skipTest("Physical CUDA device required")
        for spec in (RESIDUAL_LINEAR_GRASP, RESIDUAL_LINEAR_JOINT):
            with self.subTest(channel=spec.channel):
                d = len(spec.components)
                rows = [dict(state=[i * 0.1] * d, next_state=[i * 0.12] * d,
                             dt_s=0.05, split="validation" if i == 3 else "train", **(
                                 {"action": [0.2] * d} if spec.use_control else {})) for i in range(4)]
                initial = {"weights": [[0.005] * len(spec.inputs) for _ in range(d)]}
                reference = prepare_linear(spec, lambda: iter(rows), initial, lambda: None)
                candidate = numerical_cuda.prepare(spec, lambda: iter(rows), initial, lambda: None)
                for epoch in range(3):
                    expected, weights = reference(epoch, 0.1)
                    scores, actual = candidate(epoch, 0.1)
                    self.assertGreater(scores.pop("cuda_peak_allocated_bytes"), 0)
                    for key in expected:
                        self.assertAlmostEqual(scores[key], expected[key], places=12)
                    for first, second in zip(weights, actual, strict=True):
                        for left, right in zip(first, second, strict=True):
                            self.assertAlmostEqual(left, right, places=12)


if __name__ == "__main__":
    unittest.main()
