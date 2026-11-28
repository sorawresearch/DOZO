"""Fit a color-optical-to-Arm-A-base transform from measured TCP correspondences."""

import json
from pathlib import Path

import numpy as np


def fit(pairs, *, expected_camera_serial=None):
    """Fit pairs for the independently identified camera, using the site profile by default."""
    if expected_camera_serial is None:
        # This script is also copied alone beside archived observations. Outside a checkout
        # or installed runtime, the caller must supply the camera identity independently.
        for directory in Path(__file__).resolve().parents[1:3]:
            profile = directory / "configs/project/site.json"
            private = profile.with_name("site.local.json")
            if private.is_file():
                profile = private
            if profile.is_file():
                expected_camera_serial = json.loads(profile.read_text())["camera"]["serial"]
                break
    if (not isinstance(expected_camera_serial, str) or not expected_camera_serial.isascii()
            or not expected_camera_serial.isdigit()):
        raise ValueError("Supply the expected camera serial from the workcell or its site profile.")
    landmark = pairs.get("tool_point")
    if (
        pairs.get("arm") != "arm_A"
        or pairs.get("camera_serial") != expected_camera_serial
        or landmark not in ("reported_tcp", "gripper_marker")
    ):
        raise ValueError(
            "Pairs must identify Arm A, the D455 and the measured physical landmark"
        )

    def coordinates(group, minimum):
        rows = pairs[group]
        camera = np.array([row["camera_m"] for row in rows], dtype=float)
        base = np.array([row["base_mm"] for row in rows], dtype=float) * 0.001
        if (
            len(rows) < minimum
            or camera.shape != (len(rows), 3)
            or base.shape != camera.shape
            or not np.isfinite([camera, base]).all()
        ):
            raise ValueError("Invalid camera/base point pairs")
        if landmark == "gripper_marker":
            # The camera sees the marker; native feedback reports the TCP. Both
            # columns used by the fit must refer to the marker in their own frame.
            tcp = np.asarray([row.get("tcp_base_mm") for row in rows], dtype=float)
            offsets = np.asarray([row.get("effective_marker_to_tcp_base_mm") for row in rows], dtype=float)
            if (tcp.shape != base.shape or offsets.shape != base.shape
                    or not np.isfinite(tcp).all() or not np.isfinite(offsets).all()
                    or not all(row.get("marker_at_tcp") is False for row in rows)
                    or not np.allclose(base * 1000 + offsets, tcp, rtol=0, atol=1e-6)):
                raise ValueError("Marker coordinates must match the reported TCP minus the measured offset")
        elif any(row.get("marker_at_tcp") is False for row in rows):
            raise ValueError("Offset marker rows must identify the gripper marker as their landmark")
        return camera, base

    camera, base = coordinates("fit", 6)
    hold_cam, hold_base = coordinates("holdout", 2)
    for points, validation in [(camera, hold_cam), (base, hold_base)]:
        spread = np.linalg.svd(points - points.mean(axis=0), compute_uv=False)
        if spread[-1] < 0.015 or spread[0] < 0.08:
            raise ValueError("Fit points need wider 3D coverage")
        combined = np.concatenate([points, validation])
        distances = np.linalg.norm(combined[:, None, :] - combined[None, :, :], axis=2)
        np.fill_diagonal(distances, np.inf)
        if np.min(distances) < 0.01:
            raise ValueError("Capture distinct poses for fit and held-out measurements")
    u, _, vt = np.linalg.svd(
        (camera - camera.mean(axis=0)).T @ (base - base.mean(axis=0))
    )
    correction = np.diag([1.0, 1.0, np.linalg.det(vt.T @ u.T)])
    rotation = vt.T @ correction @ u.T
    offset = base.mean(axis=0) - rotation @ camera.mean(axis=0)
    residual = np.linalg.norm(camera @ rotation.T + offset - base, axis=1)
    held = np.linalg.norm(hold_cam @ rotation.T + offset - hold_base, axis=1)
    if np.max(residual) > 0.005 or np.max(held) > 0.008:
        raise ValueError("Fit or held-out TCP error exceeds 5 or 8 mm")
    matrix = np.eye(4)
    matrix[:3, :3], matrix[:3, 3] = rotation, offset
    return {
        "T_arm_A_base_color_optical": matrix.tolist(),
        "units": "metres",
        "fit_errors_m": residual.tolist(),
        "holdout_errors_m": held.tolist(),
    }


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pairs", type=Path)
    parser.add_argument("--camera-serial", help="Expected D455 serial when fitting outside a DOZO site.")
    args = parser.parse_args()
    print(json.dumps(fit(json.loads(args.pairs.read_text()), expected_camera_serial=args.camera_serial), indent=2))
