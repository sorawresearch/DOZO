# Benchmark a robot checkpoint

Open **Training → Manage runs**, select a completed OpenVLA fine-tune and use **Run benchmark** to choose a suite. The selected adapter and its original base model identify the policy. A benchmark gets its own run ID and files, so another evaluation of the same checkpoint preserves the first result.

During a native LIBERO run, the **Task benchmarks** panel shows **Live simulator camera**, the current task, initial state and step. The image is a lossless RGB observation used by the benchmark, sampled at `progress_interval_steps` (five commands in the smoke profile). At completion the camera panel switches to **Episode replay**. Use **Recorded episode** to select a trial and the player to seek. Offline action evaluations use recorded demonstration frames.

| Question | Suite | Measurement |
| --- | --- | --- |
| Does adaptation improve the next action on unfamiliar demonstrations? | [Held-out actions](../configs/evaluation/libero-heldout-actions.json) | Fresh base and adapted inference on the same reserved frames. |
| Does the adapted policy actually place a bowl on the plate? | [Spatial smoke](../configs/evaluation/libero-spatial-smoke.json) | Two native rollouts. The bowl starts between the plate and ramekin, or at the center of the table. |
| Does performance transfer to the other starting locations? | [Spatial coverage](../configs/evaluation/libero-spatial-coverage.json) | All ten official spatial instructions, one frozen initial condition per task. Running this suite takes up to 2,200 policy decisions. |

The OpenVLA smoke training profile uses four training episodes across the first two tasks and reserves one episode per task. Six held-out frames can exercise the data, checkpoint and inference path. A two-episode closed-loop result changes by 50 percentage points when a single outcome changes. Use multiple initial states and sufficient episodes per task before interpreting population success rates. The upstream evaluation defaults to 50 trials per task. [Official OpenVLA evaluation](https://github.com/openvla/openvla/blob/c8f03f48af692657d3060c19588038c7220e9af9/experiments/robot/libero/run_libero_eval.py)

## What the measurements mean

Offline input consists of one instruction and one RGB image. Original LIBERO demonstrations have shape `[T,128,128,3]`, dtype `uint8`, paired with `[T,7]` control commands. DOZO rotates the raw simulator and recorded camera views by 180° once. A single prediction contains three translation controller values, three rotation controller values and one gripper sign. The native controller uses values in `[-1,1]` and `-1` opens the gripper. The decoder uses the normalization statistics saved with the adapter and computed on training episodes. The resulting errors are expressed in controller coordinates. Metric distances in centimeters or angles in degrees require independent task-space pose measurements. [Dataset adapter](../dozo/robot_learning/policies/vla/openvla/openvla_libero.py)

| Metric | Reading |
| --- | --- |
| Token accuracy | Matching autoregressively generated action token IDs divided by seven times the number of frames. Missing tokens count as misses. |
| Valid action fraction | Fraction of held-out frames with a decodable 7D action. The number of invalid adapted outputs appears in the report. |
| Translation / rotation RMSE | Root mean square error pooled across the three respective controller axes and all decodable frames. Each group uses its own denominator. |
| Gripper accuracy | Fraction of decodable predictions with the correct native open/close sign. |
| Inference latency | Time in milliseconds spent predicting a command for the current observation. In simulation the average covers commands that the simulator applied. |
| Native task success | The LIBERO BDDL goal predicate after each applied policy action. A horizon timeout or an invalid policy action counts as a scored failure. Simulator or model-runtime errors are listed separately. |
| Coverage and mean length | Completed scored episodes out of planned episodes, plus average applied actions per scored rollout. Compare success together with errors and coverage. |

**Benchmarks** and **Compare** show the latest attempt for each checkpoint and suite. Offline evaluation can show **Running** before the first score arrives. In **Benchmarks → All suites → Export CSV**, each score column names its metric and unit. Success and token accuracy use fractions from 0 to 1. The π0.5 translation RMSE uses native LIBERO controller units. Missing scores leave empty cells, measured zeros remain `0`, and the adjacent run ID and state identify the attempt.

## How the camera and simulator interact

A model process on the Simulation Computer loads the verified base checkpoint and adapter. A second local process runs official LIBERO in MuJoCo using its existing environment. It restores a fixed initial state and waits ten control steps. On each policy step, the simulator sends the current RGB image; OpenVLA predicts a native 7D action; LIBERO applies that command and reports the next image, goal predicate and reward. A run-specific H.264 replay includes the initial view and each subsequent frame. The offline suite makes independent predictions on recorded frames and reports action agreement.


## Configuration fields

| Field | Example and effect |
| --- | --- |
| `schema_version`, `suite`, `label`, `description`, `kind` | Version 1; stable ID `libero-spatial-smoke`; display name and scope in the UI; evaluator type `simulation` or `offline`. |
| `native_suite`, `tasks[].index`, `tasks[].id`, `tasks[].label` | `libero_spatial`; native task indices 0 and 2 for smoke. The native BDDL task ID must match the selected index. The short label is for display. |
| `initial_states`, `seed` | `[49]` chooses the fiftieth official initial state for each task. `seed=0` initializes the environment before reset. Initial-state indices and demonstration episode IDs belong to separate collections. |
| `settle_steps`, `max_steps` | 10 open-gripper no-op steps before scoring, then up to 220 model commands per episode. |
| `camera_size`, `replay_fps` | A 128×128 RGB observation matches the training source resolution. Replay playback is 20 frames per second. |
| `progress_interval_steps`, `simulator_timeout_s` | Refresh the active episode status every five applied commands. Wait up to 90 seconds for a native camera or step response. |
| `environment.python`, `source`, `source_commit` | The simulator interpreter is `/opt/dozo/envs/libero/bin/python`. Reuse the pinned LIBERO source under `/opt/dozo/third_party/libero`. The runner checks the Git revision and tracked changes before launch. |
| `environment.config_dir`, `mujoco_gl` | `/opt/dozo/configs/libero` contains LIBERO's BDDL, assets and initial-state paths. `egl` enables headless rendering. |
| `split` in the offline suite | `validation` uses the original training run's saved task, episode and frame IDs. The evaluator checks the current demonstration file hashes and normalization against the parent. |

## Reproduce a run

The web launcher reserves the GPU and records the parent checkpoint, configuration and artifact digests. Open a completed benchmark to inspect each task, replay and native action trace. Simulation files include `benchmark.json`, `episodes.jsonl`, `actions.jsonl` and `replays/*.mp4`. Offline `actions.jsonl` contains paired target and predicted actions, tokens, stage and frame ID. For scripted reproduction on an available research GPU, set `parent` to the directory of a completed OpenVLA training run and use a new output directory.

```bash
cd /opt/dozo/current/runtime
parent=/opt/dozo/current/var/dozo/vla/runs/REPLACE_WITH_TRAINING_RUN_ID
out=$(mktemp -d)
/opt/dozo/.openvla-venv/bin/python -m dozo.robot_learning.evaluation.robot_benchmark \
  --config /opt/dozo/current/configs/evaluation/libero-spatial-smoke.json \
  --checkpoint "$parent" --output "$out"
```

[Chinese guide](robot-benchmarks.zh-CN.md) · [Data and training](data-training.en.md)

## How Arena verifies local scores

The local leaderboard checks each completed run against its sealed protocol, source report and parent checkpoint. For OpenVLA, both base and adapted predictions must cover the recorded validation frames exactly once. For π0.5, every prediction must match a registered frame in the held-out episode. Arena recomputes token accuracy or translation RMSE from the saved actions. A closed-loop score must include each planned task and initial state exactly once. Incomplete historical measurements remain unranked. Inconsistent evidence appears under **Runs without a scored result**. A workspace member needs access to both the run and its checkpoint to inspect or cancel a benchmark.

## π0.5 held-out continuous actions

Select **Model arena → Lab · ours**, click **Run benchmark**, then select the π0.5 checkpoint and **π0.5 · LIBERO held-out continuous actions**. The same dialog is available under **Training → Manage runs**. A workspace editor can submit on one GPU. OpenPI lists more than 8 GB for inference. DOZO enforces that publisher floor. This suite was tested on one 24 GiB RTX 3090, with JAX reserving 80% of the card by default. On the Simulation Computer the evaluation uses the environment, source and tokenizer pinned by the parent checkpoint.

The current protocol admits π0.5 checkpoints fine-tuned on DOZO's registered episode-0 subset. It scores frames 0, 141 and 283 of a different 284-frame official demonstration, episode 1. The model sees two RGB images, an 8-component state and the instruction. Inference produces a ten-command window with shape `[10,7]`. The evaluator compares the first command to that frame's target. Translation and rotation RMSE are measured in native LIBERO controller coordinates, and smaller values indicate smaller errors. Gripper sign agreement is a fraction. One held-out episode measures local imitation error. Closed-loop task success and pretraining exposure require separate evidence.

For a new installation, provision the two held-out files once from the installed Python package directory. For the standard installation, the command is:

```sh
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.robot_learning.evaluation.pi05_heldout --prepare --config ../configs/evaluation/pi05-libero-heldout-actions.json
```

The profile pins the publisher dataset revision and both file hashes. The operator-configured model store contains `datasets/pi05-libero-heldout`. Each run verifies its inputs, parent package, publisher implementation and training normalization, then uses fixed per-frame noise. The report records the split, frame IDs and metric units. The action artifact preserves each prediction and target. A cancelled run remains visible in history and releases its GPU. [Official LIBERO dataset revision](https://huggingface.co/datasets/physical-intelligence/libero/tree/a4336d589d589045d1c56423ffdf3b88a0e19b1f) · [Pinned evaluation profile](../configs/evaluation/pi05-libero-heldout-actions.json)
