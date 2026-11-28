"""Exercise photographic carving and its independent geometric evidence."""
import copy
import json
import unittest

import numpy as np

from dozo.core.paths import CONFIG_DIR, EXAMPLES_DIR, PACKAGE_ROOT
from dozo.scenes.reconstruction import profile, reconstruct


class ReconstructionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bundle = json.loads((EXAMPLES_DIR / 'reconstruction/tabletop-capture.json').read_text())
        cls.assets = {a['id']:a for a in json.loads((CONFIG_DIR/'simulation/scene-studio.json').read_text())['assets']}

    def test_unfilled_physical_capture_template_cannot_issue_a_measured_receipt(self):
        template_path = PACKAGE_ROOT / "workbench/handbook/examples/world-transfer/charuco-settings.json"
        settings = json.loads(template_path.read_text())
        self.assertEqual(settings["origin"], "measured")
        bundle = {**self.bundle, "origin": settings["origin"], "source": settings["source"]}
        with self.assertRaisesRegex(ValueError, "capture provenance"):
            reconstruct(bundle, self.assets)

    def test_native_rgbd_reconstructs_hidden_position_size_and_surface(self):
        shapes = {}
        scene, receipt, mesh = reconstruct(self.bundle,self.assets,meshes=shapes)
        cube = scene['objects'][1]
        np.testing.assert_allclose(cube['position_m'],[.263,-.016,0],atol=.001)
        np.testing.assert_allclose(np.array(cube['scale'])*.020,[.020]*3,atol=.001)
        optical = receipt['objects'][0]
        self.assertTrue(receipt['heldout_pass'])
        self.assertTrue(optical['proxy_heldout_pass'])
        self.assertEqual(len(optical['heldout']),1)
        self.assertEqual(optical['fit_depth_views'],5)
        self.assertGreater(optical['mesh_faces'],100)
        self.assertLess(optical['heldout'][0]['depth_mae_m'],.004)
        self.assertIn(b'point3f[] points',mesh)
        self.assertEqual(len(shapes['yellow']['faces']),optical['mesh_faces'])

    def test_holdout_images_never_change_fitted_vertices(self):
        baseline = reconstruct(self.bundle,self.assets)
        adjusted = copy.deepcopy(self.bundle)
        # Bias the holdout camera motion without changing any fitting inputs.
        adjusted['views'][-1]['world_from_color'][0][3] += .04
        scene, receipt, mesh = reconstruct(adjusted,self.assets)
        self.assertEqual(scene['objects'],baseline[0]['objects'])
        self.assertEqual(mesh,baseline[2])
        self.assertFalse(receipt['heldout_pass'])
        self.assertNotEqual(receipt['input_sha256'],baseline[1]['input_sha256'])

    def test_duplicate_camera_and_unbounded_grid_rejected(self):
        adjusted = copy.deepcopy(self.bundle)
        adjusted['views'][-1]['world_from_color'] = adjusted['views'][0]['world_from_color']
        with self.assertRaisesRegex(ValueError,'distinct optical center'):
            reconstruct(adjusted,self.assets)
        with self.assertRaisesRegex(ValueError,'voxel budget'):
            reconstruct(self.bundle,self.assets,{**profile(),'max_voxels':20})


if __name__=='__main__':
    unittest.main()
