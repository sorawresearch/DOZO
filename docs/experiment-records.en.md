# Experiment records

An experiment can finish successfully while the robot misses the goal. When reporting a result, keep the run ID, the saved conditions, the observations and the task outcome together. The instructions below use DOZO's English navigation labels.

## Follow one run from setup to evidence

1. Choose your workspace. In **Simulation**, select the simulator, task, method and model. For an authored scene, open **Scene editor**, place the assets, check the camera and save a revision. Record the scene ID when you compare policies.
2. Launch the run. Keep its link. A live camera shows the current observation. The completed replay, sampled measurements and final report belong to the individual run.
3. Reopen the run from **Run history** in the same workspace. The table loads one page at a time. Search and simulator filters include all matching records in the active workspace. Select **Open analysis** to load aggregate measurements. For a simulation preset, open **Run configuration** to see the settings in force at admission, including the seed, selected device and method-specific protocol when available. The **Recording manifest** for newly finalized web runs identifies the exact published files. For an authored scene, open **Scene recordings** and select its plan, trajectory, replay or report.
4. For a training dataset, open **Data → Datasets** and create a dataset version from eligible source runs. The dataset records the source IDs, channel and split. For Scene editor OpenVLA training, choose a completed demonstration recording when launching the training run. Its episode packages are pinned into that run.
5. In **Training → Manage runs**, open the training run. Check initialization, dataset or recording, GPU selection when applicable, settings revision, recorded steps and final report. In **Run details**, save the link to the training run or checkpoint used in the experiment.
6. Launch an evaluation against that checkpoint. Keep its **separate evaluation ID**, suite or scene revision, task, initial states and termination conditions. In the evaluation report check the number attempted, completed, valid and successful wherever supplied. Reopening the browser reads the server record for the selected workspace.

## Which files answer the research question?

| Question | Evidence to keep |
| --- | --- |
| Which setup actually ran? | Preset launch configuration or Scene editor plan, method, requested and recorded model if available, seed, scene revision, camera/physics settings and dataset/checkpoint identifiers. |
| What happened during the run? | Timestamped optimizer rows or epoch log, action/observation trace, camera replay, worker errors and stop reason. Use the trace's simulation clock to align physics samples. Training and run-management timestamps use the host clock. |
| Was the task achieved? | Native outcome plus the configured criterion and recorded measurements. For a grasp, inspect bilateral contacts, lift and hold duration alongside the video. For a benchmark, inspect task-level counts and the evaluator's denominator. |
| Can I recover the same evidence? | Keep the workspace, run URL, pinned configuration, artifact inventory, dataset and checkpoint digests. Copy essential evidence with the deployment's data backup. A checksum identifies bytes. Recovering deleted bytes requires a retained copy. |

### Simulation manifest and replay

Use **Older runs** and **Newer runs** in **Simulation → Run monitor** to page through available runs. A shared link keeps its run selected. Expand **Stage history** on the run detail page or start playing or seeking a replay to load its trajectory. Stage labels appear when the recorder supplied them.

For a newly finalized web simulation, **Recording manifest** returns JSON with a SHA-256 digest and a manifest. The manifest records run ID, preset, task, method, configuration digest, host start and finish times in Unix seconds, final process state, outcome or error, and each available published filename, size in bytes and SHA-256. If the process could not start, its start time is unavailable. Shared output types include the result, trajectory, hold samples, policy decisions or turns, and replay when produced. A historical direct-CLI or web run may offer files without a manifest. Live camera images, process logs and native simulator internals are outside the web manifest's list.

A failed run can have a manifest containing only a trajectory fragment or no artifacts. Its process state remains failed. A changed or missing sealed file produces an integrity error. For example, if a replay is damaged, the original digest remains in the manifest so you can compare a backup before restoring it. With an authenticated session, the manifest URL is `/api/runs/<run-id>/recording`. The run's regular workspace permissions apply.

### Demonstrations and training

A Scene editor demonstration pairs the camera image immediately before a command with the following measured tool-center-point change. Each episode NPZ carries upright RGB as uint8 **[T, H, W, 3]** and action labels **[T, 7]**. The first three components are world-frame displacement in meters, the next three are a rotation vector in radians, and the final component is the gripper label. For new recordings the ordered little-endian float32 action digest links the native trace and the training labels. Historical episodes retain their original manifest and available checks. An illustrative 12-frame episode at 320 × 240 has image shape **[12, 240, 320, 3]** and action shape **[12, 7]**.

For a numerical job, **Log** preserves claim, cancellation, failure, retry, worker release and completion events across service restarts. The attempt number counts worker claims. Epoch numbers count committed updates and can continue across attempts. A migrated job has one observed **legacy snapshot** followed by subsequent events. For OpenVLA, a partially written optimizer row can remain pending while a worker runs. Final publication validates the ordered observations. A failed recording retains its valid prefix and error for inspection.

### Interpret and compare

Suppose the native replay shows a block lifting and the hold trace shows it falling before the configured duration. Record the actual height and elapsed hold time with the failed task outcome. If the worker stopped before measuring a hold, record the measurement as unavailable. A single successful replay demonstrates that episode. To report a rate, retain the full set of planned trials, completed trials, failures and interruptions.

For a paired comparison, start both methods from the same scene revision and seed list, and use the same metric definition, evaluation suite and checkpoint lineage policy. Report both model and evaluator versions when available. Keep public leaderboard provenance separate from measurements made in the workspace. [Scene editor](scene-studio.en.md) · [Data and numerical training](data-training.en.md) · [Training and benchmarks](training-benchmarks.en.md)
