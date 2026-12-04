"""Geometry contracts independent of live devices."""
from pathlib import Path
import json,sys,tempfile,unittest
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from scene_geometry import cloud_count,VERTEX,read_cloud,table_frame,transform_points,load_extrinsics

class GeometryTest(unittest.TestCase):
    def test_fast_count_binds_size_header_and_finite_producer_generation(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "cloud.ply"
            raw = np.zeros(3, dtype=VERTEX)
            header = b"ply\nformat binary_little_endian 1.0\nelement vertex 3\nend_header\n"
            path.write_bytes(header + raw.tobytes())
            info = path.stat()
            gen = f"{info.st_dev}/{info.st_ino}/{info.st_ctime_ns // 10**9}/{info.st_ctime_ns % 10**9}/{info.st_size}"
            path.with_name("cloud-meta.json").write_text(json.dumps({"vertices": 3, "ply_generation": gen}))
            with patch("scene_geometry.read_cloud", side_effect=AssertionError):
                self.assertEqual(cloud_count(path), 3)
            raw["x"][0] = float("nan")
            other = path.with_suffix(".new")
            other.write_bytes(header + raw.tobytes())
            other.replace(path)
            with self.assertRaisesRegex(ValueError, "Non-finite"):
                cloud_count(path)

    def test_table_frame_places_camera_above_measured_table(self):
        rng=np.random.default_rng(3)
        points=np.column_stack([rng.uniform(-.5,.5,1800),rng.uniform(-.5,.5,1800),.5+rng.normal(0,.0005,1800)])
        t,metrics=table_frame(points,np.full((1800,3),220,np.uint8))
        self.assertAlmostEqual(np.linalg.det(t[:3,:3]),1,places=8)
        self.assertAlmostEqual(t[2,3],.5,places=3)
        self.assertLess(np.abs(transform_points(t,points)[:,2]).mean(),.001)
        self.assertGreater(metrics['inliers'],1700)
        self.assertGreater(t[0,0],.99)
    def test_registered_base_requires_a_rigid_transform(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "environment").mkdir()
            path = root / "environment/scene-extrinsics.json"
            pose = np.eye(4)
            pose[:3, 3] = [.2, -.3, .5]
            for x_scale in (1, -1):
                pose[0, 0] = x_scale
                arms = {"arm_A": {"status": "calibrated", "T_color_optical_urdf_root": pose.tolist()}}
                path.write_text(json.dumps({"arms": arms}))
                result, error = load_extrinsics(root)
                if x_scale == 1:
                    self.assertIsNone(error)
                    self.assertEqual(result["arms"], arms)
                else:
                    self.assertIn("invalid rigid transform", error)
                    self.assertEqual(result["arms"], {})
    def test_cloud_reader_preserves_metres_rgb_pixels_and_rejects_truncation(self):
        raw=np.zeros(1,dtype=VERTEX);raw['x']=.25;raw['z']=.6;raw['red']=245;raw['u']=112
        header=b'ply\nformat binary_little_endian 1.0\nelement vertex 1\nend_header\n'
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'cloud.ply';p.write_bytes(header+raw.tobytes())
            xyz,rgb,uv=read_cloud(p)
            np.testing.assert_allclose(xyz,[[.25,0,.6]],atol=1e-7)
            self.assertEqual(rgb[0,0],245);self.assertEqual(uv[0,0],112)
            p.write_bytes(header+raw.tobytes()[:-1])
            with self.assertRaises(ValueError):read_cloud(p)

if __name__=='__main__':unittest.main()
