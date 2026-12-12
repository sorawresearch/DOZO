<p align="center">
  <a href="https://dozo.soraw.si">
    <img src="docs/images/mark.svg" width="64" alt="DOZO mark: a robot arm forming the letter D">
  </a>
</p>

<h1 align="center">DOZO</h1>

<p align="center">
  An Open Platform for Physical AI Research<br>
  <sub>by CyPhAI Labs</sub>
</p>

<p align="center">
  <a href="https://dozo.soraw.si"><strong>dozo.soraw.si</strong></a>
  · <a href="README.zh-CN.md">Chinese</a>
  · <a href="docs/handbook/start.en.md">Handbook</a>
  · <a href="docs/architecture.en.md">Architecture</a>
  · <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/Node.js-22.19%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.19 or newer">
  <img src="https://img.shields.io/badge/Research%20host-Ubuntu%2024.04%20x86--64-E95420?logo=ubuntu&logoColor=white" alt="Ubuntu 24.04 x86-64">
  <img src="https://img.shields.io/badge/Isaac%20Sim-5.1.0-76B900?logo=nvidia&logoColor=white" alt="Isaac Sim 5.1.0">
  <img src="https://img.shields.io/badge/MuJoCo-4.0.1-0B3D2E" alt="MuJoCo 4.0.1">
  <img src="https://img.shields.io/badge/License-Apache--2.0-111111" alt="Apache-2.0">
</p>

<p align="center">
  <img src="docs/images/hero.jpg" alt="DOZO wordmark beside a Franka arm holding a keyed connector over its fixture">
</p>

DOZO carries one experiment from a physical capture into simulation, through a dataset and a training job, and back to a simulated evaluation and a hardware deployment. A scene, the observations a policy sees, the controls that were applied, the checkpoint, and the replay stay tied to their original identifiers. The research host serves the browser workbench, simulation, datasets, and training. A commissioned Jetson workcell supplies the capture and can run the deployed checkpoint. A site can start before that station is connected.

## Install DOZO

| Role | Platform | What it needs |
| --- | --- | --- |
| Build and rehearsal | macOS or Linux | Git, Bash, make, [uv](https://docs.astral.sh/uv/), Node.js 22.19 or newer on the 22 LTS line, and npm. uv installs Python 3.12. A Mac can use Homebrew `node@22`. |
| Research host | Ubuntu 24.04, x86-64, systemd | One non-root service account. This host owns the HTTPS gateway, MuJoCo Studio, and the training service. A second full installation on the same machine needs its own VM. |
| GPU training | Optional NVIDIA driver and the method's environment | A fresh gateway starts without a GPU. Learned fine-tunes use the CUDA stack declared by that method. |
| Device station | Optional Jetson workcell | Enrolled cameras and arms. The research host still serves completed records when the station is offline. |
| Browser | A current desktop browser | The operator opens `https://<research-host>:<port>/workbench/`. The default gateway port is 8765. Studio listens on loopback, port 8769. |

Isaac Sim, model weights, and a physical station are optional.

### Check a checkout

From the root of a source checkout. This example runs on CPU, draws its own image, and needs no GPU, robot, downloaded weights, or API account.

```bash
uv python install 3.12
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install pillow jsonschema
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

The scripted provider misses once. After the environment reports the miss, it submits a known pixel inside the block. The last line is `('target_verified', 2)`. That checks observation, decision, and feedback. A vision-language model needs a provider and local credentials, as described in the [research guide](docs/research.en.md).

### Install the research host

Hardware names, host addresses, keys, and calibration belong to your installation. The addresses below are documentation examples.

```bash
python3 scripts/setup_site.py --help
python3 scripts/setup_site.py --research-host 192.0.2.10 --workcell-host 192.0.2.11
```

Omit `--workcell-host` for a research-only site. Setup writes `configs/project/site.local.json` with owner-only permissions. Provider and model choices for the example policy go in `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json`. Restart the gateway after changing it.

Build the workbench, then install the research host. Set `DOZO_USER` and `DOZO_ROOT` to the service account and the release path on that host, for example `/srv/research/current`.

```bash
git submodule update --init third_party/roarm_ws
make setup
make build
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --preflight
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --deploy
```

Open `https://<research-host>:<port>/workbench/`. The full sequence, including the SSH alias, the administrator password, and the service check, is in the [agent deployment guide](docs/agent-deployment.en.md). Field-by-field site setup is in [site setup](docs/site-setup.en.md). Upgrades, backups, and the release receipt are in [project operations](docs/project-operations.en.md).

## What it does

The browser workbench is the operator surface of the platform. The research host stores the records. The loop below is capture, simulation, data, training, evaluation, and a return to hardware.

| Area | What you can do |
| --- | --- |
| **Simulation** | Build a scene in Scene Studio, save a revision, and run it in Isaac Sim or MuJoCo. The shipped tabletop task is yellow-cube grasp. Isaac also has a D455 workcell-reconstruction preset. A finished Isaac stage can be replayed in Isaac Lab. |
| **World transfer** | Take one observation through variant worlds, demonstrations, an OpenVLA fine-tune, a held-out evaluation, and an optional handover to a commissioned station. Open **Simulation → Scene editor → World transfer**. |
| **Data** | Record demonstrations, annotate them, and publish an immutable dataset version. |
| **Training** | Queue a registered method on a selected GPU. The job keeps its curve, checkpoint, and the dataset revision it used. |
| **Evaluation** | Open a run, its native outcome, and its replay. Score a checkpoint or a benchmark. |
| **Model Arena** | Read published models, protocols, and this lab's own results side by side. |
| **Research assistant** | Ask inside a workspace. It can look up runs, datasets, and arena rows, and it can propose a text file for approval. It has no host shell and no robot control. |
| **Hardware** | Register device models and specimens, then calibrate a Jetson workcell. Physical feedback stays separate from a simulated success. |

World transfer is this loop's name in DOZO. It covers reconstruction from camera views, skill recall, and an optional handover to a commissioned station. The workcell is the physical station: it can supply the capture, and a commissioned station can receive the handover. The steps are in the [world transfer guide](docs/world-transfer.en.md).

## Policies and models in this release

`python -m dozo.robot_learning.registry` prints this list without loading weights. The operations are the ones declared in [configs/robot_learning/methods.json](configs/robot_learning/methods.json).

| Method | Kind | What it can do now |
| --- | --- | --- |
| **Agentic Policy Base** | Tool policy | `decide`. Each step asks for one named tool and checks it against the observation. The scripted provider runs on CPU. A site can point the same loop at Codex, OpenAI, or Anthropic. |
| **World Learning** | Trajectory policy | `fit` and `decide`. A camera-conditioned grasp policy for the MuJoCo yellow-cube task. The fit is ridge regression on demonstrated images. |
| **OpenVLA** | RGB-to-action policy | `finetune`, `decide`, `deploy`, and `multi_gpu`. One RGB image plus an instruction becomes an action from a local checkpoint. World transfer fine-tunes this policy across worlds. |
| **MolmoAct 2** | Publisher trainer | `pretrain` and `finetune`, from the pinned Ai2 checkpoints. |
| **π0.5** | Publisher trainer | `finetune`, from the pinned openpi checkpoint. |
| **Xiaomi Robotics 1** | Publisher trainer | `finetune`, using the publisher's 5B post-training recipe. |
| **WALL-OSS-1** | Catalog entry | Listed so the arena and the registry can name it. This release has no training entry point for it. |
| **Residual linear** | World model | `fit` and `predict_state`. It predicts the next measured state. The grasp channel uses lift, finger-pad contact, and table contact. The joint channel also uses the applied dual-arm command. |

Two controllers on the yellow-cube task are not learned policies: visual-target localization, which hands a pixel to the native grasp controller, and open-jaw control, which is the comparison baseline. Both exist for Isaac Sim and MuJoCo.

Ridge regression is the shared numerical method behind World Learning and the residual-linear fit. Another policy family is added as its own method package through the [robot-learning guide](dozo/robot_learning/README.md). The package in [examples/policies/rgb_linear](examples/policies/rgb_linear) is the example of that registration, not a deployed policy.

## Scenes

These frames are from the public site at [dozo.soraw.si](https://dozo.soraw.si). The site also runs guided tours of the workbench.

<table>
  <tr>
    <td align="center" width="33%"><img src="docs/images/insertion-train.webp" alt="Close view of a Franka gripper seating an orange connector into a keyed fixture"><br><sub>Seat a keyed connector</sub></td>
    <td align="center" width="33%"><img src="docs/images/insertion-deploy.webp" alt="Franka arm carrying the connector toward the fixture"><br><sub>Carry it to the fixture</sub></td>
    <td align="center" width="33%"><img src="docs/images/insertion-verify.webp" alt="Connector seated in the fixture with the gripper withdrawn"><br><sub>Leave it seated</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/images/workcell-rgb.webp" alt="RGB view of a tabletop arm and a yellow cube"><br><sub>Tabletop RGB</sub></td>
    <td align="center" width="50%"><img src="docs/images/station-replay.webp" alt="Replay frame of a tabletop arm holding a yellow cube"><br><sub>Replay of the same workcell</sub></td>
  </tr>
</table>

## From a scene to a result

Agentic robotics, vision-language-action, and world models share [scene definitions](dozo/scenes), [dataset versions](dozo/data), [training jobs](dozo/training), and [evaluation](dozo/robot_learning/evaluation). A suggested action, an applied control, and a measured outcome stay separate. Start from the packages linked in the table above: [Agentic Policy Base](dozo/robot_learning/policies/agentic_robotics/agentic_policy_base), [VLA](dozo/robot_learning/policies/vla), and [world models](dozo/robot_learning/world_models).

1. In **Simulation**, create a scene, add assets and a robot, and save a revision. [Scene Studio](docs/scene-studio.en.md)
2. Record demonstrations and publish a dataset version. In **Training**, choose the method, GPU, and budget. [Data and training](docs/data-training.en.md)
3. Select a checkpoint in the same scene, or run a benchmark, then inspect controls, outcome, and replay. [Benchmarks](docs/robot-benchmarks.en.md)
4. For a recorded capture, variant worlds, and a handover, stay in **World transfer**. [World transfer](docs/world-transfer.en.md)
5. For a physical station, register devices, bind drivers, and calibrate. [Hardware commissioning](docs/physical-station.en.md)

A different robot needs compatible control units, feedback, and a task evaluator. New hardware, datasets, models, and algorithms register through the [integration contracts](docs/integrations.en.md).

## Develop

```bash
git submodule update --init third_party/roarm_ws
uv pip install -r requirements-dev.txt
make lint PYTHON=python
make test-python PYTHON=python
```

`make setup` and `make build` produce the TypeScript workbench. `make rehearse-gateway PYTHON=python` stages a private gateway on loopback and removes it on exit. Browser fixtures and the two installation layouts are described in [project operations](docs/project-operations.en.md).

## License

Original DOZO code and documentation use [Apache-2.0](LICENSE). Dependency, mesh, font, dataset, and model terms are in [third-party notices](THIRD_PARTY.md). Site profiles, experiment archives, private credentials, and locally installed weights stay out of the public source tree.
