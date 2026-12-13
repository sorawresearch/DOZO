# From a recorded run to a trained model

DOZO can fit two numerical dynamics models on the Simulation Computer from measurements saved by its simulators. Use the same workbench to choose the source runs, inspect exactly what the model will see, train against a pinned version and download the learned weights. No simulator, camera or physical arm needs to be running during training. [Datasets](/workbench/#data) · [Training](/workbench/#training) · [Chinese guide](data-training.zh-CN.md)

The numerical limits and examples below describe the shipped profile. Your live form uses the installed [research settings](research-config.en.md).

## Build and inspect a version

Choose a **Data channel** in **Datasets** to see the newest compatible version of each dataset and its earlier versions in that channel. The summary still counts the whole workspace. **Create dataset** starts with the selected channel and lets you change it. Starting from a particular source or an existing version keeps its channel fixed. For **Grasp telemetry**, use a finished Yellow cube grasp trajectory from MuJoCo or Isaac Sim. For **Joint control**, use a completed RoboDojo run with recorded joint commands and measured arm states.

A new dataset stays in the browser until you save. Leaving with an edited name, source selection or split plan asks for confirmation. Cancel the navigation to continue editing. On a phone each source shows its outcome beside its task and selection control.

1. In **Simulation**, select a finalized eligible run and click **Create dataset from run** to start with its channel and source selected. You can also open **Datasets → Create dataset**. Enter a name such as `Yellow cube contacts`. Select one data channel and 1–256 distinct, finalized source runs. Include failed grasps when studying contact loss. An operator can save versions. Viewers can inspect and download them.
2. Click **Save version**. Record its ID and digest alongside your experiment. **Version details → New version** takes the complete desired selection. Repeating the same name and source content returns the existing version. Changing the selection produces a separately addressable version.
3. Check **Samples** for the transition values, **Sources** for run IDs, split assignments and native files, **Version details → Channel schema** for vector order and units, and **Version changes** for differences against the previous version. In **Version details**, use **Manifest** for provenance and **Download JSONL** for all training and validation examples. Each row includes its run ID and split.
4. Click a run ID to inspect the simulation archive and its replay. **Native data** and **Result** retrieve files pinned by this version even after the original run is moved to trash. RGB frames and replay videos belong to the simulation archive. Back up that archive separately to retain them.

In **Samples**, choose an episode, move between pages, hover over a named signal and open **Transition values**. Expand a row to compare all measured components with the executed targets. **Episodes** shows each source run with its camera frames or replay. **Pairs** shows one training sample as observation and instruction, the recorded action and the next observation.

### Label episodes and set an augmentation recipe

**Annotation** labels the episodes of a version: instruction, outcome, quality, tags, a note, subtask segments on the timeline, and boxes drawn on frames with keyframes. Shortcuts: ←/→ frame, Space play, B box, S split segment, K keyframe, ⌘↵ save and next. Labels belong to that version. Creating the next version from it copies the labels of every run whose recorded episode is unchanged; new or changed runs start unlabeled. **Export labels** downloads them as JSON.

**Augmentation** stores one recipe per version: image crop, color jitter, camera shift and noise, joint-target noise, temporal stride and reviewed instruction paraphrases. The preview applies it to real frames. Mirroring and background randomization are refused because this workcell's arm bases are not symmetric and the runs have no segmentation masks. The preview renders in the browser. **Save recipe** stores its settings with the dataset version. CPU dynamics training runs record the recipe in their metadata and train on the original numeric transitions. OpenVLA reads pinned LIBERO demonstrations or Scene editor RGB/action episodes. The current loaders use the source data directly. **Train on this version** opens the numerical training form. Image augmentation as a training transform and export of generated variants require a separate materialization or loader step. Both pages need an operator to save. [Labels and recipes](../dozo/data/annotations.py)

| Channel | Per-transition model inputs | Target and interpretation |
| --- | --- | --- |
| `grasp-telemetry-v1` | Isaac Sim or MuJoCo `yellow_cube_grasp`. `state[3]` contains lift in mm, contacting finger-pad count 0–2 and table contact 0/1. `dt_s` is the interval between saved frames. | `next_state[3]` at the next saved frame. A lift of 0 mm means the cube is at its initial height. This channel carries contact observations without arm commands. |
| `robodojo-joint-control-v1` | `state[14]`, `action[14]`, `dt_s`. Each vector contains left joints 1–6 in radians and gripper aperture fraction, then the same seven components for the right arm. | `next_state[14]` after one native control step. State uses measured joints and aperture. Action is the recorded applied target, including gripper target. A command can originate from an earlier observation in the same motion chunk. |

Time uses the simulation clock in seconds. The grasp adapter retains the original trajectory file. The RoboDojo native download is JSONL with a relative `path` and source `raw` text per record, preserving the terminal native result, state, command and clock records. A separate `Result` link returns the archived outer result. Acquisition rejects missing measured aperture, invalid timestamps and misaligned RoboDojo episode or step IDs. The channel never substitutes a target position for a measurement. [Grasp adapter](../dozo/data/trajectory.py) · [Joint-control adapter](../dozo/data/joint_control.py)

**Train and validation groups.** In **Datasets → Create dataset**, give recordings from the same session the same capture label. A recorded capture-session ID takes precedence, and matching projected bytes always stay together. The target validation fraction is applied to independent groups. Counts in the inspector are transitions, so groups of unequal length can yield a different transition fraction. Extending a published version keeps previous assignments. The inspector shows the split plan ID and each declared session. To resample these groups for a separate experiment, choose **Start a split plan with a new seed** and enter a different integer. The new version keeps the session labels and records its own plan ID.

API clients can extend a particular same-workspace dataset version with `split_from`, optionally pass `split_groups` keyed by selected run ID, or use an integer `split_seed` from 0 to 2147483647 to begin a fresh plan. A request that joins historical training and validation groups is rejected. Historical versions keep their original assignments and digests. A single independent group supplies training only.

**Version details → Download pinned labels** returns the exact published label bytes identified by the displayed SHA-256. **Annotation → Export labels** includes subsequent working edits. Carry-over requires an unchanged native recording, numeric channel and terminal result. If another editor saves an augmentation recipe while your draft is open, your changes stay visible. **Discard draft and load saved recipe** loads their confirmed version.

## Train, fine-tune and interpret results

In **Manage runs**, open **New numerical job**. The form selects the workspace’s default numerical recipe when it is available and matches the selected dataset channel. Otherwise choose a recipe before submitting. For example, with **Measured-state dynamics** as the default, a joint-control version needs an explicit choice of **Action-conditioned joint dynamics**. Opening **Fine-tune** from a checkpoint keeps its recipe.

Review the selected dataset version and recipe before queuing. Leaving an edited training form prompts for confirmation. An **Archive unavailable** warning means the original settings could not be verified. Other jobs can proceed. Restore the exact recorded settings before retrying or using those weights.

If you open training from a dataset version, **Cancel** or **Back to dataset version** returns to that version and tab, including **Sources**. On a new source row, **On save** means the transition count is computed when the version is saved. **Unversioned** means this run is not yet part of a version. After a numerical run, **Log → Download log (JSON)** saves its events and metric history. Use **Run details → Download checkpoint** for the weights.

Click **Train on this version**, or **Fine-tune** on a completed job, to open the launch page under **Training → Manage runs**. Choose the version, recipe and initialization, then the epochs and learning rate under **Training parameters**, and click **Queue job**. Once queued, the job shows its learning curve and log. **Run details** includes the dataset version, settings revision, parent checkpoint and the checkpoint download. **Recipes** lists available algorithms. The Job ID identifies one training history.

| Control | Meaning and example |
| --- | --- |
| Recipe | **Measured-state dynamics** uses the 3D grasp channel. **Action-conditioned joint dynamics** uses the 14D RoboDojo channel. Both train from scratch on CPU and fine-tune on CUDA. |
| Initialization | **Train from scratch** starts with zero weights, so the initial prediction repeats the current state. **Fine-tune checkpoint** loads weights from a completed job using the same recipe and a compatible schema. A new job records the parent ID and starts its own epoch count. |
| Epochs | Integer 1–500, default 12. One epoch computes one full-batch update on all training transitions. Start with 12 for the first run. |
| Learning rate | In (0, 1]. A new job defaults to 0.03. Opening Fine-tune from a completed job pre-fills 0.01. This sets the fraction of a feature-covariance-bounded step. To compare 0.03 and 0.1, keep the version, epochs and initialization fixed. |
| Worker processes | The default service starts two workers. A numerical fine-tune takes the shared GPU reservation and runs its optimizer and validation in the configured CUDA interpreter. Change the shared limit with `training.workers`. |
| Request ID for API clients | Optional idempotency key, 1–96 letters, digits, periods, underscores or hyphens. Reusing it with the same configuration returns the original job. A changed configuration requires a new key. |

The worker reads the version once. It groups up to 256 rows per split and uses NumPy to accumulate the training and validation statistics separately in float64. The model predicts the normalized change from the current state. The grasp model uses scales of 100 mm, 2 pads and 1 contact flag, with a 0.1 s time scale. The joint model uses native angular/aperture units and a 0.04 s time scale. The weights have shape `[3,5]` and `[14,30]` respectively, including bias and elapsed time. Training and validation loss are mean squared errors over normalized target components. Compare validation loss with **validation persistence loss** from repeating the current state. An empty validation split gives a null loss. A lower loss measures one-step numerical prediction accuracy. Judge physical grasp success using the native result and contact replay. [Model equations](../dozo/robot_learning/world_models/residual_linear/residual_linear_dynamics.py) · [Worker](../dozo/training/worker.py)

Use **Cancel** for a queued or running job. **Retry** requeues a failed or cancelled job and continues from its last committed epoch. A worker can reclaim an abandoned job after its 30-second lease expires.

Before fine-tuning and when reading a checkpoint, DOZO compares validation episodes with the training sets of every ancestor. A matching channel SHA-256 or recorded capture session blocks reuse, even when a new split plan puts a different episode from that session in validation. Matching user-entered session labels also block reuse within the same workspace dataset. Use distinct labels for independent sessions. Older manifests without session information can only be checked by channel hash. If a check fails, inspect the pinned manifests and choose independent validation episodes or train from scratch.

New fine-tunes require CUDA. When the GPU is unavailable, the launch form shows the reason. If another workload acquires it after admission, the queue waits for the reservation. The job and checkpoint identify the compute device. Historical numerical jobs retain their recorded CPU lineage. Numerical epochs are committed with their checkpoint and a UTC Unix timestamp in `var/dozo/training/queue.sqlite3`. OpenVLA appends each optimizer step with a UTC timestamp to `var/dozo/vla/runs/<id>/metrics.jsonl` and seals the completed file. Reopen **Training → Manage runs** or the job permalink to read the recorded history. Earlier records without a wall-clock timestamp retain their original epoch/step values.

## Read exactly the same samples in Python

Run the following on the research host. The optional second example needs PyTorch in the interpreter used for your own training. Scratch numerical training uses NumPy from the research runtime. Numerical fine-tunes use PyTorch in the same CUDA environment as OpenVLA.

```bash
cd /opt/dozo/current/runtime
.venv/bin/python - <<'PY'
from dozo.data import DatasetStore
store = DatasetStore("/opt/dozo/current")
for version in store.list():
    print(version["id"], version["name"], version["channel"], version["splits"])
PY
```

Run the tensor example inside the Isaac container. On the research host, `/opt/dozo/current/bin/dozo-container -` accepts a Python program on standard input. The container sees the deployment at `/opt/dozo/current`.

```python
from dozo.data import DatasetStore
from dozo.data.torch_loader import make_dataloader

root = "/opt/dozo/current"  # Deployment mount inside the Isaac container
version_id = "ds-REPLACE_WITH_THE_VERSION_ID"
store = DatasetStore(root)
print(store.verify(version_id))   # Rehash all pinned objects once, on demand.
row = next(store.samples(version_id, split="train"))
loader = make_dataloader(root, version_id, split="train", batch_size=64,
                         workers=2, prefetch=2, pin_memory=False)
for batch in loader:
    print(batch["state"].shape, batch["next_state"].shape, batch["dt_s"].shape)
    break
```

The loader yields float32 `state[B,D]`, `next_state[B,D]`, `dt_s[B,1]`, and `action[B,14]` only for joint control. It includes float64 `t_s[B]` and a list of run IDs. Batch size accepts 1–4096, worker processes 0–32, prefetch 1–8 batches per active worker. `workers=0` iterates in the caller. Enable `pin_memory` for a CUDA training program that uses pinned host buffers. Pass both `rank` and `world_size` for explicit distributed partitioning or let an initialized PyTorch process group supply them. Every source is assigned to one rank/worker pair. Unequal source lengths can produce unequal rank batch counts. Synchronous trainers must handle uneven inputs. [PyTorch loader](../dozo/data/torch_loader.py)

## Persistence and extension points

Job details gather an experiment's metrics, plots and artifacts on one run page, with an interactive curve and navigable data and checkpoint lineage.

| Area | DOZO implementation | Present scope and extension |
| --- | --- | --- |
| Versioning, pinning, splits and lineage | Content-addressed raw/result/channel objects, immutable manifests, deduplicated publication and episode splits in the [dataset store](../dozo/data/store.py). | Four shared capture threads per API process parse files outside the write transaction. SQLite WAL serializes short commits. Use a Linux local filesystem with hard links and advisory locks. Multi-host storage and replication need a different storage backend. |
| Versions, lineage, jobs and episode playback | [Data and Training workspaces](../workbench/src/research) connect samples, source replays, version changes, learning curves, parent jobs and downloadable checkpoints. | Numerical previews, per-episode frames and replays, episode labels and augmentation recipes are available. Approval workflows require additional modules. |
| Research runs, checkpoint provenance and Torch VLA data contracts | [Job registry](../dozo/training/queue.py), leased workers, committed epoch checkpoints, compatible fine-tunes and a worker-sharded loader. | Two CPU recipes fit numerical dynamics. The GPU training workspace fine-tunes OpenVLA on hash-pinned LIBERO RGB, instructions and Cartesian actions. [OpenVLA training and task benchmarks](training-benchmarks.en.md) |

DOZO connects recording, pinning, training and fine-tuning through typed fixed stages. Arbitrary workflow graphs, multi-GPU scheduling, RLDS/LeRobot import and applying augmentation recipes during training are open extensions.

The deployment root is `/opt/dozo/current`. Dataset bytes are in `var/dozo/datasets/objects/<sha256>`, manifests in `var/dozo/datasets/catalog.sqlite3`, and job state, epoch metrics and small JSON checkpoints in `var/dozo/training/queue.sqlite3`. Back up these directories and `var/dozo/config` at a consistent point, including SQLite's live WAL state if using a filesystem snapshot. Never copy only the main database file while a writer is active.

### Verify a restored dataset or model

Open **Datasets → Sources** for the pinned run and its hashes. A damaged download returns HTTP 409. Before sending a successful download, the server verifies the exact bytes it will deliver. An export with a damaged later episode returns an error before sending its first row. Temporary files allow this check with bounded memory. A training run verifies its source, result and numerical shards at submission and again when a worker starts it. Edited bytes with the same row count still fail verification.

On the research host, use the host interpreter to audit a particular version and checkpoint. Copy their IDs from the workbench:

```bash
cd /opt/dozo/current/runtime
.venv/bin/python - ds-YOUR_VERSION train-YOUR_JOB <<'PYTHON'
from dozo.data import DatasetStore
from dozo.training import TrainingQueue
import sys
store = DatasetStore("/opt/dozo/current")
report = store.verify(sys.argv[1])
print(report)
if not report["ok"]:
    raise SystemExit(1)
model = TrainingQueue("/opt/dozo/current").checkpoint(sys.argv[2])
print(model["dataset_digest"], model["epoch"])
PYTHON
```

A checkpoint read checks its sealed bytes, job identity, dataset pin, ancestor training shards and holdout separation. Historical jobs retain their original parameter values and can have an unknown configuration revision. On the first version-2 queue open, DOZO transactionally adds a SHA-256 seal to validated historical checkpoint envelopes. The first seal adopts the bytes found during migration. An independently archived checkpoint digest can establish that those bytes also match an earlier deployment. If an audit reports a damaged object, restore that exact hash from a verified backup. For catalog/queue inconsistencies, stop both writers, restore the consistent backup set, restart and repeat the audit. Preserve the affected files for diagnosis.

To add a channel, implement a versioned adapter alongside the [native readers](../dozo/data/native.py) with feature order, units, eligibility and validated capture. Register it in the store, write native fixtures for valid and misaligned data, then add a matching recipe and tensor contract. Keep HTTP dispatch in the [research API](../web/research_api.py), job execution in the worker, and display components in the workbench. A new training algorithm can consume an existing immutable version directly through the sample iterator.


### Register a training algorithm

Define one `TrainingRecipe` in the [recipe registry](../dozo/training/recipes.py) and include it in `REGISTERED`. Deploy the same registry to the API and CPU workers. Its stable `id` appears in the workbench and saved jobs. `channel` selects compatible data versions. `schema` identifies the checkpoint layout and must change if the old state can no longer be loaded.

1. Implement `prepare(samples, checkpoint, heartbeat)`. It receives an empty dict for scratch training or the saved checkpoint on resume and fine-tune. Restore the algorithm's own parameters. Return an epoch function. `samples()` opens a fresh iterator on the pinned version. `samples("train")` and `samples("validation")` support independent, repeatable passes. Keep validation examples out of parameter updates.
2. The returned function accepts `(epoch, learning_rate)` and returns `(metrics, model_state)`. Return JSON-compatible finite losses under `train_loss` and `validation_loss` for the plotted series. Use null for an empty holdout. The worker supplies epoch, train and validation split sizes. Sample iteration checks for shutdown, renews the lease and verifies the number of rows on exhausting a pass. Call `heartbeat()` every few seconds inside long computations between reads.
3. Implement `checkpoint_fields(model_state)` to serialize small model parameters and any optimizer state needed for exact resume. The queue adds the job, parent, version, digest, training shard hashes, channel, schema, recipe, learning rate and epoch. These keys are reserved. JSON fields and metrics commit in one transaction. Large binary checkpoints would require separate durable artifact storage.

The [registration regression](../tests/test_training.py) trains and fine-tunes a piecewise-constant height estimator through the real queue. It streams new passes each epoch and stores a bin table. The two deployed linear recipes use the same interface with a single streaming pass and a weight matrix.

## Test a numerical checkpoint

In **Training → Manage runs**, open a completed numerical job and click **Run inference**. You can also open the same control in **Checkpoints → Manage → Source**. Choose a recorded source from its pinned dataset version and enter a zero-based transition index. The dialog initially selects a validation source when one exists. Click **Predict next state** to compare the predicted and measured next state for each physical signal. The signed error is predicted minus measured in the displayed unit. The joint model also shows the recorded command used as input.

**Result JSON** opens the repeatable read-only calculation, identified by the immutable job, source and transition index. Save this link to reopen the same values while the checkpoint and dataset remain available. The response includes the checkpoint SHA-256 and dataset digest. These numerical predictions run on the Simulation Computer CPU. OpenVLA closed-loop inference runs from the matching scene's checkpoint panel on the GPU.
