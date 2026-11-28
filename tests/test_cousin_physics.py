"""Native-observation calibration, geometry/material versioning and split integrity."""

from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from dozo.scenes.physics_calibration import fit_sliding
from dozo.scenes.store import SceneStore
from dozo.scenes.worlds import WorldStore

ROOT = Path(__file__).resolve().parents[1]
SAMPLE = ROOT / "workbench/handbook/examples/world-transfer"


class CousinPhysicsTest(unittest.TestCase):
    def setUp(self):
        self.observations = json.loads((SAMPLE / "sliding-tracks.json").read_text())
        self.settings = json.loads((ROOT / "configs/simulation/worlds.json").read_text())["slide_fit"]

    def test_native_release_fit_and_holdout_leakage(self):
        result = fit_sliding(self.observations, self.settings)
        self.assertTrue(result["accepted"])
        self.assertAlmostEqual(result["sliding_friction"], .48, delta=.015)
        self.assertLess(result["holdout_rmse_m"], .001)
        bad = deepcopy(self.observations)
        bad["trajectories"][-1]["position_m"][-8:] = [0.] * 8
        disturbed = fit_sliding(bad, self.settings)
        self.assertFalse(disturbed["accepted"])
        self.assertEqual(result["sliding_friction"], disturbed["sliding_friction"])
        duplicate = dict(self.observations["trajectories"][0], id="relabelled", split="holdout")
        with self.assertRaisesRegex(ValueError, "same trajectory"):
            fit_sliding(dict(self.observations, trajectories=[self.observations["trajectories"][0], duplicate]), self.settings)

    def test_real_pendulum_fits_independent_measured_cycles(self):
        from dozo.scenes.pendulum_calibration import fit_pendulum
        data = json.loads((SAMPLE / "pendulum-tracks.json").read_text())
        config = json.loads((ROOT / "configs/simulation/worlds.json").read_text())["pendulum_fit"]
        result = fit_pendulum(data, config)
        self.assertTrue(result["accepted"])
        self.assertEqual(result["origin"], "measured")
        self.assertAlmostEqual(result["effective_length_m"], .33, delta=.01)
        self.assertLess(result["holdout_period_rmse_s"], .002)
        tampered = deepcopy(data)
        tampered["trajectories"][-1]["time_s"] = [t*1.18 for t in data["trajectories"][-1]["time_s"]]
        tampered["reference_length_m"] = .8
        bad = fit_pendulum(tampered, config)
        self.assertEqual(bad["effective_length_m"], result["effective_length_m"])
        self.assertFalse(bad["accepted"])

    def test_bounce_native_inverse_dynamics_and_split_leakage(self):
        import importlib.util
        if not importlib.util.find_spec("mujoco"):
            self.skipTest("requires the native MuJoCo runtime")
        from dozo.scenes.physics_calibration import fit_contact
        config = json.loads((ROOT / "configs/simulation/worlds.json").read_text())
        data = json.loads((SAMPLE / "contact-tracks.json").read_text())
        result = fit_contact(data, config)
        self.assertTrue(result["accepted"])
        bounce = result["bounce"]
        self.assertAlmostEqual(bounce["native"]["readback_solref"][1], .32, delta=.015)
        self.assertLess(bounce["native"]["holdout_apex_rmse_m"], .001)
        self.assertGreater(bounce["native"]["baseline_holdout_apex_rmse_m"], .01)
        broken = deepcopy(data)
        # Alter only a held-out trial after impact. There is still a valid rebound
        # to measure but its energy is inconsistent with the fitted surface.
        release = broken["bounce"]["trajectories"][-1]
        release["height_m"] = [h*2.5 if t > .18 else h for h,t in zip(release["height_m"],release["time_s"])]
        rejected = fit_contact(broken, config)
        self.assertEqual(rejected["bounce"]["native"]["pair_solref"], bounce["native"]["pair_solref"])
        self.assertFalse(rejected["accepted"])
        dup = dict(data["bounce"]["trajectories"][0], id="renamed", split="holdout")
        with self.assertRaisesRegex(ValueError, "repeated drop"):
            fit_contact(dict(data, bounce=dict(data["bounce"], trajectories=[data["bounce"]["trajectories"][0],dup])), config)

    def test_cousin_snapshot_copies_contact_lighting_appearance_and_geometry(self):
        import base64
        with TemporaryDirectory() as root:
            scenes, worlds = SceneStore(root), WorldStore(root, "legacy")
            raw = json.loads((SAMPLE / "scene.json").read_text())
            scene = scenes.save(dict(name="native",objects=raw["objects"]))
            robot = next(o for o in scene["objects"] if o["asset_id"] == "roarm-m3")
            cube = next(o for o in scene["objects"] if o["asset_id"] == "cube")
            capture = json.loads((SAMPLE/"metadata.json").read_text())
            for channel in ("rgb","depth"):
                capture[channel+"_png"] = base64.b64encode((SAMPLE/(channel+".png")).read_bytes()).decode()
            body = dict(capture=capture, name="native variants", robot_id=robot["id"], target_id=cube["id"],
                        support_id="@ground", task_id="roarm.grasp-yellow-cube-hold.v1",
                        variation_profile="tabletop-cousins-v1", physics_observations=self.observations,
                        seed=42,count=2,offset_xy_m=.006)
            family = worlds.create(scene, body)
            variant = family["worlds"][1]
            self.assertTrue(variant["accepted"])
            self.assertNotIn("cousin", family["worlds"][0])
            other = worlds.create(scene, dict(body,count=3))
            self.assertEqual(variant, other["worlds"][1])
            self.assertNotEqual(variant["cousin"], family["worlds"][2]["cousin"])
            self.assertNotIn("environment", scenes.get(scene["id"]))
            draft = worlds.candidate_scene(family["id"], variant["id"])
            draft["copy_from"] = draft.pop("base_scene")
            saved = scenes.save(draft)
            worlds.bind(family["id"], "materialized", {"world_id":variant["id"],"scene_id":saved["id"]},1)
            env = saved["environment"]
            self.assertEqual(env["support_contact"]["sliding_friction"],family["physics_calibration"]["sliding_friction"])
            obj = next(o for o in saved["objects"] if o["id"] == cube["id"])
            self.assertEqual(obj["color"], variant["cousin"]["target_color"])
            self.assertEqual(obj["scale"], variant["cousin"]["target_scale"])
            self.assertEqual(obj["rotation_deg"][2], variant["cousin"]["target_yaw_deg"])
            edited = scenes.save(dict(name="renamed",objects=saved["objects"],base_scene=saved["id"]))
            self.assertEqual(edited["environment"],env)
            with self.assertRaises(ValueError):
                scenes.save(dict(name="bad",objects=saved["objects"],environment={"light_gain":float("nan")}))
