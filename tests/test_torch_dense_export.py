"""Prove the optional training-side exporter preserves a fitted float32 PyTorch model."""

import json
from pathlib import Path
import unittest

import numpy as np

try:
    import torch
except ImportError:
    torch = None

from dozo.integrations import adapters


@unittest.skipUnless(torch is not None, "PyTorch is an optional dependency of the export environment")
class DenseExportTests(unittest.TestCase):
    def setUp(self):
        from examples.adapters.export_torch_dense import export_dense

        self.export = export_dense
        self.contract = json.loads(
            (Path(__file__).resolve().parents[1] / "configs/integrations/cartesian-gain.json").read_bytes()
        )

    def test_matches_fitted_model_on_heldout_inputs(self):
        rng = torch.Generator().manual_seed(23)
        with torch.random.fork_rng(devices=[]):
            torch.manual_seed(16)
            net = torch.nn.Sequential(
                torch.nn.Linear(2, 4), torch.nn.ReLU(), torch.nn.Linear(4, 2, bias=False), torch.nn.Tanh()
            )
        training = torch.rand((48, 2), generator=rng) * 2 - 1
        targets = training * torch.tensor([0.5, -0.75])
        optimizer = torch.optim.SGD(net.parameters(), lr=0.1)
        for _ in range(20):
            optimizer.zero_grad()
            (net(training) - targets).square().mean().backward()
            optimizer.step()
        saved = self.export(net.eval(), self.contract)
        self.assertEqual(saved["kind"], "model")
        self.assertEqual(self.contract["kind"], "algorithm")
        weights = saved["parameters"]["layers"]
        self.assertEqual(np.shape(weights[0]["weights"]), (4, 2))
        self.assertEqual(np.shape(weights[1]["weights"]), (2, 4))
        self.assertEqual(weights[1]["bias"], [0.0, 0.0])
        self.assertEqual([layer["activation"] for layer in weights], ["relu", "tanh"])
        runtime = adapters.validated(saved)
        unseen = torch.rand((32, 2), generator=rng) * 2 - 1
        with torch.no_grad():
            expected = net(unseen).numpy()
        observed = [
            adapters.predict(saved, runtime.release, {"state": x.tolist()})["action"] for x in unseen
        ]
        np.testing.assert_allclose(observed, expected, atol=1e-6, rtol=1e-6)

    def test_linear_only_and_unsupported_semantics(self):
        linear = torch.nn.Linear(2, 2)
        self.assertEqual(
            self.export(linear, self.contract)["parameters"]["layers"][0]["activation"], "identity"
        )
        invalid = (
            torch.nn.Sequential(linear, torch.nn.Sigmoid()),
            torch.nn.Sequential(torch.nn.ReLU(), linear),
            torch.nn.Sequential(linear, torch.nn.ReLU(), torch.nn.Tanh()),
            torch.nn.Linear(2, 2, dtype=torch.float64),
            torch.nn.Linear(2, 3),
        )
        for net in invalid:
            with self.subTest(model=net):
                with self.assertRaises(ValueError):
                    self.export(net, self.contract)
        hook = linear.register_forward_hook(lambda layer, inputs, output: output + 1)
        try:
            with self.assertRaisesRegex(ValueError, "hooks"):
                self.export(linear, self.contract)
        finally:
            hook.remove()
