# OpenVLA fine-tuning and action validation

The example profile fits LoRA adapters on the frozen official OpenVLA-7B base in bfloat16. Each example pairs one camera image and the task instruction with the native LIBERO end-effector command at that time. The single-GPU example processes 24 sampled transitions in 12 optimizer steps and compares the base and saved adapter on six held-out transitions.

## Reproduce the runtime

Install the pinned runtime in an isolated Python 3.10 environment on the GPU worker. Use the install root, checkpoint cache and dataset directory selected by your site administrator. The shell example assumes your current directory is the DOZO checkout.

```bash
python3.10 -m venv .openvla-venv
P="$PWD/.openvla-venv/bin/python"
"$P" -m pip install --extra-index-url https://download.pytorch.org/whl/cu121 -r dozo/robot_learning/policies/vla/openvla/openvla-requirements.txt
"$P" -m dozo.robot_learning.policies.vla.openvla.openvla_prepare --config configs/robot_learning/policies/vla/openvla/finetune.json
```

The preparation command verifies the pinned model and dataset file digests. Configure storage locations in the [training profile](../../../../../configs/robot_learning/policies/vla/openvla/finetune.json); an existing artifact with the expected digest can be reused. [OpenVLA weights](https://huggingface.co/openvla/openvla-7b) · [Official LIBERO demonstrations](https://huggingface.co/datasets/yifengzhu-hf/LIBERO-datasets)

Use the Training page to submit a managed training run. For an independent command-line run, select a new output directory:

```bash
HF_HUB_OFFLINE=1 TOKENIZERS_PARALLELISM=false "$P" -m dozo.robot_learning.policies.vla.openvla.openvla_finetune \
  --config configs/robot_learning/policies/vla/openvla/finetune.json --output ./var/openvla-manual-001
```

## Profile

| Fields | Meaning and example |
| --- | --- |
| `schema_version` | Format 1 uses AdamW with zero weight decay and seven discrete action targets followed by EOS. Each GPU processes one sample per forward pass. The worker can run on one GPU or use PyTorch DistributedDataParallel (DDP) across the GPUs reserved for the job. |
| `checkpoint`, `base_revision`, `source_tree_sha256` | Local directory, upstream model commit and SHA-256 of its canonical file listing. Weights and executable model code are verified at load. |
| `dataset_root`, `dataset_revision`, `dataset_sha256`, `tasks` | Native HDF5 root, public release commit, per-task file digests and selected LIBERO task names. `task` resolves to `<task>_demo.hdf5`. |
| `train_episodes`, `validation_episodes` | Demo indices for each selected task. The shipped split uses 0 and 1 for training, 2 for evaluation. Overlap is rejected. |
| `train_frames_per_episode`, `validation_frames_per_episode` | Evenly spaced frame indices including endpoints, six training and three evaluation frames per demonstration in the shipped profile. |
| `scene_frame_cache_bytes` | Temporary disk budget for selected RGB frames for a single reader or one local DDP job. Scene/World recipes default to 134217728 bytes (128 MiB). Set 0 to disable. A reader retains up to 32 episode indices and evicts least recently used entries. An episode that exceeds the budget uses a single full-episode scratch file. Source verification and legacy Fortran decoding may use additional short-lived scratch space. Existing frozen profiles without the field use the single-episode reader. The single-node DDP supervisor first builds one read-only selection for training episodes that fit the budget; local ranks share its file descriptor. Remaining budget is divided among ranks for private fallback and validation. The operating system releases the unlinked file after the last reader exits. |
| `quantile_bounds` | Fit lower and upper quantiles of all six Cartesian components from the training episodes only. The 0.01 and 0.99 quantiles map to −1 and +1; the gripper has its own binary convention. |
| `seed` | Sets model initialization and shuffled sample order, for example 17. |
| `steps`, `accumulation_steps` | Optimizer update count and gradient accumulation steps per GPU. For a completed run, the total number of examples processed is `steps × accumulation_steps × world_size`, where `world_size` is the number of participating GPUs. With 12 updates and accumulation of 2, one GPU processes 24 examples and two GPUs process 48 in total. |
| `learning_rate`, `max_grad_norm` | AdamW step size and global gradient clipping threshold, for example 0.0002 and 1. The chart reports the norm before clipping. |
| `lora_rank`, `lora_alpha`, `lora_dropout`, `lora_targets` | Rank 8, scale 16, dropout 0 and query/value projections in the shipped adapter. Hardware memory requirements change with the selection. |

The scene reader retains selected action labels and computes exact quantiles from every training action. RGB frames are read on demand. Each loader process keeps at most one decoded episode in a temporary file and reads the current frame by offset. The reader retains zero RGB images in memory between calls. Allow temporary disk space for one full episode per process. Switching episodes verifies and expands the pinned archive again. Size memory for decoding and converting the current frame, training batches, exact action quantiles and the system’s reclaimable file cache.

## Read a run

A raw `[H,W,3]` uint8 frame is rotated 180 degrees once. The checkpoint processor builds two normalized views stacked as `[1,6,224,224]`. The instruction plus seven action IDs and EOS forms one token sequence. Prompt tokens are masked for loss. The seven target values are native OSC position and axis-angle commands plus a binary gripper. LIBERO's native −1 means open; OpenVLA's training gripper target is 1 for open. The six Cartesian components are bounded controller commands, with controller-specific scaling to meters and radians.

- `dataset.json` stores the task file hashes, episode split and frame indices. `profile.json` and `normalization.json` pin the actual settings and fitted transformation.
- `metrics.jsonl` appends each completed optimizer step. Cross-entropy includes seven action targets and EOS. Teacher-forced token accuracy scores the seven action positions. Normalized action MAE uses valid action-token predictions, accompanied by their valid fraction. The step also records learning rate, gradient norm, throughput and peak allocated CUDA memory.
- `predictions.jsonl` contains paired base and adapted greedy predictions at identical held-out indices. `report.json` gives normalized MAE, seven native-coordinate errors, gripper accuracy and latency for each task. Invalid sequences count in token accuracy and valid-sample coverage. Continuous errors use successfully decoded actions. Latency includes input processing and autoregressive decoding for one sample.
- `checkpoint/adapter_model.safetensors` stores the trainable adapter. Its config and normalization travel alongside it. The worker reloads the saved adapter before evaluation, verifies the demo sources again and records artifact digests. The small fixed split exercises the full data path. Closed-loop benchmark records measure actual task completion in the simulator.

[Chinese guide](openvla-finetune.zh-CN.md)
