"""Check simulation before hardware, then compare fresh optical-frame measurements."""

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from scene_geometry import read_cloud


def load(path):
    return json.loads(path.read_text())


def decision(folder):
    result = load(folder / "result.json")
    meta = load(folder / "cloud-meta.json")
    choice = result["decision"]
    if choice["found"] is not True or result["frame"] != meta["depth_frame_number"]:
        raise ValueError("No matched policy selection")
    k = meta["aligned_depth_intrinsics"]
    u, v = choice["u"], choice["v"]
    if (
        type(u) is not int
        or type(v) is not int
        or not (0 <= u < k["width"] and 0 <= v < k["height"])
    ):
        raise ValueError("Adapter must return an in-frame integer pixel")
    return np.array([u, v], int)


def patch(folder, pixel):
    xyz, rgb, uv = read_cloud(folder / "cloud.ply")
    near = np.max(np.abs(uv.astype(int) - pixel), axis=1) <= 6
    r, g, b = rgb.astype(float).T
    yellow = (r > 65) & (g > 55) & (r > g) & (g > 1.45 * b) & (r < 1.9 * g)
    pts = xyz[near & yellow]
    if len(pts) < 4 or len(pts) < 0.7 * near.sum() or np.ptp(pts[:, 2]) > 0.012:
        raise ValueError("Selected pixel lacks a compact measured yellow surface")
    return np.median(pts, axis=0)


def check(run, phase):
    ref, sim, real = run / "reference", run / "sim", run / "real"
    meta = load(ref / "cloud-meta.json")
    cam = meta["aligned_depth_intrinsics"]
    uv = decision(sim)
    ref_target = patch(ref, uv)
    depth = np.load(sim / "depth.npy")
    u, v = uv
    z = depth[max(0, v - 3) : v + 4, max(0, u - 3) : u + 4]
    z = z[np.isfinite(z) & (z > 0.06) & (z < 2.5)]
    if len(z) < 9 or np.ptp(z) > 0.015:
        raise ValueError("Missing or discontinuous simulated surface depth")
    xyz = np.array(
        [(u - cam["ppx"]) / cam["fx"], (v - cam["ppy"]) / cam["fy"], 1.0]
    ) * np.median(z)
    if np.linalg.norm(xyz - ref_target) > 0.012:
        raise ValueError(
            "Rendered target differs from the reference surface by over 12 mm"
        )
    result = dict(
        task="Localize the yellow block",
        method=load(run / "experiment.json")["method"],
        adapter_sha256=load(run / "experiment.json")["adapter_sha256"],
        motor_commands=0,
        scene_sha256=hashlib.sha256((ref / "cloud.ply").read_bytes()).hexdigest(),
        source_frame=meta["depth_frame_number"],
        sim_pixel=uv.tolist(),
        sim_xyz_m=xyz.tolist(),
        sim_reference_delta_mm=float(np.linalg.norm(xyz - ref_target) * 1000),
    )
    if phase == "sim":
        return result
    new = load(real / "cloud-meta.json")
    if (
        new["aligned_depth_intrinsics"] != cam
        or new["depth_frame_number"] <= result["source_frame"]
        or load(real / "capture.json")["snapshot_unix_s"]
        <= load(ref / "capture.json")["snapshot_unix_s"]
    ):
        raise ValueError(
            "Expected a later observation with unchanged camera intrinsics"
        )
    if (
        load(ref / "monitor-status.json")["camera"]["serial"]
        != load(real / "monitor-status.json")["camera"]["serial"]
    ):
        raise ValueError("Camera changed")
    earlier, _, uv1 = read_cloud(ref / "cloud.ply")
    later, _, uv2 = read_cloud(real / "cloud.ply")

    def keys(p):
        return p[:, 1].astype(int) * cam["width"] + p[:, 0]

    _, i, j = np.intersect1d(keys(uv1), keys(uv2), return_indices=True)
    if len(i) < 0.75 * max(len(uv1), len(uv2)):
        raise ValueError("Insufficient depth overlap between physical observations")
    drift = float(np.quantile(np.abs(earlier[i, 2] - later[j, 2]), 0.9))
    if drift > 0.012:
        raise ValueError("Visible scene changed by over 12 mm at the 90th percentile")
    live_uv = decision(real)
    live_xyz = patch(real, live_uv)
    delta = float(np.linalg.norm(live_xyz - xyz) * 1000)
    if delta > 15:
        raise ValueError(f"Target disagreement {delta:.1f} mm exceeds 15 mm")
    return dict(
        result,
        real_frame=new["depth_frame_number"],
        real_pixel=live_uv.tolist(),
        real_xyz_m=live_xyz.tolist(),
        pair_delta_mm=delta,
        scene_depth_p90_mm=drift * 1000,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["sim", "real"])
    args = parser.parse_args()
    print(json.dumps(check(Path.cwd(), args.phase), indent=2))
