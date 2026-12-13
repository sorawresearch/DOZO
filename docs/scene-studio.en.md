# Scene editor

From **Run history → Scene recordings**, filter **All experiments** to **Policy test** or search the checkpoint ID, scene name or task outcome. The row links to the training run and the replay. A completed evaluation can show **Task failed** when the simulated robot misses the goal.

Start with an empty floor, drag a robot and props into place, save a revision and run it on the Simulation Computer. The scene editor and live robot monitor have separate coordinate frames. A saved simulation has its own robot bases, camera and physics history. [Chinese manual](scene-studio.zh-CN.md)

If the Simulation Computer lacks MuJoCo Studio, you can still edit scenes and save workspace templates. Launching or repeating a MuJoCo run requires Studio. Select another installed engine for a compatible task or ask the operator to enable Studio.

## Record a first demonstration

Open [Set up a demonstration](/workbench/?studio=scene&sceneMode=demonstrate#simulation) as a workspace editor. In **Asset library**, use the plus button beside **RoArm-M3**, then click **Save scene**. You can also open a saved scene containing a robot. **Set up a demonstration** moves focus to **Scene simulation** and selects **Demonstrations**. Choose a compatible physics engine and **Sweep left and return**, check **Demonstration robot**, then click **Run simulation**. This task needs no vision model. Isaac Sim and GPU-rendered MuJoCo require a free CUDA GPU.

You can find the run in **Run history → Scene recordings**. If the list is empty, use the recording link there. If existing recordings are hidden by a search or filter, choose **Clear filters**. A preview checks the layout. Choose **Demonstrations** to record episodes for scene policy training.

## Build and run a workcell

1. Open [Scene editor](/workbench/?studio=scene#simulation) under **Simulation** in the sidebar or the phone’s **Menu**. Click **New scene** and enter a name. The editor opens a Z-up world with an implicit ground plane. Drag **Table platform** to the floor and **RoArm-M3** onto the table. On a touch screen or keyboard, use the asset's place button and the numeric inspector for precise placement. Drag the background to orbit, scroll to zoom, and use the object list to select a partially hidden item.
2. Add **Yellow cube**. To add the real NVIDIA carton, choose **White corrugated box** in **Asset library**, download the package if prompted, then place it on the table. Use the transform handles to move, rotate or scale the selection. Translation is in world meters. Rotation is roll, pitch, yaw in degrees. The position anchor is the bottom center before rotation. The RoArm anchor is its URDF base. The robot stays at unit scale to preserve its joint geometry.
3. Click **Save scene**. It stays disabled while the scene is empty or unnamed, and the inspector says which one. **Undo** and **Redo** beside the transform tools, or Cmd/Ctrl-Z, Shift-Cmd/Ctrl-Z and Ctrl-Y, step through placements, transforms and removals of this draft. Inside a text field these keys edit the field. An asset added with its plus button goes to the nearest free spot, in front of the arm first. Open an earlier arrangement with **Open scene**. Saving edited placements creates another content-addressed revision. A run stores the selected revision, asset pins, simulator settings and selected robot. You can share the URL after opening a saved version.
4. Under **Scene simulation**, choose **Physics engine → Isaac Sim** and **Run → Preview**, then click **Run simulation**. Watch the latest frame from the native simulator. After completion, open the replay, native scene and report. The editor camera only changes your authoring view. The run camera is calculated from the placed objects and the runtime camera profile.
5. To record labeled data, choose **Run → Demonstrations**, select the robot and click **Run simulation** again. Choose the default seeded sweep or the yellow cube grasp task. The physics engine measures tool displacement. Other robot instances keep their own bases and home positions. When the recording completes, click **Fine-tune OpenVLA**, then **Open training run**. In **Training → Manage runs**, select that checkpoint and **Run benchmark → Scene editor · held-out motion** to evaluate its predictions on the original held-out episode. [Training dashboard guide](training-benchmarks.en.md)

This layout reproduces the recorded four-object scene. In the transform inspector, enter the three numbers in X, Y, Z order.

| Asset | Position in m | Rotation in degrees | Scale |
| --- | --- | --- | --- |
| Table platform | 0.05, 0, 0 | 0, 0, 0 | 1, 1, 1 |
| RoArm-M3 | −0.12, −0.04, 0.04 | 0, 0, 10 | 1, 1, 1 |
| White corrugated box | 0.03, 0.11, 0.05 | 0, 0, 0 | 0.15, 0.15, 0.15 |
| Yellow cube | 0.11, 0.03, 0.045 | 0, 0, 0 | 1, 1, 1 |

## Manage scene files

Select **Open scene** to search by file name, folder or revision ID. Open the file row for its latest layout, or choose **Details** to rename it, assign a folder, mark it as a favorite, or open a specific entry in **Version history**. Version history shows each snapshot’s exact byte size. Its **JSON** link downloads the saved placements and asset pins. The referenced meshes stay in the asset cache. Click **Save file details** to publish metadata changes. **Save scene** records new geometry and placements as an immutable revision. **Save a copy** starts an independent file from the selected revision or your current draft.

**Move to Trash** hides a file from the active list and blocks new simulation launches for its revisions. Existing simulation links, recordings and training inputs remain readable. Choose **Trash → Details → Restore file** to return it to the workspace. On upgrade, each preexisting snapshot appears as its own file because the older format did not record parent revisions.

Two operators editing the same file cannot silently overwrite each other. On a conflict, the editor keeps the local draft. Use **Save a copy** to keep that draft or reopen the current version through **Open scene**. The research host stores mutable file details and revision pointers in `var/dozo/scenes/files.json` beside its immutable `definitions/` archive. Back up both together.

## Bring in assets from Hugging Face

Open **Simulation → Online library**, or choose **Browse online library** in the scene editor. The default search reads NVIDIA’s current catalog. Enter a public Hugging Face dataset URL or owner/name to switch publishers. Search for `crate black`. The right-hand card shows the license, file count and package size. The highlighted model opens in 3D automatically, including after a search, page change or reopening the library. Select another row to switch models. A short delay avoids converting rows you pass over. On a first visit, you can rotate the geometry while materials load. The camera keeps its position when the textures arrive. A model above the download limit can still be previewed within the separate preview limits. Drag with the left mouse button to orbit or with the right button to pan. Use the wheel to zoom. On a touchscreen, drag with one finger to orbit and two to pan or pinch. **Reset preview view** fits the whole model again. The list loads small publisher images only as rows become visible. Packages with missing images show an asset icon. **Download to library** downloads the pinned model to the Simulation Computer, verifies its files and generates the local editor mesh. Once **In local library** appears, choose **Back to editor** and drag the asset into any scene. A previously installed version is reused. The commit field can pin an earlier release. **Package details** allows manual registration of a specific entry USD. View-only connections can browse and preview. The card first displays a lightweight poster, up to 512 pixels on its longest edge. Choose **Publisher image** to view the original at its supplied resolution.

The list groups packages on the current page by name prefix. Scroll within the list and use **Previous** or **Next** at the bottom. Selecting a package updates the preview and details in place. Download stays disabled until the selected package and revision are verified. If you manage assets, you can switch between **Browse dataset** and **Package details** without losing the list position or an unfinished entry. **Package details** opens the selected package when available. After you edit the form it reopens your draft. Choose **Use selected package** to replace that draft or **Start blank** for manual registration. The initial dimensions are placeholders until installation reads the USD model.

Installing online assets requires OpenUSD on the research host. Without it you can still search the catalog, inspect publisher images and cached previews, and place assets already installed in the scene library.

[Open the CT injection system in DOZO](/workbench/?studio=scene&assets=online&assetSearch=CT_injection_system_a01#simulation). Select a model and orbit to inspect its original colors, texture mapping and surface finishes. **Publisher image** displays the supplied photograph or render. **3D view** restores the interactive camera. **Download to library → Back to editor** makes the model draggable. Both canvases use the same material file from the pinned revision and the same studio lighting. Saving the scene preserves that asset revision.

The Simulation Computer reads the bound USD materials and fetches their verified source images on demand. Browser textures retain the original aspect ratio and use up to 1,024 pixels on the longest edge by default. Base color, roughness, metalness and normal maps describe different surface properties. Native Isaac reads the original package at full texture resolution. The interactive CT glass uses the authored tint, roughness, opacity and index of refraction mapped to glTF. Exact reflections and transparency depend on the renderer and lighting.

If the source images exceed the transfer budget, the preview prioritizes color and opacity. The viewer marks omitted images, unsupported shaders or decoding failures as **Partial material preview**. If the material file cannot load, **Geometry only** and **Retry materials** let you keep inspecting the shape and try the material request again.

A manually registered source with a designated thumbnail also shows that image in the local asset list before installation.

At commit `99bb6c7c1247ff3a1f63e484996336e9e35b9cf8`, the NVIDIA dataset contains 2,919 top-level asset packages. The public card lists 518 GB and CC BY 4.0. It includes corrugated boxes and crates for placement, warehouse fixtures and carts for scene context, and household or industrial items for visual variation. DOZO downloads only the chosen folder, including source layers, material files, textures, licensing and metadata. It checks upstream Git/LFS identities for each file, computes its own SHA-256 inventory, resolves USD dependencies and publishes the package only after inspection. [NVIDIA SimReady Assets](https://huggingface.co/datasets/nvidia/simready-assets)

| Inspected source | Native bounds in m, X by Y by Z | Import evidence |
| --- | --- | --- |
| `box_corrugated_white_a10` | 0.4031 × 0.4092 × 0.4168 | 38,887,118 bytes. The composed USD contains a rigid body and collider. A scale of 0.15 produces a roughly 6 cm carton. |

The browser displays a mesh extracted from the actual visible USD geometry, transformed into Z-up meters. Its plain preview material keeps the editor lightweight. Isaac opens the original USD and its authored material and physics layers. Check the package's own license and keep its attribution with redistributed assets. For a manually registered source, the entered size is a provisional bounding box until the inspector measures the geometry.

## Choose an engine

| Path | Role in DOZO |
| --- | --- |
| **Isaac Sim** | Primary engine for these USD scenes. The adapter creates an articulated RoArm from URDF, static table, dynamic cube and references the asset stage. The report records whether each imported prop contributed authored rigid bodies or static geometry. Collision and rigid-body properties determine its physics behavior. [Isaac Sim physics](https://docs.isaacsim.omniverse.nvidia.com/latest/physics/simulation_fundamentals.html) |
| **MuJoCo** | Native MJCF path for scenes using the built-in table, cube and RoArm. Remove imported USD props or start another revision to select MuJoCo. Import of arbitrary vendor USD to this DOZO adapter still requires validation of articulations, collision, inertia and materials. [MuJoCo modeling guide](https://mujoco.readthedocs.io/en/stable/modeling.html) |
| **Isaac Lab** | Reuse the recorded Isaac stage and read actual articulation state through the Isaac Lab tensor API. For a parallel RL task, define resets, observations, actions, rewards and termination for each replicated environment. [Isaac Lab interactive scenes](https://isaac-sim.github.io/IsaacLab/main/source/how-to/create_scene.html) |

## Replay this scene in Isaac Lab

On the research host, run the following command with the ID of a completed Isaac demonstration. The command reserves the research GPU and opens the archived native stage in the original installation, including its saved `/physicsScene`, object placements, meshes and vendor resources.

```bash
/opt/dozo/current/bin/dozo-isaaclab-scene "$SCENE_RUN_ID"
```

The replay uses the bundled `isaacsim.exp.base.python.kit` experience with Isaac Lab’s `SimulationContext` and `Articulation` APIs. The saved USD already contains the joints. Inspect the measured deviations in the replay report.

The command prints a fresh result path under `/opt/dozo/current/var/dozo/scenes/isaaclab/<run-id>.<suffix>/result.json`. The adjacent `isaac.log` contains the simulator output. The adapter binds the existing robot with `spawn=None`, replays the first recorded episode through the native drives, and reads joint positions from Isaac Lab physics tensors. It checks the fixed base against its authored position to within 1 mm and measures the base-joint response. This single-environment example uses an Isaac Lab SimulationContext with CPU PhysX. [Adapter implementation](../simulation/isaac/isaaclab_reuse.py)


## From native frames to an OpenVLA checkpoint

Each demonstration saves upright native RGB as `uint8 [T,H,W,3]` and action labels as `float32 [T,7]`. Row `t` pairs the frame **before** control with the measured movement over the following sample interval. Columns 0–2 are world-frame TCP translation in meters. Columns 3–5 are the rotation vector of `R_after @ R_before.T` in radians. Column 6 stores gripper state, with −1 open in this capture. The loader maps that open state to OpenVLA's +1 convention. The current demonstration keeps the gripper open throughout.

The capture uses separate episode IDs and seeds for fitting and validation. Normalization uses training-episode actions. The loader selects equally spaced frames inside each episode, verifies input checksums, and stores split assignments, step indices and checkpoint identity. OpenVLA LoRA fits image, instruction and action triples. A completed demonstration measures scripted arm motion. Held-out action agreement measures offline prediction. A learned closed-loop skill would require running the adapted policy in the scene with a task-specific success predicate. [Scene loader](../dozo/robot_learning/policies/vla/openvla/openvla_scene.py) · [OpenVLA training parameters and tensors](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.en.md) · [OpenVLA project](https://openvla.github.io/)

### Verify the recording, checkpoint and scores

From the checkout, use a Python environment with NumPy and Pillow and a network connection to the research host. Pass the recording, training and benchmark IDs in that order. The shell saves the complete JSON receipt in the current directory.

On a trusted computer with the lab root installed, save a private signed-in browser state for this same HTTPS address. Only the workbench session cookie for the selected host is used. The CA file below is the public certificate obtained in the [HTTPS guide](gateway-https.en.md). Open the link in Chromium, sign in and choose the workspace with access to these runs, then close the browser.

```bash
umask 077
mkdir -p "$HOME/.dozo"
( cd workbench && npx playwright-core open --channel chrome --save-storage "$HOME/.dozo/session.json" "$DOZO_URL/workbench/" )
```

```bash
python3 scripts/verify_scene_training.py \
  --session-state "$HOME/.dozo/session.json" --ca-file DOZO-Lab-Root-CA.crt \
  "$DOZO_URL" \
  "$SCENE_RUN_ID" \
  "$TRAINING_RUN_ID" \
  "$BENCHMARK_RUN_ID" \
  > scene-training-receipt.json
```


## Deployment and files


From the DOZO source checkout, build the frontend on the development machine or a host with Node installed. Copy the checkout and built `workbench/dist` to the research host before running its overlay command. On the research host, reuse the existing inspector venv when both imports succeed. These commands recreate the missing inspector and update the existing service. Schedule a research service restart between submissions.

```bash
# Development machine, repository root
git submodule update --init --recursive
npm --prefix workbench ci
npm --prefix workbench run build

# Research host, repository root
lab_root=/opt/dozo/current
if [ ! -x "$lab_root/tools/scene-usd/bin/python" ]; then
  uv venv --python /usr/bin/python3 "$lab_root/tools/scene-usd"
fi
uv pip install --python "$lab_root/tools/scene-usd/bin/python" -r dozo/scenes/requirements.lock.txt
"$lab_root/tools/scene-usd/bin/python" -c 'from pxr import Usd; import numpy, PIL; print(Usd.GetVersion(), numpy.__version__, PIL.__version__)'
curl -fsSI "$DOZO_URL/workbench/"
```

Publish changes to the research host using the [research release procedure](project-operations.en.md#publish-and-recover-a-research-release).

| Relative to the research host deployment root | Contents |
| --- | --- |
| `configs/{simulation,research,vla,evaluation}/` | Installed scene, training and evaluation configuration. Edit the source checkout and reapply its overlay to reproduce a change. |
| `cache/scene-studio/kit/` | Dedicated Isaac shader cache for downloaded scenes. The renderer runs offline with read-only inputs, a writable run directory and a fresh Kit home. A first render with an empty cache can take longer. |
| `var/dozo/scenes/assets/<cache-key>/` | Immutable `package/`, source file and hash inventory in `manifest.json`, measured `geometry.json`, geometry fallback `preview.obj`. |
| `var/dozo/scenes/discovery/{blobs,meshes}/` | Verified source blobs and reusable material GLBs on the research host. The scene file stores the pinned asset reference. Native simulation reads the installed package. |
| `var/dozo/scenes/registered.json`, `definitions/` under `var/dozo/scenes/` | Registered source descriptors and saved scene revisions. Each definition includes placements and pinned asset metadata. |
| `var/dozo/scenes/runs/scene-run-.../` | Frozen `plan.json`, progress, latest JPEG, MP4, trace, report, native scene and per-episode recordings when applicable. |
| `var/dozo/vla/runs/vla-.../` | Training run or evaluation, exact settings, data manifest, metrics and checkpoint or evaluation artifacts. |

## Configuration reference

All four files use `schema_version: 1`. Values below are the checked-in defaults. Each run archives the effective settings. The scene fine-tuning profile overrides the shared OpenVLA recipe. Checkpoint, LoRA layers, learning rate, quantiles and optimizer details retain their documented meanings. [Base fine-tuning recipe](../configs/robot_learning/policies/vla/openvla/finetune.json) · [Recipe and suite registry](../configs/research/vla-monitor.json)

### Studio and asset library

[simulation/scene-studio.json](../configs/simulation/scene-studio.json)

To keep site preview limits across releases, create `configs/simulation/scene-studio.local.json` beside the installed profile. For example, `{"limits":{"max_preview_usd_bytes":67108864,"max_preview_triangles":1000000}}` keeps the previous 64 MiB and one million triangle limits. Either key may be omitted to inherit the shipped default. Both accept positive integers. A change updates the catalog revision for new reads and leaves archived records intact. If you edited the installed profile directly, deployment stops before replacing it. Move your preview settings into the local file, reconcile any other edits and restore the original installed profile before retrying.

| Field | Default / example | Meaning |
| --- | --- | --- |
| `limits.max_objects` | `64` | Maximum objects per saved layout. Empty scenes and the four-object example both fit. |
| `limits.max_name_length` | `96` | Maximum scene or registered asset label length in characters. |
| `limits.max_position_m` | `5` | Maximum absolute coordinate in meters. Floor anchors have nonnegative Z. |
| `limits.min_scale` | `0.01` | Minimum positive scale per axis for a prop. |
| `limits.max_scale` | `10` | Maximum scale per prop axis. For example, 0.15 gives 15% of native linear size. |
| `limits.max_rotation_deg` | `360` | Maximum absolute authored Euler angle per axis. A 90 degree yaw turns about world Z from the zero pose. |
| `limits.max_package_bytes` | `536870912` | Total uncompressed upstream bytes allowed in one selected folder. Default is 512 MiB. |
| `limits.max_package_files` | `2048` | Maximum number of files in an imported package, including textures and metadata. |
| `limits.max_preview_vertices` | `1000000` | Maximum vertex count across visible meshes after traversing USD instances. |
| `limits.max_preview_usd_bytes` | `100663296` | Maximum combined USD layer size for one interactive preview. The default 96 MiB accommodates a 75 MiB layer set without raising the installation or texture limits. Existing site overrides and installed assets are unchanged. |
| `limits.max_preview_triangles` | `1500000` | Maximum triangle count after expanding instances and triangulating faces. A surface with 740,000 quads produces 1,480,000 triangles and fits the default budget. The publisher image remains available for larger assets. |
| `limits.max_preview_cache_bytes` | `268435456` | Disk budget for generated GLB previews, 256 MiB by default. When a new preview would exceed it, the least recently requested meshes are evicted first. |
| `limits.max_preview_texture_bytes` | `268435456` | Maximum combined source bytes for images used by one material preview, before resizing. The CT uses about 240 MiB of source textures, within the default 256 MiB. Changing the budget selects a new preview cache variant. |
| `limits.max_preview_texture_edge` | `1024` | Maximum length of either output texture edge in pixels. For example, a 4096 × 2048 image becomes 1024 × 512. Changing this value selects a new material cache variant. |
| `limits.max_preview_source_cache_bytes` | `402653184` | Separate disk budget for verified source blobs used to prepare previews, 384 MiB. Preview conversion and full installation can reuse these files. |
| `limits.preview_browser_cache_bytes` | `67108864` | Memory for downloaded GLB files shared by the gallery and editor in one tab (64 MiB). The CT occupies about 23 MiB and fits. Least recently used assets are evicted when space is needed. Reopening a retained model checks its ETag and current access at the gateway; a 304 reuses the body. A change of account, permissions or workspace clears the in-memory cache. |
| `limits.preview_selection_delay_ms` | `200` | Wait this many milliseconds after selecting a row before fetching its mesh. Moving to another row within the delay cancels the pending fetch. |
| `limits.max_thumbnail_bytes` | `2097152` | Maximum bytes fetched for one publisher preview image (2 MiB), independently of the model package limit. |
| `limits.thumbnail_tile_edge` | `128` | Longest side in pixels for asset list images. A 512 × 256 publisher image appears as a 128 × 64 tile. Selecting the asset still opens the full preview. |
| `limits.thumbnail_poster_edge` | `512` | Maximum side of the right-hand poster, preserving aspect ratio. A 1600 × 900 original fits in 512 × 288 pixels. |
| `limits.thumbnail_poster_max_bytes` | `98304` | Encoded size limit per poster (96 KiB). High-detail images shrink further to fit. |
| `limits.thumbnail_poster_quality` | `82` | WebP encoding quality on a scale of 1–100. Hosts without a WebP encoder produce a size-bounded PNG. **Publisher image** always opens the original. |
| `limits.source_page_size` | `32` | Number of matching package names returned per search page. |
| `limits.max_source_packages` | `20000` | Limit on indexing the source repository. Search covers all 2,919 names in the pinned NVIDIA release. |
| `limits.download_workers` | `4` | Concurrent file transfers per selected package. |
| `limits.network_timeout_s` | `40` | Timeout in seconds for an upstream connection/read. A complete package can take longer. |
| `limits.inspection_timeout_s` | `120` | Maximum wall time in seconds for the separate OpenUSD inspector after download. |
| `limits.request_bytes` | `131072` | Largest JSON body accepted for scene changes, in bytes. |
| `uninstalled_bounds_m` | `[0.1,0.1,0.1]` | Provisional X/Y/Z box in meters for discovered assets until native geometry is inspected. |
| `inspector_python` | `tools/scene-usd/bin/python` | Interpreter path relative to the research deployment root. |

Each `assets[]` entry has a stable `id`, displayed `label`, `kind` (robot, box, table or usd), native `size_m`, preview `color`, compatible `engines` and optional placement `default_scale`. For example, the carton uses `[0.15,0.15,0.15]`. An external asset adds `source.id`, `label`, HF `repository`, full Git `revision`, folder `package`, USD `entrypoint` relative to that folder, optional relative `thumbnail` and publisher `license`. The box entry is a complete source-registration example. Registered assets live in the data store. The robot home pose comes from the five `scene.home_arm_rad` angles and `motion.open_jaw_rad` in the shared grasp profile. [Robot pose configuration](../configs/simulation/grasp.json)

### Simulation and recording

[simulation/scene-runtime.json](../configs/simulation/scene-runtime.json)

| Field | Default / example | Meaning |
| --- | --- | --- |
| `image_size_px` | `[512,384]` | Native RGB width and height, in that order. A recorded episode stores height before width in its array. |
| `fps` | `12` | Video frames and recorded action intervals per simulated second. |
| `physics_hz` | `120` | Native physics frequency. At 120 Hz with 12 fps there are 10 physics steps per action interval. |
| `preview_frames` | `24` | Frame count of a physics preview. At 12 fps, 24 frames represent two simulated seconds. |
| `demo_frames` | `16` | Frames and action labels in each demonstration episode. |
| `episodes` | `episode_000/train/31, episode_001/train/52, episode_002/validation/77` | Each entry sets a unique id, train/validation split and random seed. The seed controls base start angle and excursion. |
| `settle_steps` | `90` | Physics steps to stabilize the workcell after each reset. |
| `warmup_renders` | `8` | Isaac render warmup count before recording. |
| `task_id` | `roarm.sweep-left-return.v1` | The supported versioned sweep task selects the scripted motion, canonical model prompt, world-frame action schema and left/return evaluator. Unsupported IDs and conflicting instruction overrides reject the recording. |
| `base_sweep_rad` | `[0.4,0.65]` | Range of the seeded outward base-joint angular excursion in radians. |
| `base_start_offset_rad` | `[-0.16,0.16]` | Random additive base-joint offset from home at reset, in radians. |
| `min_observed_travel_m` | `0.015` | Required total measured TCP path length for a recorded episode. |
| `camera_direction` | `[0.44,1.12,1.14]` | World-space direction from the scene center toward the camera. It is normalized before use. |
| `camera_fovy_deg` | `43` | Vertical field of view in degrees. Increasing it widens the view. |
| `min_view_radius_m` | `0.38` | Minimum radius used when framing small or empty scenes. |
| `preview_safety_timeout_s` | `420` | Maximum wall-clock runtime for either native run mode. |
| `dynamic_box_density_kg_m3` | `600` | Density for a built-in dynamic cube. Mass scales with its volume. |
| `jpeg_quality` | `84` | Quality of the current JPEG shown in the live view. |
| `dome_intensity` | `440` | Isaac environment dome-light intensity. |
| `distant_intensity` | `900` | Isaac distant-light intensity. |
| `ground_span_m` | `24` | Ground-plane size parameter in meters for Isaac. |
| `ground_color_linear` | `[0.06,0.073,0.081]` | Ground RGB values in linear color space. |

### OpenVLA scene fine-tuning

[scene-finetune.json](../configs/robot_learning/policies/vla/openvla/scene-finetune.json)

| Field | Default / example | Meaning |
| --- | --- | --- |
| `input` | `scene_demonstrations` | Select the scene-run demonstration loader. The run ID supplies the actual input bytes. |
| `tasks` | `["scene_motion"]` | Task IDs covered by this recipe. The present recorder emits scene_motion. |
| `train_frames_per_episode` | `6` | Maximum equally spaced RGB/action pairs per training episode. Two episodes contribute 12 eligible frames to the sampling pool. |
| `validation_frames_per_episode` | `3` | Maximum equally spaced pairs per held-out episode. |
| `steps` | `4` | Number of optimizer updates in the smoke fit. |
| `accumulation_steps` | `1` | Microbatches contributing gradients before an optimizer step. |

### Held-out benchmark

[evaluation/scene-heldout-actions.json](../configs/evaluation/scene-heldout-actions.json)

| Field | Default / example | Meaning |
| --- | --- | --- |
| `suite` | `scene-heldout-actions` | Stable suite identifier saved with each evaluation. |
| `label` | `Scene editor · held-out motion` | User-facing suite name in the training workspace. |
| `kind` | `offline` | Offline predictions on archived camera observations and instructions. |
| `input` | `scene_demonstrations` | Selects the scene-capture data contract used by the training run. |
| `description` | `Compare the original and adapted OpenVLA…` | Explanation displayed to the operator. |
| `split` | `validation` | The episode partition to score. |
| `tasks` | `[{"id":"scene_motion","label":"Recorded arm motion"}]` | Each entry has id for evaluation and label for display. |


## Diagnose a failed step

| Symptom | Check and recovery |
| --- | --- |
| Search finds several root stages | Inspect the publisher's metadata, then use **Package details** to select an explicit USD path relative to its package. For this carton the root is `simready_usd/sm_box_corrugated_white_a10_01.usd`. |
| Import stops | Read the error for the package size or file-count limit, missing interpreter, checksum mismatch, unavailable layer or unsupported mesh. Verify the commit, license, complete folder and inspector versions. A failed staging directory is removed. Retry downloads after connectivity returns. |
| Scene changes are rejected | Reload the current catalog revision. Sign in as a platform administrator or select a workspace where your account has the Editor role. Check that a prop is installed, IDs are unique, Z is nonnegative and the robot has unit scale. |
| Run button is unavailable | Save the current scene, select an engine supported by every object and allow the GPU reservation to finish. Without a usable CUDA GPU on the Simulation Computer, the note above **Run simulation** says why it is held. Choose a robot instance for demonstration mode. A preview can run on an empty floor. |
| Native scene or training fails | Open the run log, trace and pinned plan. Check native frame dimensions, asset digests, motion distance and episode splits. Preserve the failed record. Reuse the completed capture for a second training run or make a new scene recording if a capture must change. |

From the source checkout, activate a Python environment with NumPy installed, then run `python3 -m unittest discover -s tests -p 'test_scene*.py'` to check scene-level storage, runner and training contracts. `python3 -m unittest discover -s web/tests -p test_scene_api.py` exercises operator and stale-revision handling. After building the frontend, `npm --prefix workbench run test:simulation` runs browser workflows against a disposable fixture. The live links above are the checks with actual GPU, renderer and model artifacts.

## Train and test a checkpoint in the editor

1. Open a saved layout or place a RoArm and props in an empty scene, then **Save scene**. Choose an engine supported by every placed asset. The NVIDIA USD carton used here runs in Isaac.
2. Under **Scene simulation**, choose **Run → Demonstrations**, the robot and **Run simulation**. When the recording finishes, select it under scene training. Check the training and validation episode/frame counts, click **Fine-tune OpenVLA**, and follow the optimizer step and **Open training run** link. A new revision needs its own demonstration to train from that layout.
3. Click **Test this checkpoint**, or choose **Run → Policy test**, then choose a **Policy robot** and **Policy checkpoint**. The card shows adapter size, validation errors, data source and checkpoint hash. **Unavailable checkpoints** explains compatibility. A policy trained on another scene can be tested when its action schema is supported.
4. Click **Run policy test**. The native simulated camera publishes an image before each inference. The browser displays the latest frame and decision number. Model startup can take longer than later decisions. The simulation can advance between browser updates. Open the same link later for the H.264 replay, decision trace, arrays and task score.
5. For a separate offline comparison select **Training → Run benchmark → Scene editor · held-out motion**. It evaluates the base and adapted models on identical frames. For a closed-loop trial review actual tool motion and the task verdict in the scene.

For T decisions, the policy archive stores `rgb[T,H,W,3]` as uint8 RGB, `final_rgb[H,W,3]`, predicted and measured actions with shape `[T,7]` and six joint targets per step. Seven action elements mean world-frame translations in meters, rotation-vector increments in radians, and a binary gripper command. Five arm joints approximate the requested pose through damped inverse kinematics. The sixth actuates the jaw. The stable data contract allows compatible scenes to be compared across engines.

The demonstrated task moves the tool left, then returns it to its starting position. This task scores both minimum leftward excursion and final position error. Other instructions require an appropriate task-specific evaluator. A box or cube placed in the scene does not turn this recording into a grasp demonstration.[Release procedures](project-operations.en.md)

### Verify or resume a run download

The completed run detail includes `artifact_sha256` for the closed files from preview, demonstration and policy runs. It covers the native scene, replay, trace, plan, final camera frame, report and any published inspection images or policy arrays. The demonstration manifest separately pins every episode NPZ. Older runs keep the hashes recorded when they ran. The plan in an older run can still be checked against its canonical JSON digest. Process logs can accumulate shutdown messages.

The Simulation Computer supports HEAD and byte ranges on episode downloads. For example, copy an episode URL from **Recorded episodes**, inspect its size with `curl -I "$URL"`, resume a partial local file with `curl -f -C - -o episode.npz "$URL"`, and compare `shasum -a 256 episode.npz` with the demonstration manifest. A changed or missing pinned file returns HTTP 409. The file served is the same snapshot the server hashed.

For the sweep task the worker measures each episode from native TCP poses and jaw feedback. A sweep episode must meet the leftward excursion and return thresholds before a training manifest is published. The new manifest records the task ID and both distances. Historical version-1 manifests with the canonical sweep instruction map to this task. Other historical labels remain available for inspection and are ineligible for new training or policy tests. To independently score a recording, run `python -m dozo.scenes.demo_artifacts /path/to/scene-run` from the checkout.

### Yellow cube grasp task

Place a unit-scale RoArm and a yellow cube in reach on a table or the ground. Select **Grasp and hold the yellow cube** in the execution controls. Choose the cube instance explicitly if the scene contains several. The native expert approaches the settled cube, descends, closes, lifts and holds. The expert can use simulator state. A learned policy receives the pre-action RGB image and instruction. Its action consists of a world-frame TCP increment in meters and radians plus a binary jaw.

The final one second of simulation is sampled at every physics step. A passing grasp requires minimum lift of 50 mm above the settled cube center, bilateral contact on at least 95% of those steps, and zero contacts with the ground or table. An incomplete window has no verdict. The open-jaw control follows the expert trajectory with open fingers and publishes its score and replay without generating training data. Simulator contact measurements belong to this simulated target instance.

Choose **Run → Open-jaw**, then **Run open-jaw control**, to launch the control. Select a grasp policy test or control in **Recorded runs** to see its **Grasp score**: the verdict and the lowest held lift, two-finger contact fraction and table contact steps beside the thresholds pinned in that run's plan. For a completed run, a strip draws the lift and two-finger contact at every physics step of the final hold, rebuilt from the run trace. The strip appears only when it reproduces the recorded minimum lift. The **Open-jaw control** card compares the newest control with the newest grasp demonstration in the scene. **Recorded runs** lists each run with its type, world, verdict, lowest lift and contact fraction.

The `grasp_policy_timeout_s` setting in `configs/simulation/scene-runtime.json` is a positive wall-clock limit in seconds for a closed-loop grasp policy, at least the per-response timeout. The default is 3600. For example, 1800 permits a 30-minute trial and leaves the simulation hold duration unchanged. Physics and render rates, phase lengths in seconds, gripper limits in radians, and success thresholds come from the existing `configs/simulation/grasp.json`. The run plan pins their values.

For a frozen OpenVLA checkpoint and a materialized transfer world, select **Reserve one sealed trial for this checkpoint and world** before launching the native policy run. DOZO compares the layout against the checkpoint's training and validation sources. The reservation pins the run ID, plan, checkpoint and layout before execution. A failure or interruption keeps its slot. Other frozen checkpoints can each run once on that same world for a paired comparison. Ordinary runs are labeled as development evidence. Workspace editors can inspect the scene, so the reservation records a prospective trial and does not establish researcher blinding.

To import an observation, compare multiple worlds and prepare a frozen checkpoint for a commissioned station, follow the [world transfer guide](world-transfer.en.md).
