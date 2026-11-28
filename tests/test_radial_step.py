"""Exercise the example plugin using the same manifest and numerical dispatcher as the API."""

import copy
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

import numpy as np

from dozo.integrations import adapters


EXAMPLE = Path(__file__).resolve().parents[1] / "examples/adapters/radial-step"


class RadialStepTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Load only the reviewed source; the development machine need not install the example wheel.
        spec = importlib.util.spec_from_file_location("dozo_radial_step", EXAMPLE / "dozo_radial_step.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cls.manifest = json.loads((EXAMPLE / "manifest.json").read_text())
        cls.runtime = adapters.Runtime("radial_step_v1", "dozo-radial-step==1.0.0", module.RadialStep)
        limits = json.loads((adapters.CONFIG_DIR / "project/adapter-registry.json").read_bytes())
        hook = patch.object(adapters, "profile", return_value=(limits, {cls.runtime.id: cls.runtime}))
        hook.start()
        cls.addClassCleanup(hook.stop)

    def run_sample(self, xyz, manifest=None):
        return adapters.predict(manifest or self.manifest, self.runtime.release, {"state": xyz})["action"]

    def test_deadband_uncapped_and_capped(self):
        for xyz, expected in (
            ([0, 0, 0], [0, 0, 0]),
            ([0.001, 0.001, 0], [0, 0, 0]),
            ([0, 0, -0.008], [0, 0, -0.003]),
            ([0.03, 0.04, 0], [0.006, 0.008, 0]),
            ([float(np.finfo(np.float32).max)] * 3, [0.01 / np.sqrt(3)] * 3),
        ):
            with self.subTest(xyz=xyz):
                np.testing.assert_allclose(self.run_sample(xyz), expected, rtol=1e-6, atol=1e-12)

    def test_exact_deadband_boundary_and_zero_gain(self):
        manifest = copy.deepcopy(self.manifest)
        manifest["parameters"]["deadband_m"] = 0.125
        self.assertEqual(self.run_sample([0, -0.125, 0], manifest), [0, 0, 0])
        manifest["parameters"]["gain"] = 0
        self.assertEqual(self.run_sample([1, 2, 3], manifest), [0, 0, 0])

    def test_manifest_rejects_incompatible_semantics(self):
        for side, name, key, value in (
            ("inputs", "state", "units", ["mm"] * 3),
            ("outputs", "action", "frame", "camera"),
            ("inputs", "state", "features", ["error_z", "error_y", "error_x"]),
        ):
            with self.subTest(side=side, key=key):
                manifest = copy.deepcopy(self.manifest)
                manifest[side][name][key] = value
                with self.assertRaises(ValueError):
                    adapters.validated(manifest)

    def test_wrong_shape_and_invalid_parameters(self):
        with self.assertRaises(ValueError):
            self.run_sample([0.01, 0.02])
        for key, value in (("deadband_m", -1), ("gain", True), ("gain", float("inf")), ("max_step_m", 0)):
            with self.subTest(key=key, value=value):
                manifest = copy.deepcopy(self.manifest)
                manifest["parameters"][key] = value
                with self.assertRaises(ValueError):
                    adapters.validated(manifest)
