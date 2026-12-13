# Transfer a policy from a recorded workcell to simulation and back

## Run your first simulation experiment

Open **Loops → World transfer** in the sidebar, or click **World transfer** in **Scene editor**. Use a workspace editor account to record demonstrations, train OpenVLA and test whether it can grasp and hold a yellow cube in a new layout. Both physical arms can remain disconnected.

1. In an empty **Scene editor**, open **World transfer → Load example layout**. You will see a RoArm-M3 and a yellow cube on the ground. Give the scene a name and click **Save scene**. To keep an existing scene, start from **New scene**.
2. Reopen **World transfer**. Under **New experiment**, select **Use simulated capture** and **Create transfer experiment**. Keep the default variants for the first run. This loads an archived MuJoCo RGB image and aligned depth from this exact layout. Its camera pose and target pixel are known in simulation. [Capture provenance](/docs/examples/world-transfer/provenance.txt) · [Original RGB](/docs/examples/world-transfer/rgb.png) · [Capture JSON](/docs/examples/world-transfer/capture.json)
3. In **Worlds**, select the **reference** card and click **Open scene**. Under **Scene simulation**, choose the physics engine and **Run → Demonstrations**, then **Run simulation**. Watch the live frame while it runs. When the run completes, check the replay and hold measurements. Return to **World transfer → Worlds**, select an accepted variant card, click **Save as scene revision**, then record its demonstrations in the same way.
4. Open **World transfer → Training**. Add the reference recording to **Training** and the variant recording to **Validation**. Pick a recipe, GPU and wall time. Click **Train OpenVLA on selected worlds**. Reopen this tab to find the training run, curves and checkpoint through **Training runs for this experiment**.
5. Choose a third, unused accepted layout card in **Worlds**. Save its scene revision if needed and click **Test a checkpoint**. Choose the checkpoint from step 4, check **Reserve one sealed trial for this checkpoint and world**, then click **Run policy test**. In **Evaluation & handover**, select the finished run, click **Record simulation evaluation**, then **View run and replay**. A completed run may report **Failed**. That result stays in the record and explains why handover is unavailable.

World transfer is its own page over the current scene draft, with four steps: **Capture**, **Worlds**, **Training** and **Evaluation & handover**. Each step in the bar shows whether it is done and a one-line status, for example the accepted world count or the split of the newest training run. In **Worlds**, every card draws a schematic top view of the reference scene: the support, other fixtures, the arm base, the camera when the capture includes `base_from_color`, and the cube at its offset. Footprints use each object's yaw only. A rejected card is dimmed and names its failed checks. The chip shows how the world is used. **Train** and **Validation** come from the newest training run that names this experiment. **Held out · sealed** means a sealed trial is reserved on the world. **Unassigned** means no training run or reservation uses it yet. Select a card to see its seed, XY offset, physics and each check in the side panel, with **Test a checkpoint** and **Open scene**. **Evaluation & handover** places the simulation evaluation beside the physical handover. Its **Evidence chain** marks which links of capture, world, checkpoint, trial, evaluation, handover and physical assessment are recorded.

The example uses a robot at the origin and a cube at XYZ [0.255, 0, 0.0001] m, with ground support, zero rotation and unit scale for both. Select **Use my own capture** to work with another layout. A complete simulated run gives you one observation, separate training and validation inputs, a frozen checkpoint, and a held-out native replay. Training curves measure prediction on demonstrations. The held-out run measures grasp performance.

## Start from an observation

1. Save a scene containing the RoArm-M3, the yellow cube, and its support. Use real dimensions in meters. Select the actual robot and target instances, even when the scene contains two identical arms. Register their geometry in the scene yourself.
2. In **World transfer → New experiment**, choose the saved robot, cube and support, then select the capture metadata JSON and the matching rectified RGB PNG. The example below describes a simulated 640 × 480 image. Substitute the original timestamp, camera instance, intrinsics and observation origin for your recording. After creation, the **Capture** step displays the archived observation and its facts.
3. To check a measured surface, also provide the aligned 16-bit depth PNG, its meters per count, an annotated pixel on the target, the robot instance ID, a calibration ID and the rigid color-optical-to-base transform. The selected pixel measures a point on the visible surface. Save the experiment to see its distance to the authored box surface. An RGB-only observation remains available as an image reference.
4. In **Worlds**, inspect the reference and the seeded XY variants. A rejected layout retains its reasons. Select an accepted variant and save it as a scene before recording. Both engines use the capture projection when they can resolve the camera pose in the scene. Measured captures require camera extrinsics and the base registration described below. Otherwise the native scene camera supplies simulated images.

```json
{
  "device_id": "camera-example",
  "captured_at": "2026-11-26T10:00:00Z",
  "origin": "simulated",
  "intrinsics": [[600, 0, 319.5], [0, 600, 239.5], [0, 0, 1]]
}
```

RGB has shape `[H,W,3]` and dtype uint8. Depth has shape `[H,W]` and dtype uint16. Pixel indices are zero-based `[column,row]`. Translation in the 4 × 4 `base_from_color` matrix is in meters. Optical coordinates point right, down and forward. DOZO keeps the original PNGs with their SHA-256 hashes. Origin is recorded as declared by the importer. A simulated match and a measured match have distinct statuses.

For a measured D455 capture with an accepted calibration and a matching `camera_serial`, you can also place a known cube from the image. Open **Capture**, check the marked pixel and confirm that it is the center of the top face. Click **Create reference from measured position**. DOZO recovers XY from the depth sample, checks the top height against the registered support and cube dimensions, and saves a new scene and child family. The parent retains its original placement. A side-face pixel cannot determine this center.

## Register the physical base frame

The camera calibration maps optical coordinates into the RoArm firmware base. The simulation model has its own asset root. For a measured reference or physical execution, supply an independent `base_registration` object in the capture metadata. Bind the actual `camera_serial` and `robot_device_id`. A previously imported observation without this evidence can still be inspected.

| Field | Meaning |
|---|---|
| `schema`, `asset_id`, `robot_device_id` | Use `dozo.roarm.base_registration.v1`, `roarm-m3` and the registered hardware instance. |
| `from_frame`, `to_frame`, `root_from_firmware` | The frames are `firmware_base` and `urdf_world`. Provide a right-handed rigid 4 × 4 matrix. Applied to a homogeneous point in meters, it produces the point in the asset root. |
| `fit`, `holdout` | Each list contains measured pairs with `firmware_m` and `root_m`, each XYZ in meters. Fit the transform using at least six spatially distributed point pairs and reserve at least two different pairs for the independent check. |

Collect corresponding points in both frames with a surveyed fixture. Do not generate reference coordinates by applying the matrix being checked. In the world profile, `min_fit_points` and `min_holdout_points` default to 6 and 2. Each group accepts up to 64 points (`max_points_per_group`). Defaults require 10 mm between distinct landmarks (`min_separation_m`), an 80 mm fit span (`min_span_m`) and 15 mm of off-axis and out-of-plane spread (`min_depth_m`). The maximum fit and held-out point errors are 5 mm and 8 mm (`max_fit_error_m`, `max_holdout_error_m`). Identity also requires evidence. A single observed height difference is insufficient to establish the transform.

## Record, train and evaluate

1. Open a world from the experiment and choose **Run → Demonstrations**. Run Isaac Sim or MuJoCo and inspect the contact measurements and replay. Choose **Run → Open-jaw** and **Run open-jaw control** on the same layout to check that a missed grasp is scored as a failure. The **Open-jaw control** card compares it with the newest expert demonstration.
2. In **World transfer → Training**, add recordings from different worlds. Select an entire world for training and another for validation. Equivalent layouts and duplicate episodes cannot cross splits. The manifest identifies the original scene, run, episode, digest and sampling partition. `within_capture` means the two partitions share at least one original image. `disjoint_capture_images` establishes separation by image digest only.
3. Select **OpenVLA 7B · World transfer LoRA**, the GPU and the training budget. Follow the training run to its checkpoint. The default research profile samples up to 24 frames per training episode and 12 per validation episode, with 100 optimizer steps and one gradient accumulation step. The four-step Scene editor profile is also available for wiring tests. See the [world training profile](../configs/robot_learning/policies/vla/openvla/world-finetune.json).
4. Open a third world and select **Run → Policy test**. Choose the checkpoint and reserve its sealed trial before launch. The run pins the source geometry, trial plan, checkpoint and world. A failed or interrupted launch consumes the reservation. Editors can inspect the scene, so this is a prospective evaluation with an inspectable layout.
5. In **Evaluation & handover**, record the native result and reopen its replay, measurements and checkpoint reference. The last second must contain at least 50 mm of lift at every physics step, bilateral finger contact for at least 95% of the steps and zero support contacts. An incomplete window cannot establish a pass. Retain the runs that failed when computing success rates.

The simulator expert uses object state. OpenVLA receives the pre-action RGB image and the instruction. An episode pairs RGB `[T,H,W,3]` with TCP actions `[T,7]`. The first three values specify world-frame translation in meters, the next three rotation increments in radians and the last value the binary jaw command. Physical feedback contains six measured joints. [Scene editor manual](scene-studio.en.md)

For a simulation-only visual target trial, workspace editors can POST to `/api/scenes/runs` with `mode` set to `method`, `method` set to `visual-target`, and the engine, scene ID, family ID and world ID. The yellow cube task requires a calibrated capture camera. The configured vision provider receives a rendered RGB observation and selects a pixel. The simulator projects it onto the cube's top face. Set `sealed_evaluation` to `true` before the first attempt to reserve this world and method digest. A development run precludes later sealing of the same pair. Record completed trials through `/api/scenes/worlds/{family_id}/evaluation` with the family revision, world ID and run ID. These trials are ineligible for physical handover.

## Prepare the physical trial

A workcell editor or platform administrator can prepare a handover for a registered arm. Choose the exact instance, evaluation and accepted calibration. The package records the capture, camera, checkpoint, world transform, limits and evidence digests. Read its execution blockers. Actual execution requires a passing simulation, measured depth-supported surface agreement, an accepted matching calibration, admitted devices and a commissioned station. The present calibration integration supports the Arm A and D455 pairing. A shifted simulated variant is useful for robustness testing. Before physical handover, evaluate the same frozen checkpoint on the measured reference that matches the actual workcell.

The browser prepares the package. The station owns the action controllers and the local hold-to-run switch. Consult the [commissioning guide](physical-station.en.md) before enabling this stage.

In **Evaluation & handover → Physical trial register**, register each intended trial with a batch, purpose, criterion, handover and step horizon. Download its plan and supply `--plan plan.json --output /path/to/station-outbox` to the supervised station command. Each plan uses its own directory in that outbox. Keep the directory after an interruption. A locally assigned trial without a plan appears separately from planned trials and is ineligible for development release.

Import the finished `trial.json`, then choose the station's `rgb-*.png` and `terminal.png` files in **Station frames → Resume and confirm delivery**. Reopening the browser or repeating this upload only transfers missing frames. The register counts plans awaiting return, reported and interrupted executions, outstanding frame confirmations and assessments. A lost acknowledgement stays unknown. A missing terminal exposure retains its reason. Downloaded v1 trial records retain their original trace-only status.

Record the task verdict separately with an independent PNG and review note. An editor can choose **Station frames → Release for development** once all expected frames have arrived. **Datasets → Reviewed physical development episodes** provides the immutable plan, trace, assessment, frame digests and measured learning views. Independent evaluation remains in the trial register. On a reviewed development failure, record a new measured placement for the same target and device and use **Link target remeasurement** to preserve the operator’s hypothesis and the new scene revision.

Select **Recording source** during preregistration. For a human demonstration, let the on-site operator perform the motion through the commissioned interface. Invoke the normal trial command with the downloaded plan, the matching step count and `--observe-only human_demonstration`. For an externally performed takeover use `--observe-only operator_takeover`. Both modes record time-stamped RGB, joints and measured TCP at the handover’s minimum motion interval without dispatching a command or opening an inference connection. The training manifest retains the actual exposure intervals. The final observation supplies the endpoint for the last motion label.

Under **Datasets → Reviewed physical development episodes → Fine-tune on human demonstrations**, select two successful, reviewed human demonstration episodes for the same task. Place a given workcell batch and a given device’s UTC capture day entirely in one split. Select the GPU and start fine-tuning. The Simulation Computer pins RGB with measured world-frame TCP motion and measured jaw state into the existing OpenVLA recipe. The launch checks every transition for synchronized TCP observations and the terminal exposure. Autonomous outcomes and operator takeovers support analysis. Joint-target and state-transition views require the acknowledged joint targets and measured feedback of an executed step.

## Configuration and reproducibility

| Setting | Default | Effect |
|---|---|---|
| `count`, `seed`, `offset_xy_m` | 6, 17, 0.025 m | Create six candidates plus the reference. Each XY component is sampled within ±25 mm. The same inputs reproduce the same layouts. |
| `max_worlds`, `max_offset_m` | 32, 0.15 m | Maximum requested variant count and per-axis sampling bound. |
| `max_capture_bytes`, `max_image_pixels` | 4 MiB, 4,194,304 | Limit combined original RGB and depth file bytes, and pixels per image. |
| `support_tolerance_m`, `clearance_m` | 0.001 m each | Support-height tolerance and margin at support edges and obstacles. |
| `surface_match_tolerance_m` | 0.008 m | Maximum distance from the annotated depth point to the box faces turned to the camera. A point inside or behind the box is measured from those faces. |
| `reach_min_m`, `reach_max_m` | 0.075–0.45 m | Coarse base-to-target reach bounds. Native simulation checks the motion and contact. |
| `max_steps`, `max_frame_bytes`, `max_observation_age_s` | 32, 4 MiB, 3 s | Physical steps per trial, largest exposure, and maximum age at dispatch. A one-step trial uses a horizon of one. |
| `max_translation_m`, `max_rotation_rad`, `max_joint_step_rad` | 0.005 m, 0.04 rad, 0.08 rad | Per-action translation and rotation norm limits, plus the independent physical joint limit. |
| `min_motion_time_s`, `control_timeout_s`, `model_timeout_s` | 0.5 s, 6 s, 120 s | Minimum motion time, controller deadline and model communication deadline. The observation freshness limit still applies. |

The [world profile](../configs/simulation/worlds.json), [grasp protocol](../configs/simulation/grasp.json) and [physical transfer limits](../configs/project/physical-transfer.json) have distinct scopes. The workspace database at `var/dozo/scenes/worlds/families.sqlite3` persists the capture and append-only evidence. Scene recordings, videos, datasets and model weights remain in their existing registries. Reopen the experiment to follow those references. The assistant can propose a new candidate family from a recorded development failure and preserve its parent and hypothesis. [Research assistant guide](research-assistant.en.md)

World transfer adapts the separation of observation, world variants, frozen policy evaluation and physical handover from Real2Worlds2Real. In this version operators author geometry and annotate a target surface. Image-based reconstruction of arbitrary assets, fitted contact materials and physical robot performance require separate evidence. [Borrowed source](https://github.com/real2worlds2real/real2worlds2real/tree/6c5ef5fc461a3a8830dff810231e2af0f89f1e6f)

## Calibrate and inspect a generated world

Under **World transfer → New experiment**, set **Variation profile** to **Tabletop cousins**. A fixed family seed produces repeatable placement, yaw, three cuboid dimensions, yellow finish, support appearance and lighting. Reach, clearance, support and jaw-width checks run before materialization. The immutable reference keeps its captured appearance. Each accepted variant becomes an editable scene revision after materialization.

| Measurement | What to provide | What the result means |
| --- | --- | --- |
| Level slide | Separate straight, unforced releases on the same level surface. Each sample has time in seconds and signed position in meters. Put entire releases in either `fit` or `holdout`. | Full fit tracks determine the kinetic friction coefficient. Both fit and holdout tracks need a sample in motion after release. If the object has already stopped at the first sample, record more frequently. Stopping distance alone cannot establish or validate deceleration. With this coefficient fixed, only the first `initialization_samples` positions of each holdout track (default 3) determine its start position and speed. The remaining positions determine its prediction error in meters. |
| Passive bounce | Add a `bounce` dataset with independently filmed or simulated drops. Track bottom-to-surface clearance in meters from rest through the first rebound apex. | The fit estimates effective normal restitution. A separate CPU MuJoCo solver searches contact damping using only fitting drops and reports held-out rebound error in meters against the default contact. |
| Pendulum | An independent passive rig measured in seconds and angle in radians. Supply at least four complete cycles per release and reserve an entire release for validation. | The fit estimates effective dynamic length from oscillation periods, with amplitude correction. Compare with an independently measured geometric length using optional `reference_length_m`. This result describes the pendulum fixture. |

Download the [simulated contact tracks](/docs/examples/world-transfer/contact-tracks.json) and the [actual rotary sensor measurements](/docs/examples/world-transfer/pendulum-tracks.json) to see complete input examples. Each upload identifies its source and declares whether observations were measured or simulated. The [example provenance](/docs/examples/world-transfer/provenance.txt) records attribution and changes to the public data. New fit results and raw observations persist in the selected workspace. The contact and pendulum endpoints are `POST /api/scenes/worlds/physics-fit` and `POST /api/scenes/worlds/pendulum-fit`. List saved checks with `GET /api/scenes/worlds/physics-fits` and open an individual record by appending its calibration ID.

Only accepted contact fits can define a cousin family's material. The target and named support receive the registered friction. MuJoCo uses its pair-specific damping for rebound. Isaac authors the normal restitution on the target and support colliders. Compare each engine against the same physical observation when calibrating for transfer. Camera images alone establish appearance and geometry. Actual movement measurements establish contact parameters. [Public measured pendulum experiment](https://github.com/EnzeXu/Damped_Pendulum_Dataset/tree/cbf82673641ecd65e902ad5c38a048387649a2a0)

## Run the reconstruction and policy experiment in the browser

1. Open **World transfer → Reconstruct from camera observations**. **Reconstruct simulator example** uses six native camera views of a grasp scene and preserves its registered robot pose. For your own photographs or clip, download the board and capture settings, measure the square pitch after printing, fix the board relative to the object, and film from several positions. Upload the settings and media together, or import an observation bundle with known calibrated poses. The receipt reports which views fitted the shape, the withheld-view overlap and, for RGB-D, the depth error. Save the OBJ or USD surface and inspect the scene in the editor.
2. To create related layouts, save the reference, start a world family and choose **Tabletop cousins**. Fit surface contact using separate sliding and drop tracks. The source label distinguishes measured and simulated observations. In **Physics measurements** you can reopen each fit and its raw input. Rejected or unrelated fits cannot enter a grasp study.
3. In **Policy improvement studies → Run a new policy study**, select a completed MuJoCo yellow-cube demonstration. Select a reconstructed scene containing one registered RoArm and its target, then an accepted contact fit to include the separate reconstructed-layout test. Optionally choose an existing study with a validated procedure and enable its reuse. Click **Start policy study**. The server reserves GPU 0, runs the agent and learner, freezes all three checkpoints and evaluates them on matched unseen layouts. The simulation-only job continues after the browser is closed.
4. Reopen the study to compare passes for each layout partition and policy. Select a failed baseline trial and a corrected trial for the same layout/reset. Check minimum held height, simultaneous finger contact and whether the object touched the support. Each replay, numeric joint/contact trace, native scene and model can be downloaded. The agent’s decision and review images explain which failures it chose. [Learning procedure, training parameters and reuse](world-learning.en.md)

Workspace skill recall calls the station library adapted from Real2Worlds2Real. The browser study uses DOZO’s RoArm backend and its fitted RGB policy. The borrowed release describes which original task environments are provided. [Borrowed release scope](https://github.com/real2worlds2real/real2worlds2real/blob/b329d852320776aadfd41ad806c0f7075c2d2f7f/README.md#scope-and-limits)

[Photograph and video capture instructions](photo-reconstruction.en.md)

## Commands on the commissioned station

At the station, after commissioning and sourcing its ROS 2 environment, the operator can use the following example with site-specific files, SSH host alias and interpreter paths. Use a new directory for each trial.

```sh
cd /opt/dozo/current/workcell-policy
python3 -m dozo.hardware.deployment.physical_trial \
  --package /path/to/handover.json --commissioning /path/to/site.json \
  --output /path/to/new-trial-directory --steps 1 \
  --research-host research-host --research-root /opt/dozo/current \
  --research-python /opt/dozo/.openvla-venv/bin/python
```

## Check the installed research tools

The World transfer tools are pinned to the revision in `configs/simulation/world_transfer.json`. On the research host, open `/opt/dozo/current/runtime` and use its research Python:

```bash
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.scenes.astra install
.venv/bin/python -m dozo.scenes.astra astra-e2e schemas
.venv/bin/python -m dozo.scenes.astra real2sim-harness --help
.venv/bin/python -m dozo.scenes.astra calibrated-scene-reconstruction --help
.venv/bin/python -m dozo.scenes.astra astra-station --help
```

The checkout is pinned to `b329d852320776aadfd41ad806c0f7075c2d2f7f` in `tools/world_transfer/` beside the active release. For `/srv/research/current` the tool store is `/srv/research/tools/world_transfer/`. A directory left at `tools/real2worlds2real/` from an earlier install is used until `tools/world_transfer/` exists. A source checkout uses the DOZO directory under `XDG_DATA_HOME` (default `~/.local/share`).

## Qualify a checkpoint for the station

On the fixed reference family, select a second measured capture of the same stationary cube, target instance and calibrated device. Confirm the center of its top face. The checker evaluates planar and vertical error against the archived scene tolerance; it does not refit the position. Both the calibration and fresh image provenance are checked. A failed later check supersedes a previous pass for new packages.

Evaluate the same frozen weights on the measured reference with **Apply station action, timing and step limits**, record the result, and record a passing prospective evaluation on a different layout. A v2 package pins the independent observation, checkpoint, simulation receipts and current station profile. Draft packages show their outstanding conditions. Historical v1 packages remain downloadable and their existing trials can be imported; a new physical trial needs v2. The simulation checks the action envelope, control interval, observation age and horizon. ROS/MoveIt planning performance, actual frame timing and measured hardware tracking still need a commissioned station.

At the commissioned station, use the normal inference connection and add `--latency-only` with a fresh output directory and a sample count. Omit the trial plan. This command reads the real camera and model and checks the returned candidate without sending a motion command. Open `inference-timing.json` to inspect each original exposure, model return time, candidate age, interruptions and the expired fraction among returned candidates.

## Compare native evaluations and skill reuse

In the transfer panel, **Paired native evaluations** freezes a matrix of materialized worlds, checkpoint digests, native engines and reset seeds before results arrive. Select an unused world and checkpoint combination. Rows share a deterministic initial joint offset for each seed. Run each cell and record its native verdict; a failed start consumes its cell. The JSON report includes all planned rows, attempts, interrupted runs, scored verdicts and successes. Unscored rows stay in the report. The historical single-reservation protocol keeps its original semantics.

In **Policy improvement studies**, open the study that used a prior card and select a matched no-card control. The comparison checks the committed protocol, base demonstrations and actual demonstration counts. It reports each held-out layout's success rates with the card, without it and under random corrective selection, then the average paired difference across layouts. A qualified development card alone has no independent effect measurement. The Scene editor lists each checkpoint's verified task, observation, action convention and control clock. Trajectory policies use their dedicated MuJoCo study executor; state-dynamics predictors require a controller for closed-loop decisions.

Handover uses the earliest independent reservation or matrix for these weights in the family. For a matrix, set the required success fraction before running. Every non-reference cell for the checkpoint must be scored. The package pins the plan ID, denominator, success count and all contributing report digests. An interrupted or incomplete matrix cannot qualify a checkpoint through a different successful cell.

### Reporting the station receiver version

From the installed station directory (`/opt/dozo/current/workcell-policy` by default), run `python -m dozo.hardware.deployment.station_protocol --commissioning /path/to/station.local.json > station-capability.json` with the installed receiver and commissioned profile. This command works offline. Import the JSON under **Evaluation & handover → Physical handover → Commissioning capability report** for the measured family. The report includes the maximum and supported executable versions, device and calibration identifiers, and a digest of the local configuration. The operator who imported it is recorded.

An unreported station displays **Unknown**. A v1-only report identifies the receiver upgrade needed for v2. Research-side simulation and export of pending handovers remain available in both cases. A v2 report covers protocol compatibility. On execution, the station checks its installed receiver and exact local profile against the pinned report. Reissue the package after receiver or commissioning changes. Previously issued v1 packages remain available for historical review.
