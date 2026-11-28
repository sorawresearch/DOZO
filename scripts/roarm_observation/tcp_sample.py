"""Measure one Arm A calibration landmark from two stationary RGB-D snapshots.

The correspondence is the same physical mark in both reference frames. With a
nonzero offset, the controller reports the TCP while the D455 sees the marker.
The supplied vector points FROM the marker TO the TCP, expressed in the
Arm A base axes at the reference pose. Across poses, base yaw can change;
tool tilt, wrist roll and jaw configuration must remain fixed.
"""

import argparse
import hashlib
import io
import json
import math
from pathlib import Path
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "jetson/src"))
from scene_geometry import read_cloud
from site_config import site

MAX_CLOUD_FEEDBACK_SKEW_S = 0.65
MAX_CAPTURE_AGE_S = 1.5
MIN_PAIR_INTERVAL_S = 0.25
MAX_PAIR_INTERVAL_S = 8.0
STATIONARY_JOINT_RAD = math.radians(0.5)
STATIONARY_TCP_MM = 2.0
STATIONARY_MARKER_M = 0.003
MAX_DEPTH_SPREAD_M = 0.008
MAX_PLANE_RESIDUAL_M = 0.0015
JOINT_KEYS = ("b", "s", "e", "t", "r", "g")
ORIENTATION_KEYS = ("b", "tit", "r", "g")


def numbers(values):
    """Accept finite JSON numbers only, including the float form of OpenCV metadata."""
    if not all(type(v) in (int, float) and math.isfinite(v) for v in values):
        raise ValueError("Expected finite numeric measurements.")
    return np.asarray(values, dtype=float)


def same_orientation(a, b):
    """Require the same tool tilt, roll and jaw; base yaw may change across poses."""
    return len(a) == len(b) == len(ORIENTATION_KEYS) and all(
        abs(math.remainder(x - y, math.tau)) <= STATIONARY_JOINT_RAD
        for x, y in zip(numbers(a)[1:], numbers(b)[1:])
    )


def _rays(pixels, k):
    """Invert the lens model for UV [N,2], producing optical rays [N,3] with z=1.

    This is the Brown fixed-point inversion used by librealsense rsutil. Inverse
    Brown uses the radially scaled coordinates in the tangential correction.
    The caller also checks these rays against deprojected native PLY samples.
    """
    fx, fy, cx, cy = numbers([k["fx"], k["fy"], k["ppx"], k["ppy"]])
    if min(fx, fy) <= 0:
        raise ValueError("Invalid focal length.")
    model = k["distortion_model"]
    k1, k2, p1, p2, k3 = numbers(k["coefficients"])
    if model not in ("None", "Brown Conrady", "Inverse Brown Conrady"):
        raise ValueError("Unsupported D455 distortion model.")
    target = (pixels - [cx, cy]) / [fx, fy]
    x, y = target.T
    if model != "None":
        for _ in range(10):
            radius2 = x*x + y*y
            radial = 1 + radius2 * (k1 + radius2 * (k2 + radius2*k3))
            qx, qy = (x * radial, y * radial) if model == "Inverse Brown Conrady" else (x, y)
            tangential_x = 2*p1*qx*qy + p2*(radius2 + 2*qx*qx)
            tangential_y = 2*p2*qx*qy + p1*(radius2 + 2*qy*qy)
            x = (target[:, 0] - tangential_x) / radial
            y = (target[:, 1] - tangential_y) / radial
    rays = np.column_stack((x, y, np.ones(len(pixels))))
    if not np.isfinite(rays).all():
        raise ValueError("Invalid calibrated optical ray.")
    return rays


def _surface(folder, meta, pixel):
    points, _, uv = read_cloud(folder / "cloud.ply")
    k = meta["aligned_depth_intrinsics"]
    width, height = int(k["width"]), int(k["height"])
    u, v = pixel
    if (meta["units"] != "metres" or meta["coordinate_frame"] != "color_optical"
            or meta["vertices"] != len(points) or meta["stride"] != 4
            or not 0 <= u < width or not 0 <= v < height):
        raise ValueError("Expected a valid pixel and the native aligned metric cloud.")
    stride = int(meta["stride"])
    delta = uv.astype(int) - pixel
    mask = np.max(np.abs(delta), axis=1) <= 1.5 * stride
    patch, locations = points[mask].astype(float), uv[mask].astype(int)
    covered = {tuple(row) for row in locations}
    # All four corners supporting a subpixel interpolation must exist, together
    # with surrounding samples on this surface. Never extrapolate over a hole.
    u0, v0 = (u // stride) * stride, (v // stride) * stride
    u1 = math.ceil(u / stride) * stride
    v1 = math.ceil(v / stride) * stride
    if (len(covered) < 6 or len(covered) != len(patch)
            or not {(x, y) for x in (u0, u1) for y in (v0, v1)} <= covered
            or np.any(locations.min(axis=0) >= pixel) or np.any(locations.max(axis=0) <= pixel)):
        raise ValueError("Insufficient depth coverage around the selected marker.")
    if (np.any(patch[:, 2] <= 0.1) or np.any(patch[:, 2] >= 2)
            or np.ptp(patch[:, 2]) > MAX_DEPTH_SPREAD_M):
        raise ValueError("The selected pixel crosses a depth edge or exceeds camera range.")
    rays = _rays(np.vstack((locations, pixel)), k)
    if np.max(np.abs(rays[:-1, :2] - patch[:, :2] / patch[:, 2, None]) * [k["fx"], k["fy"]]) > 0.08:
        raise ValueError("Measured cloud rays disagree with the recorded lens model.")
    # Intersect the selected pixel's exact ray with the locally measured plane,
    # rather than assigning the XYZ of a nearby (up to four pixels away) sample.
    center = patch.mean(axis=0)
    _, s, axes = np.linalg.svd(patch - center, full_matrices=False)
    normal, ray = axes[-1], rays[-1]
    incidence = float(normal @ ray)
    residual = float(np.max(np.abs((patch - center) @ normal)))
    if s[1] < 1e-4 or abs(incidence) / np.linalg.norm(ray) < 0.45 or residual > MAX_PLANE_RESIDUAL_M:
        raise ValueError("Selected depth patch does not resolve a single marker surface.")
    z = float(normal @ center) / incidence
    if not patch[:, 2].min() - MAX_PLANE_RESIDUAL_M <= z <= patch[:, 2].max() + MAX_PLANE_RESIDUAL_M:
        raise ValueError("Selected ray intersects outside the observed depth range.")
    return ray*z, len(patch), residual


def _frame_metadata(folder):
    def load(name):
        return json.loads((folder / name).read_text())
    meta, status, capture = (load(n) for n in ("cloud-meta.json", "monitor-status.json", "capture.json"))
    k = meta["aligned_depth_intrinsics"]
    serial = status["camera"].get("serial")
    arm = status["arms"]["arm_A"]
    sample = arm.get("sample") or {}
    if (serial != site()["camera"]["serial"] or status["camera"].get("online") is not True
            or arm.get("online") is not True or sample.get("T") != 1051):
        raise ValueError("The configured D455 and Arm A must both have fresh feedback.")
    cloud, captured, status_at, feedback, age = numbers([
        capture["cloud_published_unix_s"], capture["snapshot_unix_s"], status["updated_unix_s"],
        arm.get("received_at"), arm.get("age_s"),
    ])
    if (any(not 0 <= captured - t < MAX_CAPTURE_AGE_S for t in (cloud, status_at, feedback))
            or not 0 <= age < MAX_CAPTURE_AGE_S or abs(cloud-feedback) > MAX_CLOUD_FEEDBACK_SKEW_S):
        raise ValueError("RGB-D and Arm A feedback are stale or too far apart at capture.")
    frame, = numbers([meta["depth_frame_number"]])
    if frame < 1 or frame != int(frame):
        raise ValueError("Invalid D455 frame number.")
    return {
        "frame": int(frame), "camera_serial": serial, "snapshot_unix_s": captured,
        "cloud_published_unix_s": cloud, "feedback_unix_s": feedback,
        "intrinsics": k, "cloud": meta,
        "tcp_base_mm": numbers([sample.get(j) for j in ("x","y","z")]).tolist(),
        "joints_rad": numbers([sample.get(j) for j in JOINT_KEYS]).tolist(),
        "orientation_rad": numbers([sample.get(j) for j in ORIENTATION_KEYS]).tolist(),
    }


def _check_pair(first, second):
    if (second["frame"] <= first["frame"] or first["intrinsics"] != second["intrinsics"]
            or not MIN_PAIR_INTERVAL_S <= second["cloud_published_unix_s"] - first["cloud_published_unix_s"] <= MAX_PAIR_INTERVAL_S
            or not MIN_PAIR_INTERVAL_S <= second["feedback_unix_s"] - first["feedback_unix_s"] <= MAX_PAIR_INTERVAL_S
            or second["snapshot_unix_s"] <= first["snapshot_unix_s"]):
        raise ValueError("Use two successive independent captures less than eight seconds apart.")
    joint_deltas = np.subtract(first["joints_rad"], second["joints_rad"])
    if (any(abs(math.remainder(x, math.tau)) > STATIONARY_JOINT_RAD for x in joint_deltas)
            or not same_orientation(first["orientation_rad"], second["orientation_rad"])
            or np.linalg.norm(np.subtract(first["tcp_base_mm"], second["tcp_base_mm"])) > STATIONARY_TCP_MM):
        raise ValueError("Arm A moved between captures.")


def validate_capture_pair(first_dir, second_dir):
    """Verify native pose stability and estimated timing before displaying an RGB exposure."""
    _check_pair(_frame_metadata(Path(first_dir)), _frame_metadata(Path(second_dir)))


def measure_pair(first_dir, second_dir, pixel, *, marker_at_tcp=False,
                 marker_to_tcp_base_mm=None, reference_yaw_rad=None):
    """Return one fit/holdout row. Both directories must show the same unmoving marker."""
    if type(marker_at_tcp) is not bool or marker_at_tcp == (marker_to_tcp_base_mm is not None):
        raise ValueError("Specify either marker_at_tcp or a measured marker-to-TCP base offset.")
    offset = np.zeros(3) if marker_at_tcp else numbers(marker_to_tcp_base_mm)
    if offset.shape != (3,):
        raise ValueError("The marker-to-TCP offset requires three base-axis values in mm.")
    if len(pixel) != 2 or any(type(x) is not int for x in pixel):
        raise ValueError("Select integer pixel coordinates (u, v).")
    folders = [Path(first_dir), Path(second_dir)]
    first, second = [_frame_metadata(folder) for folder in folders]
    _check_pair(first, second)
    for folder, frame in zip(folders, (first, second)):
        rgb = (folder / "cloud-rgb.jpg").read_bytes()
        k = frame["intrinsics"]
        with Image.open(io.BytesIO(rgb)) as image:
            if image.format != "JPEG" or image.mode != "RGB" or image.size != (k["width"], k["height"]):
                raise ValueError("Selected RGB and aligned depth dimensions disagree.")
            image.load()
        xyz, count, residual = _surface(folder, frame.pop("cloud"), pixel)
        frame.update(camera_m=xyz.tolist(), surface_samples=count, max_plane_residual_m=residual,
                     rgb_sha256=hashlib.sha256(rgb).hexdigest())
    if np.linalg.norm(np.subtract(first["camera_m"], second["camera_m"])) > STATIONARY_MARKER_M:
        raise ValueError("The observed marker moved between captures.")
    tcp = np.mean([first["tcp_base_mm"], second["tcp_base_mm"]], axis=0)
    yaw = first["orientation_rad"][0]
    ref_yaw = yaw if reference_yaw_rad is None else float(numbers([reference_yaw_rad])[0])
    # At fixed end-effector tilt, roll and jaw, a base-yaw change rotates
    # the marker-to-TCP vector about native base +Z; translation cancels.
    c, s = math.cos(yaw-ref_yaw), math.sin(yaw-ref_yaw)
    effective_offset = np.array([c*offset[0] - s*offset[1], s*offset[0] + c*offset[1], offset[2]])
    return {
        "camera_m": np.mean([first["camera_m"], second["camera_m"]], axis=0).tolist(),
        "base_mm": (tcp - effective_offset).tolist(), "tcp_base_mm": tcp.tolist(), "pixel": list(pixel),
        "marker_at_tcp": marker_at_tcp, "marker_to_tcp_base_mm": offset.tolist(),
        "reference_yaw_rad": ref_yaw, "effective_marker_to_tcp_base_mm": effective_offset.tolist(),
        "orientation_rad": first["orientation_rad"], "frames": [first, second],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", type=Path)
    parser.add_argument("second", type=Path)
    parser.add_argument("--pixel", required=True, nargs=2, type=int, metavar=("U", "V"))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--marker-at-tcp", action="store_true")
    mode.add_argument("--marker-to-tcp-base-mm", nargs=3, type=float, metavar=("DX", "DY", "DZ"))
    parser.add_argument("--reference-yaw-rad", type=float, help="Arm A base yaw at the offset measurement pose")
    args = parser.parse_args()
    print(json.dumps(measure_pair(args.first, args.second, args.pixel, marker_at_tcp=args.marker_at_tcp,
                                  marker_to_tcp_base_mm=args.marker_to_tcp_base_mm, reference_yaw_rad=args.reference_yaw_rad),
                     allow_nan=False, indent=2))
