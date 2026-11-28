"""Exercise the offline landmark measurement on synthetic native-format snapshots."""
import json
import math
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/roarm_observation"))
from tcp_sample import _rays, measure_pair, same_orientation, validate_capture_pair
from scene_geometry import VERTEX

K = dict(width=64, height=48, fx=80, fy=82, ppx=31, ppy=22, distortion_model="None",
         coefficients=[0] * 5)
PIXEL = (33, 21)


def replace(folder, name, edit):
    path = folder / name
    data = json.loads(path.read_text())
    edit(data)
    path.write_text(json.dumps(data))


def cloud(folder, *, z_delta=0, remove=None, edge=False):
    v, u = np.mgrid[0:48:4, 0:64:4]
    a = np.zeros(u.size, dtype=VERTEX)
    a["u"], a["v"] = u.ravel(), v.ravel()
    # A tilted plane with z = 0.5 + 0.03*x. The expected intersection at
    # an unsampled pixel differs from the median XYZ of the surrounding patch.
    nx, ny = (a["u"].astype(float)-K["ppx"])/K["fx"], (a["v"].astype(float)-K["ppy"])/K["fy"]
    a["z"] = (0.5 + z_delta)/(1-0.03*nx)
    if edge:
        a["z"][a["u"] > PIXEL[0]] += 0.06
    a["x"], a["y"] = nx*a["z"], ny*a["z"]
    if remove:
        a = a[(a["u"] != remove[0]) | (a["v"] != remove[1])]
    header = f"ply\nformat binary_little_endian 1.0\nelement vertex {len(a)}\nend_header\n"
    (folder/"cloud.ply").write_bytes(header.encode() + a.tobytes())
    replace(folder, "cloud-meta.json", lambda m: m.update(vertices=len(a)))


def capture(folder, stamp, frame):
    folder.mkdir()
    meta = dict(coordinate_frame="color_optical", units="metres", aligned_depth_intrinsics=K,
                stride=4, depth_frame_number=frame)
    (folder/"cloud-meta.json").write_text(json.dumps(meta))
    cloud(folder)
    (folder/"capture.json").write_text(json.dumps(dict(cloud_published_unix_s=stamp,
                                                       snapshot_unix_s=stamp+0.2)))
    sample = dict.fromkeys(("b", "s", "e", "t", "r", "g", "tit"), 0)
    sample.update(T=1051, x=240.0, y=10.0, z=100.0)
    status = dict(updated_unix_s=stamp+0.1, camera=dict(serial="100000000001", online=True),
                  arms=dict(arm_A=dict(received_at=stamp+0.07, age_s=0.03, online=True, sample=sample)))
    (folder/"monitor-status.json").write_text(json.dumps(status))
    Image.new("RGB", (K["width"], K["height"]), (40,60,70)).save(folder/"cloud-rgb.jpg")


class TCPSampleTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch("tcp_sample.site", return_value={"camera": {"serial": "100000000001"}}))
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        self.a, self.b = Path(td.name)/"a", Path(td.name)/"b"
        capture(self.a, 101, 70)
        capture(self.b, 102, 100)

    def test_depth_intersection_and_record(self):
        result = measure_pair(self.a, self.b, PIXEL, marker_at_tcp=True)
        ray = np.array([(33-31)/80, (21-22)/82, 1])
        np.testing.assert_allclose(result["camera_m"], ray*0.5/(1-0.03*ray[0]), atol=2e-7)
        self.assertEqual(result["base_mm"], [240,10,100])
        self.assertEqual([f["frame"] for f in result["frames"]], [70,100])
        self.assertEqual(len(result["frames"][0]["rgb_sha256"]), 64)
        self.assertIsNone(validate_capture_pair(self.a, self.b))

    def test_measured_offset_transports_with_native_yaw(self):
        for folder in (self.a, self.b):
            replace(folder, "monitor-status.json",
                    lambda d: d["arms"]["arm_A"]["sample"].update(b=math.pi/2))
        row = measure_pair(self.a, self.b, PIXEL, marker_to_tcp_base_mm=[10.,0.,0.], reference_yaw_rad=0)
        np.testing.assert_allclose(row["effective_marker_to_tcp_base_mm"], [0,10,0], atol=1e-12)
        np.testing.assert_allclose(row["base_mm"], [240,0,100], atol=1e-12)
        self.assertEqual(row["tcp_base_mm"], [240,10,100])
        self.assertTrue(same_orientation([0,math.pi-0.001,0,0], [math.pi/2,-math.pi+0.001,0,0]))
        self.assertFalse(same_orientation([0,0,0,0], [0,0.02,0,0]))

    def test_lens_inversion_matches_forward_projection(self):
        # Project an independently specified optical ray using the D455 forward
        # distortion equation, then recover it at an off-axis pixel.
        x,y=0.6,-0.32
        coeff=[-0.056100886,0.068509787,-0.000180431,0.000657723,-0.022127848]
        k1,k2,p1,p2,k3=coeff
        rr=x*x+y*y
        scale=1+k1*rr+k2*rr**2+k3*rr**3
        qx,qy=x*scale,y*scale
        dx=qx+2*p1*qx*qy+p2*(rr+2*qx*qx)
        dy=qy+2*p2*qx*qy+p1*(rr+2*qy*qy)
        px=np.array([[dx*K["fx"]+K["ppx"], dy*K["fy"]+K["ppy"]]])
        np.testing.assert_allclose(_rays(px,{**K,"distortion_model":"Inverse Brown Conrady",
                                             "coefficients":coeff}), [[x,y,1]],atol=1e-9,rtol=0)

    def test_marker_definition_and_invalid_click(self):
        for kw in ({}, dict(marker_at_tcp=True, marker_to_tcp_base_mm=[0]*3),
                   dict(marker_to_tcp_base_mm=[float("inf"),0,0])):
            with self.subTest(kw=kw), self.assertRaises(ValueError):
                measure_pair(self.a, self.b, PIXEL, **kw)
        with self.assertRaises(ValueError):
            measure_pair(self.a,self.b,(-1,10),marker_at_tcp=True)

    def test_missing_depth_and_depth_edge(self):
        for kw in (dict(remove=(32,20)),dict(edge=True),dict(z_delta=0.012)):
            cloud(self.b, **kw)
            with self.subTest(kw=kw), self.assertRaises(ValueError):
                measure_pair(self.a,self.b,PIXEL,marker_at_tcp=True)

    def test_reject_wrong_camera_or_stale_or_moving_arm(self):
        cases = (
            ("cloud-meta.json", lambda d: d.update(depth_frame_number=70)),
            ("capture.json", lambda d: d.update(cloud_published_unix_s=101.31)),
            ("monitor-status.json", lambda d: d["camera"].update(serial="other-camera")),
            ("monitor-status.json", lambda d: d["arms"]["arm_A"]["sample"].update(x=243)),
            ("monitor-status.json", lambda d: d["arms"]["arm_A"]["sample"].update(b=0.04)),
            ("monitor-status.json", lambda d: d["arms"]["arm_A"]["sample"].update(x=None)),
            ("monitor-status.json", lambda d: d["arms"]["arm_A"].update(received_at=90.0)),
        )
        for filename, edit in cases:
            with self.subTest(filename=filename):
                original=(self.b/filename).read_bytes()
                replace(self.b,filename,edit)
                with self.assertRaises(ValueError): validate_capture_pair(self.a,self.b)
                (self.b/filename).write_bytes(original)
