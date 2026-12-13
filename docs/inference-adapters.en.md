# Register and test an inference adapter

Workspace registrations support offline vector inference and compatible MuJoCo scene tasks. Editors register each controller and scorer independently, then choose the two versions in the Scene editor. The registered manifest records input and output semantics, runtime release, creator, creation time and a SHA-256 digest. [Runnable manifest](../configs/integrations/cartesian-gain.json)

## Register a first version

1. Sign in and select the workspace that should own the version. Open **Integrations → Registered adapters → Register adapter**.
2. Start with the Cartesian gain example. It maps signed Cartesian errors in meters to proposed offsets in the same coordinate frame. Save the manifest and open its record.
3. Enter one input sample and run offline inference. The sample below should produce approximately 0.02 and −0.01 meters. JSON contains decimal representations of float32 results.

```json
{"inputs":{"state":[0.04,-0.02]}}
```

For a Hugging Face model, include the inference manifest in its repository, import the JSON file into the same workspace, open the completed import, then select the file and register it. DOZO verifies its file digest and saves the originating repository, immutable commit and file SHA-256. The registry also keeps its own validated manifest, so removing the download later preserves the registered version. Standard Hugging Face model or tokenizer configuration files require a model-specific runtime before they can be used for prediction.

### Transformer and OpenVLA checkpoints

A Hugging Face import can store a supported transformer's weight shards and configuration at a pinned commit. The bundled adapter accepts numeric vectors and JSON dense weights. A downloaded safetensors shard, image, prompt or arbitrary transformer checkpoint cannot be passed to this vector endpoint. For the existing OpenVLA track, use its pinned processor, model implementation, checkpoint and normalization statistics. Its native single-image runner preprocesses RGB and instruction tensors and decodes action tokens. For a different VLA, add its reviewed loader to an appropriate compute worker, specify image conventions, tokenization and action scaling, validate a held-out observation against the reference, and wire that runtime into the relevant recipe or scene connector. [OpenVLA runner](../dozo/robot_learning/policies/vla/openvla/openvla_inference.py) · [OpenVLA training and evaluation](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.en.md)

### Manifest fields

| Field | Meaning and example |
| --- | --- |
| `schema_version` | Integer schema identifier, currently `1`. |
| `id`, `version` | A lowercase ID starting with a letter and a numeric major.minor.patch version, e.g. `cartesian-gain` and `1.0.0`. A changed manifest or source needs a new version. |
| `name`, `kind`, `adapter` | Display name, inventory category (`model` or `algorithm`) and installed runtime ID, e.g. `dense_numpy_v1`. The category is for discovery. The runtime implements prediction. |
| `inputs`, `outputs` | Each contains one named tensor, e.g. `state` or `action`. Use a fixed shape such as `[2]` with `dtype: "float32"`. Each request contains a single sample. |
| `features` | Distinct component labels in tensor order, e.g. `["error_x","error_y"]`. |
| `units`, `frame` | Supply one unit label per component, e.g. `["m","m"]`, and one frame label such as `robot_base`. Use `1` as a string for dimensionless quantities. The caller supplies data in the declared units and coordinate frame. |
| `parameters` | Runtime-specific JSON. For the dense runtime, `layers` is an ordered array. Each layer supplies `weights[O,I]`, `bias[O]` and `activation`. For example a 2 × 2 diagonal matrix with 0.5 on the diagonal halves both inputs. |

Each dense layer evaluates `W @ x + b` and applies `identity`, `relu` or `tanh`. The last dimension must match the output contract. Booleans, numeric strings, missing components, extra input names, nonfinite numbers and output shape mismatches fail validation. The inference call returns a proposed numerical output, with no route to an actuator.

## Bring a trained PyTorch model

In a DOZO checkout, call the [exporter](../examples/adapters/export_torch_dense.py) from your training process with the fitted model already in memory. It accepts a float32 PyTorch Linear or flat Sequential MLP of Linear layers with optional ReLU or Tanh activations. A bias-free layer receives a zero bias. The exported manifest contains trained weights and runs via NumPy on the Simulation Computer. The only process that requires PyTorch is the exporter. Hooks and unsupported transforms are rejected.

The example assumes your model has two inputs and two outputs. Replace the template's shape, feature names, units and coordinate frame with the actual training contract before exporting; record normalization in your preprocessing or incorporate it in the affine weights.

```python
import json
from pathlib import Path

from examples.adapters.export_torch_dense import export_dense

contract = json.loads(Path("configs/integrations/cartesian-gain.json").read_text())
contract.update(id="learned-offset", name="Learned offset", version="1.0.0")
manifest = export_dense(trained_model.eval(), contract)
Path("adapter.json").write_text(json.dumps(manifest, separators=(",", ":"), allow_nan=False))
```

Register the resulting JSON or include it in a Hugging Face model repository. The [reference test](../tests/test_torch_dense_export.py) fits a 2 → 4 → 2 network with SGD, exports its weights in [out, in] order and compares the DOZO prediction with native PyTorch on 32 held-out vectors (absolute and relative tolerance 1e−6). Repeat this comparison on representative data for each new model.

## Implement a new algorithm

The [band controller package](../examples/adapters/band-controller) implements a reviewed runtime. It uses a component-wise dead band, proportional gain and maximum absolute step. For its [example manifest](../examples/adapters/band-controller/manifest.json), inputs of 0.004 m and −0.3 m yield 0 m and approximately −0.01 m.

1. Implement `label`, `validate(parameters, input_width, output_width, limits)` and `predict(parameters, state)`. Validation must reject unknown, malformed or excessive parameters and incompatible widths. Prediction receives one finite NumPy float32 array of shape `[I]`. Return one finite NumPy float32 array of shape `[O]`. Keep computation bounded and avoid file, network or device side effects. These plugins run inside the research service process. [Example implementation](../examples/adapters/band-controller/dozo_band_controller.py)
2. Declare the runtime ID in the package entry-point group `dozo.inference.v1`. Review the source and dependencies, then build its wheel in a checkout. The following commands assume the builder has setuptools, wheel and NumPy installed. [Package declaration](../examples/adapters/band-controller/pyproject.toml)

```bash
python -m pip wheel --no-deps --no-build-isolation \
  --wheel-dir /tmp/dozo-reviewed-wheels ./examples/adapters/band-controller
```

3. Install that reviewed wheel into the research host workbench interpreter. Append the entry below to `enabled_plugins` in the release profile, then deploy the simulation-host overlay through the normal release tool and restart `dozo-sim-viewer.service`. Confirm that the runtime is available in the integration catalog. [Adapter profile](../configs/project/adapter-registry.json) · [Deployment workflow](project-operations.en.md)

```bash
/opt/dozo/current/runtime/.venv/bin/python -m pip install --no-deps \
  /tmp/dozo-reviewed-wheels/dozo_band_controller-1.0.0-py3-none-any.whl
```

```json
{"id":"band_controller","distribution":"dozo-band-controller","version":"1.0.0"}
```

4. Register the example manifest in your workspace, test both sides of the dead band and inspect the recorded runtime release. Keep published plugin versions immutable and bump their versions when behavior changes. A registered manifest requires its original runtime release to predict again. Installing a different release keeps the old manifest readable.

### Limits and permissions

| Profile key | Default | Scope |
| --- | ---: | --- |
| `max_manifest_bytes` | 1,048,576 | Maximum request size, imported adapter JSON file size and stored canonical manifest size in bytes. |
| `max_workspace_bytes` | 33,554,432 | Sum of stored manifest bytes per workspace, including archived versions. |
| `max_versions_per_workspace` | 256 | Maximum number of stored versions per workspace. |
| `max_vector_width` | 256 | Maximum component count of an input, output or dense hidden layer. |
| `max_dense_layers` | 8 | Maximum layer count for the bundled dense runtime. |
| `max_dense_parameters` | 65,536 | Sum of all dense weight and bias elements in one manifest. |
| `enabled_plugins` | `dozo-radial-step==1.0.0` | Allowlisted package pins on this installation. Each pin supplies the runtime ID, distribution name and exact version. |

Workspace viewers can inspect entries and their manifests. Editors and administrators can register, predict, archive and restore versions. Only platform administrators can permanently delete an archived version, with its exact digest. Switch to the owning workspace before managing its records. Workspace retirement requires removing all owned adapter versions and Hugging Face imports. The durable registry is under `var/dozo/integrations/adapters.sqlite3` in the research deployment root.

### HTTP interface

All routes start at `/api/integrations/adapters`. Mutations use the session cookie, the workbench origin, `Content-Type: application/json` and `X-Workcell-Action: adapter`. Set `X-Dozo-Workspace` to the selected workspace to reject stale-tab requests.

| Method and suffix | Request or response |
| --- | --- |
| GET base | Inventory, supported runtimes and their availability, edit access, example manifest. |
| POST base | Supply the complete manifest or `{"import_id":"hub-…","path":"adapter.json"}`. A new version returns 201. Retrying identical content and provenance returns 200. |
| GET `/{id}/{version}` | Returns registration metadata and the exact manifest. |
| POST `/{id}/{version}/predict` | Supply `{"inputs":{"state":[0.04,-0.02]}}`. Returns named outputs, digest, runtime release and elapsed inference time in milliseconds. |
| POST `/{id}/{version}/archive` or `/restore` | Supply `{}`. Archived versions retain their metadata and parameters. Restore them to run inference again. |
| POST `/{id}/{version}/delete` | Administrators confirm an archived version with `{"digest":"<full manifest SHA-256>"}`. |

## Compose a MuJoCo task in a workspace

1. Under **Integrations → Registered adapters → Register adapter**, register **Affine base-joint servo** and **TCP height score** separately. Both run using the installed NumPy runtime. Edit the ID, name and parameters to register your own variants. An empty workspace starts with no registrations. [Controller manifest](../configs/integrations/servo-affine.json) · [Scorer manifest](../configs/integrations/tcp-height-score.json)
2. In **Scene editor**, place a RoArm-M3 and save the scene. Under **Scene simulation**, choose **MuJoCo → Adapters**, the controlled robot and the two registered versions. For an object-position input, select a placed dynamic box.
3. Set **Control intervals** (1–256) and **Passing score**. **Run simulation** executes this composition once. **Save as a workspace task template** pins it for future runs. Open or run a saved revision from **Simulation**. Read the terminal score in the run detail and download the physics report, plan and trace.

The `mujoco-vector-v1` contract accepts one named finite float32 vector per adapter. The controller reads the state after native settling and again after each preceding interval. The scorer reads the state after the last interval. Each interval contains `physics_hz / fps` physics steps. Both adapters choose their input independently.

| Tensor | Order | Units and frame |
| --- | --- | --- |
| Input `joints`, output `targets` | `link1, link2, link3, link4, link5, gripper_link` | Six radians, `robot_joint`. Controller output is an absolute joint target. |
| Input `tcp` or `object` | `x, y, z` | Three meters, `world`. Selected robot TCP or selected dynamic box center. |
| Output `score` | `score` | One dimensionless scalar, unit `1`, frame `task`. The run passes when the score is at least the threshold. |

For example, the affine controller drives the base towards 0.30 rad by closing half the remaining error each interval. The height scorer returns TCP world height divided by one meter. A threshold of 0.25 asks whether the terminal TCP reached 0.25 m. The trace records the controller observation, requested target, target clipped to native joint limits and resulting measured state for every interval.

### Install an independent Python controller or scorer

Open **Integrations → Registered adapters → Upload Python wheel** in the destination workspace. Choose a primary wheel with `dozo.inference.v1` entry points and any required dependency wheels. The worker resolves Python 3.12 Linux wheels offline against the pinned base NumPy installation. Build the [two-entry example](../examples/adapters/joint-task) with `python -m pip wheel --no-deps ./examples/adapters/joint-task`. Uploading its wheel with **Register included adapter manifests** selected registers the controller and scorer together. Each JSON manifest is packaged under a directory named `dozo_adapters`. An invalid manifest or a version conflict rolls back the whole upload.

For a wheel without embedded manifests, open **Register adapter**, select the installed wheel under **Runtime source**, and supply a manifest naming one of its entry points. The list shows its distribution, version, entry points and digest. Each workspace owns its wheel sets. Editors can remove a set once its adapter registrations are removed. Re-uploading the same bytes against the same image is idempotent.

The research host needs Docker. On first upload DOZO prepares a shared base image from the shipped recipe. Each installation pins the image ID, wheel filenames and SHA-256 digests. Retain that image and the installation database when moving historical experiments. Uploaded code runs as a non-root user in a disposable container with no host mounts or network. Controller and scorer workers start on first use, stay warm across consecutive samples, release their private environment on completion or inactivity, and cold-start from the same pins on next use. Existing site-installed registrations retain their original runtime.

The site profile defaults to 16 MiB per wheel set (up to 32 files), 128 MiB and 32 installations per workspace, eight simultaneous workers, 512 MiB per worker, a 60 s startup deadline, a 10 s call deadline and a 20 s idle timeout. Adjust these values for the host. List installations with authenticated `GET /api/integrations/adapters/wheels`. To install, POST `files` (primary first, each with basename `name` and base64 `data`) and boolean `register_manifests` to that route using the adapter action. Manual registration accepts `{manifest, wheel_digest}` at the adapter base route. [Wheel profile](../configs/project/workspace-wheels.json)

Workspace editors can then register either example or their own compatible manifest. With the **Bounded base-joint servo** and **Terminal base-joint accuracy** examples, try 48 intervals and threshold 0.8. The score is `1 − abs(measured_base_rad − goal_rad) / scale_rad`. [Controller manifest](../configs/integrations/joint-servo.json) · [Scorer manifest](../configs/integrations/joint-accuracy.json)

Authenticated `GET /api/integrations/adapters?view=scene` returns selectable versions in the active workspace. For `POST /api/scenes/runs`, use `mode: "adapter"`, `engine: "mujoco"`, a saved `scene_id`, placed `robot_id` and `adapter_pair`. The pair takes `controller` and `scorer` references (each with `id`, `version` and `digest`), `steps`, `pass_at` and, for an object input, `object_id`. A saved template and the run plan retain the exact manifests and runtime releases. A newer registration leaves the original task pinned. Restore an archived version and install its original runtime to run it again. Completed evidence remains readable in its workspace.

## Run a custom three-dimensional algorithm

Open **Integrations → Registered adapters → Register adapter**. Under **Manifest template**, select **Radial Cartesian step** and click **Register version**. Open that version and choose **Run inference** after entering this input.

```json
{"inputs":{"state":[0.03,0.04,0]}}
```

This Python plugin uses a spherical deadband and preserves direction. For a position error of length `r`, it proposes a displacement of length `min(max_step_m, gain * max(r - deadband_m, 0))`. The default deadband is 2 mm, the gain is 0.5 and the maximum total step is 10 mm. The example output is approximately `[0.006,0.008,0]` meters. An 8 mm error along X gives 3 mm, and an error inside the deadband gives zero. Both vectors are XYZ float32 values in the robot base frame. Its optional `validate_io(inputs, outputs)` hook checks names, feature order, frame and units during registration and prediction. Inference here only computes a proposed displacement.

The research host release stages the reviewed Python source in `deploy/plugins/radial-step`, installs the pinned package in the workbench virtual environment and checks the installed entry point and source digest. The manifest is available at `configs/integrations/radial-step.json` on the research host. Registering it creates a version in the selected workspace. [Plugin source](../examples/adapters/radial-step/dozo_radial_step.py) · [Editable manifest](../examples/adapters/radial-step/manifest.json)
