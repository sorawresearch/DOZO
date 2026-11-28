"""Read one immutable aligned frame for inspection, or resize a live JPEG for a client."""
from io import BytesIO
import json
import os
from site_config import site
import time


def fresh_frame_time(stream):
    # Capture rotates files by rename. Validate the same descriptor we serve.
    stamp = os.fstat(stream.fileno()).st_mtime
    if not 0 <= time.time() - stamp < site()["ui"]["monitor_stale_s"]:
        raise ValueError("Stale camera frame")
    return stamp


def native_frame(handler, path):
    from workbench_http import send_file
    try:
        with path.open("rb") as stream:
            fresh_frame_time(stream)
            send_file(handler, path, verified_stream=stream)
    except (OSError, ValueError):
        handler.send_error(503, "Fresh camera frame unavailable")


def camera_image(handler, folder, kind):
    source = {"sample": "depth_raw.png", "rgb": "rgb.jpg", "depth": "depth.jpg"}[kind]
    try:
        from PIL import Image
        # Use the open file's timestamp. Capture publishes each frame with atomic rename.
        with (folder / source).open("rb") as stream:
            stamp = fresh_frame_time(stream)
            with Image.open(stream) as image:
                if kind == "sample":
                    if image.mode not in ("I", "I;16", "I;16L"):
                        raise ValueError("Expected unsigned 16-bit aligned depth")
                    width, height = image.size
                    scale = float(json.loads((folder / "calibration.json").read_bytes())["depth_scale_m"])
                    if not 0 < scale < 1:
                        raise ValueError("Invalid depth scale")
                    import numpy as np
                    payload = np.asarray(image, dtype="<u2").tobytes()
                    mime = "application/octet-stream"
                else:
                    profile = site()["camera"]
                    image.thumbnail((profile["remote_width"], profile["remote_height"]), Image.BILINEAR)
                    buf = BytesIO()
                    image.save(buf, format="JPEG", quality=profile["remote_jpeg_quality"])
                    payload, mime = buf.getvalue(), "image/jpeg"
    except (ImportError, OSError, ValueError, KeyError):
        handler.send_error(503, "Fresh camera frame unavailable")
        return
    handler.send_response(200)
    if kind == "sample":
        for key, val in (("Width", width), ("Height", height), ("Scale-M", scale), ("Time", stamp)):
            handler.send_header("X-Depth-" + key, str(val))
    handler.send_header("Content-Type", mime)
    handler.send_header("Content-Length", str(len(payload)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    if handler.command == "HEAD":
        return
    try:
        handler.wfile.write(payload)
    except (BrokenPipeError, ConnectionResetError):
        pass
