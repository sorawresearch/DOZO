# Reconstruct a scene from photographs or video

In Scene editor, open World transfer and choose the observation reconstruction tool. The shipped example uses six separate native MuJoCo RGB-D camera positions, five for fitting and one for validation. Reconstructing creates an editable scene revision. Select the registered RoArm-M3 and the reconstructed yellow target when creating its world family. The arm is a known mounted asset. The target shape and placement come from the photographs.

For CLI experiments, the same six-view bundle lives at `examples/reconstruction/tabletop-capture.json` in the project and the research installation.

## Capture a new scene

1. Download the [board image](/docs/examples/world-transfer/charuco-board.png) and [capture settings](/docs/examples/world-transfer/charuco-settings.json). Print the board flat. Measure the **full square pitch** and **black marker side** after printing. Set both in metres. The template uses seven columns by five rows, 30 mm squares and 22 mm markers with OpenCV's 4×4/1000 dictionary. Measure the actual paper.
2. Fix the board beside the stationary object. Default world X runs right across the chart, world Y runs up the chart and world Z points out of the paper. Express target search bounds and any known robot anchors in that frame. A known board-to-lab transform can be set through `world_from_board`. The known support height is optional.
3. Move one fixed-zoom camera around the target. Aim for eight sharp photos or a short video with varied horizontal viewpoints and heights. Keep the object fully visible and at least twelve interior board corners identifiable per frame. Include object colors under the actual lighting or supply separate object masks in a calibrated photo bundle.
4. Upload settings and ordered PNG/JPEG photos or MP4/MOV/AVI/MKV/WebM video. Set a video stride in frames. An interval of four reserves every fourth usable view for geometric validation. The server detects coded corners, estimates camera intrinsics on fitting views, estimates each view's pose, and undistorts its image. Each pose has an independent error from corners excluded from estimation.
5. Inspect the saved images, visual mesh and per-object results. Silhouette IoU compares the optical reconstruction against withheld foreground pixels. Depth MAE measures visible surface error on aligned depth if supplied. The cuboid collision proxy has its own IoU. An optical pass alone does not establish graspability. Download OBJ for a standard viewer or USDA for OpenUSD tools.

Try the [synthetic camera video](/docs/examples/world-transfer/charuco-demo.avi) with its [demo settings](/docs/examples/world-transfer/charuco-demo-settings.json), stride 1 and interval 4. These eight rendered board views test actual corner detection and camera estimation. The demo's declared source distinguishes them from physical camera measurements.

## Files and units

| Field | Meaning and example |
| --- | --- |
| `origin`, `source` | `measured` for a physical capture, `simulated` for a simulator. Fill in the template's empty `source` with your capture date, equipment and provenance or dataset URL. The saved reconstruction receipt uses this description. |
| `objects[].asset_id`, `id` | Submit a registered box or table asset for contacts and a unique instance ID, for example `cube` and `yellow`. The measured surface is rendered separately. |
| `bounds_m`, `voxel_m` | Two XYZ corners of a generous region of interest in metres and cell spacing, for example 0.002 m. Extending beyond this region or using too few distinct views can produce an incomplete shape. |
| `segmentation` | Inclusive 8-bit RGB ranges, for example yellow from `[140,100,0]` to `[255,255,100]`. A calibrated bundle can instead supply grayscale, same-resolution mask PNGs under each view's `masks[object_id]`. |
| `support_z_m`, `anchors` | Optionally record measured support-plane elevation and known placements such as the calibrated robot base. Without a base registration, leave the robot out until its position has been determined. |
| `intrinsics`, `world_from_color` | For already calibrated rectified images, use pixel-space 3×3 K and a rigid 4×4 camera-to-world transform in metres; optical XYZ is right/down/forward. Depth is uint16 optical-axis distance aligned to RGB, with `depth_unit_m`. |
| `video_stride`, `holdout_every` | Sample every Nth video frame; reserve every Nth accepted image. Defaults are 20 and 4. A static video from one optical center has no geometric parallax. |

### Reproduce from public real photos

Download the [Middlebury TempleSparseRing archive](https://vision.middlebury.edu/mview/data/data/templeSparseRing.zip) from the [original multi-view dataset](https://vision.middlebury.edu/mview/data/). From the repository with NumPy, SciPy and Pillow installed, run the following after extracting the ZIP. The adapter uses the published camera poses and photographs. A fixed +0.15 m Z translation places the display model above the editor floor. The adapter leaves the benchmark's laser scan and object bounding box unused.

```sh
python examples/reconstruction/middlebury_temple.py templeSparseRing temple.json
python -m dozo.scenes.reconstruct_cli fit temple.json temple-result
```

To prepare a raw video offline, install the OpenCV camera requirements from `examples/reconstruction/requirements.txt` together with NumPy and Pillow, then run `python -m dozo.scenes.reconstruct_cli prepare settings.json capture.json clip.mp4 --video-stride 20 --holdout-every 4`. Upload the resulting JSON from the reconstruction tool. For physical evidence, retain the original media alongside the generated bundle.

The gateway accepts a maximum of 16 MiB per request. Larger captures can be prepared offline, sampled or downscaled with correspondingly adjusted intrinsics. Each saved reconstruction retains the fitting and holdout images, source digests, evidence manifest and optical mesh. Direct raw-video upload also keeps the original media with a SHA-256 reference. Workspace access applies when files are reopened. The optical surface preserves what calibrated silhouettes and optional visible depth constrain. Hidden concavities, unobserved textures, mass and friction require additional measurements.
