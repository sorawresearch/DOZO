# Training and evaluating a robot policy in DOZO

Select a publisher model under **Training → Foundation models** to see supported pre-training and fine-tuning recipes. [Foundation training guide](foundation-training.en.md)

Open **Training → Overview** on the Simulation Computer workbench. The page is titled **Training**. The Simulation Computer stores the model, training data, jobs and evaluations. Software training and benchmarks can run with the Onboard Computer offline.

## Select training hardware and a time limit

Open **Training → Manage runs → Recipes** to check the Simulation Computer before launching. A free CUDA GPU and the files for the selected recipe are separate requirements. If all GPUs are busy or reserved, wait for a free card. If the host reports no CUDA GPU, ask its administrator to check GPU visibility with `nvidia-smi` under the service account.

For missing runtime files, give the Simulation Computer administrator the recipe ID and the messages on its card. The administrator can follow the [OpenVLA setup instructions](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.en.md) to check the executable Python environment selected by `vla-monitor.json`, restore the bundled trainer if missing, and run `openvla_prepare` with the matching `finetune.json` to prepare the base weights and their manifest. Only the LIBERO recipe also checks for the configured demonstration files. Scene editor and World transfer recipes use their own demonstrations. The catalog checks file presence. The worker verifies the pinned artifacts when loading them. A workspace editor can submit once the requirements are met.

1. Sign in to the research workbench with edit access to the destination workspace. Open **Training → Manage runs → New training run** and choose a GPU recipe under **Recipe**. A compatible numerical default may already be selected. Choosing a GPU recipe displays its own training data and compute controls. For a Scene editor recipe, select a completed demonstration run from that scene.
2. Under **Training parameters → Compute allocation**, choose **Execution mode**, a **GPU device** or the participating GPUs, and the **Wall time limit (seconds)**. The card index and name come from the Simulation Computer. The same controls appear in the Scene editor and in the benchmark dialog according to the workload.
3. Click **Start fine-tuning**. The run opens after the server accepts it. Keep the URL or run ID. In **Run details**, check **Requested GPUs** and **Wall time limit**. The run record pins the physical GPU UUIDs, the configuration revision and the absolute deadline in UTC once the worker starts.
4. Follow **Training curves** as optimizer steps arrive. Close the tab, then reopen the same run in **Manage runs** to see its curves and outcome. A completed training run publishes its checkpoint under **Checkpoints**. To stop an active run, choose **Cancel run → Confirm cancellation** and wait for its terminal state.

| Workload | Available execution |
| --- | --- |
| OpenVLA LoRA on LIBERO or scene demonstrations | One available CUDA GPU, or single-host distributed data parallel (DDP) with two or more available cards and an NCCL-enabled runtime. Select the participating cards in the form. Each card needs space for a complete bfloat16 model replica. |
| OpenVLA benchmark | One selected GPU per evaluation. |
| Numerical dynamics models | Initial fitting runs on CPU. A numerical fine-tune takes a parent checkpoint and one selected CUDA GPU. |

On a single-GPU host select **Single GPU → GPU 0**. On a multi-card host, selecting physical indices 1 and 3 for LoRA creates two ranks. The launcher pins the cards by UUID, preserves their selected order, and uses one rank per card. The current trainer consumes one example per rank and microstep, so the effective global batch size is `participating GPUs × accumulation_steps`. With two cards and two accumulation steps, each optimizer update uses four examples. Rank 0 publishes the checkpoint and metrics reduced across ranks. To compare runs at the same effective batch size, adjust the per-rank accumulation in the recipe. Jobs on distinct GPU UUIDs can run together. Legacy workers and renderers that require the entire host take an exclusive host reservation.

Scene, world and physical demonstrations are prepared on the run volume before allocating GPUs. The launcher checks available bytes and file entries, checks each archived file before copying it and rechecks space for the launch configuration after preparing the inputs. A full volume or a filesystem quota error during preparation releases the staging directory.

The deployment profile [vla-monitor.json](../configs/research/vla-monitor.json) defines the following fields. An admitted VLA run keeps its deadline when the profile changes.

| Setting | Default and effect | Example |
| --- | --- | --- |
| `execution.default_wall_time_s` | 3,600 s for a new OpenVLA fit or benchmark. The web form accepts a positive whole number up to the configured maximum. | Enter 900 for a 15-minute job. |
| `execution.max_wall_time_s` | 86,400 s. Must be at least the default wall time. | Set 7,200 to cap submissions at two hours. |
| `execution.inventory_cache_s` | 4 s. Hardware polling reuses the detected GPU list for 1–60 s. Admission checks availability again. | Set 2 to refresh more frequently. |

On expiry the supervisor requests termination, allows the existing `training.shutdown_grace_seconds` (4 s by default), then stops remaining processes in the job's group. A timed-out run retains its completed optimizer rows, records `wall_time_exceeded` and releases ownership. User cancellation records `operator_cancelled`. The numerical queue upgrades existing records in place with nullable allocation fields. Historical rows retain their original device provenance.


## Read the training dashboard

Open **Training → Overview** for the latest OpenVLA run. The notices show when each record was last updated, in the Settings time zone. Select a notice or **Run details** to inspect the source record. The two colored run selectors identify the primary checkpoint and a compatible comparison. Primary is blue and Compare is orange, here, in **Compare checkpoints** and in Model arena. Their six-character ID suffixes distinguish repeated fits with the same name. Choose **No comparison** for a single run. Both run cards show the same measurements in the same order. A measurement that neither run recorded is left out, and one that only one run recorded reads **Not recorded** or **Not run** on the other card. When both runs saved policy weights, **Compare checkpoints** in the header opens them in Compare.

Under **Robot benchmarks**, select a suite to see its aggregate and per-task scores. The overview reads the latest evaluation attempt for each selected checkpoint and suite. Click the corresponding **Report** to see which trials were scored. The native simulation suite measures task completion. The held-out suite measures agreement with demonstration actions. Each displayed score keeps its own denominator.

**Compare** shows up to three checkpoint reports. Hover over a task to read the grouped bars. Success rates use a 0–100% axis. Translation error uses native controller units. Check the labels below the bars for partial results, unscored attempts and tasks that have no run. A held-out score receives a directional change only when the dataset and normalization digests match. Normalized action error and gripper agreement also require valid predictions on every frame. Simulation scores require the same recorded protocol and complete episode coverage. Use **Benchmarks** to inspect each checkpoint’s raw task matrix and the latest complete report’s paired comparison with its own base.

Under **Training curves**, hover for the recorded value and click a legend to hide or restore that trace. The same section has group navigation, search and an expanded chart with its definition and per-run statistics. Older links to the separate Metrics view open this section. **Step** uses optimizer updates for OpenVLA. CPU training runs use **Epoch**. **Time** uses elapsed trainer seconds when recorded. **Log** plots positive values. Smoothing displays an exponential moving average independently for each run. Set it to zero for raw curves. **Copy chart link** opens the same metric and checkpoints from another browser with lab access. [Live overview](/workbench/#training)

The arrows beside the latest readings show the change since the first plotted value. Each run keeps its own recorded times. Missing measurements break the line and restart smoothing. A dot marks an isolated measurement. If several readings share a timestamp, hover to see them in recording order. In an expanded chart, select **SVG** to save the visible curves with the current scale and legend. Research charts load Apache ECharts on demand. Live device charts use uPlot.

**Manage runs** contains the launch forms, full library, cancellations, checkpoint downloads and benchmark replays. Existing links containing only a job ID still open its full record. [Manage runs](/workbench/?view=runs#training)


## Run the quick experiment

1. Open **Manage runs → New training run**, select **OpenVLA 7B · LoRA** (`openvla-lora`) and click **Start fine-tuning**. This example uses the published OpenVLA 7B weights and trains LoRA adapters on aligned LIBERO RGB frames, instructions and seven-dimensional end-effector commands. Four training demonstrations contribute 24 selected frames. Two separate demonstrations contribute six held-out frames.
2. Open the run in the library. Follow optimizer updates, then compare the original and adapted policies on the six reserved frames. The checkpoint consists of adapter weights, their configuration and action normalization. Keep it with its pinned base model and task data.
3. Select **Run benchmark**, choose the completed checkpoint and the **two-task smoke** suite. Each simulated camera observation feeds the saved policy. LIBERO executes its action and evaluates the native task predicate. Inspect each task, action count, termination, replay and trace.
4. Run the **held-out action** suite to repeat the offline comparison on exactly the same frames. The **LIBERO Spatial · ten tasks** suite runs one initial state for each spatial instruction. The two-task smoke is the quick installation and data-flow check.
5. In **Manage runs**, use **Panels** to restore hidden cards. Metric groups, chart detail and per-task drilldown keep the overview compact. A job link restores the selection after a refresh. A completed benchmark links back to its training run.

## Read the panels together

| Evidence | Question it answers | Interpretation |
| --- | --- | --- |
| Optimization | Is the adapter updating? | Inspect action-token training loss, gradient norm and learning rate against optimizer step or elapsed time. A drop on a small batch can reflect its examples. |
| Action prediction | Does the policy reproduce the demonstration? | Training accuracy uses teacher-forced tokens. The held-out comparison generates actions from images and instructions; report sample counts and invalid predictions alongside normalized error, per-axis errors and gripper agreement. |
| Runtime | Can the system sustain the experiment? | Samples/s, elapsed time and peak allocated CUDA memory cover the trainer. Per-action inference latency includes model inference and is tied to the run conditions. |
| Task outcomes | Did the saved policy complete the instruction? | Inspect native successes over scored episodes, planned episodes, errors, action count and replay. Each smoke instruction has one initial state. Different initial conditions, seeds and demonstrations are needed to measure generalization. |

## Configuration and artifacts

The [monitor profile](../configs/research/vla-monitor.json) registers metric groups, featured series, the training interpreter, selectable recipes and suites. [Fine-tuning settings and examples](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.en.md) cover data identity, splits, tensor shapes and adapter parameters. [Benchmark settings and examples](robot-benchmarks.en.md) cover task names, simulation horizons, camera inputs and metric denominators.

Each run lives under `/opt/dozo/current/var/dozo/vla/runs/<run-id>/` on the research host. Inspect the actual configuration, dataset manifest, per-step metrics, held-out predictions, adapter or benchmark artifacts from run details. Recover the launch-time monitor definitions from the catalog snapshot. Completed evaluations verify their parent checkpoint before reuse. A busy GPU, superseded settings or missing verified weights prevent admission. If a worker stops before finalization, the run records an interruption. Resubmitting creates a separate run. The existing numerical CPU recipes and job history remain accessible in the same library.

The dashboard layout draws on the overview, metric groups and chart detail in [Xiaomi MiMo](https://mimo.xiaomi.com/rl/). The robot experiments use [OpenVLA](https://github.com/openvla/openvla) and [LIBERO](https://libero-project.github.io/main.html).

[Chinese guide](training-benchmarks.zh-CN.md)

## Manage checkpoints

Open **Checkpoints** for the complete CPU and OpenVLA inventory, including models from runs older than the recent jobs list. Filter by recipe, tag, favorite or evaluation status. Sort by saved date, name or stored size. **Performance** is the headline score of the checkpoint's latest saved evaluation, with its benchmark. A checkpoint without one shows a training measurement labeled **Training**, or **Not evaluated**. Select a checkpoint's name to open its page, for example `/workbench/?checkpoint=<id>#checkpoints`. The page shows the latest evaluation, every evaluation run on these exact weights, the published weights or parent checkpoint it started from, its training data and run, its training measurements and each file's size. **Run benchmark** on that page opens the evaluation dialog for the checkpoint. A training or evaluation run has its own page at `/workbench/?view=runs&run=<id>#training`. **Manage** edits tags and moves the checkpoint to or from Trash. For a LoRA adapter the total covers the adapter package, including its configuration and normalization. The pretrained 7B model lives separately.

Use **Save tags** to persist tags and the favorite flag on the Simulation Computer. If another operator updates the same checkpoint while its dialog is open, **Load latest** reloads the current revision. **Move to Trash** hides downloads and prevents new fine-tunes or benchmarks from starting with those weights. Admitted work and historical results remain available. Open the **Trash** collection to restore the same checkpoint.

To release unreferenced weights, open their record in **Trash**, choose **Delete weights permanently**, review the size and enter the full checkpoint ID. **Deletion history** retains the identity, file count, removed logical bytes and metrics. A child training run or benchmark pins its parent's weights. The service names the blocking run. A shared hard-linked VLA file or an unexpected package entry also blocks permanent removal. CPU checkpoint JSON is held in SQLite and its freed pages can be reused. Adapter deletion removes the sealed adapter files. Database allocation, compression and filesystem snapshots can change the free-space reading.

Catalog reads use `GET /api/training/checkpoints`. Writes use `PUT /api/training/checkpoints/<id>` from an authorized workspace editor or administrator, with the same-origin `Origin`, `X-Workcell-Action: train` and `X-Dozo-Config` from the catalog response. The body pins the displayed artifact `digest` and card `revision` and supplies either `changes` or `action: "purge"`, the exact ID in `confirmation` and integer `bytes`. A stale revision returns HTTP 409. Downloads always recheck the saved artifact.
