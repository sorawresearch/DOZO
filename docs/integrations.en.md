# Connect a model, algorithm, dataset or device to DOZO

Open **Platform → Integrations** on the Simulation Computer. Select the workspace first. **Registered adapters** contains executable inference versions, **Hugging Face imports** contains downloaded files, and **Evaluation → Checkpoints** contains weights and metrics produced by training runs.

## Try a model or algorithm

1. In **Registered adapters**, choose **Register adapter**. Start with the prefilled Cartesian gain example. Select a new lowercase ID and version for your own implementation. Set the manifest's `kind` to `algorithm` for a controller or `model` for a learned mapping.
2. Specify each input and output by name, dtype, shape, ordered features, physical units and coordinate frame. The included runtime accepts one float32 state vector and returns one float32 action vector. Its dense weights have shape `[output_width, input_width]` and the bias has shape `[output_width]`.
3. Open the new version. In **Inference input (JSON)** enter the following sample and choose **Run inference**. The supplied gain of 0.5 maps errors in meters in the robot base frame to a proposed displacement of about `[0.02, -0.01]` m in the same frame. The response includes elapsed inference time, runtime release and a digest identifying the manifest. This executes one sample on the Simulation Computer. The returned numbers are available for inspection.

   ```json
   {"inputs":{"state":[0.04,-0.02]}}
   ```

4. To replace weights, change the version and register again. Archive and restore a version from its details. To implement another algorithm in Python, use the installable example, its tests and the version-pinned runtime registration procedure. Vision-language models that take images, tokens or multiple frames use a task-specific runtime. The scene and training pages keep their own supported method/recipe catalogs. [Manifest example](../configs/integrations/cartesian-gain.json) · [Runtime developer guide](inference-adapters.en.md)

## Download from Hugging Face

1. Open **Hugging Face imports → Import from Hugging Face**. Choose **Model** or **Dataset** and enter the public repository ID or repository URL. Select a branch, tag or full commit. DOZO resolves a branch or tag to its immutable commit and verifies the bytes from that commit. [Hugging Face revision semantics](https://huggingface.co/docs/huggingface_hub/guides/download)
2. For a small first model, enter `hf-internal-testing/tiny-random-bert` and put `model.safetensors` on its own line in **File paths**. For a dataset, select `cornell-movie-review-data/rotten_tomatoes` and `test.parquet`. Leave the paths empty for all supported files. Explicit selections take exact repository paths.
3. Click **Start import**. The Simulation Computer owns the transfer. Reopen the page to find the request, its status, bytes, pinned commit and errors. In **Import details**, search the manifest by file path, inspect the SHA-256 or download a verified file. Completed snapshots with the same repository, commit and selection share storage inside that workspace.
4. If a model repository contains a DOZO adapter manifest, import that JSON file, open the ready import, type its path under **DOZO adapter manifest in this import**, then click **Register from import**. The registered version retains the source commit, file and digest. A Hugging Face Transformers configuration by itself describes a different interface. To use downloaded weights, install the corresponding model runtime and preprocessors; to train on data, map the dataset to the training recipe's episode format. A dataset import in a foundation model's format can be registered for training under **Training → Foundation models → Register a dataset**. [Foundation training](foundation-training.en.md)
5. Cancel an active transfer from its details or delete a terminal import. An import stays while a foundation training dataset is registered from it. Current defaults allow 32 GiB and 20,000 files per import, 128 GiB of snapshot data per workspace and a minimum 4 GiB of free space. Choose specific shards for larger repositories. Storage is under `/opt/dozo/current/var/dozo/hub`; each ready import shows its exact directory. The publisher's license and terms apply. This provider currently reads publicly downloadable files and leaves archives packed. [Import limits and file types](../configs/project/hub.json)

## Admission and reproducibility

| Component | Identity and input | Output and acceptance test |
| --- | --- | --- |
| Inference adapter | Workspace, ID, version, kind, runtime release and validated manifest. State declares feature order, dtype, shape, units and frame. | Check a known input/output pair with a stated tolerance. Confirm the response digest and rejects for wrong shapes or nonfinite values. Save the manifest and reference example with the experiment. |
| Model weights | Publisher, repo, immutable commit, exact files and hashes. Record a model card, license, required preprocessing, tokenizer/normalization and hardware requirements where applicable. | Verify tensor dimensions and load the weights in a compatible runtime. Use a fixed sample before running a benchmark. A ready import certifies downloaded content; a numerical test checks runtime compatibility. |
| Training dataset | Pin source files, map one record to an episode and timestep, retain source IDs, capture times, modalities and action semantics. Specify units, frame, image encoding, split and missing-data rules. | Publish a DOZO dataset version through the matching data pipeline. For scene OpenVLA, decoded RGB has shape `[H,W,3]`; pair an instruction and a seven-component action with its source step. Record normalization, gripper encoding, and train/held-out episode IDs. Keep the original snapshot and conversion version. [Data workflow](data-training.en.md) · [Scene recording contract](scene-studio.en.md) |
| Physical device | Add the manufacturer's model and category to **Hardware → Library**, then choose **Hardware → Devices → Register device** for a device instance with stable ID, role, interface and serial or stable port identity. Link it to a recognized observation source. | For a new driver, specify transport, measurement units, coordinate frame, source timestamp and stale timeout. Test startup, reconnection, absent feedback and missing power readings. USB enumeration establishes controller presence. Verified arm supply and joint feedback are separate measurements. [Monitoring guide](monitoring-metrics.md) |
| Scene or hardware policy | Map named observations and action features to the exact task schema. Declare camera calibration, action bounds, control frequency and termination rules. | Test in the target simulator and save replay and measured results. A vector returned by standalone inference has no actuator binding. A new device protocol or actuation backend requires a reviewed driver and its own supervised commissioning. |

Workspace viewers can inspect and download. Editors and administrators can register adapters, run inference and manage imports in the active workspace. Platform administrators manage hardware inventory. A device with no observation binding remains registered until its driver supplies evidence. The existing arm sources are `arm_A` (camera right) and `arm_B` (camera left); a USB discovery entry only establishes that the bus enumerated that device.

Runtime and storage settings are versioned in the project. The inference registry is stored in `var/dozo/integrations/adapters.sqlite3`. To add a custom package, pin its distribution version and register its entry point in the research host release. **Hugging Face imports** handle data files and weights; Python package installation is a separate release operation. [Runtime configuration](../configs/project/adapter-registry.json) · [Hardware inventory and roles](project-operations.en.md)

## Publish measurements from a new sensor

Add a model to **Hardware → Library** and register a device under **Hardware → Devices** (for example, device ID `bench-scale-01`). Edit the device, choose **External observation publisher** and enter `bench-scale` as the source ID. The binding becomes `external:bench-scale`. Before publishing, switch this instance on in **Hardware → Status** and save. The device ID selects the URL; the bound source identifies the publisher. A workcell editor or admin can send samples. A workcell viewer can open **Integrations → Hardware telemetry** or read the observations API. Use a synchronized source clock. The Simulation Computer stores the latest accepted sample across restarts and calculates expiry from capture time.

For an already signed-in HTTP session in Python, send a sample as follows. Set `origin` to your DOZO origin and `session` to your authenticated requests session. In an actual driver, use the capture time and the sensor's measured values.

```python
import time

sample = {
    "source": "external:bench-scale",
    "sampled_at": time.time(),
    "ttl_s": 5,
    "frame": "bench",
    "measurements": {
        "mass": {"value": 0.42, "unit": "kg"},
        "force": {"value": [0, 0, 4.12], "unit": "N"},
    },
}
path = "/api/hardware/observations/bench-scale-01"
response = session.post(origin + path, json=sample, headers={
    "Origin": origin, "X-Dozo-Workspace": "workcell",
}, timeout=5)
response.raise_for_status()
print(session.get(origin + path, timeout=5).json()["state"])
```

The example reports a scalar mass and a three-component force in the bench frame. New samples advance the timestamp. Retrying the same sample is idempotent. Keep the names, units, frame and vector widths consistent with the device's binding. Stop publishing for five seconds and refresh: the device becomes **Expired**, with its last measurement available for diagnosis. By default the endpoint accepts at most 32 channels, 64 values per vector, a 16 KiB body and a 300 s expiry. This endpoint stores measurements only. [Hardware limits](../configs/project/hardware-observations.json)

### Try a pretrained sentence encoder

Under **Hugging Face imports → Import from Hugging Face**, select **Model** and enter `sentence-transformers/paraphrase-MiniLM-L3-v2`. Use revision `4ca70771034acceecb2e72475f72050fcdde4ddc` and paste these paths, one per line, to import the Safetensors version with its tokenizer and pooling configuration.

```text
1_Pooling/config.json
README.md
config.json
config_sentence_transformers.json
model.safetensors
modules.json
sentence_bert_config.json
special_tokens_map.json
tokenizer.json
tokenizer_config.json
vocab.txt
```


### Hub snapshot integrity

Each imported file has a stored SHA-256 digest. The first read verifies the complete file on the same descriptor used to serve it. Subsequent ranges reuse that verification while the file identity, length and modification metadata match. Reusing a pinned snapshot verifies the selection. If verification fails, every ready import referencing that workspace snapshot records the error. Submit the same repository, commit and file selection to repair it. The worker verifies the replacement before restoring the original import references.

See the [robot-learning guide](../dozo/robot_learning/README.md) for policy registration, managed training, scene decisions and supervised station capabilities.
