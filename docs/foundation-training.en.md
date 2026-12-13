# Train a published robot foundation model

Open **Training → Foundation models**. Choose **Pre-training** or **Fine-tuning**, then a model and a registered dataset. The page displays the publisher's implementation, initial weights, data contract, hardware guidance and readiness checks. Open **Training parameters** to change the update count, batch size or save interval for this job. The form validates the overrides against the chosen dataset and selected GPUs. Submit with an editor account in the dataset's workspace. Use the run detail to inspect the native log, stop the worker and retrieve the original checkpoint files after successful training.

| Release | Published training stages in DOZO | Initial model and authoritative implementation |
| --- | --- | --- |
| MolmoAct 2 | Pre-training and fine-tuning | The action pretraining stage initializes from Molmo2-ER. Downstream fine-tuning initializes from MolmoAct2. The action tokenizer and processing assets follow the selected stage. [Ai2 experiment code](https://github.com/allenai/molmoact2/tree/6070080a20321b4f498ab30f28e1d09ac465edb7/experiments) · [Molmo2-ER](https://huggingface.co/allenai/Molmo2-ER) · [MolmoAct2](https://huggingface.co/allenai/MolmoAct2) |
| Xiaomi-Robotics-1 | Fine-tuning | XR1's released post-training code loads the 5B model and a separate pinned visual/text processor. Use native XR1 annotations, synchronized video and action statistics. [Xiaomi implementation](https://github.com/XiaomiRobotics/Xiaomi-Robotics-1/tree/0dd7aef8dc87296246aae812a1f59ccb708e5546/xr1) · [5B checkpoint](https://huggingface.co/XiaomiRobotics/Xiaomi-Robotics-1-5B) |
| π0.5 | Fine-tuning | The adapter starts from Physical Intelligence's JAX/Orbax checkpoint. Google Cloud Storage object generations pin the distributed model files. Data must match the selected openpi robot and normalization mapping. [Official openpi code and checkpoint table](https://github.com/Physical-Intelligence/openpi/tree/215abfb217dbac7d5f1273282331b9b1866c0479) · [Official base checkpoint](https://console.cloud.google.com/storage/browser/openpi-assets/checkpoints/pi05_base) |
| WALL-OSS-1.0 | Catalog entry awaiting release | As of 25 November 2026 the publisher announced the full model and separately published RoboDojo Lite checkpoints. The exact flagship weights and a matching public training entry point could not be verified. The page links the distinct Lite releases. [Flagship announcement](https://x2robot.com/blogs/wall-oss-1-en/) · [Publisher model catalog](https://huggingface.co/x-square-robot) |

### Register a dataset in the browser

An editor of the workspace can register a downloaded dataset without a shell.

1. Under **Integrations → Hugging Face imports**, import the dataset repository with **Dataset** selected and wait for **Ready**.
2. Open **Training → Foundation models**, choose the stage and model, then click **Register a dataset**.
3. Choose the import. If the data sits in a subfolder of the repository, enter that path under **Folder inside the import**, for example `lerobot/libero`.
4. Keep or change the suggested **Dataset ID** and **Label**. Edit **Training settings (JSON)**; **What each setting means** explains every key.
5. Click **Register dataset**. The server compares every relative path, byte count and SHA-256 in the selected folder and its subfolders with the Hugging Face import manifest. Missing, extra or changed files block registration. Re-import the pinned commit to repair the snapshot. If the files match, the training adapter checks the model's data format and settings. The server saves the dataset digest and settings and selects the new dataset in the form.

A dataset ID keeps its meaning. Registering the same ID again with identical data and settings changes nothing; changed data or settings need a new ID. An import cannot be deleted while a registered dataset points into it. Datasets built from runs on the **Datasets** page train the in-app policies, not these foundation models.

### Prepare the research host

Use the installed research Python from `/opt/dozo/current/runtime`. The preparation CLI checks out an immutable commit and downloads the files selected by the model registration. Separate training environments let the three native stacks use their own Torch, JAX, CUDA extensions and dataset readers. The run supervisor still owns GPU admission, deadlines, cancellation and workspace permissions. The operator's binding is the point where data becomes available to a workspace.

```sh
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.robot_learning.training.publisher list
.venv/bin/python -m dozo.robot_learning.training.publisher prepare xiaomi-robotics-1 --stage finetune
.venv/bin/python -m dozo.robot_learning.training.publisher runtime xiaomi-robotics-1
.venv/bin/python -m dozo.robot_learning.training.publisher --root /opt/dozo/current bind xiaomi-robotics-1 \
  --stage finetune --workspace legacy --id xr1-posttrain-demo \
  --label 'Xiaomi official post-training demo' \
  --dataset /opt/dozo/foundation/datasets/xr1-posttrain-demo
.venv/bin/python -m dozo.robot_learning.training.publisher --root /opt/dozo/current status xiaomi-robotics-1 \
  --stage finetune --workspace legacy --dataset xr1-posttrain-demo
```

Follow the model's `runtime_setup` instructions before running the runtime check. The command imports the registered dependencies from the isolated environment and writes a receipt. For π0.5 provisioning, the preparation interpreter needs `google-crc32c` to validate composite Google Cloud Storage objects. The runtime verifies all trained inputs against locally sealed SHA-256 digests before starting a native process. Pass `--source-only` to prepare just the algorithm checkout. Use `--settings /path/to/recipe.json` with bind to select model-specific parameters. A changed binding needs a fresh dataset ID. Use separate datasets for held-out evaluation.

| Location or field | Meaning and example |
| --- | --- |
| research/foundation-runtime.json | The central runtime profile sets home (the persistent model store, default /opt/dozo/foundation) and download_workers (parallel file transfers, default 3). Back up workspace-owned datasets on independent storage in addition to the DOZO state backup. |
| sources / environments | Both paths are keyed by model ID and Git commit. The native interpreter lives under environments/MODEL/COMMIT/bin/python. A different commit gets a separate environment. |
| weights / binding | Weights are keyed by model ID, weight ID and publisher revision. Dataset bindings live in var/dozo/foundation/bindings inside the research installation. They record the workspace, model, stage, absolute dataset path, settings and a digest over relative paths and file contents. |
| stage settings | Each model registration provides the required input format, hardware guidance, output weight patterns and example training settings. Select physical GPUs and the wall-time budget when submitting. Data layout, camera order, units, action dimensions and normalization are model-specific. |
| outputs | Each run records both configuration revisions, publisher and dataset identities, actual GPU UUIDs and termination reason. Native files and console logs belong to the run. The archive is complete only after the native trainer succeeds and the registered weight files are present. |

Use the per-model registrations for exact revisions, dependencies and settings. [XR1 registration](../configs/research/foundation/xiaomi-robotics-1.json) · [MolmoAct 2 registration](../configs/research/foundation/molmoact2.json) · [π0.5 registration](../configs/research/foundation/pi05.json) · [WALL release status](../configs/research/foundation/wall-oss-1.json)

### Rebuild the native environments

Run these commands from the installed research package. Each installer uses the same model ID and Git revision as the web catalog. On the lab host the default administrator workspace is **Existing lab resources** (ID `legacy`). Operators can register other datasets under their own workspace IDs.

```sh
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.robot_learning.training.publisher prepare pi05 --source-only
.venv/bin/python -m dozo.robot_learning.training.publisher.setup.native_linux pi05 --uv ~/.local/bin/uv
.venv/bin/python -m dozo.robot_learning.training.publisher runtime pi05
.venv/bin/python -m dozo.robot_learning.training.publisher prepare molmoact2 --source-only
.venv/bin/python -m dozo.robot_learning.training.publisher.setup.native_linux molmoact2 --uv ~/.local/bin/uv
.venv/bin/python -m dozo.robot_learning.training.publisher runtime molmoact2
.venv/bin/python -m dozo.robot_learning.training.publisher prepare xiaomi-robotics-1 --source-only
bash dozo/robot_learning/training/publisher/setup/xiaomi_robotics_1.sh
```

The `prepare MODEL --stage STAGE` command also downloads and verifies the corresponding weights. XR1 uses its publisher checkpoint and Qwen processor. Ai2 uses different initial weights for the two stages. The full GCS inventory for π0.5 includes its tokenizer. A failed byte comparison identifies the affected file and prevents training.

The research host has an isolated preparation interpreter for the content checks. Recreate it with the following commands.

```sh
cd /opt/dozo/current/runtime
prep=/opt/dozo/foundation/tools/prepare
~/.local/bin/uv venv --allow-existing --python .venv/bin/python "$prep"
~/.local/bin/uv pip install --python "$prep/bin/python" 'numpy==2.5.5' 'google-crc32c==1.7.1'
"$prep/bin/python" -m dozo.robot_learning.training.publisher prepare pi05 --stage finetune
```

### Register a dataset and tune a run

The π0.5 adapter accepts LeRobot v2.0 or v2.1. A registered LIBERO episode supplies two RGB cameras plus an 8-component float32 state and 7-component float32 action. Its native loader creates a ten-step action window. A minimal binding settings file for a two-update infrastructure check follows.

```json
{"tuning":"lora","steps":2,"batch_size":1,"save_interval":1,"seed":42,"memory_fraction":0.95}
```

Use `--settings settings.json` when binding this dataset. In the web form, **Steps** controls the number of optimizer updates, **Batch size** controls the global batch and **Save interval** controls periodic checkpoints. **Seed** controls initialization and data order. **Memory fraction** limits JAX’s allocator. **Tuning** selects LoRA or full-parameter training and updates the memory check. The server pins the effective settings to the run and keeps the registered defaults for subsequent runs. Loss on a training trajectory provides an optimization diagnostic. Evaluate generalization on held-out trajectories and tasks.

For Ai2’s separate release-reproduction post-training stage, the publisher uses the intermediate MolmoAct2-Pretrain checkpoint. The DOZO fine-tuning entry starts from the final MolmoAct2 release. [Intermediate checkpoint](https://huggingface.co/allenai/MolmoAct2-Pretrain)

For MolmoAct 2, `microbatch` is the number of examples per device per pass. The global batch must be divisible by microbatch size times GPU count. Its custom LeRobot v3 binding declares `repo_id` (for example `lab/arm-a`), ordered `camera_keys`, `state_key`, `action_key`, `horizon`, `setup_type` and `control_mode`. Those fields describe the data and robot. Register a new version when they change. The publisher pretraining mixture can be selected by setting `mixture` to `pre_post_train` and staging all constituent datasets. For a single Hugging Face import, select the directory containing `meta/info.json`. Existing collections with `<repo_id>/meta/info.json` remain supported. The trainer maps a single snapshot to its repository ID within the job directory.

For XR1, `batch_size` counts examples **per GPU** and `max_steps` counts optimizer updates. `save_interval` may range from one through `max_steps`. The optional `statistics` field is a dataset-local file such as `normalize.json`. Its mean and standard deviation arrays have shape [30,60] and its two quantile arrays have shape [1,60]. The native training recipe requires more aggregate memory for just two Adam moments than a single 24 GiB RTX 3090 provides. Registration validates every annotation under `json/` before reserving the dataset ID. Correct any reported annotation and import the repaired snapshot before retrying.

## Choose the GPU runtime and verify recovery

DOZO's current VLA queue launches the registered native interpreter and assigns visible devices through its GPU leases. Isaac already has a container launcher. For reproducible training deployments we recommend keeping the driver, admission queue and run database on the Linux host and packaging each method's training environment in a versioned image. A native virtual environment remains useful for an established site runtime or interactive debugging. A container training backend must honor the same run ID, lease, cancellation, logs and checkpoint contracts before routing web jobs to it.

- Pin the image digest, code revision, framework, CUDA runtime, dataset revision and seed on the run. Check the host driver against the image's CUDA requirements. Confirm the GPU model, available memory and a real optimizer step. [CUDA driver compatibility](https://docs.nvidia.com/deploy/cuda-compatibility/latest/why-cuda-compatibility.html)
- Assign GPU UUIDs from the scheduler. A single assigned card is normally `cuda:0` inside the job. Visibility grants access to the device; other processes can still consume its VRAM. On one 24 GiB card, select batch size, precision, accumulation and adapter tuning according to the actual model. Track peak allocated and reserved memory on representative input sizes.
- Keep training data and base weights in read-only mounts. Mount the run's checkpoint and log directory with write access for the job's numeric user. Use an image-compatible Python, size shared memory for the data loader and collect stdout, stderr, exit status and GPU metrics under the run ID. Keep the host Docker socket outside the web process. [Docker volumes](https://docs.docker.com/engine/storage/volumes/)
- On a multi-GPU host, reserve all requested cards together, pass exactly those devices to the job and start one worker per device. Verify NCCL communication, shared memory, global batch size and checkpoint ownership on that hardware. [PyTorch distributed launcher](https://docs.pytorch.org/docs/stable/elastic/run.html) · [NCCL troubleshooting](https://docs.nvidia.com/deeplearning/nccl/user-guide/docs/troubleshooting.html)

### Single-GPU acceptance

The included PyTorch probe uses synthetic observations of shape `[64, 14]` and actions of shape `[64, 7]`. It saves model and AdamW state after eight updates. A second process restores the checkpoint and must reproduce the exact weights and loss from the uninterrupted sixteenth update. Use a fresh output directory for each runtime. From a checkout:

```bash
: "${DOZO_GPU_UUID:?set the allocated GPU UUID}"
: "${DOZO_TRAIN_PYTHON:?set the native PyTorch interpreter}"
result=$(mktemp -d)
for phase in start resume; do
  CUDA_VISIBLE_DEVICES="$DOZO_GPU_UUID" "$DOZO_TRAIN_PYTHON" scripts/check_cuda_training.py "$phase" "$result/native"
done
```

For a container, select an approved PyTorch image by digest and its Python executable. The example assumes the selected image allows the host operator's numeric user to execute Python. Some vendor images restrict interpreter access to an image-specific group. Grant that group to the job when needed and keep the result directory writable by the operator.

```bash
: "${DOZO_TRAIN_IMAGE:?set the approved image digest}"
: "${DOZO_IMAGE_PYTHON:?set the interpreter or Python launcher inside the image}"
for phase in start resume; do
  docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges \
    --gpus "device=$DOZO_GPU_UUID" --user "$(id -u):$(id -g)" --shm-size 256m \
    -e HOME=/tmp -e NVIDIA_DRIVER_CAPABILITIES=compute,utility \
    -v "$PWD/scripts/check_cuda_training.py:/probe.py:ro" -v "$result:/result" \
    --entrypoint "$DOZO_IMAGE_PYTHON" "$DOZO_TRAIN_IMAGE" /probe.py "$phase" /result/container
done
```

In an installed research release the probe is `deploy/check_cuda_training.py`. The reported memory measures this small setup check. Measure model quality, throughput and memory for the actual model, batch and dataset in a separate experiment.
