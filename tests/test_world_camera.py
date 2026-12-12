"""Anchor calibrated rendering to independent pinhole projection and a native MuJoCo image."""

import importlib.util
import unittest

import numpy as np

from dozo.scenes.world_camera import CameraProjection, camera_spec, resized_intrinsics


def calibrated_spec():
    # Non-centred, non-square and skewed K catches implementations which only match vertical FOV.
    family = {
        "robot_id": "right", "capture_digest": "0"*64,
        "capture": {"device_id": "d455", "origin": "simulated", "calibration_id": "test",
                    "rgb": {"shape": [96, 160, 3]}, "intrinsics": [[128, 4, 67], [0, 111, 55], [0, 0, 1]],
                    "base_from_color": [[1,0,0,0], [0,-1,0,0], [0,0,-1,1], [0,0,0,1]]},
    }
    scene = {"objects": [{"id": "right", "position_m": [0.12, 0.17, 0], "rotation_deg": [0, 0, 90]}]}
    return camera_spec(family, scene)


class ProjectionTest(unittest.TestCase):
    def test_published_example_is_grounded_in_its_editor_scene(self):
        import base64
        import json
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from dozo.scenes.store import SceneStore
        from dozo.scenes.worlds import WorldStore

        sample = Path(__file__).resolve().parents[1] / "workbench/handbook/examples/world-transfer"
        capture = json.loads((sample / "metadata.json").read_text())
        for channel in ("rgb", "depth"):
            capture[channel + "_png"] = base64.b64encode((sample / (channel + ".png")).read_bytes()).decode("ascii")
        with TemporaryDirectory() as folder:
            root = Path(folder)
            scene, _ = SceneStore(root).library.save(json.loads((sample / "scene.json").read_text()))
            world = WorldStore(root, "legacy").create(scene, {
                "name": "Published simulator example", "robot_id": "arm", "target_id": "yellow",
                "support_id": "@ground", "task_id": "roarm.grasp-yellow-cube-hold.v1", "capture": capture,
            })
        self.assertTrue(world["worlds"][0]["accepted"])
        self.assertEqual(world["grounding"]["status"], "simulated_surface_match")
        self.assertAlmostEqual(world["grounding"]["surface_error_m"], 0.000262, delta=1e-6)
        self.assertEqual(camera_spec(world, scene)["rgb_size_px"], [640, 480])

    def test_pose_scaled_intrinsics_and_remap(self):
        spec = calibrated_spec()
        matrix = np.array(spec["world_from_color"])
        np.testing.assert_allclose(matrix[:3, 3], [0.12, 0.17, 1])
        np.testing.assert_allclose(matrix[:3, 0], [0, 1, 0], atol=1e-12)
        k = np.asarray(resized_intrinsics(spec, [320, 144]))
        np.testing.assert_allclose(k, [[256,8,134.5],[0,166.5,82.75],[0,0,1]])
        projection = CameraProjection(spec, [320, 144])
        expected = [182, 59]
        source = np.zeros((144, 320), np.uint16)
        ray = np.linalg.solve(k, [*expected, 1])
        focal = 144 / (2*np.tan(np.deg2rad(projection.fovy/2)))
        x, y = np.rint(ray[:2] * focal + [159.5,71.5]).astype(int)
        source[y, x] = 113
        self.assertEqual(projection.labels(source)[expected[1], expected[0]], 113)

    @unittest.skipUnless(importlib.util.find_spec("mujoco"), "MuJoCo optional native renderer")
    def test_actual_native_pixels_land_on_calibrated_ray(self):
        import mujoco
        spec = calibrated_spec()
        width, height = 160, 96
        proj = CameraProjection(spec, [width, height])
        optical = np.array([0.08, -0.05, 0.80, 1.])
        world = np.asarray(spec["world_from_color"]) @ optical
        def vector(row):
            return " ".join(str(n) for n in row)
        xml = f"""<mujoco><visual><headlight ambient="1 1 1" diffuse="0 0 0" specular="0 0 0"/></visual>
                 <worldbody><camera name="calibrated" pos="{vector(proj.eye)}"
                  xyaxes="{vector([*proj.right,*proj.up])}" fovy="{proj.fovy}"/>
                 <geom type="sphere" size="0.019" rgba="1 0 0 1" pos="{vector(world[:3])}"/>
                 </worldbody></mujoco>"""
        model = mujoco.MjModel.from_xml_string(xml)
        data = mujoco.MjData(model)
        mujoco.mj_forward(model, data)
        with mujoco.Renderer(model, width=width, height=height) as renderer:
            renderer.update_scene(data, camera="calibrated")
            image = proj.rgb(renderer.render())
        ys, xs = np.where((image[:,:,0] > 150) & (image[:,:,1] < 40))
        self.assertGreater(xs.size, 5)
        expected = np.asarray(spec["intrinsics"]) @ (optical[:3] / optical[2])
        np.testing.assert_allclose([xs.mean(),ys.mean()], expected[:2], atol=1.0)


if __name__ == "__main__":
    unittest.main()
