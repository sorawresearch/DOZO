"""Slide fit on a planted Coulomb world: tracking noise must not reject it, a different holdout world must."""

import json
from pathlib import Path
import unittest

import numpy as np

from dozo.scenes.physics_calibration import fit_sliding

ROOT = Path(__file__).resolve().parents[1]
G = 9.81


def releases(rng, friction, holdout_friction, noise_m, exact_start=True):
    """Four fit and two holdout releases at 100 Hz, positions in metres with Gaussian tracking noise.

    A tracker measures the first position with the same noise as the rest. exact_start pins it to zero instead.
    """
    t = np.arange(37) * 0.01

    def track(name, split, mu):
        v0 = rng.uniform(0.7, 1.1)
        moving = np.minimum(t, v0 / (mu * G))
        x = v0 * moving - 0.5 * mu * G * moving**2 + rng.normal(0, noise_m, t.size)
        if exact_start:
            x[0] = 0.0
        return dict(id=name, split=split, time_s=t.round(6).tolist(), position_m=x.tolist())

    rows = [track(f"fit-{i}", "fit", friction) for i in range(4)]
    rows += [track(f"held-{i}", "holdout", holdout_friction) for i in range(2)]
    return dict(origin="simulated", source="planted Coulomb slide with tracking noise", trajectories=rows)


class SlideFitNoiseTest(unittest.TestCase):
    def setUp(self):
        self.settings = json.loads((ROOT / "configs/simulation/worlds.json").read_text())["slide_fit"]

    def test_stop_before_first_observation_does_not_identify_friction(self):
        observations = releases(np.random.default_rng(7), 0.4, 0.4, 0.0)
        fit = observations["trajectories"][0]
        for direction in (-1, 1):
            fit.update(time_s=[0.3 * i for i in range(11)], position_m=[0] + [direction * 0.0204] * 10)
            with self.assertRaisesRegex(ValueError, "deceleration"):
                fit_sliding(observations, self.settings)

    def test_holdout_stopping_distance_alone_cannot_validate_friction(self):
        observations = releases(np.random.default_rng(7), 0.4, 0.4, 0.0)
        rows = observations["trajectories"]
        holdout = rows[-1]
        observations["trajectories"] = [rows[0], holdout]

        def sample(dt, mu):
            t = np.arange(7) * dt
            moving = np.minimum(t, 0.9 / (mu * G))
            x = 0.9 * moving - 0.5 * mu * G * moving**2
            holdout.update(time_s=t.tolist(), position_m=x.tolist())

        sample(0.2, 0.4)
        self.assertTrue(fit_sliding(observations, self.settings)["accepted"])
        # At 0.14 s the frozen model still predicts movement despite the observed plateau.
        for dt, jitter in ((0.2, 0.0), (0.2, 1e-5), (0.14, 0.0)):
            with self.subTest(dt=dt, jitter=jitter):
                sample(dt, 0.8)
                holdout["position_m"][2] += jitter
                with self.assertRaisesRegex(ValueError, "deceleration"):
                    fit_sliding(observations, self.settings)

    def test_holdout_suffix_cannot_change_initial_state(self):
        observations = releases(np.random.default_rng(7), 0.4, 0.4, 0.0)
        baseline = fit_sliding(observations, self.settings)
        self.assertTrue(baseline["accepted"])
        positions = observations["trajectories"][-1]["position_m"]
        for i in range(self.settings["initialization_samples"], len(positions)):
            positions[i] += 0.01
        disturbed = fit_sliding(observations, self.settings)
        self.assertEqual(baseline["sliding_friction"], disturbed["sliding_friction"])
        self.assertEqual(baseline["per_trajectory"][-1]["initial_speed_m_s"],
                         disturbed["per_trajectory"][-1]["initial_speed_m_s"])
        self.assertAlmostEqual(disturbed["per_trajectory"][-1]["rmse_m"], 0.01, places=6)
        self.assertFalse(disturbed["accepted"])

    def test_half_millimetre_tracking_noise_keeps_a_matched_world(self):
        # At 100 Hz the default three samples span just 20 ms. Reserve 8 samples for noisy speed estimates.
        self.settings["initialization_samples"] = 8
        for exact_start in (True, False):
            rng = np.random.default_rng(5)
            for _ in range(20):
                mu = rng.uniform(0.3, 0.7)
                fit = fit_sliding(releases(rng, mu, mu, 0.0005, exact_start), self.settings)
                self.assertTrue(fit["accepted"], (exact_start, fit["per_trajectory"]))
                self.assertAlmostEqual(fit["sliding_friction"], mu, delta=0.02 * mu)

    def test_holdout_world_with_other_friction_is_rejected(self):
        rng = np.random.default_rng(6)
        for noise, exact_start in ((0.0001, True), (0.0005, True), (0.0005, False)):
            for sign in (-1, 1) * 10:
                mu = rng.uniform(0.3, 0.7)
                fit = fit_sliding(releases(rng, mu, mu * (1 + 0.2 * sign), noise, exact_start), self.settings)
                self.assertFalse(fit["accepted"], (mu, sign, noise, exact_start))
                self.assertAlmostEqual(fit["sliding_friction"], mu, delta=0.02 * mu)


if __name__ == "__main__":
    unittest.main()
