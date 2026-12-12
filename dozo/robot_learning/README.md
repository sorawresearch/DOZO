# Robot learning in DOZO

[Chinese manual](README.zh-CN.md)

A policy maps an observation to a decision or action. A world model predicts a future observation or state from a state and, for controlled models, an applied action. A learning algorithm such as ridge regression can support either. The [method registry](../../configs/robot_learning/methods.json) records the research direction, interface and supported operations separately. Run `python -m dozo.robot_learning.registry` to list them without loading any weights.

| Directory | What belongs here |
| --- | --- |
| [policies/agentic_robotics](policies/agentic_robotics) | Agentic Policy Base selects and validates tools. World Learning fits a camera-conditioned trajectory policy. |
| [policies/vla](policies/vla) | OpenVLA has its own decoder, dataset adapters, fine-tuner and inference. π0.5, Xiaomi Robotics 1 and MolmoAct 2 have separate publisher adapters. The registry marks WALL-OSS-1 as catalog-only. |
| [world_models](world_models) | Residual-linear state and controlled-joint dynamics. These return a predicted next state. |
| [algorithms](algorithms) | Reusable mathematical methods, including ridge regression. |
| [datasets](datasets) | Frame-aligned demonstrations, episode splits, units and content verification. The platform dataset store owns workspace access and immutable versions. |
| [training](training) | The common policy fine-tuning entry and the publisher trainer interfaces. The platform queue owns GPU reservations, cancellation, metrics and checkpoint retention. |
| [evaluation](evaluation) | Offline validation and simulator benchmarks. Each evaluator declares the model and action contracts it can score. |
| [deployment](deployment) and [robots](robots) | Reusable policy inference and the robot driver boundary. Simulation and the commissioned station consume validated proposals. The station owns execution. |
| [Site and method profiles](../../configs/robot_learning) | The project configuration tree holds defaults and site registrations. New private provider settings go beside the policy default in `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json`. |

Use the method name for model-specific modules and public interfaces, for example `openvla_inference.predict_openvla_action`. Keep the units and meaning visible in local variables such as `joints_rad`. Shared primitives live with the domain that owns them. A new ACT or diffusion policy would receive its own method package, capability declaration and tests when implemented.

## Register your own RGB action policy

The [RGB linear example](../../examples/policies/rgb_linear) is an installable package. It fits a single demonstrated instruction with mean image color and a bias. It illustrates registration and data flow. It has no physical deployment capability.

1. Package reviewed code in a Python distribution. Publish one entry under `dozo.robot_policy.v1` whose name equals the registry ID. Pin the distribution version. The [example package](../../examples/policies/rgb_linear/pyproject.toml) shows the exact format.
2. Implement `finetune(config, run)` for training and `load_policy(run)` for inference according to the capabilities you declare. The managed worker receives the selected GPUs through `CUDA_VISIBLE_DEVICES`. Access the pinned scene recordings under `run/inputs`. RGB frames are upright `uint8[T,H,W,3]`. An action row is seven finite numbers in world coordinates, ordered as translation in metres, rotation vector in radians and a binary jaw command. The recorded convention is −1 open and +1 closed. Split by episode. [Dataset reader](datasets/scene_demonstrations.py)
3. During training, append one JSON object with an increasing integer `step` to `metrics.jsonl` per update. Write the declared nonempty weights in `checkpoint/`, the agreed `action_schema` in `checkpoint/normalization.json`, and a `report.json` with `steps` and method-specific metrics. The queue seals the resulting files. Set a model-specific metric label and unit in the recipe so a regression loss is displayed correctly. [Example trainer](../../examples/policies/rgb_linear/rgb_linear_policy.py)
4. The loader returns a callable taking a PIL RGB image and an instruction string. It returns `{"action": [dx, dy, dz, rx, ry, rz, jaw]}`. Token policies can also return seven `token_ids` and a seven-component `normalized` vector. The platform checks output type, shape, finite numbers and jaw encoding before handing off a proposal. The loader runs once per worker session.
5. Install the package into the selected research training interpreter. Register the [site extension](../../examples/policies/rgb_linear/extension.json) against the same DOZO configuration tree that the gateway uses. In a checkout the following example uses the interpreter already provisioned for CUDA training:

```sh
"$TRAINING_PYTHON" -m pip install --no-deps ./examples/policies/rgb_linear
python -m dozo.robot_learning.registry --register examples/policies/rgb_linear/extension.json
python -m dozo.robot_learning.registry
```

On a deployed research worker, run the registration command from its installed `runtime/` directory and use the absolute path to your extension JSON. Supply the CUDA environment's approved package installer if its interpreter does not include pip. Use an ordinary editable source checkout for development or install a reviewed wheel for a release.

6. In **Training**, choose **RGB linear scene policy**, select a saved demonstration and an available GPU. Open the completed checkpoint in the same scene for a rollout. The queue pins the policy registration, dataset and outputs. A change to a registered ID or implementation version invalidates that selection. A different release can coexist under a new ID. Include `deploy` only for a commissioned policy with the supported action contract. A physical handover additionally needs a verified reference rollout, workspace access, matching device bindings, calibration and on-site approval. [Physical station guide](../../docs/physical-station.en.md)

The registration bundle contains a `method`, and optionally a `recipe` plus `training`. The method declares its ID, distribution, version, kind, direction, interface, capabilities and checkpoint filename. The recipe gives the web label and identifies the policy. The training object contains the immutable base revision, data contract and hyperparameters. Registration publishes the bundle atomically under `configs/robot_learning/extensions/<id>.local.json`. Repeating the same registration is safe. Published protocols and historical checkpoints retain their recorded identity. A standalone numerical adapter can use the existing [vector inference contract](../../docs/inference-adapters.en.md).
