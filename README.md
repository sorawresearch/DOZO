<h1 align="center">
  <a href="https://dozo.soraw.si"><img src="docs/images/mark.svg" alt="DOZO mark: a robot arm forming the letter D" width="64" valign="middle"></a> DOZO
</h1>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/Node.js-22.19%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.19 or newer">
  <img src="https://img.shields.io/badge/Research%20host-Ubuntu%2024.04%20x86--64-E95420?logo=ubuntu&logoColor=white" alt="Ubuntu 24.04 x86-64">
  <img src="https://img.shields.io/badge/Isaac%20Sim-5.1.0-76B900?logo=nvidia&logoColor=white" alt="Isaac Sim 5.1.0">
  <img src="https://img.shields.io/badge/MuJoCo-4.0.1-0B3D2E" alt="MuJoCo 4.0.1">
  <img src="https://img.shields.io/badge/License-Apache--2.0-A5B1FF" alt="License: Apache-2.0">
</p>

<p align="center">
  <sub><a href="README.zh-CN.md">Chinese</a> · <a href="docs/handbook/start.en.md">Handbook</a> · <a href="docs/architecture.en.md">Architecture</a> · <a href="CONTRIBUTING.md">Contributing</a></sub>
</p>

<h2 align="center">An open platform for physical AI research.</h2>

<p align="center">
  Capture a task on a real workcell, rebuild it in simulation, train on a versioned dataset and score the checkpoint before it goes back to the station. One research host runs it all, and every scene, episode, checkpoint and replay keeps the record it came from. By CyPhAI Labs.
</p>

<h3 align="center"><a href="https://dozo.soraw.si"><ins>dozo.soraw.si</ins></a> &nbsp;·&nbsp; <a href="#quick-start"><ins>Quick start</ins></a> &nbsp;·&nbsp; <a href="docs/handbook/start.en.md"><ins>Read the handbook →</ins></a></h3>

<p align="center">
  <img src="docs/images/readme/hero.webp" alt="A Franka arm seating a keyed connector in its fixture, chapter by chapter: attempt, rebuild, train, deploy and verify" width="760">
</p>

## Features

The browser workbench is the operator surface. Each walkthrough below is a replica from [dozo.soraw.si](https://dozo.soraw.si), where it plays step by step with a transcript and a source line marking which values are recorded and which are illustrative.

<table>
<tr>
<td width="50%" valign="middle">

### Workcell

See the whole station at once. Robots, cameras and compute nodes share one live map, depth frames measure in millimetres, and every device is bound to a model in the hardware library, imported from its URDF or MuJoCo Menagerie.

[Hardware library](docs/handbook/workcell.en.md) · [Station commissioning →](docs/physical-station.en.md)

</td>
<td width="50%">
  <a href="docs/handbook/workcell.en.md"><img src="docs/images/readme/workcell.webp" alt="The workcell map with two arms and a depth camera, a cube measured in a frozen depth frame, and a missing arm bound to a new adapter" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Simulation

Rebuild the scene, then run it again. Assemble a station from physical assets, run the saved revision in MuJoCo or Isaac Sim, replay an archived grasp, carry the task into new worlds and call your own controller through a validated contract.

[Scene editor](docs/scene-studio.en.md) · [Registered adapters →](docs/inference-adapters.en.md)

</td>
<td width="50%">
  <a href="docs/scene-studio.en.md"><img src="docs/images/readme/simulation.webp" alt="Assembling a station in the Scene editor, then running and replaying it in MuJoCo and Isaac Sim" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Data

Every episode, with its signals. Dataset versions keep their digest and split. Scrub a grasp's contact transition in sync with the camera, box and label the outcome, and save image variants as a recipe.

[Datasets](docs/handbook/datasets.en.md) · [Data and training →](docs/data-training.en.md)

</td>
<td width="50%">
  <a href="docs/handbook/datasets.en.md"><img src="docs/images/readme/data.webp" alt="Browsing a dataset version, scrubbing an episode's signals, labelling the cube and saving an augmentation recipe" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Training

Train against the same dataset version. Queue fine-tunes and foundation-model runs on the GPU you choose. Loss curves, checkpoints and their inputs stay linked to the job that produced them.

[Foundation models](docs/foundation-training.en.md) · [Checkpoints →](docs/handbook/checkpoints.en.md)

</td>
<td width="50%">
  <a href="docs/foundation-training.en.md"><img src="docs/images/readme/training.webp" alt="Overlaying recorded loss curves, drafting an OpenVLA fine-tune and following the job epoch by epoch" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Evaluation

Scores you can trace to a source. Compare vision-language-action models on the same benchmark protocol, run checkpoints against every suite and open the archived trial, failures included.

[Benchmarks](docs/robot-benchmarks.en.md) · [Model arena →](docs/arena-ingestion.en.md)

</td>
<td width="50%">
  <a href="docs/robot-benchmarks.en.md"><img src="docs/images/readme/evaluation.webp" alt="The model arena board, two entries compared on one protocol, and a checkpoint traced to its evaluation" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Studies

Run an experiment as a study. A registered recipe runs in phases, sweeps spread across machines, live reports carry intervals, and every result pins the code revision and file digests that made it.

[Studies →](docs/studies.en.md)

</td>
<td width="50%">
  <a href="docs/studies.en.md"><img src="docs/images/readme/studies.webp" alt="Planning a sweep, following runs across machines and comparing their reports side by side" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Compute

Bring every GPU in the lab. Join a workstation with one command. DOZO places a study run on a machine with room for it, keeps shared machines for nights and weekends when you say so, and counts GPU-hours per workspace.

[Compute →](docs/compute.en.md)

</td>
<td width="50%">
  <a href="docs/compute.en.md"><img src="docs/images/readme/compute.webp" alt="Every GPU on one page with live telemetry, a queued run waiting for room, and GPU-hours per workspace" width="100%"></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Workspace

A shared lab, with clear access. Teams work in workspaces with viewer and editor roles, the audit log lists sign-ins, access changes and resource actions, the research assistant answers from your own records with citations, and notifications follow the runs you care about.

[Workspaces](docs/handbook/workspace.en.md) · [Research assistant →](docs/research-assistant.en.md)

</td>
<td width="50%">
  <a href="docs/handbook/workspace.en.md"><img src="docs/images/readme/workspace.webp" alt="Adding a member with a role, the audit log, and a research assistant answer that cites the records it read" width="100%"></a>
</td>
</tr>
</table>

**Also in the box:**

- **[World transfer](docs/world-transfer.en.md)**: take one observation through variant worlds, demonstrations, an OpenVLA fine-tune, a held-out evaluation and an optional handover to a commissioned station.
- **[Photo reconstruction](docs/photo-reconstruction.en.md)**: turn photographs, a short video or several RGB-D camera views into an editable scene revision.
- **[Model arena](docs/arena-ingestion.en.md)**: read published models, protocols and your lab's own results side by side, each score linked to its evidence.
- **[Hugging Face imports](docs/integrations.en.md)**: download models and datasets at a pinned revision. Register a dataset in a foundation model's format for training, or a model that ships a DOZO adapter manifest for inference.
- **[Recursive self-improvement](docs/rsi.en.md)**: improve one artifact, such as a rule table, over gated generations. Every revision and approval is kept, and a rollback adds a revision instead of rewriting one.
- **[Experiment records](docs/experiment-records.en.md)**: keep the run ID, saved conditions, observations and task outcome together, so a finished run is never mistaken for a success.
- **[HTTPS gateway](docs/gateway-https.en.md)**: one signed-in entry for the whole lab, scoped by workspace.

## Works with

<p>
  <kbd>Isaac Sim 5.1</kbd> &nbsp;
  <kbd>Isaac Lab</kbd> &nbsp;
  <kbd>MuJoCo 4.0</kbd> &nbsp;
  <kbd>OpenVLA</kbd> &nbsp;
  <kbd>MolmoAct 2</kbd> &nbsp;
  <kbd>π0.5</kbd> &nbsp;
  <kbd>Xiaomi Robotics 1</kbd> &nbsp;
  <kbd>Hugging Face</kbd> &nbsp;
  <kbd>MuJoCo Menagerie</kbd> &nbsp;
  <kbd>RoArm-M3</kbd> &nbsp;
  <kbd>RealSense D455</kbd> &nbsp;
  <kbd>NVIDIA Jetson</kbd> &nbsp;
  <kbd>+ your own controller or model</kbd>
</p>

---

## Quick start

From the root of a source checkout. This example runs on CPU, draws its own image, and needs no GPU, robot, downloaded weights, or API account.

```bash
uv python install 3.12
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install pillow jsonschema
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

The scripted provider misses once. After the environment reports the miss, it submits a known pixel inside the block. The last line is `('target_verified', 2)`. That checks observation, decision, and feedback. A vision-language model needs a provider and local credentials, as described in the [research guide](docs/research.en.md).

## Install

| Role | Platform | What it needs |
| --- | --- | --- |
| Build and rehearsal | macOS or Linux | Git, Bash, make, [uv](https://docs.astral.sh/uv/), Node.js 22.19 or newer on the 22 LTS line, and npm. uv installs Python 3.12. A Mac can use Homebrew `node@22`. |
| Research host | Ubuntu 24.04, x86-64, systemd | One non-root service account. This host owns the HTTPS gateway, MuJoCo Studio, and the training service. A second full installation on the same machine needs its own VM. |
| GPU training | Optional NVIDIA driver and the method's environment | A fresh gateway starts without a GPU. Learned fine-tunes use the CUDA stack declared by that method. |
| Device station | Optional Jetson workcell | Enrolled cameras and arms. The research host still serves completed records when the station is offline. |
| Browser | A current desktop browser | The operator opens `https://<research-host>:<port>/workbench/`. The default gateway port is 8765. Studio listens on loopback, port 8769. |

Isaac Sim, model weights, and a physical station are optional.

### Run it on your own computer

On macOS or Linux, with Git, Node.js 22.19 or newer on the 22 LTS line, and uv installed:

```bash
bin/dozo start
```

The command builds this checkout, installs it in `~/.dozo`, asks for an administrator password, and opens the workbench. Press Ctrl+C to stop it. Launching a simulation needs an NVIDIA GPU. See [running DOZO on your computer](docs/local-app.en.md).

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

## Policies and models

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

Two controllers are not learned policies. Visual-target localization hands a pixel to the native grasp controller on the MuJoCo yellow-cube task, and finds the block in the D455 workcell reconstruction in Isaac Sim. Open-jaw control is the comparison baseline of the yellow-cube task in both simulators.

Ridge regression is the shared numerical method behind World Learning and the residual-linear fit. Another policy family is added as its own method package through the [robot-learning guide](dozo/robot_learning/README.md). The package in [examples/policies/rgb_linear](examples/policies/rgb_linear) is the example of that registration, not a deployed policy.

## From a scene to a result

Agentic robotics, vision-language-action, and world models share [scene definitions](dozo/scenes), [dataset versions](dozo/data), [training runs](dozo/training), and [evaluation](dozo/robot_learning/evaluation). A suggested action, an applied control, and a measured outcome stay separate. Start from the packages linked in the table above: [Agentic Policy Base](dozo/robot_learning/policies/agentic_robotics/agentic_policy_base), [VLA](dozo/robot_learning/policies/vla), and [world models](dozo/robot_learning/world_models).

1. In **Simulation**, create a scene, add assets and a robot, and save a revision. [Scene editor](docs/scene-studio.en.md)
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
