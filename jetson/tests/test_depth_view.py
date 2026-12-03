import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from depth_view import camera_image, native_frame, request_product


class DepthViewTest(unittest.TestCase):
    def test_native_views_reject_stale_or_missing_frames(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("rgb.jpg", "depth.jpg", "cloud.ply"):
                with self.subTest(name=name):
                    path = Path(tmp) / name
                    handler = Mock(command="GET", headers={}, wfile=io.BytesIO())
                    native_frame(handler, path)
                    handler.send_error.assert_called_once_with(503, "Fresh camera frame unavailable")
                    path.write_bytes(b"native frame")
                    handler.reset_mock()
                    native_frame(handler, path)
                    handler.send_response.assert_called_once_with(200)
                    self.assertEqual(handler.wfile.getvalue(), b"native frame")
                    os.utime(path, (0, 0))
                    handler = Mock(command="GET", headers={}, wfile=io.BytesIO())
                    native_frame(handler, path)
                    handler.send_error.assert_called_once_with(503, "Fresh camera frame unavailable")
                    self.assertEqual(handler.wfile.getvalue(), b"")

    def test_lossless_values_share_the_displayed_frame_and_scale(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pixels = np.array([[0, 256, 65123], [415, 1, 1000]], dtype=np.uint16)
            Image.fromarray(pixels).save(root / "depth_raw.png")
            (root / "calibration.json").write_text(json.dumps({"depth_scale_m": 0.001}))
            handler = Mock(wfile=io.BytesIO())
            camera_image(handler, root, "sample")
            handler.send_response.assert_called_once_with(200)
            handler.send_header.assert_any_call("X-Depth-Scale-M", "0.001")
            handler.send_header.assert_any_call("X-Depth-Width", "3")
            self.assertEqual(handler.wfile.getvalue(), pixels.astype("<u2").tobytes())

            os.utime(root / "depth_raw.png", (0, 0))
            stale = Mock(wfile=io.BytesIO())
            camera_image(stale, root, "sample")
            stale.send_error.assert_called_once()
            self.assertFalse(stale.wfile.getvalue())

    def test_shared_exposure_is_encoded_once_and_invalidated_on_rename(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "rgb.jpg"
            Image.new("RGB", (32, 32), "red").save(path)
            original = Image.Image.save
            def request(method):
                handler = Mock(wfile=io.BytesIO(), command=method)
                camera_image(handler, root, "rgb")
                handler.send_response.assert_called_once_with(200)
                return handler.wfile.getvalue()
            with patch.object(Image.Image, "save", autospec=True, side_effect=original) as save:
                with ThreadPoolExecutor(8) as pool:
                    bodies = list(pool.map(request, ["GET", "HEAD"] * 4))
                self.assertEqual(save.call_count, 1)
                self.assertEqual(len(set(bodies)), 2)
                self.assertEqual(bodies[1], b"")
                with (root / "next.jpg").open("wb") as stream:
                    original(Image.new("RGB", (32, 32), "green"), stream, format="JPEG")
                (root / "next.jpg").replace(path)
                self.assertNotEqual(request("GET"), bodies[0])
                self.assertEqual(save.call_count, 2)
                os.utime(path, (1, 1))
                stale = Mock(wfile=io.BytesIO(), command="GET")
                camera_image(stale, root, "rgb")
                stale.send_error.assert_called_once()
                self.assertEqual(save.call_count, 2)

    def test_request_only_renews_the_selected_product(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            request_product(root, "cloud", root / "cloud.ply")
            self.assertEqual([p.name for p in root.iterdir()], ["cloud.request"])
            stamp = (root / "cloud.request").stat().st_mtime_ns
            request_product(root, "cloud", root / "cloud.ply")
            self.assertEqual((root / "cloud.request").stat().st_mtime_ns, stamp)
