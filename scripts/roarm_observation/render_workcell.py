"""Render the visible RGB-D surface with Isaac Sim on the 3090."""

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from isaacsim import SimulationApp

run = Path(sys.argv[1]).resolve()
sys.argv = sys.argv[:1]
app = SimulationApp(
    {"headless": True, "renderer": "RayTracedLighting", "multi_gpu": False}
)
try:
    import omni.replicator.core as rep
    import omni.usd
    from pxr import UsdGeom, UsdLux, Vt
    from scene_geometry import read_cloud

    ref, out = run / "reference", run / "sim"
    out.mkdir(exist_ok=True)
    meta = json.loads((ref / "cloud-meta.json").read_text())
    k = meta["aligned_depth_intrinsics"]
    w, h, s = k["width"], k["height"], int(meta["stride"])
    pts, colors, uv = read_cloud(ref / "cloud.ply")
    ids = np.full(((h + s - 1) // s, (w + s - 1) // s), -1, np.int32)
    ids[uv[:, 1] // s, uv[:, 0] // s] = np.arange(len(pts))
    a, b, c, d = ids[:-1, :-1], ids[:-1, 1:], ids[1:, :-1], ids[1:, 1:]
    faces = np.concatenate(
        [
            np.stack([a, c, b], axis=-1).reshape(-1, 3),
            np.stack([b, c, d], axis=-1).reshape(-1, 3),
        ]
    )
    faces = faces[(faces >= 0).all(axis=1)]
    faces = faces[np.ptp(pts[faces, 2], axis=1) < 0.018]
    if len(faces) < 1000:
        raise ValueError("Insufficient measured geometry")
    stage = omni.usd.get_context().get_stage()
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)
    mesh = UsdGeom.Mesh.Define(stage, "/World/MeasuredSurface")
    mesh.CreatePointsAttr(
        Vt.Vec3fArray.FromNumpy(
            np.ascontiguousarray(pts * [1, -1, -1], dtype=np.float32)
        )
    )
    mesh.CreateFaceVertexCountsAttr(
        Vt.IntArray.FromNumpy(np.full(len(faces), 3, np.int32))
    )
    mesh.CreateFaceVertexIndicesAttr(
        Vt.IntArray.FromNumpy(np.ascontiguousarray(faces.ravel(), dtype=np.int32))
    )
    mesh.CreateDoubleSidedAttr(True)
    mesh.CreateSubdivisionSchemeAttr("none")
    linear = np.ascontiguousarray((colors.astype(float) / 255) ** 2.2, dtype=np.float32)
    mesh.CreateDisplayColorPrimvar(UsdGeom.Tokens.vertex).Set(
        Vt.Vec3fArray.FromNumpy(linear)
    )
    cam = UsdGeom.Camera.Define(stage, "/World/D455")
    cam.CreateFocalLengthAttr(10.0)
    cam.CreateHorizontalApertureAttr(w * 10 / k["fx"])
    cam.CreateVerticalApertureAttr(h * 10 / k["fy"])
    cam.CreateHorizontalApertureOffsetAttr((w / 2 - k["ppx"]) * 10 / k["fx"])
    cam.CreateVerticalApertureOffsetAttr((k["ppy"] - h / 2) * 10 / k["fy"])
    cam.CreateClippingRangeAttr((0.06, 2.5))
    UsdLux.DomeLight.Define(stage, "/World/Light").CreateIntensityAttr(800)
    stage.Export(str(out / "scene.usdc"))
    product = rep.create.render_product(cam.GetPath().pathString, (w, h))
    rgb = rep.AnnotatorRegistry.get_annotator("rgb")
    depth = rep.AnnotatorRegistry.get_annotator("distance_to_image_plane")
    for ann in (rgb, depth):
        ann.attach(product)
    for _ in range(4):
        rep.orchestrator.step(rt_subframes=3)
    pixels = np.asarray(rgb.get_data())[..., :3]
    z = np.asarray(depth.get_data()).reshape(h, w)
    if (
        pixels.shape != (h, w, 3)
        or np.count_nonzero(np.isfinite(z) & (z > 0.06) & (z < 2.5)) < 10000
    ):
        raise RuntimeError("Missing rendered RGB-D")
    Image.fromarray(pixels).save(out / "cloud-rgb.jpg", quality=94)
    np.save(out / "depth.npy", z)
    (out / "cloud-meta.json").write_text(json.dumps(dict(meta, depth_frame_number=4)))
    (out / "capture.json").write_text((ref / "capture.json").read_text())
    (out / "render.json").write_text(
        json.dumps(
            dict(
                engine="Isaac Sim 5.1.0 RTX",
                triangles=len(faces),
                source_frame=meta["depth_frame_number"],
                render_steps=4,
                scene="Static visible RGB-D surface",
                camera="Undistorted pinhole approximation",
            ),
            indent=2,
        )
    )
finally:
    app.close()
