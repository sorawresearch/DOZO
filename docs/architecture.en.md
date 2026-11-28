# DOZO architecture

DOZO: An Open Platform for Physical AI Research, by CyPhAI Labs. One experiment can move from a hardware capture into simulation, through data and training, and back to evaluation and a deployment on a commissioned station. Three research tracks share that record. In a recorded control episode the camera and robot have a native control clock. Each method interprets the observation on its own clock. One agent decision may advance zero, one or many native steps. A world model needs the actual step-to-step controls. An OpenVLA prediction needs the selected camera, task instruction and checkpoint-specific action statistics. This distinction determines the module boundaries.

| Owner | Responsibilities | Example change |
| --- | --- | --- |
| [dozo/core](../dozo/core) | Named frames, public observations and camera geometry. Importing the observation types requires only Python. | Introduce a new camera projection in geometry. |
| [dozo/simulation](../dozo/simulation/robodojo.py) | Shared observation, control and recording contracts. The RoboDojo module reads compatible historical observations from a supplied transport. | Add an importable simulator connector here when a second backend supports these operations. |
| [agentic_robotics](../dozo/robot_learning/policies/agentic_robotics) | Construct demonstrations and model prompts, validate tool decisions, interpret feedback and select the next action. | Add a VLM provider. The simulation connector never imports the provider. |
| [vla](../dozo/robot_learning/policies/vla/openvla/openvla_inference.py) | Convert an RGB exposure and an instruction to tokens and a dataset-scale action. | Add a checkpoint decoder. Execution also needs an embodiment-specific action mapping. |
| [world_action_model](../dozo/robot_learning/world_models/transitions.py) | Read native RGB/control transitions and fit residual-linear baselines to measured grasp state or state plus applied joint targets. | Add a future-frame loss or episode-level train/test split here. |
| [evaluation](../dozo/robot_learning/evaluation) | Run held-out action and robot benchmarks and record their task, protocol and denominators. | Add another matched case or a metric with a defined denominator. |
| [simulation](../simulation), [jetson](../jetson), [web](../web) | Host launchers, GPU reservation, Isaac/MuJoCo workcell experiments, service definitions, streams and UI. | Change a web preset or a host port here. |
| [dozo/model_arena](../dozo/model_arena) | Benchmark catalogs, source evidence, leaderboard imports and local result snapshots. | Add a publisher parser beside its evidence tests. |
| [dozo/assistant](../dozo/assistant) | Sessions, settings, tool permissions and the independently locked Node worker in `runtime/`. | [Tool and Pi extension contracts](../CONTRIBUTING.md#extend-the-research-assistant). Verify changes through the HTTP adapter. |
| [dozo/hardware/deployment](../dozo/hardware/deployment) | Physical trial packages, calibration checks, inference transport and execution receipts. | The station runs the trial and driver. The research host serves checkpoint inference. |
| [workbench/src](../workbench/src) | React operator UI. The page shell owns navigation. Spatial, camera, simulation, settings, recordings and assistant own their views. | Add a control beside the feature it drives. HTTP handlers stay in [web](../web). |
| [configs](../configs) and [third_party](../third_party) | Own project paths, dataset manifests, experiment settings and pinned dependencies. | Change the native IK limit in shared simulation settings or the model in agentic settings. |

Import first-party algorithms from `dozo.robot_learning.policies.agentic_robotics`, `dozo.robot_learning.policies.vla` and `dozo.robot_learning.world_models`. Recipe IDs, dataset fields and run directories are independent of Python package names.

## From a policy to a research record

On the research host the simulator publishes a run ID, observation frames, executed controls and native measurements. The browser uses that ID through live monitoring, replay and data retrieval. A completed Isaac grasp adds its model turns, native grade and contact trajectory to the same record. The VLA track handles training and checkpoint inference. The world action model track owns the transition reader and numerical dynamics models. Its grasp baseline uses measured state alone, while the dual-arm baseline also consumes the applied control. The shared launcher exposes methods only for task/backend combinations with a runnable adapter.

The run library and its [archive analysis](../web/workbench_insights.py) implement two ideas from the lab’s earlier PAI and PAIDataHub projects. The platform evaluates known outcomes within a named method/model cohort and profiles missing data field by field. Each exported CSV row uses the original run ID so a measurement can be checked against its result and trajectory. The reporting service runs inside the research gateway. [Operating instructions](workbench.en.md)

## From archived data to a checkpoint

The Data and Training workspaces share the same run IDs as Simulation. `dozo/data` owns native inputs, channel schemas, version publication, run-level splits and batched reads. `dozo/training` owns recipes, queue state, epoch metrics and model lineage. A separate worker service executes jobs while the research host web service serves the React workspaces. New channel adapters and recipes can be tested from Python without a browser or simulator. [Module boundaries and extension examples](data-training.en.md)

## A single recorded step across tracks

1. The connector validates each RGB array against that camera's calibration. Native resolution is stored as `[W,H]`, and an array is `uint8[H,W,3]`. The local agent consumes lossless PNGs and public state. Native object truth and evaluator fields stay outside its prompt.
2. For offline OpenVLA inference pass `--observation` with a native step directory. The reader uses the saved instruction and selected camera. The default is `cam_high`. The predicted vector is expressed in checkpoint dataset units. This path requires the OpenVLA environment and checkpoint described in the research guide.
3. For a world model, `transitions()` streams one tuple `(t, RGB_t, action, RGB_t+1)` from a finalized episode. The action has 14 values in native order, six joint targets and a gripper target for the left arm, then the same seven for the right. A rejected waypoint with zero acknowledged controls contributes zero transitions. Missing frames or discontinuities raise an error.

From the installed DOZO runtime, use these examples.

```bash
cd /opt/dozo/current/runtime
sim="$DOZO_ROOT/var/runs/$ARCHIVE_RUN_ID/sim"
python -m dozo.robot_learning.policies.vla.openvla.openvla_inference --observation "$sim/observations/000000" --camera cam_high
```

```python
import os
from pathlib import Path
from dozo.robot_learning.world_models.transitions import transitions

sim = Path(os.environ["DOZO_ROOT"]) / "var" / "runs" / os.environ["ARCHIVE_RUN_ID"] / "sim"
t, rgb, u, next_rgb = next(transitions(sim))
print(t, rgb.shape, u.shape, next_rgb.shape)  # 0 (480,640,3) (14,) (480,640,3)
```

## Configuration and deployment


Configure gateway and hardware bindings in the [private installation profile](site-setup.en.md). Versioned algorithm profiles live under `configs/robot_learning/`. The optional device service uses separate permissions and storage. [Build, verification and upgrades](project-operations.en.md)

## World transfer evidence and execution

Scene Studio uses the workspace-owned world family as the link between an observation, an immutable scene revision and experiments. The family stores the original RGB-D files and geometry checks in SQLite. Its revisioned event ledger references existing scene runs, checkpoints, prospective evaluation reservations and physical results. The web boundary resolves resource ownership, native plan digests and the workcell calibration before accepting a result or issuing a handover. A browser tab can close at any stage. [Operator workflow](world-transfer.en.md)

```mermaid
flowchart LR
    Camera[Archived observation] --> Family[World family and scene revisions]
    Family --> Engines[Native task and contact measurements]
    Engines --> Splits[World-split demonstrations]
    Splits --> Registry[Training job and frozen checkpoint]
    Registry --> Eval[Prospective native evaluation]
    Eval --> Package[Instance-bound handover]
    Package --> Station[Commissioned ROS station]
    Station --> Evidence[Physical trace and operator verdict]
    Evidence --> Family
```

The shared scene layer owns geometry, camera projection, task identity, expert demonstrations and scoring. The VLA track trains and predicts. The physical station owns observations, motion limits, local stop and measured feedback. Research Assistant can derive development candidates from a recorded failure. Its tools do not consume sealed results or send motion. Additional task implementations need a versioned task ID, observation/action convention, demonstrated controller and native outcome measurements. Additional robot embodiments need a commissioned hardware adapter with independent feedback. [Shared scenes](../dozo/scenes) · [Hardware adapters](../dozo/hardware)

See the [robot-learning guide](../dozo/robot_learning/README.md) for policy registration, managed training, scene decisions and supervised station capabilities.
