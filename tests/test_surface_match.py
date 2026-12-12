"""Capture surface check on a small cuboid: a depth sample behind the visible faces must not match."""

import math
import unittest

from dozo.scenes.world_geometry import _world, surface_match

TOLERANCE_M = 0.008


def looking_at(eye, target):
    """Base-from-color for an optical frame at eye, in metres: z towards the target, x right and y down."""
    z = [b - a for a, b in zip(eye, target)]
    norm = math.hypot(*z)
    z = [v / norm for v in z]
    x = [z[1], -z[0], 0.0]
    norm = math.hypot(*x)
    x = [v / norm for v in x]
    y = [z[1]*x[2] - z[2]*x[1], z[2]*x[0] - z[0]*x[2], z[0]*x[1] - z[1]*x[0]]
    return [[x[i], y[i], z[i], eye[i]] for i in range(3)] + [[0, 0, 0, 1]]


class SurfaceMatchTest(unittest.TestCase):
    def setUp(self):
        self.scene = {"assets": {"arm": {"kind": "robot", "size_m": [0.1, 0.1, 0.3]},
                                 "block": {"kind": "box", "size_m": [0.02, 0.03, 0.02]}}}
        robot = dict(id="arm", asset_id="arm", position_m=[0, 0, 0], rotation_deg=[0, 0, 0], scale=[1, 1, 1])
        self.block = dict(id="block", asset_id="block", position_m=[0.255, 0.01, 0], rotation_deg=[0, 0, 25],
                          scale=[1, 1, 1])
        self.roles = {"robot_id": robot, "target_id": self.block}
        self.eye = [0.41, 0.52, 0.50]
        # The camera sees the top face. The annotated pixel lies on it, away from the centre.
        self.visible = _world(self.block, [0.004, -0.006, 0.02])
        self.range_m = math.dist(self.eye, self.visible)

    def check(self, bias_m, eye=None):
        """Surface check of the annotated pixel with its depth displaced along the camera ray."""
        eye = eye or self.eye
        capture = dict(origin="simulated", base_from_color=looking_at(eye, self.visible),
                       target_color_xyz_m=[0.0, 0.0, math.dist(eye, self.visible) + bias_m])
        return surface_match(self.scene, self.roles, capture, TOLERANCE_M)

    def test_error_grows_with_depth_bias_through_and_behind_the_cuboid(self):
        exact = self.check(0.0)
        self.assertEqual(exact["status"], "simulated_surface_match")
        self.assertAlmostEqual(exact["surface_error_m"], 0.0, delta=1e-9)
        for direction in (1, -1):
            errors = [self.check(direction * bias)["surface_error_m"]
                      for bias in (0.0, 0.002, 0.005, 0.010, 0.015, 0.020, 0.030, 0.040)]
            self.assertEqual(errors, sorted(errors), direction)
            self.assertEqual(len(set(errors)), len(errors), direction)
        # A sample a few millimetres under the face is still within tolerance.
        self.assertEqual(self.check(0.005)["status"], "simulated_surface_match")
        # Deep inside, near the hidden faces, and just behind the cuboid: none of these is on what the camera saw.
        for bias in (0.015, 0.020, 0.030):
            self.assertEqual(self.check(bias)["status"], "surface_mismatch", bias)
        self.assertGreater(self.check(0.015)["surface_error_m"], 0.009)

    def test_camera_inside_the_target_is_refused(self):
        inside = _world(self.block, [0.0, 0.0, 0.01])
        with self.assertRaisesRegex(ValueError, "inside the target"):
            self.check(0.0, eye=inside)


if __name__ == "__main__":
    unittest.main()
