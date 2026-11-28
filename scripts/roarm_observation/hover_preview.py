"""Compute an observation-only point 50 mm above the yellow top along the table normal."""

import argparse
import json
from pathlib import Path

import numpy as np
from scene_geometry import read_cloud, table_frame

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--pairs",
    type=Path,
    help="Measured fit and held-out TCP pairs for this unchanged setup",
)
args = parser.parse_args()
root = Path.cwd()
result = json.loads((root / "result.json").read_text())
meta = json.loads((root / "cloud-meta.json").read_text())
a = result["decision"]
if (
    not a["found"]
    or meta["depth_frame_number"] != result["frame"]
    or meta["coordinate_frame"] != "color_optical"
    or meta["units"] != "metres"
):
    raise SystemExit("No matched target and metric point cloud")
points, colors, uv = read_cloud(root / "cloud.ply")
if len(points) != meta["vertices"]:
    raise SystemExit("Cloud size mismatch")
local = np.max(np.abs(uv.astype(float) - [a["u"], a["v"]]), axis=1) <= 6
red, green, blue = colors.astype(float).T
yellow = (
    (red > 65)
    & (green > 55)
    & (red > green)
    & (green > 1.45 * blue)
    & (red < 1.9 * green)
)
patch = points[local & yellow]
if len(patch) < 4 or len(patch) < 0.7 * local.sum() or np.ptp(patch[:, 2]) > 0.012:
    raise SystemExit("Yellow top or aligned depth is ambiguous")
pose, stats = table_frame(points, colors)
if stats["rmse_m"] > 0.004 or stats["inliers"] < 0.5 * stats["candidates"]:
    raise SystemExit("Insufficient tabletop plane confidence")
surface = np.median(patch, axis=0)
height = float(pose[2, :3] @ surface + pose[2, 3])
if not 0.005 < height < 0.12:
    raise SystemExit(
        "Selected patch is outside the expected tabletop object height range"
    )
hover = surface + 0.05 * pose[2, :3]
base_target = None
if args.pairs:
    from arm_a_calibration import fit

    # Match the calibration to the camera that produced this archived observation.
    camera_serial = json.loads((root / "monitor-status.json").read_text())["camera"]["serial"]
    if not camera_serial:
        raise SystemExit("The snapshot must identify its camera before applying a calibration.")
    calibration = fit(json.loads(args.pairs.read_text()), expected_camera_serial=camera_serial)
    transform = np.array(calibration["T_arm_A_base_color_optical"])
    base_target = (transform[:3, :3] @ hover + transform[:3, 3]).tolist()
print(
    json.dumps(
        {
            "frame": result["frame"],
            "units": "metres",
            "frame_id": "color_optical",
            "yellow_surface": surface.tolist(),
            "yellow_samples": len(patch),
            "height_above_table_m": height,
            "table": stats,
            "clearance_m": 0.05,
            "hover_camera": hover.tolist(),
            "hover_arm_A_base": base_target,
            "actuated": False,
        },
        indent=2,
    )
)
