"""Localize a stationary visible feature using the cameras at the referenced steps."""

import numpy as np


def viewing_ray(reference, history):
    """Unproject [u,v] in pixels into an origin and unit direction, both [3]."""
    calibration = history[reference["step"]]["camera_calibration"][reference["camera"]]
    w, h = calibration["resolution"]
    u, v = reference["pixel_xy"]
    if not (0 <= u < w and 0 <= v < h):
        raise ValueError("Pixel outside calibrated image")
    K = np.asarray(calibration["intrinsic"], dtype=float)
    T = np.asarray(calibration["camera_to_environment"], dtype=float)
    if (
        K.shape != (3, 3)
        or T.shape != (4, 4)
        or not all(np.isfinite(a).all() for a in (K, T))
    ):
        raise ValueError("Expected finite K[3,3] and camera-to-environment T[4,4]")
    # Solve K*d = [u,v,1] in optical axes (right, down, forward). T's
    # translation is the ray origin in metres; only its rotation acts on d.
    try:
        direction = T[:3, :3] @ np.linalg.solve(K, [u, v, 1])
    except np.linalg.LinAlgError as exc:
        raise ValueError("Singular camera intrinsics") from exc
    length = np.linalg.norm(direction)
    if not np.isfinite(length) or length <= 0:
        raise ValueError("Invalid camera direction")
    return T[:3, 3], direction / length


def locate(arguments, history):
    try:
        a, da = viewing_ray(arguments["first"], history)
        other = arguments["second"]
        if other is not None:
            b, db = viewing_ray(other, history)
    except KeyError as exc:
        raise ValueError(f"Unknown camera or observation reference: {exc}") from exc
    answer = dict(
        frame="environment_origin",
        metric_position_available=False,
        ray_origin=a.tolist(),
        ray_direction=da.tolist(),
    )
    if other is None:
        return answer

    # Two noisy rays rarely intersect. Solve [da, -db] @ [ta,tb] = b-a
    # (3x2 @ 2 -> 3) for the nearest points, then take their midpoint.
    design = np.column_stack((da, -db))
    depths = np.linalg.lstsq(design, b - a, rcond=None)[0]
    pa, pb = a + depths[0] * da, b + depths[1] * db
    residual = float(np.linalg.norm(pa - pb) / 2)
    cosine = np.clip(da @ db, -1, 1)
    angle = float(np.degrees(np.arccos(cosine)))
    # Condition number of the sum of orthogonal ray projectors. Its
    # largest eigenvalue is 2 and its smallest is 1-|da·db|.
    denom = 1 - abs(cosine)
    condition = float(2 / denom) if denom > 0 else None
    reasons = []
    if angle < 5:
        reasons.append("parallax_too_small")
    if condition is None or condition > 500:
        reasons.append("ill_conditioned")
    if residual > 0.01:
        reasons.append("ray_residual_too_large")
    if min(depths) <= 0:
        reasons.append("intersection_behind_camera")
    answer.update(
        residual_m=residual,
        rejection_reasons=reasons,
        quality={
            "camera_baseline_m": float(np.linalg.norm(a - b)),
            "condition_number": condition,
            "parallax_angle_deg": angle,
            "ray_depths_m": depths.tolist(),
        },
    )
    if not reasons:
        answer.update(position=((pa + pb) / 2).tolist(), metric_position_available=True)
    return answer
