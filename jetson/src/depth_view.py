"""Read one immutable aligned frame for inspection, or resize a live JPEG for a client."""
from io import BytesIO
import json
import os
from site_config import site
import time
import threading


_preview_locks = {kind: threading.Lock() for kind in ("rgb", "depth")}
_previews = {}


def fresh_frame_time(stream):
    # Capture rotates files by rename. Validate the same descriptor we serve.
    stamp = os.fstat(stream.fileno()).st_mtime
    if not 0 <= time.time() - stamp < site()["ui"]["monitor_stale_s"]:
        raise ValueError("Stale camera frame")
    return stamp


def request_product(requests, kind, source):
    """Refresh a shared product lease; wait briefly for a running producer to wake."""
    if not requests.is_dir():  # Standalone and older installations publish continuously.
        return
    marker = requests / (kind + ".request")
    now = time.time()
    try:
        age = now - marker.stat().st_mtime
    except FileNotFoundError:
        age = float("inf")
    if age < 0 or age >= 1:
        marker.touch()
    def fresh(path, max_age):
        try:
            return 0 <= time.time() - path.stat().st_mtime < max_age
        except FileNotFoundError:
            return False
    limit = site()["ui"]["monitor_stale_s"]
    if fresh(source, limit) or not fresh(source.parent / "status.json", limit):
        return
    end = time.monotonic() + min(2.0, 0.4 + 1 / site()["camera"]["publish_fps"])
    while not fresh(source, limit) and time.monotonic() < end:
        time.sleep(0.025)


def native_frame(handler, path):
    from workbench_http import send_file
    try:
        with path.open("rb") as stream:
            fresh_frame_time(stream)
            send_file(handler, path, verified_stream=stream)
    except (OSError, ValueError):
        handler.send_error(503, "Fresh camera frame unavailable")


def preview(stream, kind, profile):
    from PIL import Image
    info = os.fstat(stream.fileno())
    size = (profile["remote_width"], profile["remote_height"])
    quality = profile["remote_jpeg_quality"]
    key = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size, size, quality)
    with _preview_locks[kind]:
        cached = _previews.get(kind)
        if cached is not None and cached[0] == key:
            return cached[1]
        with Image.open(stream) as image, BytesIO() as buf:
            image.thumbnail(size, Image.BILINEAR)
            image.save(buf, format="JPEG", quality=quality)
            payload = buf.getvalue()
        _previews[kind] = key, payload
        return payload


def camera_image(handler, folder, kind):
    source = {"sample": "depth_raw.png", "rgb": "rgb.jpg", "depth": "depth.jpg"}[kind]
    try:
        from PIL import Image
        # Use the open file's timestamp. Capture publishes each frame with atomic rename.
        with (folder / source).open("rb") as stream:
            stamp = fresh_frame_time(stream)
            if kind == "sample":
                with Image.open(stream) as image:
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
                payload = preview(stream, kind, site()["camera"])
                fresh_frame_time(stream)
                mime = "image/jpeg"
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
