"""Summarize measured points near the pixel selected by observe.py."""

import json
import statistics
import struct
from pathlib import Path

root = Path.cwd()
meta = json.loads((root / "cloud-meta.json").read_text())
result = json.loads((root / "result.json").read_text())
decision = result["decision"]
if result["frame"] != meta["depth_frame_number"]:
    raise SystemExit("Decision and point cloud have different frame numbers")
if not decision["found"]:
    raise SystemExit("The model did not identify a target")
record = struct.Struct("<fffBBBHH")
header, data = (root / "cloud.ply").read_bytes().split(b"end_header\n", 1)
if (
    len(data) != record.size * meta["vertices"]
    or meta["coordinate_frame"] != "color_optical"
):
    raise SystemExit("Unexpected point cloud format or vertex count")
points = [
    p
    for p in record.iter_unpack(data)
    if abs(p[6] - decision["u"]) <= 6 and abs(p[7] - decision["v"]) <= 6
]
if not points:
    raise SystemExit("No measured depth near the reported pixel")
print(
    json.dumps(
        {
            "frame": result["frame"],
            "samples": len(points),
            "pixel_radius_each_axis": 6,
            "coordinate_frame": meta["coordinate_frame"],
            "units": meta["units"],
            "median_xyz": [statistics.median(p[i] for p in points) for i in range(3)],
            "min_z": min(p[2] for p in points),
            "max_z": max(p[2] for p in points),
        },
        indent=2,
    )
)
