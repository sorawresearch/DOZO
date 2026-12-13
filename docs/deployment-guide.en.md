# DOZO Deployment and Operations Guide

DOZO: An Open Platform for Physical AI Research, by CyPhAI Labs. It carries a capture into simulation, datasets and training, then back to evaluation and a hardware deployment. The research host serves the workbench and the workers. A device station supplies live observations and, once commissioned, runs a deployed trial.

---

<a id="chapter-deployment"></a>

# Install DOZO at your site

[Chinese edition](../docs/deployment-guide.zh-CN.md) · [Agent setup and acceptance](../docs/agent-deployment.en.md) · [Configuration](#chapter-configuration) · [Release operations](#chapter-project-operations)

## Prepare the roles

DOZO: An Open Platform for Physical AI Research. A capture enters simulation, datasets and training, then returns through evaluation to a hardware deployment. Use a Linux research host for the HTTPS gateway, persistent experiment data and workers. Native simulation and GPU training also need the engine, GPU driver, weights and environment required by the chosen method. A separate device station is optional until that deployment. It supplies observations and, once commissioned, runs the trial. Select an installation directory your service account can manage. Atomic updates require permission to create a sibling directory under its parent. Before upgrading an earlier layout, back up its private state and follow the layout instructions reported by preflight.

## Configure your hosts

From the source checkout run the setup tool. Replace the example IP addresses before use. Omit the station argument for a research-only installation.

```bash
python3 scripts/setup_site.py --research-host 192.0.2.10 --workcell-host 192.0.2.11
python3 scripts/setup_site.py --help
```

The private profile is `configs/project/site.local.json`. Configure reachable addresses, browser origins, operator clients, descriptive device labels and optional USB bindings. Add provider credentials through the provider's local login or the corresponding private environment. For browser sign-in, configure a trusted HTTPS entry for your own host and provision an administrator using the release procedure. [Gateway HTTPS](#chapter-gateway-https)

## Build and inspect the release

Install Python 3.12, Node with npm and Git on the build machine. Fetch the pinned robot description used to prepare the workbench meshes. Inspect [upstream terms](../THIRD_PARTY.md) before adding other optional components.

```bash
git submodule update --init third_party/roarm_ws
make setup
make build
python3 scripts/deploy_project.py simulation --help
```

Run preflight against the selected research host. Supply the SSH account and a root that belongs to that installation. The following examples assume you have set the two environment variables in your shell.

```bash
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --preflight
python3 scripts/deploy_project.py simulation --user "$DOZO_USER" --root "$DOZO_ROOT" --deploy
```

Open `https://<research-host>:<port>/workbench/`. Installed first-party Python code lives in `runtime/`, experiment runs in `var/runs/`, and private databases, checkpoints, calibration and credentials have their own lifetimes. Use the deployer's backup and validation workflow for upgrades. Keep its receipt with the private installation. Register and enable hardware only after the corresponding device and driver are available. [Physical station](#chapter-physical-station)


---

<a id="chapter-site-setup"></a>

# Configure a DOZO installation

[Chinese edition](../docs/site-setup.zh-CN.md) · [Deployment](#chapter-deployment)

Run the setup command from the source checkout with Python 3. A simulation-only installation needs a research gateway. Add a station only when you want to collect physical observations.

Use `--research-port` to choose the gateway port (default 8765) and `--studio-port` for the loopback Studio service (default 8769). Each accepts 1 through 65535; choose distinct available ports. Example: `--research-port 18731 --studio-port 18732`.

## Maintain a site with YAML

Copy the [commented example](../configs/project/site.example.yaml) to `configs/project/site.local.yaml`. From a Python environment used for setup, run the following commands.

```sh
uv pip install -r scripts/setup-requirements.txt
python scripts/setup_site.py --from-file configs/project/site.local.yaml
```

For an existing private profile, append `--update`. Fields omitted from an update keep their saved values. On initial setup they inherit the distributed defaults. Lists are replaced as a unit. Explicit CLI flags apply last. Validation completes before the owner-only runtime file is replaced. The gateway and the station both read that published JSON profile. Apply edited YAML again to publish changes. The browser's listener settings remain a separate, higher-priority runtime override. Keep credentials outside the YAML. Experiment snapshots and benchmark schemas use JSON so that readers can reproduce their exact inputs.

## Create your site profile

```bash
python3 scripts/setup_site.py
python3 web/site_config.py
```

The first command creates `configs/project/site.local.json` with owner-only permissions. The second validates the effective settings and prints the revision of the browser-visible settings. The initial gateway listens on loopback at port 8765. The station and hardware collectors are disabled. The tracked `configs/project/site.json` supplies reusable defaults. Python services and the native camera collector prefer the local file when present.

To expose the gateway on your LAN, use its actual IPv4 address and the HTTPS origin users will open. In this example, replace the documentation IP and hostname with your own values.

```bash
python3 scripts/setup_site.py --update \
  --research-host 192.0.2.40 --browser-origin https://robotics.example:8765 \
  --label 'research=Simulation server'
```

`--research-host` also sets the bind address. To bind all interfaces, add `--listen-host '*'`. Advertised peer addresses must be IPv4. Browser origins support HTTPS hostnames and explicit ports. Use the [HTTPS guide](#chapter-gateway-https) to configure trust on client devices.

## Enroll a physical station

First identify the station address, the camera serial printed on the device or reported by its SDK, and each stable serial path under `/dev/serial/by-id/`. Supply just the devices you intend to collect. These environment variables hold the values you identified.

```bash
python3 scripts/setup_site.py --update \
  --workcell-host "$STATION_IPV4" --camera-serial "$CAMERA_SERIAL" \
  --arm-port "arm_A=$ARM_SERIAL_PATH" \
  --label 'workcell=Optics bench' --label 'camera=Overhead camera' \
  --label 'arm_A=Bench manipulator'
```

On a newly commissioned gateway these bindings select the collectors at first use. Subsequent releases retain saved hardware participation. **Hardware → Status** and the Spatial controls manage participation after setup. The command itself only writes the profile. It sends no device commands. The two built-in arm channels identify serial driver slots. You can assign your own model IDs, device names and external observation channels in the Hardware library. Optional example hardware and mesh bindings are in [hardware-inventory.example.json](../configs/project/hardware-inventory.example.json). Copy and edit the example before importing it on a gateway with an empty inventory.

On the research host, from the installed release directory, a local administrator can import the edited inventory file. Subsequent registration and binding changes are available under **Hardware → Devices**.

```bash
runtime/.venv/bin/python deploy/hardware_site_inventory.py --root "$PWD" --profile "$INVENTORY_JSON"
```

| Setting | How to use it |
| --- | --- |
| `--label ROLE=NAME` | Set a display name for `research`, `workcell`, `camera`, `arm_A` or `arm_B`. |
| `--operator-client IPV4` | Explicitly trust an operator device for workflows that require one. The address must be a direct client on a private LAN or tailnet. Repeat for each client. |
| `--browser-origin HTTPS_URL` | Repeat for each permitted user-facing origin. Supplying origins or operator clients replaces that entire list. |
| `--from-file PROFILE` | Initialize the local file from a private schema-v1 profile. Existing commissioned hardware bindings are preserved. |
| `--update` | Modify only the settings supplied in this invocation. Validation runs before the old file is replaced. |
| `--output PATH` | Write a private profile elsewhere. Pass this path to the release tool with `--site-profile`. |

For a custom site, pass the same path to `--output` and `--site-profile`. Use a private directory outside the checkout or a name such as `configs/project/lab.local.json`. Both commands require private profiles under `configs/` to end in `.local.json` and reject profiles under `dozo/`. This keeps site settings out of releases and remote compute bundles. Move any existing custom profile that violates these rules before packaging or deploying. The commands leave existing files in place.

For a private agent model selection, place your site override in `configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json` alongside the shipped `policy.json`. Keep provider credentials in the provider’s local credential store or environment. Keep SSH keys, account passwords, hardware identifiers, calibration captures and site inventories in your private deployment storage. The public release excludes `site.local.json`. Use the matching profile on the gateway and station. When upgrading an existing installation, its saved profile takes precedence over the one sent with the release. To change that profile, update the private file on each affected node, validate it and restart the affected services. Choose the actual release location with `--root` and service account with `--user`.

For example, select a provider and list the model IDs your account can use. Replace both example IDs with real ones. Supply the API credential through the provider environment on the machine that runs inference.

```json
{
  "provider": "openai",
  "model": "your-default-model-id",
  "models": ["your-default-model-id", "your-second-model-id"]
}
```

Persistent model weights, datasets and optional training environments can live outside the active release. The sample OpenVLA recipes look in `/opt/dozo/models` and `/opt/dozo/datasets`, and the foundation runtime uses `/opt/dozo/foundation`. Configure the actual paths and install the selected model dependencies before launching a training recipe. [Foundation model setup](#chapter-foundation-training)

The installer reserves the administrator ID with a randomly generated verifier. First sign-in requires choosing a password on the host console. From the installed release root run the following command. The prompts read it twice without echoing it.

```bash
runtime/.venv/bin/python deploy/accounts.py --root "$PWD" set-password admin
```

For the optional SSH calibration collector, set `DOZO_SSH_USER` and `DOZO_WORKCELL_ROOT` to your station service account and installed release directory. The calibration procedure requires measured correspondences and a specific bound device. Spatial display positions are schematic until you supply measured placement.


---

<a id="chapter-mujoco-grasp"></a>

# Run the MuJoCo tabletop example

Open **Simulation → MuJoCo → Yellow cube grasp**. Choose the visual target method and a configured model. Watch the native frame and contacts, then open the replay and outcome. One model decision selects an image target. The native grasp controller executes the trajectory. The open-jaw method provides a comparison under the same evaluator.

The experiment requires a compatible engine environment and the bundled arm description. Use the [scene editor](#chapter-scene-studio) to author and version other layouts. A new task needs a compatible controller, measurement contract and evaluator. Choose the Isaac **Agentic Policy Base** entry to exercise repeated tool decisions with feedback. [Research guide](../docs/research.en.md)


---

<a id="chapter-remote-access"></a>

# Reach your workbench

Use the HTTPS origin for your configured research host, followed by `/workbench/`. For a forwarded address, add the exact browser origin to the private site profile and use a certificate trusted for that name. Keep provider tokens and SSH keys on the host that consumes them. See [HTTPS setup](#chapter-gateway-https) and [deployment](#chapter-deployment). Simulation, live frames and archived replay are available from **Simulation** and **Run history** after sign-in.


---

<a id="chapter-jetson-monitor"></a>

# Live arm and camera monitor

Open the [workbench and depth camera guide](#chapter-workbench) for navigation, capture modes, window controls, software versions and build paths. The camera maintains aligned RGB/depth and a measured point cloud. The telemetry collector queries both USB serial ports at 115200 baud. Each port uses exclusive ownership and a five-second wait after opening. By default it sends the read-only T=105 command every half second. The site profile labels each arm's position relative to the camera. The native camera executable and the collector have independent services.

## Daily operation

```bash
sudo systemctl restart dozo-camera dozo-monitor
systemctl status dozo-camera dozo-monitor --no-pager
journalctl -u dozo-camera -u dozo-monitor -n 80 --no-pager
journalctl -u dozo-camera -u dozo-monitor -f
```

Release devices before running a separate camera/SDK/control program:

```bash
sudo systemctl stop dozo-camera dozo-monitor
# Run the independent program, then restore monitoring.
sudo systemctl start dozo-camera dozo-monitor
```

Two independent programs must not read or write the same serial port. The monitor is read-only and provides no motion API.

```bash
sudo systemctl disable --now dozo-camera dozo-monitor
# Restore automatic startup:
sudo systemctl enable --now dozo-camera dozo-monitor
```

Camera failures trigger service restart. Serial disconnection triggers reconnect attempts. An exclusively occupied port is reported rather than taken from another program. A USB device listing or HTTP 200 alone does not prove valid arm feedback. See [deployment](#chapter-deployment) for source synchronization and compilation.

## Camera behavior

The optional preview-fps argument accepts a positive value up to 30 (default 5). The persistent launcher requests 15.

1. Continuous capture writes to `captures/monitor`. Warm-up aligns depth to color, and a fixed publication time grid keeps the preview rate steady under capture jitter.
2. Full JPEG quality is 80 and the smaller remote stream uses 76. Raw depth is lossless 16-bit PNG.
3. While a depth inspector holds a request, continuous mode writes a raw depth frame on wake and every 15 publications thereafter. That frame is not necessarily paired with the latest RGB JPEG, so use finite capture for quantitative paired-frame recording.
4. Continuous mode atomically replaces its files instead of writing unbounded frame logs or video. Finite mode keeps a per-frame CSV with 17-digit timestamps.
5. Status separates capture FPS, publication FPS, native frame-number gaps and GUI frame counts. Point clouds use native SDK deprojection; details are in the scene guide.
6. The RGB preview, colorized depth, raw-depth sample and point-cloud products have independent eight-second demand windows. Opening a view or taking a snapshot renews its product. A new station publishes an initial cloud for table fitting.
7. A station release rebuilds the camera executable when its source changes, using a C++17 compiler and the installed realsense2 and opencv4 pkg-config files.

## Operational charts

See the [metrics reference](#chapter-monitoring-metrics) and [workbench guide](#chapter-workbench).


---

<a id="chapter-workbench"></a>

# DOZO workbench

Sign in at the HTTPS entry for your Simulation Computer. **Simulation** launches experiments, **Run history** keeps their records, **Data** manages datasets and annotations, **Training** tracks models, and **Spatial** displays enrolled devices. Configure host identity, hardware and access for your own installation. [Install the platform](#chapter-deployment) · [Configure the site](#chapter-configuration)

## Terms

The workbench, its messages and this manual use one name for each thing.

| Name | Meaning |
| --- | --- |
| **Simulation Computer** | The GPU computer that serves the workbench, accounts, simulation and training. |
| **Onboard Computer** | The computer in the workcell that runs the cameras and arms. |
| **Scene editor** | The page where you build, save and run a scene. |
| **World transfer** | The page that carries a captured workcell into simulation and back to a physical trial. |
| **Import from Hugging Face** | The action under **Integrations → Hugging Face imports** that downloads a pinned model or dataset. |
| **Simulation run** | One run of a built-in task, listed under **Run history**. A run from the Scene editor is a **scene recording**. |
| **Training run** | One run under **Training → Manage runs** that produces a checkpoint. |
| **Evaluation** | A benchmark run of a checkpoint, started with **Run task benchmark**. |
| **Job** | Any simulation run, scene recording, training run or evaluation. **Platform → Jobs** lists them all, and machines take jobs. |
| **Device** | A camera, arm or sensor, registered under **Hardware → Devices**. |
| **Machine** | A computer that runs jobs, listed under **Compute**. |
| **Hardware status** | The state of every machine and device, on **Hardware → Status** and in the sidebar summary. |
| **Assistant** | The research assistant, on the **Research assistant** page and in its floating window. |

## Find a page

Use the sidebar or the phone’s **Menu** to switch pages in **Simulation**, **Data** and **Evaluation**. Under **Simulation**, choose **Simulation** for built-in tasks, [Scene editor](/workbench/?studio=scene#simulation) to build a scene or **Run history** to review results.

Use **Search** in the top bar or press **⌘K** on macOS or **Ctrl+K** on Windows and Linux. Type part of a page or section name, such as `training metrics`, `scene editor`, `scene recordings`, `archive`, `OpenVLA`, `SimReady` or `devices`. Pages come first. After them, search lists records you can open by name or ID: checkpoints, training runs, simulation runs, datasets, studies, scenes and devices, plus accounts and workspaces for administrators. Search reads each list once when it opens, so a record created afterwards appears the next time you open it. A record opens on its own page, or on its list when the page has no direct link, as for a device. Use the arrow keys and Enter to open a result, or Escape to close search. Results reflect the current installation and workspace access. Press **?** outside a text field for the keyboard shortcuts. Press Tab once on a new page and choose **Skip to content** to move past the navigation.

The **Training** overview holds the run cards, benchmarks and training curves on one page. Switching to **Manage runs** and back keeps the selected training run and comparison. **Annotation** and **Augmentation** keep the selected dataset version. To pick another version, use the version selector or return to **Datasets**.

If you belong to multiple workspaces, switch between them in the top bar on desktop or under **Menu** on a phone. The bell's name includes the unread count and opens notifications. The account initials open a menu with **Account & access**, **Settings**, **User guide**, **Getting started** and, apart from them, **Sign out**. On a phone these entries are at the end of **Menu**. The sidebar footer shows the hardware status of machines and devices. The assistant opens in a separate window within the workbench.

Move over a plot to inspect values. Monitoring panels show the metric first and identify the machine below it. CPU, GPU and memory traces keep their colors across overview and detail panels. On compact plots, click or tap to pin a reading and press Escape to clear it. In a recorded episode, click or drag across a signal lane to seek to a frame. Toggle series in a line chart using its interactive legend.

The workbench scales text, icons, controls and plots together to fit the window. For a closer view, use your browser’s zoom controls. On phones, **Menu** opens all pages and the chat bubble in **Research assistant** opens **Conversations**.

From **Home**, choose a research shortcut to enter a module directly. When nothing runs or waits, **Running work** says so in one line and **Open Jobs** lists every job of the workspace.

**Platform → Jobs** lists the simulation runs, scene recordings, training runs and evaluations of the current workspace, newest first, with their type, status, owner and start time. Filter by type and status, and open a row for its record. Active statuses refresh at the site's training poll interval. **Run history**, **Manage runs** and **Benchmarks** keep the full history of each kind. The owner is the account that started the job; jobs from before owners were recorded show **—**. If your access to the workspace ends, the list empties and says so.

When you open **Evaluation → Compare checkpoints** without selecting checkpoints, DOZO prefers a pair with results from the same verified evaluation protocol. An explicit selection or saved link takes precedence.

## First simulation

Workspace editors can select **Home → Build a scene**, or **Getting started → Simulation → Scene editor**. In the [scene editor](#chapter-scene-studio), place a robot and select **Save scene**. Use **Set up a demonstration** to jump to the recording controls. Check the engine, task and robot, then click **Run simulation**. Opening the controls leaves the scene idle.

From **Compute**, choose **Check recipe readiness** to see which training recipes the Simulation Computer can run and what each needs. **Training → Manage runs** links to dataset preparation, scene recordings and foundation model setup. Use **OpenVLA setup guide** for the installation commands. Each numerical recipe opens **Datasets** with its input channel selected. Choose **All channels** to clear the filter.

The **Simulation** monitor shows output from built-in examples. These require a configured vision model, even when the GPU is free. Scene previews and scripted demonstrations use the installed simulator without a vision model. Find their results under **Run history → Scene recordings**. A completed demonstration can supply episodes for scene policy training. Numerical datasets use eligible simulation runs listed under **Datasets**.

## Model arena

Open **Evaluation → Model arena**. Every arena page shares one header with four views: **Overview**, **Leaderboards**, **Compare** and **Sources**. A model page keeps the header and adds a breadcrumb back to the overview. **Refresh results** reads the registered sources again. **Run in the lab** opens the lab tab of the most recently measured suite, where you choose a checkpoint and select **Run benchmark**. **Compare** holds up to four published models. **Compare lab checkpoints** opens **Compare checkpoints** for your own results. [Open the arena](/workbench/#arena)

Rankings open with models tracked by the lab, including registered foundation models, OpenVLA, workspace adapters with matching model IDs, matched models imported into this workspace, visible checkpoint families and their published variants. **Full model list** saves a separate choice for each account and workspace, including leaderboard detail. Official ranks keep the publisher’s original denominator. The research gateway indexes native evaluations every 30 seconds and checks registered publishers and URL-based workspace imports daily, including while all browser tabs are closed.

Open a RoboDojo leaderboard to see the publisher’s dimensions and individual tasks beside the aggregate score and success rate. Use **Task results for model** to switch entries. Other curated benchmarks show the suites published in their source table. Workspace evaluations show the task metrics and observed counts from the run report. Imported tables retain additional columns under their source names.

The overview is a matrix with base models in rows, grouped by publisher, and benchmarks in columns. The featured RoboDojo card names the leader of each track and the highest-ranked arena model. Column bands separate **Official leaderboards** (publisher ranks), **From papers** (arena ranks), **Lab · ours** and **Imported** boards. A row shows its variants' results inside its cells: π0.5's RoboDojo cell is the π0.5 RoboDojo entry, marked with a dot and named on hover. Turn on **Variants as rows** to give each variant its own row. **Has a result** hides rows with no score in the shown columns. **Publisher** and **Fits** narrow the rows. Hover a cell for its value, rank, protocol and source. Click it for the leaderboard or the lab run. Tick two to four models for the **Compare** tray. A dash means no reported result for that model and protocol.

**Color** shades each cell within its column by default. Choose **0–100** for the absolute scale where the unit has one. The footer lists RoboDojo entries that are not yet arena models, with suggested matches such as RDT → RDT-1B, when **Full model list** is selected. **Hide entrant rows** collapses them and **Show as rows** shows them again.

### Choose the benchmarks you see

Open **Columns**. The default view shows **RoboDojo Sim**, **RoboDojo Real**, **LIBERO** and **RoboCasa**. Check a benchmark to add it. Switch a benchmark's suites on to add individual suites such as LIBERO Long. Drag the chips under **Shown**, or focus one and press the left or right arrow, to reorder within a band. **Save columns** stores your view for your account in this workspace. **Reset to lab default** returns to the workspace default. Workspace editors can choose **Lab default** to set the columns every member without a view of their own starts from. Add a workspace lab suite to show your own checkpoints, in their recorded units, beside the public benchmarks.

### Read a ranking

**Publisher #28/60** means the publisher ranked the entry 28th among 60 entries on the official board. **Workspace** ranks use the imported table. **Lab** ranks use the latest comparable run per checkpoint under the same protocol and metric.

**Arena** ranks count scores before search and filters. **Overview** groups variants by default. **Leaderboards** counts individual checkpoints. Both include other protocols marked **≠** unless you select **Same protocol only**. **Compare** ranks verified reference results across the current model list and identifies the leader among the selected checkpoints for each suite. When a grouped score comes from a variant, its card links to that checkpoint. [How Compare selects results](../docs/arena-ingestion.en.md#compare-published-results)

Hatched cells were run by a third party. A dashed outline marks our lab. An ochre corner marks a value not yet confirmed. Read the unit below each column. RoboDojo's official policy rank uses its composite score in points. Binary task success is a separate percentage. The simulation and hardware tracks have separate entrants and denominators. In the 18 November 2026 edition, the publisher lists Pi-05 at **28/60** in simulation (11.44 points, 6.93% success) and **5/14** on hardware (22.90 points, 12.80% success). [RoboDojo Sim](https://robodojo-benchmark.com/leaderboard?bench=sim) · [RoboDojo Real](https://robodojo-benchmark.com/leaderboard?bench=real)

Model profiles preserve checkpoint and training differences. For example, the Hugging Face LeRobot LIBERO result of **97.50%** used another 6,000 training steps starting from the π0.5 LIBERO checkpoint. OpenPI reports **96.85%** for its checkpoint. The community Space is another source with its own list of models. [LeRobot evaluation](https://huggingface.co/docs/lerobot/en/libero#reproducing-published-results) · [OpenPI results](https://github.com/Physical-Intelligence/openpi/blob/2d70d966582e711128ad8358d8dbf23d2cc3d658/examples/libero/README.md#results) · [Hugging Face LIBERO leaderboard](https://huggingface.co/spaces/HuggingFaceVLA/libero-vla-leaderboard)

The optional **RoboDojo Agent (Sim)** column follows the publisher’s separate agent competition. Its ranks use the eligible agent submissions and the agent protocol. Open the source to inspect submissions the publisher lists as unranked. [RoboDojo agent leaderboard](https://robodojo-benchmark.com/leaderboard?bench=sim#agent)

### Import a leaderboard or a paper

Open **Sources → Import a leaderboard or paper**, or **Import** on the overview. The import runs in four steps.

1. **Source.** Paste a public HTTPS link: an arXiv paper, a paper PDF, a leaderboard web page with a table, a Hugging Face leaderboard dataset or Space, or a CSV or JSON export. **Recognized as** shows how the link will be read. For a file, select **Upload CSV or JSON** and give its publisher URL. Click **Read source**.
2. **Read.** The Simulation Computer downloads the source and lists what it found. For an arXiv link it reads the paper's HTML version, where tables keep their captions, merged headers and section rows. An arXiv PDF link or another PDF is read with PyMuPDF and shows the rendered region of the chosen table. Pick the table that holds the results. **Checked** names score cells that are not numbers.
3. **Match.** Check the model and score columns. Enter the board name, protocol, metric, unit and ranking direction. Map each row to an arena model only when its identity is certain. Exact names are suggested and can be changed. Unmapped rows keep the publisher's name. For example, the OpenVLA-OFT paper's Table I gives π0 at 94.2% and OpenVLA at 76.5% LIBERO average.
4. **Add.** **Add leaderboard** stores the rows and the original bytes in the active workspace. Nothing is added before this step. Add the board in **Columns** to show it in the overview. On the board's page, **Download source snapshot** returns the stored bytes, **Refresh leaderboard** reads an online source again and keeps the last usable result after a failure, and **Remove leaderboard** deletes it after confirmation. Viewers can read boards and choose columns. Editors can import, refresh and remove. [Open imports](/workbench/?view=imports#arena)

### Inspect a published result

Open a score's citation for the publisher, model row, paper table or model-card section, pinned revision and document SHA-256. Successes and observed episodes appear where supported by the source. For example, Xiaomi reports **74.5%** in its RoboCasa paper and **1,781 successes in 2,400 episodes (74.21%)** for the released evaluation checkpoint. Quoted baselines can have different trial counts from the authors' own experiments. [Paper table 2](https://arxiv.org/html/2607.15330v2#S3.T2) · [Released checkpoint reference result](https://huggingface.co/XiaomiRobotics/Xiaomi-Robotics-1-RoboCasa/blob/82b7c2210c1a39fca4a87e681cffbbed134ccde0/README.md#robocasa-evaluation)

### Check model and GPU requirements

Open the model profile for parameter count, inputs, supported arms, license and linked weights where published. Checkpoint inventory gives its revision, file count, size in decimal GB, and the tensor parameter count when available. The Foundation training section lists the actual pinned code and training assets, supported modes, minimum GPU count and configured memory requirements in GiB. Use the hardware-fit estimates for screening, then inspect the selected recipe and GPU inventory before submission. A reference bound, an estimate and a measured training run answer different questions. [Foundation training guide](#chapter-foundation-training)

### Run a lab benchmark

1. Select the active workspace and a lab suite. The list uses eligible checkpoints that the signed-in account can access. As an editor, choose **Run benchmark**, select the checkpoint and GPU, check the evaluation settings and submit. Follow the run for progress, errors and the saved report.
2. **LIBERO · held-out action prediction** evaluates OpenVLA's base and adapted predictions against the same pinned demonstration frames. **π0.5 · LIBERO held-out continuous actions** requires a compatible π0.5 LIBERO checkpoint. Its configured protocol evaluates a separate episode at frames 0, 141 and 283 with fixed noise and denoising settings. Translation RMSE uses native controller units, with lower values indicating closer action predictions. These offline scores measure action prediction. Robot task success needs rollout episodes with an evaluator verdict. [OpenVLA protocol](../configs/evaluation/libero-heldout-actions.json) · [π0.5 protocol](../configs/evaluation/pi05-libero-heldout-actions.json)
3. Open **Run** or **Report** to inspect the checkpoint, metric and observed sample or episode count. The lab board ranks the latest comparable run per checkpoint within an identical protocol and metric. Earlier attempts remain available, including failures, cancellations and rows with insufficient evidence. Public benchmark scores and workspace evaluation results have separate boards.

### Refresh and review sources

A signed-in viewer can read public measurements and permitted lab results. An editor can select **Refresh results → Pull all now**, follow per-source progress or stop a pull. After a pull, **Pull N with problems** reads only the changed and unreachable sources again, and the retry button on a row reads that one source. The other sources keep their last readings. Sources with table readers re-extract the scores. Other sources update metadata such as model revision or parameter count. A source error preserves its last usable measurements. Packaged publisher snapshots with reproducible evidence can appear in the reference ranking immediately. **Review** records a separate administrator decision to confirm a snapshot, accept a detected change or keep the previous value. **Change log** records the reviewer and decision time.

A changed document revision, document digest or trial count can change which experiments are comparable. Accepting the new score saves its evidence and places it in the contextual results until the reference protocol is registered for that document. A failed or incomplete table leaves the previous scores available and the pull continues with other sources. Newly accepted parameter counts link to their pinned model metadata. A successful pull that finds the field has been withdrawn clears its pending proposal.

Families, logos, source identity, reported values and benchmark protocols live in `configs/model_arena/registry.json`. Table selectors and transport settings live in `configs/model_arena/extractors.json`. Defaults allow 12 seconds per request and up to 4,000,000 bytes per source document. After a successful table pull, the Simulation Computer preserves the document bytes under `var/dozo/arena/snapshots/<sha256>` and stores the current measurements, pending changes and review history in `var/dozo/arena/state.json`. Closing a browser leaves these records intact.

## Research assistant

Under **Platform → Research assistant**, compare arena results, inspect runs or draft a workspace file. Choose a model in the composer, then its **Effort** and, if needed, **Context window**. Each choice is saved at once. The available effort levels depend on the model. **Expand** opens a result in a side panel at a larger size. Press **⌘J** or **Ctrl+J** to open the floating window on another page. [Using the research assistant](#chapter-research-assistant) · [Open assistant](/workbench/#assistant)

## Manage experiments

Open **Run history → Scene recordings** to find scene recordings across scenes. Return to **Run history** to resume your filters and the selected archive analysis tab. Search by scene name, run ID or state. **Open replay** returns to the exact saved scene version and recording. The **Checkpoints** page shows stored model files, their sizes, training metrics and evaluations linked to each model. Tags, favorites and filters help find a model again. Moving weights to Trash keeps its run history. Permanent deletion is available from Trash for eligible weights and requires a separate confirmation. **Settings** in the account menu opens a dialog over the current workspace. Local display preferences and shared research defaults take effect on manual save. [Scene file and online library guide](#chapter-scene-studio) · [Research defaults](#chapter-research-config)


In **Spatial**, the point count reports the depth stream. The neighboring arm status identifies a URDF or STL file that is still loading. The browser retries interrupted downloads and displays the arms when all meshes are ready. The Simulation Computer serves the model meshes and relays live camera and telemetry requests to the Onboard Computer.

### Register lab hardware

As a platform administrator, add the model to **Hardware → Library** once. Then open **Hardware → Devices**, choose **Register device** and assign an individual specimen its own stable ID, model, experiment role, interface and optional serial or asset tag. Select **Register** to save it. A device can be registered offline. Each row has **Edit** and **Remove**; removal asks once for confirmation. An existing model can be removed after its devices have been removed or reassigned, and the page then returns to the library.

Choose a known monitor stream to display the device's live status. USB devices that the workcell's latest scan reports appear in the observation source list. A USB scan reads Linux descriptors on the Onboard Computer; the displayed timestamp records when a device was seen. Its binding includes the physical port, so update the link after moving the cable. An unlinked device shows **Registered**. A custom model records inventory metadata; sensor acquisition, motion and scene geometry each require a compatible driver or asset.

The Simulation Computer stores records, revision checks and audit events in the account database. Concurrent changes require a refresh. Hardware registration changes inventory metadata only.

## Loading and synchronizing a page

The page frame and table headers appear first. Individual sections fill as their data arrives. Returning to a recently opened catalog reuses the current workspace snapshot until its next check. Reload the browser to request the current page immediately. A temporary service outage keeps the last readable results and the open form. Confirmed permission changes and session expiry clear private data. Idle lists synchronize at their configured intervals. Active runs and device telemetry use their faster update rates.


---

<a id="chapter-research-assistant"></a>

# Research assistant

Select **Platform → Research assistant** in the sidebar (or the phone menu) for the full conversation workspace. The page opens on a new conversation with starter ideas. Your conversations are listed on the left, and **Assistant settings** is at the foot of that list. **Back to conversations** returns from settings. **Hide conversations** folds the list to a narrow strip, and **Show conversations** brings it back. The browser remembers the choice. On a phone, **Conversations** in the top bar opens the list as a drawer. The launcher is hidden on the assistant page. Other pages read only personal launcher preferences until you open a conversation. Conversation lists use saved summaries.

Open the assistant from the top bar. Select **Assistant** on desktop or the robot icon on a phone. The keyboard shortcut is **⌘J** on macOS and **Ctrl+J** on Windows and Linux. **Minimize** returns to the page and keeps your draft. **Maximize** expands the same conversation, and **Restore window** returns it to its floating size. Select **Open full chat** in the window for conversation history and **Assistant settings**. Under **Launcher**, **Floating window position** controls where the open window sits on desktop, and **Assistant figure** chooses the robot shown on the launcher, the window and replies: **Arm bot** (the default) or **Antenna bot**. Its eyes and iris cube show what the assistant is doing: they look up and the cube turns while it works, and the cube turns amber when an action waits for your approval.

[View the robot figures, states and sizes](../design/prototype/RAIcon.dc.html).

## Start a conversation

1. Select your workspace. Under **Settings → Providers**, an editor enables a provider. The assistant reaches a model in one of three ways. A hosted provider (Anthropic, OpenAI, Google Gemini, OpenRouter or FLock) needs the workspace's API key: paste it and click **Save key**. The gateway uses that credential to fetch the provider’s model list. Check the models workspace members can use. A subscription plan and a local model server need no key from the browser. See [Use a Claude or ChatGPT plan](#use-a-claude-or-chatgpt-plan) and [Use a local model](#use-a-local-model).
2. In either chat view, click the provider, model and effort beside **Send** to open a small menu anchored to the message field. The menu is one searchable list. Your most recent choices come first, then the models of each provider under its name. Click a model to use it. The choice is saved at once and a check mark identifies it. Below the list, **Effort** and **Context window** apply to the current model as soon as you select them; **Ctrl+Shift+E** or **⌘⇧E** in the message steps the effort. A change made while the assistant is working applies from your next message. Press Escape or return to the message field to close the menu. Your draft stays in place. If the only available model is already selected, the menu shows its settings directly. The page and the floating window save separate choices. The menu lists only configured providers enabled for this workspace and available to your account. **Not available** lists the others with the reason, and editors can open **Set up** or **Assistant settings** from the menu. When you return from setup and exactly one model can be used, it replaces a saved choice that no longer works. If a saved choice becomes unavailable, your draft stays in place until you choose another model. Each conversation keeps its own unsent draft in this browser tab, including through a reload, until you sign out. When **Send** cannot send, hover over it or press Enter to see why. The **Context window** selector also appears under **Settings → Models**. Enter custom local model IDs under **Settings → Models**.

   The ring and percentage to the left of the model show how much of the context window the last model call used. Click them to see input, output and remaining tokens. The ring counts the last model call, including cached input. It excludes unsent text. The transcript sums all calls, so its totals can be higher. An empty ring with **—** means usage or the limit is unknown. After a model or budget change, the next measured reply updates the ring. Select **Model and context settings** to change the budget.
3. Open the Model arena and ask “Compare the published LIBERO results for the two selected models. Include protocol, episodes and source.” Open the page context preview in the window to inspect which visible headings, table cells and selection will accompany the message. You can disable page reading for that turn.
4. Follow the transcript as the assistant works. Tool activity forms one line that names the current or last tool, the number of steps and the time taken. While the assistant works, the line is open and lists each tool and its arguments. It folds when the answer starts, unless you opened or closed it or are reading inside it. A line with a failed or denied tool stays open. Live thinking shows how many seconds it has taken. A comparison can appear as a sortable table with CSV export, chart, metrics, plan, code, diff, resource link or JSON. A long table shows ten rows until you select **Show all n rows**. **Expand** opens a table, chart, JSON, diff or code result in a side panel at a larger size, and **Esc** closes it. A structured format without a dedicated view can be downloaded as JSON. Under each finished reply, one line gives that turn's model, tokens and cost. **Details** in the top bar lists the conversation's steps and results with its total tokens and cost. Hover over a line for its coordinates or use **CSV** to save the recorded points. Horizontal bars extend left or right from zero. Hover for the full label and unit.
5. Reopen the conversation in the same account and workspace to see its results and approval history. Pin to keep it across retention cleanups, branch at a user turn to explore another prompt, or stop the running turn.

Press **Enter** to send or **Shift+Enter** for a new line. In the window, **What is sent** previews the selected context, including up to three visible tables. Row counts exclude loading, error and empty-state messages. Select a cell or text and choose **Ask the assistant about this** to send a question about the selection. A running task continues when the window closes. Personal retention can be 30 days, 180 days or unlimited.

### Connect FLock

FLock is off in a new workspace. Under **Settings → Providers**, a workspace editor enters the FLock API key and clicks **Save key**. Once the gateway verifies the key and lists the available models, turn on **Use FLock**. The gateway sends requests to the fixed endpoint `https://api.flock.io/v1`.

Check the FLock model IDs your workspace needs. Select **FLock** under **Full-page conversations**, **The window on a page**, or both. Choose each surface’s model and click **Save**.

The provider card shows the last successful update. At startup the Simulation Computer imports missing directories for enabled hosted providers with saved workspace keys. A single background worker checks every minute and refreshes lists after 24 hours, even with all browsers closed. A failed request retries after five minutes, then doubles its delay up to 24 hours. **Refresh models** checks immediately. Opening settings reads the saved directory. A failed refresh keeps the last successful list for the same key. Replacing or removing a key clears that credential’s directory. An empty list or a disabled model prevents new turns using that model. The first catalog preselects the profile’s chat and window models when available. An editor’s explicit selection takes precedence.

### Choose the effort

The effort menu lists only the levels the provider documents for the selected model. Anthropic and OpenRouter report them in their model lists. The other levels come from the deployment profile, which records the providers' published options. **Default · High**, for example, leaves the level to the provider's documented default, which the assistant names. **Provider default** means the provider documents levels but no default. For models without documented levels, the Effort column explains that the provider controls the default. The assistant sends no effort setting. A saved level that the selected model does not list falls back to the default. The composer's model button shows the chosen model, and its menu shows and sets the effort.

**Extra high** and **Max** appear only on models that list them. **Ultracode** appears only on Claude Code models that have **Extra high**, and **Ultra** only on Codex models that list it.

Settings saved by an earlier release keep their **Thinking** choice as the effort for both places. **Off** becomes **None**.

### Choose the context window

**Auto** preserves the existing model behavior. When known, the model's reported window appears beside Auto. The selector uses decimal units. **128K** means 128,000 tokens and **1M** means 1,000,000 tokens. Full chat and the floating window save their own choices. Changing models starts with Auto.

Choose a size to fit future requests to that budget. Selecting the model maximum also enables fitting. A separate input limit still applies when the model specifies one. The worker estimates the space for instructions, tools, the current turn and the reply, then includes recent complete turns that fit. Saved history stays intact. Switch back to Auto to include the full available history. If the current turn alone is too large, shorten it or increase the window.

The worker honors a smaller reported limit if the server configuration changes. When the model limit is unknown, the selector shows Auto without a size. A manual budget still applies locally. Tokenization varies by provider, so the provider may enforce a smaller limit.

### Use a Claude or ChatGPT plan

**Claude Code** and **Codex** run assistant turns through the command-line tool signed in on the Simulation Computer, under that account's plan and terms. The deployment operator and a site administrator set them up:

1. Install `claude` or `codex` on the Simulation Computer. Sign in as the gateway's service user with `claude auth login` or `codex login`.
2. A site administrator opens **Research assistant → Settings → Subscription plans**. Under **Who may use it** on the **Claude Code** or **Codex** card, tick each DOZO account that may use the plan. Each tick saves at once and needs no restart. No account can use a plan until an administrator ticks it. The grant belongs to the account, so it applies in every workspace the account works in.
3. A workspace editor turns the plan on once it is verified. A member selects **Claude Code** or **Codex** under **Models** and chooses a model and effort.

The provider card states whether the tool is installed, its version and how it is signed in. A member whose account is not ticked reads that the plan isn't open to the account and that a site administrator can open it. Only site administrators see the account list. The choice is stored on the Simulation Computer in `configs/assistant/plans.local.json`, which releases and backups keep. When another administrator changed the list after you opened the page, your change is refused; reload the settings and try again. Accounts listed in `worker.plans.claude-code.accounts` or `worker.plans.codex.accounts` of the assistant deployment profile can also use the plan. The card shows them ticked with **deployment profile**, and only the profile changes them. The model list comes from Codex itself, or from Claude Code's documented models. The assistant starts the tool for each model request with its own tools, settings files, MCP servers and session history turned off. Its tools still run with the assistant's workspace permissions. The tool runs in a private directory under `var/dozo/ra/plans`. It receives a reduced environment without API keys or DOZO settings. The assistant does not price plan usage, so it does not count toward the spend limit.

Anthropic does not allow third-party products to offer claude.ai login or Claude plan rate limits to their users without prior approval. Open Claude Code only to the person whose plan is signed in, unless your organization has that approval. Check OpenAI's terms for Codex in the same way.

### Use a local model

The deployment operator approves model servers on the Simulation Computer in `worker.local_endpoints`. The defaults are `http://127.0.0.1:8000/v1` for vLLM or SGLang, `http://127.0.0.1:11434/v1` for Ollama and `http://127.0.0.1:1234/v1` for LM Studio. The **Local** card lists each approved server, the kind of server found and how many models it serves. Click **Check again** after starting a server. An editor chooses the workspace's default server URL. A member can choose another approved server for each place. Use HTTPS for a server outside the loopback interface if it needs an API key. Plain HTTP still works for keyless discovery and for servers on localhost, 127.0.0.1 or ::1. Existing keys stay saved, but probes and model requests refuse to send them over remote HTTP.

Local and subscription checks run independently. You can use a verified Local model while a subscription check is pending or unavailable. Select **Check again** in the model menu to refresh the status.

If saving a model choice exceeds the site action timeout, the assistant checks the saved choice before you can send or branch. If that check fails, select **Retry**.

If an approved server cannot list its models, you can still send a message with the saved model. The composer shows a warning. If the gateway cannot verify the list of approved servers, sending stays disabled.

A local key is optional. It is stored for the server selected when it was saved and is sent only to that server. Ollama reports the window a model is loaded with and the thinking levels it documents. LM Studio reports the loaded or maximum context length. Other OpenAI-compatible servers report neither, so their window is unknown and they have no effort menu.

Tools follow their workspace permission. By default, reading a workspace file or fetching a web page asks for approval. Arena comparisons use the same workspace-filtered snapshot as the arena page when available.

## Save and revise a research script

Ask “Create a Python script named summarize.py that calculates mean success by task from this workspace CSV. Show me the proposed content.” The assistant can find active workspace datasets and files, request a text file by ID, and propose saving a text artifact. Open the tool arguments, read the file name and exact content, then choose **Approve** or **Deny**. For half a second after a request appears, its buttons ignore clicks and keys, so a keystroke meant for something else cannot answer it. If nothing else has focus, focus then moves to **Deny** for a change to the workspace. After you answer, focus returns to the message field. The transcript includes a download link and a receipt with file ID, size and SHA-256. The script is also available through **Account & access → Resources**.

To revise the script, ask the assistant to read its file ID and save a revision. It must name the original ID and its SHA-256. The new file has its own ID. The receipt links the versions and both stay available. Editors can also ask the assistant to rename, archive or restore a file. File changes always require review. Viewers can inspect permitted data. Roles, current workspace, tool permissions and the login session are checked again before approved actions run.

Artifacts are stored as downloads. The assistant has no host shell or physical robot control. Execute experiments through the platform's existing simulation, training or hardware workflows. Workspace text tools accept UTF-8 files up to 24,576 bytes by default.

## Settings, cost and recovery

| Scope | Controls |
| --- | --- |
| Workspace editor | Enabled providers and models, provider keys, local endpoint, tool permissions, instructions, concurrent tasks, reported spend and steps per task |
| Personal in this workspace | Model and effort for each surface, output token limit, context, launcher and retention |
| Deployment operator | Approved local endpoints, accounts that may use each plan, worker installation, turn deadline, file and approval limits in the assistant deployment profile |

Use **Save** to apply personal and workspace settings together. If another window saved first, reload and reapply the intended changes. Saving a provider key uses its own button. The server returns the final four characters as a hint for keys longer than eight characters. A key is sent only to its provider's fixed endpoint, or to the local server it was saved for. The assistant worker never receives a key. The gateway forwards each model request through a loopback relay that adds the key and ends the route when the turn ends. A configured provider can receive the prompt, selected context and tool results. Keep private material out of shared prompts. Page capture excludes forms and the access and settings pages.

Input-token totals include uncached input, cache reads and cache writes. Spend is an estimate from reported usage and known model prices, shown per member, workspace and UTC day. Unlisted models, plans and local endpoints have no verified price. Concurrent or already issued provider requests may complete after the threshold. Configure a billing cap with the provider for a contractual limit.

An expired approval is denied. A gateway restart interrupts an active turn and preserves previously recorded events. Confirm the receipt or visible file before retrying an interrupted change. Conversations and settings are kept on the Simulation Computer. The assistant's server directory is `var/dozo/ra` under the configured data root. Workspace files use the standard resource catalog and its audit trail. Back up both along with the rest of the platform's persisted state.

## Runtime maintenance

The assistant requires Node.js 22.19.0 or newer on the Simulation Computer with the current pinned release. The assistant's readiness indicator checks the installed executable. If the system interpreter is older, install a compatible Node distribution under the laboratory software root, set the gateway service's `DOZO_RA_NODE` to its absolute `bin/node` path and restart the gateway. The authenticated assistant settings response includes `agent.ready`, `agent.node_version` and the runtime floor in `agent.minimum_node_version`.

The project checks for upstream runtime updates weekly and groups the two runtime packages in one review. CI verifies their package checksums, common source revision and runtime requirement before testing chat and tool execution. For a local source inspection, run `python3 dozo/assistant/runtime/upstream.py --checkout /tmp/dozo-ra-source` from the repository, using a new directory. Publishing an accepted update uses the normal platform release procedure.

## Learn from a failed simulation

In a workspace containing a Real-to-World family, ask the assistant to “show the failed development rollouts in this family.” The **Inspect world development evidence** tool returns accessible development receipts and their native metrics. Prospective evaluation outcomes, physical trials and raw camera images stay outside this tool.

To test a specific hypothesis, ask the assistant to create a candidate family from a named failed development run. For example, request four layouts with a 0.015 m XY variation and seed 42, and explain which kind of failed approach this variation should address. **Create a candidate world revision** uses the workspace editor's permissions and defaults to **Ask**. DOZO rechecks the native result, retains the exact capture and reference scene, and stores a new immutable family. The candidate records the parent, task, checkpoint and native report digest together with the proposed change and its applicability. Identical retries reopen the same candidate. Review and test it in the Scene editor against independent layouts. A candidate's saved status records a hypothesis; its measured effectiveness belongs to a separate evaluation.

Use **Recall a validated manipulation procedure** to search verified development skill cards visible to your workspace. Include scene and robot tags when known, and narrow the search by manipulation phases or objects.


---

<a id="chapter-foundation-training"></a>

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


---

<a id="chapter-gateway-https"></a>

# Connect to your HTTPS gateway

Open the browser origin configured for your installation and append `/workbench/`. For a proxy or port forward, allow the exact scheme, hostname and port in the private site profile and provide a certificate covering that hostname or IP. Anonymous HTTP bookmarks redirect to HTTPS. Use HTTPS directly for sign-in, API writes and uploads.

## Establish trust

If your site uses a private CA, obtain its public certificate from the administrator and confirm its fingerprint over an independent trusted channel. Configure client trust for your site using that certificate. The CA private key and gateway private key belong on the installation. Inspect the supplied public certificate with:

```bash
openssl x509 -in "$DOZO_CA_CERT" -noout -subject -fingerprint -sha256
```

For a domain you control, a reverse proxy can also serve a publicly trusted certificate. [Installation](#chapter-deployment)


---

<a id="chapter-integrations"></a>

# Connect a model, algorithm, dataset or device to DOZO

Open **Platform → Integrations** on the Simulation Computer. Select the workspace first. **Registered adapters** contains executable inference versions, **Hugging Face imports** contains downloaded files, and **Evaluation → Checkpoints** contains weights and metrics produced by training runs.

## Try a model or algorithm

1. In **Registered adapters**, choose **Register adapter**. Start with the prefilled Cartesian gain example. Select a new lowercase ID and version for your own implementation. Set the manifest's `kind` to `algorithm` for a controller or `model` for a learned mapping.
2. Specify each input and output by name, dtype, shape, ordered features, physical units and coordinate frame. The included runtime accepts one float32 state vector and returns one float32 action vector. Its dense weights have shape `[output_width, input_width]` and the bias has shape `[output_width]`.
3. Open the new version. In **Inference input (JSON)** enter the following sample and choose **Run inference**. The supplied gain of 0.5 maps errors in meters in the robot base frame to a proposed displacement of about `[0.02, -0.01]` m in the same frame. The response includes elapsed inference time, runtime release and a digest identifying the manifest. This executes one sample on the Simulation Computer. The returned numbers are available for inspection.

   ```json
   {"inputs":{"state":[0.04,-0.02]}}
   ```

4. To replace weights, change the version and register again. Archive and restore a version from its details. To implement another algorithm in Python, use the installable example, its tests and the version-pinned runtime registration procedure. Vision-language models that take images, tokens or multiple frames use a task-specific runtime. The scene and training pages keep their own supported method/recipe catalogs. [Manifest example](../configs/integrations/cartesian-gain.json) · [Runtime developer guide](#chapter-inference-adapters)

## Download from Hugging Face

1. Open **Hugging Face imports → Import from Hugging Face**. Choose **Model** or **Dataset** and enter the public repository ID or repository URL. Select a branch, tag or full commit. DOZO resolves a branch or tag to its immutable commit and verifies the bytes from that commit. [Hugging Face revision semantics](https://huggingface.co/docs/huggingface_hub/guides/download)
2. For a small first model, enter `hf-internal-testing/tiny-random-bert` and put `model.safetensors` on its own line in **File paths**. For a dataset, select `cornell-movie-review-data/rotten_tomatoes` and `test.parquet`. Leave the paths empty for all supported files. Explicit selections take exact repository paths.
3. Click **Start import**. The Simulation Computer owns the transfer. Reopen the page to find the request, its status, bytes, pinned commit and errors. In **Import details**, search the manifest by file path, inspect the SHA-256 or download a verified file. Completed snapshots with the same repository, commit and selection share storage inside that workspace.
4. If a model repository contains a DOZO adapter manifest, import that JSON file, open the ready import, type its path under **DOZO adapter manifest in this import**, then click **Register from import**. The registered version retains the source commit, file and digest. A Hugging Face Transformers configuration by itself describes a different interface. To use downloaded weights, install the corresponding model runtime and preprocessors; to train on data, map the dataset to the training recipe's episode format. A dataset import in a foundation model's format can be registered for training under **Training → Foundation models → Register a dataset**. [Foundation training](#chapter-foundation-training)
5. Cancel an active transfer from its details or delete a terminal import. An import stays while a foundation training dataset is registered from it. Current defaults allow 32 GiB and 20,000 files per import, 128 GiB of snapshot data per workspace and a minimum 4 GiB of free space. Choose specific shards for larger repositories. Storage is under `/opt/dozo/current/var/dozo/hub`; each ready import shows its exact directory. The publisher's license and terms apply. This provider currently reads publicly downloadable files and leaves archives packed. [Import limits and file types](../configs/project/hub.json)

## Admission and reproducibility

| Component | Identity and input | Output and acceptance test |
| --- | --- | --- |
| Inference adapter | Workspace, ID, version, kind, runtime release and validated manifest. State declares feature order, dtype, shape, units and frame. | Check a known input/output pair with a stated tolerance. Confirm the response digest and rejects for wrong shapes or nonfinite values. Save the manifest and reference example with the experiment. |
| Model weights | Publisher, repo, immutable commit, exact files and hashes. Record a model card, license, required preprocessing, tokenizer/normalization and hardware requirements where applicable. | Verify tensor dimensions and load the weights in a compatible runtime. Use a fixed sample before running a benchmark. A ready import certifies downloaded content; a numerical test checks runtime compatibility. |
| Training dataset | Pin source files, map one record to an episode and timestep, retain source IDs, capture times, modalities and action semantics. Specify units, frame, image encoding, split and missing-data rules. | Publish a DOZO dataset version through the matching data pipeline. For scene OpenVLA, decoded RGB has shape `[H,W,3]`; pair an instruction and a seven-component action with its source step. Record normalization, gripper encoding, and train/held-out episode IDs. Keep the original snapshot and conversion version. [Data workflow](#chapter-data-training) · [Scene recording contract](#chapter-scene-studio) |
| Physical device | Add the manufacturer's model and category to **Hardware → Library**, then choose **Hardware → Devices → Register device** for a device instance with stable ID, role, interface and serial or stable port identity. Link it to a recognized observation source. | For a new driver, specify transport, measurement units, coordinate frame, source timestamp and stale timeout. Test startup, reconnection, absent feedback and missing power readings. USB enumeration establishes controller presence. Verified arm supply and joint feedback are separate measurements. [Monitoring guide](#chapter-monitoring-metrics) |
| Scene or hardware policy | Map named observations and action features to the exact task schema. Declare camera calibration, action bounds, control frequency and termination rules. | Test in the target simulator and save replay and measured results. A vector returned by standalone inference has no actuator binding. A new device protocol or actuation backend requires a reviewed driver and its own supervised commissioning. |

Workspace viewers can inspect and download. Editors and administrators can register adapters, run inference and manage imports in the active workspace. Platform administrators manage hardware inventory. A device with no observation binding remains registered until its driver supplies evidence. The existing arm sources are `arm_A` (camera right) and `arm_B` (camera left); a USB discovery entry only establishes that the bus enumerated that device.

Runtime and storage settings are versioned in the project. The inference registry is stored in `var/dozo/integrations/adapters.sqlite3`. To add a custom package, pin its distribution version and register its entry point in the research host release. **Hugging Face imports** handle data files and weights; Python package installation is a separate release operation. [Runtime configuration](../configs/project/adapter-registry.json) · [Hardware inventory and roles](#chapter-project-operations)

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


---

<a id="chapter-inference-adapters"></a>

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

A Hugging Face import can store a supported transformer's weight shards and configuration at a pinned commit. The bundled adapter accepts numeric vectors and JSON dense weights. A downloaded safetensors shard, image, prompt or arbitrary transformer checkpoint cannot be passed to this vector endpoint. For the existing OpenVLA track, use its pinned processor, model implementation, checkpoint and normalization statistics. Its native single-image runner preprocesses RGB and instruction tensors and decodes action tokens. For a different VLA, add its reviewed loader to an appropriate compute worker, specify image conventions, tokenization and action scaling, validate a held-out observation against the reference, and wire that runtime into the relevant recipe or scene connector. [OpenVLA runner](../dozo/robot_learning/policies/vla/openvla/openvla_inference.py) · [OpenVLA training and evaluation](#chapter-openvla-finetune)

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

3. Install that reviewed wheel into the research host workbench interpreter. Append the entry below to `enabled_plugins` in the release profile, then deploy the simulation-host overlay through the normal release tool and restart `dozo-sim-viewer.service`. Confirm that the runtime is available in the integration catalog. [Adapter profile](../configs/project/adapter-registry.json) · [Deployment workflow](#chapter-project-operations)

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


---

<a id="chapter-scene-studio"></a>

# Scene editor

From **Run history → Scene recordings**, filter **All experiments** to **Policy test** or search the checkpoint ID, scene name or task outcome. The row links to the training run and the replay. A completed evaluation can show **Task failed** when the simulated robot misses the goal.

Start with an empty floor, drag a robot and props into place, save a revision and run it on the Simulation Computer. The scene editor and live robot monitor have separate coordinate frames. A saved simulation has its own robot bases, camera and physics history. [Chinese manual](../docs/scene-studio.zh-CN.md)

If the Simulation Computer lacks MuJoCo Studio, you can still edit scenes and save workspace templates. Launching or repeating a MuJoCo run requires Studio. Select another installed engine for a compatible task or ask the operator to enable Studio.

## Record a first demonstration

Open [Set up a demonstration](/workbench/?studio=scene&sceneMode=demonstrate#simulation) as a workspace editor. In **Asset library**, use the plus button beside **RoArm-M3**, then click **Save scene**. You can also open a saved scene containing a robot. **Set up a demonstration** moves focus to **Scene simulation** and selects **Demonstrations**. Choose a compatible physics engine and **Sweep left and return**, check **Demonstration robot**, then click **Run simulation**. This task needs no vision model. Isaac Sim and GPU-rendered MuJoCo require a free CUDA GPU.

You can find the run in **Run history → Scene recordings**. If the list is empty, use the recording link there. If existing recordings are hidden by a search or filter, choose **Clear filters**. A preview checks the layout. Choose **Demonstrations** to record episodes for scene policy training.

## Build and run a workcell

1. Open [Scene editor](/workbench/?studio=scene#simulation) under **Simulation** in the sidebar or the phone’s **Menu**. Click **New scene** and enter a name. The editor opens a Z-up world with an implicit ground plane. Drag **Table platform** to the floor and **RoArm-M3** onto the table. On a touch screen or keyboard, use the asset's place button and the numeric inspector for precise placement. Drag the background to orbit, scroll to zoom, and use the object list to select a partially hidden item.
2. Add **Yellow cube**. To add the real NVIDIA carton, choose **White corrugated box** in **Asset library**, download the package if prompted, then place it on the table. Use the transform handles to move, rotate or scale the selection. Translation is in world meters. Rotation is roll, pitch, yaw in degrees. The position anchor is the bottom center before rotation. The RoArm anchor is its URDF base. The robot stays at unit scale to preserve its joint geometry.
3. Click **Save scene**. It stays disabled while the scene is empty or unnamed, and the inspector says which one. **Undo** and **Redo** beside the transform tools, or Cmd/Ctrl-Z, Shift-Cmd/Ctrl-Z and Ctrl-Y, step through placements, transforms and removals of this draft. Inside a text field these keys edit the field. An asset added with its plus button goes to the nearest free spot, in front of the arm first. Open an earlier arrangement with **Open scene**. Saving edited placements creates another content-addressed revision. A run stores the selected revision, asset pins, simulator settings and selected robot. You can share the URL after opening a saved version.
4. Under **Scene simulation**, choose **Physics engine → Isaac Sim** and **Run → Preview**, then click **Run simulation**. Watch the latest frame from the native simulator. After completion, open the replay, native scene and report. The editor camera only changes your authoring view. The run camera is calculated from the placed objects and the runtime camera profile.
5. To record labeled data, choose **Run → Demonstrations**, select the robot and click **Run simulation** again. Choose the default seeded sweep or the yellow cube grasp task. The physics engine measures tool displacement. Other robot instances keep their own bases and home positions. When the recording completes, click **Fine-tune OpenVLA**, then **Open training run**. In **Training → Manage runs**, select that checkpoint and **Run benchmark → Scene editor · held-out motion** to evaluate its predictions on the original held-out episode. [Training dashboard guide](#chapter-training-benchmarks)

This layout reproduces the recorded four-object scene. In the transform inspector, enter the three numbers in X, Y, Z order.

| Asset | Position in m | Rotation in degrees | Scale |
| --- | --- | --- | --- |
| Table platform | 0.05, 0, 0 | 0, 0, 0 | 1, 1, 1 |
| RoArm-M3 | −0.12, −0.04, 0.04 | 0, 0, 10 | 1, 1, 1 |
| White corrugated box | 0.03, 0.11, 0.05 | 0, 0, 0 | 0.15, 0.15, 0.15 |
| Yellow cube | 0.11, 0.03, 0.045 | 0, 0, 0 | 1, 1, 1 |

## Manage scene files

Select **Open scene** to search by file name, folder or revision ID. Open the file row for its latest layout, or choose **Details** to rename it, assign a folder, mark it as a favorite, or open a specific entry in **Version history**. Version history shows each snapshot’s exact byte size. Its **JSON** link downloads the saved placements and asset pins. The referenced meshes stay in the asset cache. Click **Save file details** to publish metadata changes. **Save scene** records new geometry and placements as an immutable revision. **Save a copy** starts an independent file from the selected revision or your current draft.

**Move to Trash** hides a file from the active list and blocks new simulation launches for its revisions. Existing simulation links, recordings and training inputs remain readable. Choose **Trash → Details → Restore file** to return it to the workspace. On upgrade, each preexisting snapshot appears as its own file because the older format did not record parent revisions.

Two operators editing the same file cannot silently overwrite each other. On a conflict, the editor keeps the local draft. Use **Save a copy** to keep that draft or reopen the current version through **Open scene**. The research host stores mutable file details and revision pointers in `var/dozo/scenes/files.json` beside its immutable `definitions/` archive. Back up both together.

## Bring in assets from Hugging Face

Open **Simulation → Online library**, or choose **Browse online library** in the scene editor. The default search reads NVIDIA’s current catalog. Enter a public Hugging Face dataset URL or owner/name to switch publishers. Search for `crate black`. The right-hand card shows the license, file count and package size. The highlighted model opens in 3D automatically, including after a search, page change or reopening the library. Select another row to switch models. A short delay avoids converting rows you pass over. On a first visit, you can rotate the geometry while materials load. The camera keeps its position when the textures arrive. A model above the download limit can still be previewed within the separate preview limits. Drag with the left mouse button to orbit or with the right button to pan. Use the wheel to zoom. On a touchscreen, drag with one finger to orbit and two to pan or pinch. **Reset preview view** fits the whole model again. The list loads small publisher images only as rows become visible. Packages with missing images show an asset icon. **Download to library** downloads the pinned model to the Simulation Computer, verifies its files and generates the local editor mesh. Once **In local library** appears, choose **Back to editor** and drag the asset into any scene. A previously installed version is reused. The commit field can pin an earlier release. **Package details** allows manual registration of a specific entry USD. View-only connections can browse and preview. The card first displays a lightweight poster, up to 512 pixels on its longest edge. Choose **Publisher image** to view the original at its supplied resolution.

The list groups packages on the current page by name prefix. Scroll within the list and use **Previous** or **Next** at the bottom. Selecting a package updates the preview and details in place. Download stays disabled until the selected package and revision are verified. If you manage assets, you can switch between **Browse dataset** and **Package details** without losing the list position or an unfinished entry. **Package details** opens the selected package when available. After you edit the form it reopens your draft. Choose **Use selected package** to replace that draft or **Start blank** for manual registration. The initial dimensions are placeholders until installation reads the USD model.

Installing online assets requires OpenUSD on the research host. Without it you can still search the catalog, inspect publisher images and cached previews, and place assets already installed in the scene library.

[Open the CT injection system in DOZO](/workbench/?studio=scene&assets=online&assetSearch=CT_injection_system_a01#simulation). Select a model and orbit to inspect its original colors, texture mapping and surface finishes. **Publisher image** displays the supplied photograph or render. **3D view** restores the interactive camera. **Download to library → Back to editor** makes the model draggable. Both canvases use the same material file from the pinned revision and the same studio lighting. Saving the scene preserves that asset revision.

The Simulation Computer reads the bound USD materials and fetches their verified source images on demand. Browser textures retain the original aspect ratio and use up to 1,024 pixels on the longest edge by default. Base color, roughness, metalness and normal maps describe different surface properties. Native Isaac reads the original package at full texture resolution. The interactive CT glass uses the authored tint, roughness, opacity and index of refraction mapped to glTF. Exact reflections and transparency depend on the renderer and lighting.

If the source images exceed the transfer budget, the preview prioritizes color and opacity. The viewer marks omitted images, unsupported shaders or decoding failures as **Partial material preview**. If the material file cannot load, **Geometry only** and **Retry materials** let you keep inspecting the shape and try the material request again.

A manually registered source with a designated thumbnail also shows that image in the local asset list before installation.

At commit `99bb6c7c1247ff3a1f63e484996336e9e35b9cf8`, the NVIDIA dataset contains 2,919 top-level asset packages. The public card lists 518 GB and CC BY 4.0. It includes corrugated boxes and crates for placement, warehouse fixtures and carts for scene context, and household or industrial items for visual variation. DOZO downloads only the chosen folder, including source layers, material files, textures, licensing and metadata. It checks upstream Git/LFS identities for each file, computes its own SHA-256 inventory, resolves USD dependencies and publishes the package only after inspection. [NVIDIA SimReady Assets](https://huggingface.co/datasets/nvidia/simready-assets)

| Inspected source | Native bounds in m, X by Y by Z | Import evidence |
| --- | --- | --- |
| `box_corrugated_white_a10` | 0.4031 × 0.4092 × 0.4168 | 38,887,118 bytes. The composed USD contains a rigid body and collider. A scale of 0.15 produces a roughly 6 cm carton. |

The browser displays a mesh extracted from the actual visible USD geometry, transformed into Z-up meters. Its plain preview material keeps the editor lightweight. Isaac opens the original USD and its authored material and physics layers. Check the package's own license and keep its attribution with redistributed assets. For a manually registered source, the entered size is a provisional bounding box until the inspector measures the geometry.

## Choose an engine

| Path | Role in DOZO |
| --- | --- |
| **Isaac Sim** | Primary engine for these USD scenes. The adapter creates an articulated RoArm from URDF, static table, dynamic cube and references the asset stage. The report records whether each imported prop contributed authored rigid bodies or static geometry. Collision and rigid-body properties determine its physics behavior. [Isaac Sim physics](https://docs.isaacsim.omniverse.nvidia.com/latest/physics/simulation_fundamentals.html) |
| **MuJoCo** | Native MJCF path for scenes using the built-in table, cube and RoArm. Remove imported USD props or start another revision to select MuJoCo. Import of arbitrary vendor USD to this DOZO adapter still requires validation of articulations, collision, inertia and materials. [MuJoCo modeling guide](https://mujoco.readthedocs.io/en/stable/modeling.html) |
| **Isaac Lab** | Reuse the recorded Isaac stage and read actual articulation state through the Isaac Lab tensor API. For a parallel RL task, define resets, observations, actions, rewards and termination for each replicated environment. [Isaac Lab interactive scenes](https://isaac-sim.github.io/IsaacLab/main/source/how-to/create_scene.html) |

## Replay this scene in Isaac Lab

On the research host, run the following command with the ID of a completed Isaac demonstration. The command reserves the research GPU and opens the archived native stage in the original installation, including its saved `/physicsScene`, object placements, meshes and vendor resources.

```bash
/opt/dozo/current/bin/dozo-isaaclab-scene "$SCENE_RUN_ID"
```

The replay uses the bundled `isaacsim.exp.base.python.kit` experience with Isaac Lab’s `SimulationContext` and `Articulation` APIs. The saved USD already contains the joints. Inspect the measured deviations in the replay report.

The command prints a fresh result path under `/opt/dozo/current/var/dozo/scenes/isaaclab/<run-id>.<suffix>/result.json`. The adjacent `isaac.log` contains the simulator output. The adapter binds the existing robot with `spawn=None`, replays the first recorded episode through the native drives, and reads joint positions from Isaac Lab physics tensors. It checks the fixed base against its authored position to within 1 mm and measures the base-joint response. This single-environment example uses an Isaac Lab SimulationContext with CPU PhysX. [Adapter implementation](../simulation/isaac/isaaclab_reuse.py)


## From native frames to an OpenVLA checkpoint

Each demonstration saves upright native RGB as `uint8 [T,H,W,3]` and action labels as `float32 [T,7]`. Row `t` pairs the frame **before** control with the measured movement over the following sample interval. Columns 0–2 are world-frame TCP translation in meters. Columns 3–5 are the rotation vector of `R_after @ R_before.T` in radians. Column 6 stores gripper state, with −1 open in this capture. The loader maps that open state to OpenVLA's +1 convention. The current demonstration keeps the gripper open throughout.

The capture uses separate episode IDs and seeds for fitting and validation. Normalization uses training-episode actions. The loader selects equally spaced frames inside each episode, verifies input checksums, and stores split assignments, step indices and checkpoint identity. OpenVLA LoRA fits image, instruction and action triples. A completed demonstration measures scripted arm motion. Held-out action agreement measures offline prediction. A learned closed-loop skill would require running the adapted policy in the scene with a task-specific success predicate. [Scene loader](../dozo/robot_learning/policies/vla/openvla/openvla_scene.py) · [OpenVLA training parameters and tensors](#chapter-openvla-finetune) · [OpenVLA project](https://openvla.github.io/)

### Verify the recording, checkpoint and scores

From the checkout, use a Python environment with NumPy and Pillow and a network connection to the research host. Pass the recording, training and benchmark IDs in that order. The shell saves the complete JSON receipt in the current directory.

On a trusted computer with the lab root installed, save a private signed-in browser state for this same HTTPS address. Only the workbench session cookie for the selected host is used. The CA file below is the public certificate obtained in the [HTTPS guide](#chapter-gateway-https). Open the link in Chromium, sign in and choose the workspace with access to these runs, then close the browser.

```bash
umask 077
mkdir -p "$HOME/.dozo"
( cd workbench && npx playwright-core open --channel chrome --save-storage "$HOME/.dozo/session.json" "$DOZO_URL/workbench/" )
```

```bash
python3 scripts/verify_scene_training.py \
  --session-state "$HOME/.dozo/session.json" --ca-file DOZO-Lab-Root-CA.crt \
  "$DOZO_URL" \
  "$SCENE_RUN_ID" \
  "$TRAINING_RUN_ID" \
  "$BENCHMARK_RUN_ID" \
  > scene-training-receipt.json
```


## Deployment and files


From the DOZO source checkout, build the frontend on the development machine or a host with Node installed. Copy the checkout and built `workbench/dist` to the research host before running its overlay command. On the research host, reuse the existing inspector venv when both imports succeed. These commands recreate the missing inspector and update the existing service. Schedule a research service restart between submissions.

```bash
# Development machine, repository root
git submodule update --init --recursive
npm --prefix workbench ci
npm --prefix workbench run build

# Research host, repository root
lab_root=/opt/dozo/current
if [ ! -x "$lab_root/tools/scene-usd/bin/python" ]; then
  uv venv --python /usr/bin/python3 "$lab_root/tools/scene-usd"
fi
uv pip install --python "$lab_root/tools/scene-usd/bin/python" -r dozo/scenes/requirements.lock.txt
"$lab_root/tools/scene-usd/bin/python" -c 'from pxr import Usd; import numpy, PIL; print(Usd.GetVersion(), numpy.__version__, PIL.__version__)'
curl -fsSI "$DOZO_URL/workbench/"
```

Publish changes to the research host using the [research release procedure](../docs/project-operations.en.md#publish-and-recover-a-research-release).

| Relative to the research host deployment root | Contents |
| --- | --- |
| `configs/{simulation,research,vla,evaluation}/` | Installed scene, training and evaluation configuration. Edit the source checkout and reapply its overlay to reproduce a change. |
| `cache/scene-studio/kit/` | Dedicated Isaac shader cache for downloaded scenes. The renderer runs offline with read-only inputs, a writable run directory and a fresh Kit home. A first render with an empty cache can take longer. |
| `var/dozo/scenes/assets/<cache-key>/` | Immutable `package/`, source file and hash inventory in `manifest.json`, measured `geometry.json`, geometry fallback `preview.obj`. |
| `var/dozo/scenes/discovery/{blobs,meshes}/` | Verified source blobs and reusable material GLBs on the research host. The scene file stores the pinned asset reference. Native simulation reads the installed package. |
| `var/dozo/scenes/registered.json`, `definitions/` under `var/dozo/scenes/` | Registered source descriptors and saved scene revisions. Each definition includes placements and pinned asset metadata. |
| `var/dozo/scenes/runs/scene-run-.../` | Frozen `plan.json`, progress, latest JPEG, MP4, trace, report, native scene and per-episode recordings when applicable. |
| `var/dozo/vla/runs/vla-.../` | Training run or evaluation, exact settings, data manifest, metrics and checkpoint or evaluation artifacts. |

## Configuration reference

All four files use `schema_version: 1`. Values below are the checked-in defaults. Each run archives the effective settings. The scene fine-tuning profile overrides the shared OpenVLA recipe. Checkpoint, LoRA layers, learning rate, quantiles and optimizer details retain their documented meanings. [Base fine-tuning recipe](../configs/robot_learning/policies/vla/openvla/finetune.json) · [Recipe and suite registry](../configs/research/vla-monitor.json)

### Studio and asset library

[simulation/scene-studio.json](../configs/simulation/scene-studio.json)

To keep site preview limits across releases, create `configs/simulation/scene-studio.local.json` beside the installed profile. For example, `{"limits":{"max_preview_usd_bytes":67108864,"max_preview_triangles":1000000}}` keeps the previous 64 MiB and one million triangle limits. Either key may be omitted to inherit the shipped default. Both accept positive integers. A change updates the catalog revision for new reads and leaves archived records intact. If you edited the installed profile directly, deployment stops before replacing it. Move your preview settings into the local file, reconcile any other edits and restore the original installed profile before retrying.

| Field | Default / example | Meaning |
| --- | --- | --- |
| `limits.max_objects` | `64` | Maximum objects per saved layout. Empty scenes and the four-object example both fit. |
| `limits.max_name_length` | `96` | Maximum scene or registered asset label length in characters. |
| `limits.max_position_m` | `5` | Maximum absolute coordinate in meters. Floor anchors have nonnegative Z. |
| `limits.min_scale` | `0.01` | Minimum positive scale per axis for a prop. |
| `limits.max_scale` | `10` | Maximum scale per prop axis. For example, 0.15 gives 15% of native linear size. |
| `limits.max_rotation_deg` | `360` | Maximum absolute authored Euler angle per axis. A 90 degree yaw turns about world Z from the zero pose. |
| `limits.max_package_bytes` | `536870912` | Total uncompressed upstream bytes allowed in one selected folder. Default is 512 MiB. |
| `limits.max_package_files` | `2048` | Maximum number of files in an imported package, including textures and metadata. |
| `limits.max_preview_vertices` | `1000000` | Maximum vertex count across visible meshes after traversing USD instances. |
| `limits.max_preview_usd_bytes` | `100663296` | Maximum combined USD layer size for one interactive preview. The default 96 MiB accommodates a 75 MiB layer set without raising the installation or texture limits. Existing site overrides and installed assets are unchanged. |
| `limits.max_preview_triangles` | `1500000` | Maximum triangle count after expanding instances and triangulating faces. A surface with 740,000 quads produces 1,480,000 triangles and fits the default budget. The publisher image remains available for larger assets. |
| `limits.max_preview_cache_bytes` | `268435456` | Disk budget for generated GLB previews, 256 MiB by default. When a new preview would exceed it, the least recently requested meshes are evicted first. |
| `limits.max_preview_texture_bytes` | `268435456` | Maximum combined source bytes for images used by one material preview, before resizing. The CT uses about 240 MiB of source textures, within the default 256 MiB. Changing the budget selects a new preview cache variant. |
| `limits.max_preview_texture_edge` | `1024` | Maximum length of either output texture edge in pixels. For example, a 4096 × 2048 image becomes 1024 × 512. Changing this value selects a new material cache variant. |
| `limits.max_preview_source_cache_bytes` | `402653184` | Separate disk budget for verified source blobs used to prepare previews, 384 MiB. Preview conversion and full installation can reuse these files. |
| `limits.preview_browser_cache_bytes` | `67108864` | Memory for downloaded GLB files shared by the gallery and editor in one tab (64 MiB). The CT occupies about 23 MiB and fits. Least recently used assets are evicted when space is needed. Reopening a retained model checks its ETag and current access at the gateway; a 304 reuses the body. A change of account, permissions or workspace clears the in-memory cache. |
| `limits.preview_selection_delay_ms` | `200` | Wait this many milliseconds after selecting a row before fetching its mesh. Moving to another row within the delay cancels the pending fetch. |
| `limits.max_thumbnail_bytes` | `2097152` | Maximum bytes fetched for one publisher preview image (2 MiB), independently of the model package limit. |
| `limits.thumbnail_tile_edge` | `128` | Longest side in pixels for asset list images. A 512 × 256 publisher image appears as a 128 × 64 tile. Selecting the asset still opens the full preview. |
| `limits.thumbnail_poster_edge` | `512` | Maximum side of the right-hand poster, preserving aspect ratio. A 1600 × 900 original fits in 512 × 288 pixels. |
| `limits.thumbnail_poster_max_bytes` | `98304` | Encoded size limit per poster (96 KiB). High-detail images shrink further to fit. |
| `limits.thumbnail_poster_quality` | `82` | WebP encoding quality on a scale of 1–100. Hosts without a WebP encoder produce a size-bounded PNG. **Publisher image** always opens the original. |
| `limits.source_page_size` | `32` | Number of matching package names returned per search page. |
| `limits.max_source_packages` | `20000` | Limit on indexing the source repository. Search covers all 2,919 names in the pinned NVIDIA release. |
| `limits.download_workers` | `4` | Concurrent file transfers per selected package. |
| `limits.network_timeout_s` | `40` | Timeout in seconds for an upstream connection/read. A complete package can take longer. |
| `limits.inspection_timeout_s` | `120` | Maximum wall time in seconds for the separate OpenUSD inspector after download. |
| `limits.request_bytes` | `131072` | Largest JSON body accepted for scene changes, in bytes. |
| `uninstalled_bounds_m` | `[0.1,0.1,0.1]` | Provisional X/Y/Z box in meters for discovered assets until native geometry is inspected. |
| `inspector_python` | `tools/scene-usd/bin/python` | Interpreter path relative to the research deployment root. |

Each `assets[]` entry has a stable `id`, displayed `label`, `kind` (robot, box, table or usd), native `size_m`, preview `color`, compatible `engines` and optional placement `default_scale`. For example, the carton uses `[0.15,0.15,0.15]`. An external asset adds `source.id`, `label`, HF `repository`, full Git `revision`, folder `package`, USD `entrypoint` relative to that folder, optional relative `thumbnail` and publisher `license`. The box entry is a complete source-registration example. Registered assets live in the data store. The robot home pose comes from the five `scene.home_arm_rad` angles and `motion.open_jaw_rad` in the shared grasp profile. [Robot pose configuration](../configs/simulation/grasp.json)

### Simulation and recording

[simulation/scene-runtime.json](../configs/simulation/scene-runtime.json)

| Field | Default / example | Meaning |
| --- | --- | --- |
| `image_size_px` | `[512,384]` | Native RGB width and height, in that order. A recorded episode stores height before width in its array. |
| `fps` | `12` | Video frames and recorded action intervals per simulated second. |
| `physics_hz` | `120` | Native physics frequency. At 120 Hz with 12 fps there are 10 physics steps per action interval. |
| `preview_frames` | `24` | Frame count of a physics preview. At 12 fps, 24 frames represent two simulated seconds. |
| `demo_frames` | `16` | Frames and action labels in each demonstration episode. |
| `episodes` | `episode_000/train/31, episode_001/train/52, episode_002/validation/77` | Each entry sets a unique id, train/validation split and random seed. The seed controls base start angle and excursion. |
| `settle_steps` | `90` | Physics steps to stabilize the workcell after each reset. |
| `warmup_renders` | `8` | Isaac render warmup count before recording. |
| `task_id` | `roarm.sweep-left-return.v1` | The supported versioned sweep task selects the scripted motion, canonical model prompt, world-frame action schema and left/return evaluator. Unsupported IDs and conflicting instruction overrides reject the recording. |
| `base_sweep_rad` | `[0.4,0.65]` | Range of the seeded outward base-joint angular excursion in radians. |
| `base_start_offset_rad` | `[-0.16,0.16]` | Random additive base-joint offset from home at reset, in radians. |
| `min_observed_travel_m` | `0.015` | Required total measured TCP path length for a recorded episode. |
| `camera_direction` | `[0.44,1.12,1.14]` | World-space direction from the scene center toward the camera. It is normalized before use. |
| `camera_fovy_deg` | `43` | Vertical field of view in degrees. Increasing it widens the view. |
| `min_view_radius_m` | `0.38` | Minimum radius used when framing small or empty scenes. |
| `preview_safety_timeout_s` | `420` | Maximum wall-clock runtime for either native run mode. |
| `dynamic_box_density_kg_m3` | `600` | Density for a built-in dynamic cube. Mass scales with its volume. |
| `jpeg_quality` | `84` | Quality of the current JPEG shown in the live view. |
| `dome_intensity` | `440` | Isaac environment dome-light intensity. |
| `distant_intensity` | `900` | Isaac distant-light intensity. |
| `ground_span_m` | `24` | Ground-plane size parameter in meters for Isaac. |
| `ground_color_linear` | `[0.06,0.073,0.081]` | Ground RGB values in linear color space. |

### OpenVLA scene fine-tuning

[scene-finetune.json](../configs/robot_learning/policies/vla/openvla/scene-finetune.json)

| Field | Default / example | Meaning |
| --- | --- | --- |
| `input` | `scene_demonstrations` | Select the scene-run demonstration loader. The run ID supplies the actual input bytes. |
| `tasks` | `["scene_motion"]` | Task IDs covered by this recipe. The present recorder emits scene_motion. |
| `train_frames_per_episode` | `6` | Maximum equally spaced RGB/action pairs per training episode. Two episodes contribute 12 eligible frames to the sampling pool. |
| `validation_frames_per_episode` | `3` | Maximum equally spaced pairs per held-out episode. |
| `steps` | `4` | Number of optimizer updates in the smoke fit. |
| `accumulation_steps` | `1` | Microbatches contributing gradients before an optimizer step. |

### Held-out benchmark

[evaluation/scene-heldout-actions.json](../configs/evaluation/scene-heldout-actions.json)

| Field | Default / example | Meaning |
| --- | --- | --- |
| `suite` | `scene-heldout-actions` | Stable suite identifier saved with each evaluation. |
| `label` | `Scene editor · held-out motion` | User-facing suite name in the training workspace. |
| `kind` | `offline` | Offline predictions on archived camera observations and instructions. |
| `input` | `scene_demonstrations` | Selects the scene-capture data contract used by the training run. |
| `description` | `Compare the original and adapted OpenVLA…` | Explanation displayed to the operator. |
| `split` | `validation` | The episode partition to score. |
| `tasks` | `[{"id":"scene_motion","label":"Recorded arm motion"}]` | Each entry has id for evaluation and label for display. |


## Diagnose a failed step

| Symptom | Check and recovery |
| --- | --- |
| Search finds several root stages | Inspect the publisher's metadata, then use **Package details** to select an explicit USD path relative to its package. For this carton the root is `simready_usd/sm_box_corrugated_white_a10_01.usd`. |
| Import stops | Read the error for the package size or file-count limit, missing interpreter, checksum mismatch, unavailable layer or unsupported mesh. Verify the commit, license, complete folder and inspector versions. A failed staging directory is removed. Retry downloads after connectivity returns. |
| Scene changes are rejected | Reload the current catalog revision. Sign in as a platform administrator or select a workspace where your account has the Editor role. Check that a prop is installed, IDs are unique, Z is nonnegative and the robot has unit scale. |
| Run button is unavailable | Save the current scene, select an engine supported by every object and allow the GPU reservation to finish. Without a usable CUDA GPU on the Simulation Computer, the note above **Run simulation** says why it is held. Choose a robot instance for demonstration mode. A preview can run on an empty floor. |
| Native scene or training fails | Open the run log, trace and pinned plan. Check native frame dimensions, asset digests, motion distance and episode splits. Preserve the failed record. Reuse the completed capture for a second training run or make a new scene recording if a capture must change. |

From the source checkout, activate a Python environment with NumPy installed, then run `python3 -m unittest discover -s tests -p 'test_scene*.py'` to check scene-level storage, runner and training contracts. `python3 -m unittest discover -s web/tests -p test_scene_api.py` exercises operator and stale-revision handling. After building the frontend, `npm --prefix workbench run test:simulation` runs browser workflows against a disposable fixture. The live links above are the checks with actual GPU, renderer and model artifacts.

## Train and test a checkpoint in the editor

1. Open a saved layout or place a RoArm and props in an empty scene, then **Save scene**. Choose an engine supported by every placed asset. The NVIDIA USD carton used here runs in Isaac.
2. Under **Scene simulation**, choose **Run → Demonstrations**, the robot and **Run simulation**. When the recording finishes, select it under scene training. Check the training and validation episode/frame counts, click **Fine-tune OpenVLA**, and follow the optimizer step and **Open training run** link. A new revision needs its own demonstration to train from that layout.
3. Click **Test this checkpoint**, or choose **Run → Policy test**, then choose a **Policy robot** and **Policy checkpoint**. The card shows adapter size, validation errors, data source and checkpoint hash. **Unavailable checkpoints** explains compatibility. A policy trained on another scene can be tested when its action schema is supported.
4. Click **Run policy test**. The native simulated camera publishes an image before each inference. The browser displays the latest frame and decision number. Model startup can take longer than later decisions. The simulation can advance between browser updates. Open the same link later for the H.264 replay, decision trace, arrays and task score.
5. For a separate offline comparison select **Training → Run benchmark → Scene editor · held-out motion**. It evaluates the base and adapted models on identical frames. For a closed-loop trial review actual tool motion and the task verdict in the scene.

For T decisions, the policy archive stores `rgb[T,H,W,3]` as uint8 RGB, `final_rgb[H,W,3]`, predicted and measured actions with shape `[T,7]` and six joint targets per step. Seven action elements mean world-frame translations in meters, rotation-vector increments in radians, and a binary gripper command. Five arm joints approximate the requested pose through damped inverse kinematics. The sixth actuates the jaw. The stable data contract allows compatible scenes to be compared across engines.

The demonstrated task moves the tool left, then returns it to its starting position. This task scores both minimum leftward excursion and final position error. Other instructions require an appropriate task-specific evaluator. A box or cube placed in the scene does not turn this recording into a grasp demonstration.[Release procedures](#chapter-project-operations)

### Verify or resume a run download

The completed run detail includes `artifact_sha256` for the closed files from preview, demonstration and policy runs. It covers the native scene, replay, trace, plan, final camera frame, report and any published inspection images or policy arrays. The demonstration manifest separately pins every episode NPZ. Older runs keep the hashes recorded when they ran. The plan in an older run can still be checked against its canonical JSON digest. Process logs can accumulate shutdown messages.

The Simulation Computer supports HEAD and byte ranges on episode downloads. For example, copy an episode URL from **Recorded episodes**, inspect its size with `curl -I "$URL"`, resume a partial local file with `curl -f -C - -o episode.npz "$URL"`, and compare `shasum -a 256 episode.npz` with the demonstration manifest. A changed or missing pinned file returns HTTP 409. The file served is the same snapshot the server hashed.

For the sweep task the worker measures each episode from native TCP poses and jaw feedback. A sweep episode must meet the leftward excursion and return thresholds before a training manifest is published. The new manifest records the task ID and both distances. Historical version-1 manifests with the canonical sweep instruction map to this task. Other historical labels remain available for inspection and are ineligible for new training or policy tests. To independently score a recording, run `python -m dozo.scenes.demo_artifacts /path/to/scene-run` from the checkout.

### Yellow cube grasp task

Place a unit-scale RoArm and a yellow cube in reach on a table or the ground. Select **Grasp and hold the yellow cube** in the execution controls. Choose the cube instance explicitly if the scene contains several. The native expert approaches the settled cube, descends, closes, lifts and holds. The expert can use simulator state. A learned policy receives the pre-action RGB image and instruction. Its action consists of a world-frame TCP increment in meters and radians plus a binary jaw.

The final one second of simulation is sampled at every physics step. A passing grasp requires minimum lift of 50 mm above the settled cube center, bilateral contact on at least 95% of those steps, and zero contacts with the ground or table. An incomplete window has no verdict. The open-jaw control follows the expert trajectory with open fingers and publishes its score and replay without generating training data. Simulator contact measurements belong to this simulated target instance.

Choose **Run → Open-jaw**, then **Run open-jaw control**, to launch the control. Select a grasp policy test or control in **Recorded runs** to see its **Grasp score**: the verdict and the lowest held lift, two-finger contact fraction and table contact steps beside the thresholds pinned in that run's plan. For a completed run, a strip draws the lift and two-finger contact at every physics step of the final hold, rebuilt from the run trace. The strip appears only when it reproduces the recorded minimum lift. The **Open-jaw control** card compares the newest control with the newest grasp demonstration in the scene. **Recorded runs** lists each run with its type, world, verdict, lowest lift and contact fraction.

The `grasp_policy_timeout_s` setting in `configs/simulation/scene-runtime.json` is a positive wall-clock limit in seconds for a closed-loop grasp policy, at least the per-response timeout. The default is 3600. For example, 1800 permits a 30-minute trial and leaves the simulation hold duration unchanged. Physics and render rates, phase lengths in seconds, gripper limits in radians, and success thresholds come from the existing `configs/simulation/grasp.json`. The run plan pins their values.

For a frozen OpenVLA checkpoint and a materialized transfer world, select **Reserve one sealed trial for this checkpoint and world** before launching the native policy run. DOZO compares the layout against the checkpoint's training and validation sources. The reservation pins the run ID, plan, checkpoint and layout before execution. A failure or interruption keeps its slot. Other frozen checkpoints can each run once on that same world for a paired comparison. Ordinary runs are labeled as development evidence. Workspace editors can inspect the scene, so the reservation records a prospective trial and does not establish researcher blinding.

To import an observation, compare multiple worlds and prepare a frozen checkpoint for a commissioned station, follow the [world transfer guide](#chapter-world-transfer).


---

<a id="chapter-world-transfer"></a>

# Transfer a policy from a recorded workcell to simulation and back

## Run your first simulation experiment

Open **Loops → World transfer** in the sidebar, or click **World transfer** in **Scene editor**. Use a workspace editor account to record demonstrations, train OpenVLA and test whether it can grasp and hold a yellow cube in a new layout. Both physical arms can remain disconnected.

1. In an empty **Scene editor**, open **World transfer → Load example layout**. You will see a RoArm-M3 and a yellow cube on the ground. Give the scene a name and click **Save scene**. To keep an existing scene, start from **New scene**.
2. Reopen **World transfer**. Under **New experiment**, select **Use simulated capture** and **Create transfer experiment**. Keep the default variants for the first run. This loads an archived MuJoCo RGB image and aligned depth from this exact layout. Its camera pose and target pixel are known in simulation. [Capture provenance](/docs/examples/world-transfer/provenance.txt) · [Original RGB](/docs/examples/world-transfer/rgb.png) · [Capture JSON](/docs/examples/world-transfer/capture.json)
3. In **Worlds**, select the **reference** card and click **Open scene**. Under **Scene simulation**, choose the physics engine and **Run → Demonstrations**, then **Run simulation**. Watch the live frame while it runs. When the run completes, check the replay and hold measurements. Return to **World transfer → Worlds**, select an accepted variant card, click **Save as scene revision**, then record its demonstrations in the same way.
4. Open **World transfer → Training**. Add the reference recording to **Training** and the variant recording to **Validation**. Pick a recipe, GPU and wall time. Click **Train OpenVLA on selected worlds**. Reopen this tab to find the training run, curves and checkpoint through **Training runs for this experiment**.
5. Choose a third, unused accepted layout card in **Worlds**. Save its scene revision if needed and click **Test a checkpoint**. Choose the checkpoint from step 4, check **Reserve one sealed trial for this checkpoint and world**, then click **Run policy test**. In **Evaluation & handover**, select the finished run, click **Record simulation evaluation**, then **View run and replay**. A completed run may report **Failed**. That result stays in the record and explains why handover is unavailable.

World transfer is its own page over the current scene draft, with four steps: **Capture**, **Worlds**, **Training** and **Evaluation & handover**. Each step in the bar shows whether it is done and a one-line status, for example the accepted world count or the split of the newest training run. In **Worlds**, every card draws a schematic top view of the reference scene: the support, other fixtures, the arm base, the camera when the capture includes `base_from_color`, and the cube at its offset. Footprints use each object's yaw only. A rejected card is dimmed and names its failed checks. The chip shows how the world is used. **Train** and **Validation** come from the newest training run that names this experiment. **Held out · sealed** means a sealed trial is reserved on the world. **Unassigned** means no training run or reservation uses it yet. Select a card to see its seed, XY offset, physics and each check in the side panel, with **Test a checkpoint** and **Open scene**. **Evaluation & handover** places the simulation evaluation beside the physical handover. Its **Evidence chain** marks which links of capture, world, checkpoint, trial, evaluation, handover and physical assessment are recorded.

The example uses a robot at the origin and a cube at XYZ [0.255, 0, 0.0001] m, with ground support, zero rotation and unit scale for both. Select **Use my own capture** to work with another layout. A complete simulated run gives you one observation, separate training and validation inputs, a frozen checkpoint, and a held-out native replay. Training curves measure prediction on demonstrations. The held-out run measures grasp performance.

## Start from an observation

1. Save a scene containing the RoArm-M3, the yellow cube, and its support. Use real dimensions in meters. Select the actual robot and target instances, even when the scene contains two identical arms. Register their geometry in the scene yourself.
2. In **World transfer → New experiment**, choose the saved robot, cube and support, then select the capture metadata JSON and the matching rectified RGB PNG. The example below describes a simulated 640 × 480 image. Substitute the original timestamp, camera instance, intrinsics and observation origin for your recording. After creation, the **Capture** step displays the archived observation and its facts.
3. To check a measured surface, also provide the aligned 16-bit depth PNG, its meters per count, an annotated pixel on the target, the robot instance ID, a calibration ID and the rigid color-optical-to-base transform. The selected pixel measures a point on the visible surface. Save the experiment to see its distance to the authored box surface. An RGB-only observation remains available as an image reference.
4. In **Worlds**, inspect the reference and the seeded XY variants. A rejected layout retains its reasons. Select an accepted variant and save it as a scene before recording. Both engines use the capture projection when they can resolve the camera pose in the scene. Measured captures require camera extrinsics and the base registration described below. Otherwise the native scene camera supplies simulated images.

```json
{
  "device_id": "camera-example",
  "captured_at": "2026-11-26T10:00:00Z",
  "origin": "simulated",
  "intrinsics": [[600, 0, 319.5], [0, 600, 239.5], [0, 0, 1]]
}
```

RGB has shape `[H,W,3]` and dtype uint8. Depth has shape `[H,W]` and dtype uint16. Pixel indices are zero-based `[column,row]`. Translation in the 4 × 4 `base_from_color` matrix is in meters. Optical coordinates point right, down and forward. DOZO keeps the original PNGs with their SHA-256 hashes. Origin is recorded as declared by the importer. A simulated match and a measured match have distinct statuses.

For a measured D455 capture with an accepted calibration and a matching `camera_serial`, you can also place a known cube from the image. Open **Capture**, check the marked pixel and confirm that it is the center of the top face. Click **Create reference from measured position**. DOZO recovers XY from the depth sample, checks the top height against the registered support and cube dimensions, and saves a new scene and child family. The parent retains its original placement. A side-face pixel cannot determine this center.

## Register the physical base frame

The camera calibration maps optical coordinates into the RoArm firmware base. The simulation model has its own asset root. For a measured reference or physical execution, supply an independent `base_registration` object in the capture metadata. Bind the actual `camera_serial` and `robot_device_id`. A previously imported observation without this evidence can still be inspected.

| Field | Meaning |
|---|---|
| `schema`, `asset_id`, `robot_device_id` | Use `dozo.roarm.base_registration.v1`, `roarm-m3` and the registered hardware instance. |
| `from_frame`, `to_frame`, `root_from_firmware` | The frames are `firmware_base` and `urdf_world`. Provide a right-handed rigid 4 × 4 matrix. Applied to a homogeneous point in meters, it produces the point in the asset root. |
| `fit`, `holdout` | Each list contains measured pairs with `firmware_m` and `root_m`, each XYZ in meters. Fit the transform using at least six spatially distributed point pairs and reserve at least two different pairs for the independent check. |

Collect corresponding points in both frames with a surveyed fixture. Do not generate reference coordinates by applying the matrix being checked. In the world profile, `min_fit_points` and `min_holdout_points` default to 6 and 2. Each group accepts up to 64 points (`max_points_per_group`). Defaults require 10 mm between distinct landmarks (`min_separation_m`), an 80 mm fit span (`min_span_m`) and 15 mm of off-axis and out-of-plane spread (`min_depth_m`). The maximum fit and held-out point errors are 5 mm and 8 mm (`max_fit_error_m`, `max_holdout_error_m`). Identity also requires evidence. A single observed height difference is insufficient to establish the transform.

## Record, train and evaluate

1. Open a world from the experiment and choose **Run → Demonstrations**. Run Isaac Sim or MuJoCo and inspect the contact measurements and replay. Choose **Run → Open-jaw** and **Run open-jaw control** on the same layout to check that a missed grasp is scored as a failure. The **Open-jaw control** card compares it with the newest expert demonstration.
2. In **World transfer → Training**, add recordings from different worlds. Select an entire world for training and another for validation. Equivalent layouts and duplicate episodes cannot cross splits. The manifest identifies the original scene, run, episode, digest and sampling partition. `within_capture` means the two partitions share at least one original image. `disjoint_capture_images` establishes separation by image digest only.
3. Select **OpenVLA 7B · World transfer LoRA**, the GPU and the training budget. Follow the training run to its checkpoint. The default research profile samples up to 24 frames per training episode and 12 per validation episode, with 100 optimizer steps and one gradient accumulation step. The four-step Scene editor profile is also available for wiring tests. See the [world training profile](../configs/robot_learning/policies/vla/openvla/world-finetune.json).
4. Open a third world and select **Run → Policy test**. Choose the checkpoint and reserve its sealed trial before launch. The run pins the source geometry, trial plan, checkpoint and world. A failed or interrupted launch consumes the reservation. Editors can inspect the scene, so this is a prospective evaluation with an inspectable layout.
5. In **Evaluation & handover**, record the native result and reopen its replay, measurements and checkpoint reference. The last second must contain at least 50 mm of lift at every physics step, bilateral finger contact for at least 95% of the steps and zero support contacts. An incomplete window cannot establish a pass. Retain the runs that failed when computing success rates.

The simulator expert uses object state. OpenVLA receives the pre-action RGB image and the instruction. An episode pairs RGB `[T,H,W,3]` with TCP actions `[T,7]`. The first three values specify world-frame translation in meters, the next three rotation increments in radians and the last value the binary jaw command. Physical feedback contains six measured joints. [Scene editor manual](#chapter-scene-studio)

For a simulation-only visual target trial, workspace editors can POST to `/api/scenes/runs` with `mode` set to `method`, `method` set to `visual-target`, and the engine, scene ID, family ID and world ID. The yellow cube task requires a calibrated capture camera. The configured vision provider receives a rendered RGB observation and selects a pixel. The simulator projects it onto the cube's top face. Set `sealed_evaluation` to `true` before the first attempt to reserve this world and method digest. A development run precludes later sealing of the same pair. Record completed trials through `/api/scenes/worlds/{family_id}/evaluation` with the family revision, world ID and run ID. These trials are ineligible for physical handover.

## Prepare the physical trial

A workcell editor or platform administrator can prepare a handover for a registered arm. Choose the exact instance, evaluation and accepted calibration. The package records the capture, camera, checkpoint, world transform, limits and evidence digests. Read its execution blockers. Actual execution requires a passing simulation, measured depth-supported surface agreement, an accepted matching calibration, admitted devices and a commissioned station. The present calibration integration supports the Arm A and D455 pairing. A shifted simulated variant is useful for robustness testing. Before physical handover, evaluate the same frozen checkpoint on the measured reference that matches the actual workcell.

The browser prepares the package. The station owns the action controllers and the local hold-to-run switch. Consult the [commissioning guide](#chapter-physical-station) before enabling this stage.

In **Evaluation & handover → Physical trial register**, register each intended trial with a batch, purpose, criterion, handover and step horizon. Download its plan and supply `--plan plan.json --output /path/to/station-outbox` to the supervised station command. Each plan uses its own directory in that outbox. Keep the directory after an interruption. A locally assigned trial without a plan appears separately from planned trials and is ineligible for development release.

Import the finished `trial.json`, then choose the station's `rgb-*.png` and `terminal.png` files in **Station frames → Resume and confirm delivery**. Reopening the browser or repeating this upload only transfers missing frames. The register counts plans awaiting return, reported and interrupted executions, outstanding frame confirmations and assessments. A lost acknowledgement stays unknown. A missing terminal exposure retains its reason. Downloaded v1 trial records retain their original trace-only status.

Record the task verdict separately with an independent PNG and review note. An editor can choose **Station frames → Release for development** once all expected frames have arrived. **Datasets → Reviewed physical development episodes** provides the immutable plan, trace, assessment, frame digests and measured learning views. Independent evaluation remains in the trial register. On a reviewed development failure, record a new measured placement for the same target and device and use **Link target remeasurement** to preserve the operator’s hypothesis and the new scene revision.

Select **Recording source** during preregistration. For a human demonstration, let the on-site operator perform the motion through the commissioned interface. Invoke the normal trial command with the downloaded plan, the matching step count and `--observe-only human_demonstration`. For an externally performed takeover use `--observe-only operator_takeover`. Both modes record time-stamped RGB, joints and measured TCP at the handover’s minimum motion interval without dispatching a command or opening an inference connection. The training manifest retains the actual exposure intervals. The final observation supplies the endpoint for the last motion label.

Under **Datasets → Reviewed physical development episodes → Fine-tune on human demonstrations**, select two successful, reviewed human demonstration episodes for the same task. Place a given workcell batch and a given device’s UTC capture day entirely in one split. Select the GPU and start fine-tuning. The Simulation Computer pins RGB with measured world-frame TCP motion and measured jaw state into the existing OpenVLA recipe. The launch checks every transition for synchronized TCP observations and the terminal exposure. Autonomous outcomes and operator takeovers support analysis. Joint-target and state-transition views require the acknowledged joint targets and measured feedback of an executed step.

## Configuration and reproducibility

| Setting | Default | Effect |
|---|---|---|
| `count`, `seed`, `offset_xy_m` | 6, 17, 0.025 m | Create six candidates plus the reference. Each XY component is sampled within ±25 mm. The same inputs reproduce the same layouts. |
| `max_worlds`, `max_offset_m` | 32, 0.15 m | Maximum requested variant count and per-axis sampling bound. |
| `max_capture_bytes`, `max_image_pixels` | 4 MiB, 4,194,304 | Limit combined original RGB and depth file bytes, and pixels per image. |
| `support_tolerance_m`, `clearance_m` | 0.001 m each | Support-height tolerance and margin at support edges and obstacles. |
| `surface_match_tolerance_m` | 0.008 m | Maximum distance from the annotated depth point to the box faces turned to the camera. A point inside or behind the box is measured from those faces. |
| `reach_min_m`, `reach_max_m` | 0.075–0.45 m | Coarse base-to-target reach bounds. Native simulation checks the motion and contact. |
| `max_steps`, `max_frame_bytes`, `max_observation_age_s` | 32, 4 MiB, 3 s | Physical steps per trial, largest exposure, and maximum age at dispatch. A one-step trial uses a horizon of one. |
| `max_translation_m`, `max_rotation_rad`, `max_joint_step_rad` | 0.005 m, 0.04 rad, 0.08 rad | Per-action translation and rotation norm limits, plus the independent physical joint limit. |
| `min_motion_time_s`, `control_timeout_s`, `model_timeout_s` | 0.5 s, 6 s, 120 s | Minimum motion time, controller deadline and model communication deadline. The observation freshness limit still applies. |

The [world profile](../configs/simulation/worlds.json), [grasp protocol](../configs/simulation/grasp.json) and [physical transfer limits](../configs/project/physical-transfer.json) have distinct scopes. The workspace database at `var/dozo/scenes/worlds/families.sqlite3` persists the capture and append-only evidence. Scene recordings, videos, datasets and model weights remain in their existing registries. Reopen the experiment to follow those references. The assistant can propose a new candidate family from a recorded development failure and preserve its parent and hypothesis. [Research assistant guide](#chapter-research-assistant)

World transfer adapts the separation of observation, world variants, frozen policy evaluation and physical handover from Real2Worlds2Real. In this version operators author geometry and annotate a target surface. Image-based reconstruction of arbitrary assets, fitted contact materials and physical robot performance require separate evidence. [Borrowed source](https://github.com/real2worlds2real/real2worlds2real/tree/6c5ef5fc461a3a8830dff810231e2af0f89f1e6f)

## Calibrate and inspect a generated world

Under **World transfer → New experiment**, set **Variation profile** to **Tabletop cousins**. A fixed family seed produces repeatable placement, yaw, three cuboid dimensions, yellow finish, support appearance and lighting. Reach, clearance, support and jaw-width checks run before materialization. The immutable reference keeps its captured appearance. Each accepted variant becomes an editable scene revision after materialization.

| Measurement | What to provide | What the result means |
| --- | --- | --- |
| Level slide | Separate straight, unforced releases on the same level surface. Each sample has time in seconds and signed position in meters. Put entire releases in either `fit` or `holdout`. | Full fit tracks determine the kinetic friction coefficient. Both fit and holdout tracks need a sample in motion after release. If the object has already stopped at the first sample, record more frequently. Stopping distance alone cannot establish or validate deceleration. With this coefficient fixed, only the first `initialization_samples` positions of each holdout track (default 3) determine its start position and speed. The remaining positions determine its prediction error in meters. |
| Passive bounce | Add a `bounce` dataset with independently filmed or simulated drops. Track bottom-to-surface clearance in meters from rest through the first rebound apex. | The fit estimates effective normal restitution. A separate CPU MuJoCo solver searches contact damping using only fitting drops and reports held-out rebound error in meters against the default contact. |
| Pendulum | An independent passive rig measured in seconds and angle in radians. Supply at least four complete cycles per release and reserve an entire release for validation. | The fit estimates effective dynamic length from oscillation periods, with amplitude correction. Compare with an independently measured geometric length using optional `reference_length_m`. This result describes the pendulum fixture. |

Download the [simulated contact tracks](/docs/examples/world-transfer/contact-tracks.json) and the [actual rotary sensor measurements](/docs/examples/world-transfer/pendulum-tracks.json) to see complete input examples. Each upload identifies its source and declares whether observations were measured or simulated. The [example provenance](/docs/examples/world-transfer/provenance.txt) records attribution and changes to the public data. New fit results and raw observations persist in the selected workspace. The contact and pendulum endpoints are `POST /api/scenes/worlds/physics-fit` and `POST /api/scenes/worlds/pendulum-fit`. List saved checks with `GET /api/scenes/worlds/physics-fits` and open an individual record by appending its calibration ID.

Only accepted contact fits can define a cousin family's material. The target and named support receive the registered friction. MuJoCo uses its pair-specific damping for rebound. Isaac authors the normal restitution on the target and support colliders. Compare each engine against the same physical observation when calibrating for transfer. Camera images alone establish appearance and geometry. Actual movement measurements establish contact parameters. [Public measured pendulum experiment](https://github.com/EnzeXu/Damped_Pendulum_Dataset/tree/cbf82673641ecd65e902ad5c38a048387649a2a0)

## Run the reconstruction and policy experiment in the browser

1. Open **World transfer → Reconstruct from camera observations**. **Reconstruct simulator example** uses six native camera views of a grasp scene and preserves its registered robot pose. For your own photographs or clip, download the board and capture settings, measure the square pitch after printing, fix the board relative to the object, and film from several positions. Upload the settings and media together, or import an observation bundle with known calibrated poses. The receipt reports which views fitted the shape, the withheld-view overlap and, for RGB-D, the depth error. Save the OBJ or USD surface and inspect the scene in the editor.
2. To create related layouts, save the reference, start a world family and choose **Tabletop cousins**. Fit surface contact using separate sliding and drop tracks. The source label distinguishes measured and simulated observations. In **Physics measurements** you can reopen each fit and its raw input. Rejected or unrelated fits cannot enter a grasp study.
3. In **Policy improvement studies → Run a new policy study**, select a completed MuJoCo yellow-cube demonstration. Select a reconstructed scene containing one registered RoArm and its target, then an accepted contact fit to include the separate reconstructed-layout test. Optionally choose an existing study with a validated procedure and enable its reuse. Click **Start policy study**. The server reserves GPU 0, runs the agent and learner, freezes all three checkpoints and evaluates them on matched unseen layouts. The simulation-only job continues after the browser is closed.
4. Reopen the study to compare passes for each layout partition and policy. Select a failed baseline trial and a corrected trial for the same layout/reset. Check minimum held height, simultaneous finger contact and whether the object touched the support. Each replay, numeric joint/contact trace, native scene and model can be downloaded. The agent’s decision and review images explain which failures it chose. [Learning procedure, training parameters and reuse](#chapter-world-learning)

Workspace skill recall calls the station library adapted from Real2Worlds2Real. The browser study uses DOZO’s RoArm backend and its fitted RGB policy. The borrowed release describes which original task environments are provided. [Borrowed release scope](https://github.com/real2worlds2real/real2worlds2real/blob/b329d852320776aadfd41ad806c0f7075c2d2f7f/README.md#scope-and-limits)

[Photograph and video capture instructions](#chapter-photo-reconstruction)

## Commands on the commissioned station

At the station, after commissioning and sourcing its ROS 2 environment, the operator can use the following example with site-specific files, SSH host alias and interpreter paths. Use a new directory for each trial.

```sh
cd /opt/dozo/current/workcell-policy
python3 -m dozo.hardware.deployment.physical_trial \
  --package /path/to/handover.json --commissioning /path/to/site.json \
  --output /path/to/new-trial-directory --steps 1 \
  --research-host research-host --research-root /opt/dozo/current \
  --research-python /opt/dozo/.openvla-venv/bin/python
```

## Check the installed research tools

The World transfer tools are pinned to the revision in `configs/simulation/world_transfer.json`. On the research host, open `/opt/dozo/current/runtime` and use its research Python:

```bash
cd /opt/dozo/current/runtime
.venv/bin/python -m dozo.scenes.astra install
.venv/bin/python -m dozo.scenes.astra astra-e2e schemas
.venv/bin/python -m dozo.scenes.astra real2sim-harness --help
.venv/bin/python -m dozo.scenes.astra calibrated-scene-reconstruction --help
.venv/bin/python -m dozo.scenes.astra astra-station --help
```

The checkout is pinned to `b329d852320776aadfd41ad806c0f7075c2d2f7f` in `tools/world_transfer/` beside the active release. For `/srv/research/current` the tool store is `/srv/research/tools/world_transfer/`. A directory left at `tools/real2worlds2real/` from an earlier install is used until `tools/world_transfer/` exists. A source checkout uses the DOZO directory under `XDG_DATA_HOME` (default `~/.local/share`).

## Qualify a checkpoint for the station

On the fixed reference family, select a second measured capture of the same stationary cube, target instance and calibrated device. Confirm the center of its top face. The checker evaluates planar and vertical error against the archived scene tolerance; it does not refit the position. Both the calibration and fresh image provenance are checked. A failed later check supersedes a previous pass for new packages.

Evaluate the same frozen weights on the measured reference with **Apply station action, timing and step limits**, record the result, and record a passing prospective evaluation on a different layout. A v2 package pins the independent observation, checkpoint, simulation receipts and current station profile. Draft packages show their outstanding conditions. Historical v1 packages remain downloadable and their existing trials can be imported; a new physical trial needs v2. The simulation checks the action envelope, control interval, observation age and horizon. ROS/MoveIt planning performance, actual frame timing and measured hardware tracking still need a commissioned station.

At the commissioned station, use the normal inference connection and add `--latency-only` with a fresh output directory and a sample count. Omit the trial plan. This command reads the real camera and model and checks the returned candidate without sending a motion command. Open `inference-timing.json` to inspect each original exposure, model return time, candidate age, interruptions and the expired fraction among returned candidates.

## Compare native evaluations and skill reuse

In the transfer panel, **Paired native evaluations** freezes a matrix of materialized worlds, checkpoint digests, native engines and reset seeds before results arrive. Select an unused world and checkpoint combination. Rows share a deterministic initial joint offset for each seed. Run each cell and record its native verdict; a failed start consumes its cell. The JSON report includes all planned rows, attempts, interrupted runs, scored verdicts and successes. Unscored rows stay in the report. The historical single-reservation protocol keeps its original semantics.

In **Policy improvement studies**, open the study that used a prior card and select a matched no-card control. The comparison checks the committed protocol, base demonstrations and actual demonstration counts. It reports each held-out layout's success rates with the card, without it and under random corrective selection, then the average paired difference across layouts. A qualified development card alone has no independent effect measurement. The Scene editor lists each checkpoint's verified task, observation, action convention and control clock. Trajectory policies use their dedicated MuJoCo study executor; state-dynamics predictors require a controller for closed-loop decisions.

Handover uses the earliest independent reservation or matrix for these weights in the family. For a matrix, set the required success fraction before running. Every non-reference cell for the checkpoint must be scored. The package pins the plan ID, denominator, success count and all contributing report digests. An interrupted or incomplete matrix cannot qualify a checkpoint through a different successful cell.

### Reporting the station receiver version

From the installed station directory (`/opt/dozo/current/workcell-policy` by default), run `python -m dozo.hardware.deployment.station_protocol --commissioning /path/to/station.local.json > station-capability.json` with the installed receiver and commissioned profile. This command works offline. Import the JSON under **Evaluation & handover → Physical handover → Commissioning capability report** for the measured family. The report includes the maximum and supported executable versions, device and calibration identifiers, and a digest of the local configuration. The operator who imported it is recorded.

An unreported station displays **Unknown**. A v1-only report identifies the receiver upgrade needed for v2. Research-side simulation and export of pending handovers remain available in both cases. A v2 report covers protocol compatibility. On execution, the station checks its installed receiver and exact local profile against the pinned report. Reissue the package after receiver or commissioning changes. Previously issued v1 packages remain available for historical review.


---

<a id="chapter-photo-reconstruction"></a>

# Reconstruct a scene from photographs or video

In Scene editor, open World transfer and choose the observation reconstruction tool. The shipped example uses six separate native MuJoCo RGB-D camera positions, five for fitting and one for validation. Reconstructing creates an editable scene revision. Select the registered RoArm-M3 and the reconstructed yellow target when creating its world family. The arm is a known mounted asset. The target shape and placement come from the photographs.

For CLI experiments, the same six-view bundle lives at `examples/reconstruction/tabletop-capture.json` in the project and the research installation.

## Capture a new scene

1. Download the [board image](/docs/examples/world-transfer/charuco-board.png) and [capture settings](/docs/examples/world-transfer/charuco-settings.json). Print the board flat. Measure the **full square pitch** and **black marker side** after printing. Set both in meters. The template uses seven columns by five rows, 30 mm squares and 22 mm markers with OpenCV's 4×4/1000 dictionary. Measure the actual paper.
2. Fix the board beside the stationary object. Default world X runs right across the chart, world Y runs up the chart and world Z points out of the paper. Express target search bounds and any known robot anchors in that frame. A known board-to-lab transform can be set through `world_from_board`. The known support height is optional.
3. Move one fixed-zoom camera around the target. Aim for eight sharp photos or a short video with varied horizontal viewpoints and heights. Keep the object fully visible and at least twelve interior board corners identifiable per frame. Include object colors under the actual lighting or supply separate object masks in a calibrated photo bundle.
4. Upload settings and ordered PNG/JPEG photos or MP4/MOV/AVI/MKV/WebM video. Set a video stride in frames. An interval of four reserves every fourth usable view for geometric validation. The server detects coded corners, estimates camera intrinsics on fitting views, estimates each view's pose, and undistorts its image. Each pose has an independent error from corners excluded from estimation.
5. Inspect the saved images, visual mesh and per-object results. Silhouette IoU compares the optical reconstruction against withheld foreground pixels. Depth MAE measures visible surface error on aligned depth if supplied. The cuboid collision proxy has its own IoU. An optical pass alone does not establish graspability. Download OBJ for a standard viewer or USDA for OpenUSD tools.

Try the [synthetic camera video](/docs/examples/world-transfer/charuco-demo.avi) with its [demo settings](/docs/examples/world-transfer/charuco-demo-settings.json), stride 1 and interval 4. These eight rendered board views test actual corner detection and camera estimation. The demo's declared source distinguishes them from physical camera measurements.

## Files and units

| Field | Meaning and example |
| --- | --- |
| `origin`, `source` | `measured` for a physical capture, `simulated` for a simulator. Fill in the template's empty `source` with your capture date, equipment and provenance or dataset URL. The saved reconstruction receipt uses this description. |
| `objects[].asset_id`, `id` | Submit a registered box or table asset for contacts and a unique instance ID, for example `cube` and `yellow`. The measured surface is rendered separately. |
| `bounds_m`, `voxel_m` | Two XYZ corners of a generous region of interest in meters and cell spacing, for example 0.002 m. Extending beyond this region or using too few distinct views can produce an incomplete shape. |
| `segmentation` | Inclusive 8-bit RGB ranges, for example yellow from `[140,100,0]` to `[255,255,100]`. A calibrated bundle can instead supply grayscale, same-resolution mask PNGs under each view's `masks[object_id]`. |
| `support_z_m`, `anchors` | Optionally record measured support-plane elevation and known placements such as the calibrated robot base. Without a base registration, leave the robot out until its position has been determined. |
| `intrinsics`, `world_from_color` | For already calibrated rectified images, use pixel-space 3×3 K and a rigid 4×4 camera-to-world transform in meters; optical XYZ is right/down/forward. Depth is uint16 optical-axis distance aligned to RGB, with `depth_unit_m`. |
| `video_stride`, `holdout_every` | Sample every Nth video frame; reserve every Nth accepted image. Defaults are 20 and 4. A static video from one optical center has no geometric parallax. |

### Reproduce from public real photos

Download the [Middlebury TempleSparseRing archive](https://vision.middlebury.edu/mview/data/data/templeSparseRing.zip) from the [original multi-view dataset](https://vision.middlebury.edu/mview/data/). From the repository with NumPy, SciPy and Pillow installed, run the following after extracting the ZIP. The adapter uses the published camera poses and photographs. A fixed +0.15 m Z translation places the display model above the editor floor. The adapter leaves the benchmark's laser scan and object bounding box unused.

```sh
python examples/reconstruction/middlebury_temple.py templeSparseRing temple.json
python -m dozo.scenes.reconstruct_cli fit temple.json temple-result
```

To prepare a raw video offline, install the OpenCV camera requirements from `examples/reconstruction/requirements.txt` together with NumPy and Pillow, then run `python -m dozo.scenes.reconstruct_cli prepare settings.json capture.json clip.mp4 --video-stride 20 --holdout-every 4`. Upload the resulting JSON from the reconstruction tool. For physical evidence, retain the original media alongside the generated bundle.

The gateway accepts a maximum of 16 MiB per request. Larger captures can be prepared offline, sampled or downscaled with correspondingly adjusted intrinsics. Each saved reconstruction retains the fitting and holdout images, source digests, evidence manifest and optical mesh. Direct raw-video upload also keeps the original media with a SHA-256 reference. Workspace access applies when files are reopened. The optical surface preserves what calibrated silhouettes and optional visible depth constrain. Hidden concavities, unobserved textures, mass and friction require additional measurements.


---

<a id="chapter-world-learning"></a>

# Learning from failed grasp replays

## From failure to a frozen skill

Use a frozen reference scene with a RoArm-M3, supported yellow cuboid and stationary RGB camera. The reference, end-effector and native score are independent of the learned policy. Each demonstration records the initial RGB feature vector and a sequence of six absolute joint targets. A CUDA-fitted regression predicts the entire trajectory from the initial observed target centroid and base joint. MuJoCo's native joint servos track those targets. The policy is specialized to a stationary yellow target under a similar camera view. A moving target or strongly occluded color cue needs another observation policy.

The default study starts with three demonstrations from the same layout and separate arm resets. The baseline performs eight development rollouts. A vision-language agent sees selected RGB frames from the actual failed replays, plus measured lift and contact. It ranks failed layouts for new expert demonstrations and records a diagnosis and a reusable instruction. The learner adds seven corrective demonstrations around agent-selected failures. An independent control model adds the same number of ordinary seeded demonstrations. If all development rollouts pass, the study records that no corrections were needed. The agent receives no sealed layout image.

The expert reads native object state to produce demonstration labels. The learned policy receives neither native target coordinates nor the inverse kinematics solver at inference. This method collects new expert episodes near failed training-side layouts. Full within-episode DAgger state relabeling and ACT/Diffusion Policy are separate training methods.

## Running a study

Prepare a new private directory with a native MuJoCo Scene editor grasp plan saved as `reference-plan.json`. Copy the shipped `configs/robot_learning/policies/agentic_robotics/world_learning/world-learning.json` to that directory. Use the installed native runtime and the configured, logged-in Codex CLI. Development sends failed simulator frames to the configured model provider. The simulator and fitting process use the research GPU lease. The trained artifacts contain numeric parameters and can be read with NumPy without pickle.

`commitment.json` pins the reference, settings and separate split seeds before training. `freeze.json` pins the models after development. Each held-out partition can be started once; interrupted reservations remain visible. Use a separate study ID for another run. `results.json` lists trial scores, checkpoint identities, engine version and checksums for the native replays and traces. Report distinct layouts, resets per layout, and each control's results separately.

## Apply a saved skill

The `integrated` stage accepts `--external-plans FILE` produced from the committed transfer seeds by `dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_integration.sealed_cousins`. It binds the accepted camera reconstruction, physical fit and actual materialized native cousins. It applies the same checkpoints to the new family and scores the entire extended hold. To reuse a qualified frozen skill on one operator-selected simulated scene, provide a native plan and a new result directory.

## Study settings

| Parameter | Meaning and default example |
|---|---|
| `schema`, `task`, `engine` | Versioned study, yellow-cube grasp and MuJoCo backend. |
| `seed` | Deterministically derives independent layout IDs and reset streams. Change 261132 to start a different study. |
| `base_examples`, `development_layouts`, `corrective_examples` | Number of initial native demonstrations, unsealed diagnostic layouts, and maximum corrective demonstrations. Defaults 3, 8 and 7. |
| `heldout_layouts`, `integrated_layouts`, `repetitions` | Primary and transfer holdouts and paired resets per layout. Defaults 8, 6 and 2. Two resets on one pose remain one distinct layout. |
| `base_radius_m`, `radius_m` | Independent maximal X and Y offsets about the starting cube. The default baseline uses [0,0] m. Development and ordinary evaluation cover ±12 mm on X and ±23 mm on Y. |
| `corrective_jitter_m` | Bounded local displacement (1 mm) for reacquiring expert labels near a selected failure. |
| `image_size_px`, `replay_stride` | Rendered width and height (320×240); every second control frame is written to the video. Physical contacts are recorded at every integration step. |
| `feature_ridge` | Ridge regularization, 0.015, on standardized input coefficients. The intercept is unpenalized. |
| `skill_minimum_dev_success_fraction` | Minimum development success fraction (0.75) for marking the resulting skill eligible for standalone reuse. Sealed test performance is reported separately. |
| `extended_hold_s` | Additional hold duration in reconstructed-family and standalone reuse trials, 0.5 s beyond the nominal one-second hold. |

World transfer adapts the separation of development evidence, reviewed skills, model freezing and sealed evaluation from Real2Worlds2Real. [Borrowed policy station](https://github.com/real2worlds2real/real2worlds2real/tree/b329d852320776aadfd41ad806c0f7075c2d2f7f/policy_development)

## Commands on the research host

```bash
research=/opt/dozo/current
study=/path/to/new/study
export PYTHONPATH="$research/runtime"
native="$research/.mujoco-venv/bin/python"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign commit "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign develop "$study" --root "$research"
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign heldout "$study" --root "$research"
```

```bash
"$native" -m dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_campaign reuse "$study" --root "$research" \
  --reuse-plan /path/to/new-scene-plan.json --reuse-output /path/to/new-reuse-trial --reuse-seed 31
```


---

<a id="chapter-physical-station"></a>

# Commission a supervised RoArm physical station

The workbench exports a pinned handover. The local station consumes it, obtains model actions over the configured research-host connection, and sends them to the commissioned ROS 2 controllers. Stock DOZO installations start with physical execution disabled. Hardware commissioning and independent physical success measurements belong to the operator. [Commissioning template](../configs/project/physical-station.example.json) · [Physical transfer budget](../configs/project/physical-transfer.json)

## Bind the workcell

1. Copy the commissioning template outside the release tree. Select one hardware instance, its accepted camera calibration and matched D455 serial. These four values must agree with the handover. Set a dedicated absolute node namespace for that arm. Actions, planning services, joint feedback and the deadman are resolved under it. Frame names resolve through TF. Camera topics and the device-info service are explicit absolute names.
2. Source your ROS 2 distribution and overlay on the station. The station interpreter needs `rclpy`, `tf2_ros`, `geometry_msgs`, `sensor_msgs`, `std_msgs`, `control_msgs`, `moveit_msgs`, `realsense2_camera_msgs`, NumPy, SciPy and Pillow. The planning service uses five positioning joints and a sixth jaw encoder. The pinned vendor SRDF defines the `hand` chain from `base_link` to `hand_tcp`; the action controllers are `hand_controller` and `gripper_controller`. Adapt frame and joint prefixes to the physical instance. [Vendor MoveIt configuration](../third_party/roarm_ws/src/roarm_main/roarm_moveit/config/roarm_m3)
3. Bring up the site's real ROS 2 control hardware integration with calibrated joint axes, limits, effort limits, jaw speed and an independent local stop. The MoveIt trajectory action must route to the physical `FollowJointTrajectory` controller. `GripperCommand.position` uses the commissioned single jaw joint's radians and `max_effort` uses the unit supported by that controller. Verify both on the site's driver. Under the vendor demo, `roarm_driver` subscribes to `joint_states` **as a command input**. Configure an independent stream of actual six-encoder measurements with synchronized timestamps. DOZO checks the publisher name and namespace. Enabling the stock demo or publishing desired joint positions does not provide this stream. Coordinate USB ownership with the site's existing serial monitor. [Vendor bridge](../third_party/roarm_ws/src/roarm_main/roarm_driver/roarm_driver/roarm_driver.py)
4. Supply rectified `rgb8` or `bgr8` color images and paired `CameraInfo` in the accepted optical frame. The resolution, rectified projection matrix and live serial must match the recorded observation. Use identity rectification rotation for the bound RGB optical frame. Publish the calibrated base-to-optical TF and fresh measured base-to-TCP TF. Synchronize wall clocks. The station rejects stale, mismatched and future-stamped data.
5. In the physical MoveIt planning scene, use the handover's exact `scene_id` as its name and commission the actual support, obstacles, robot, planning group and allowed contact pairs. List the required collision object IDs in the configuration. The station verifies their presence; the operator verifies their geometric registration and intentional contact permissions. It uses collision-checked Cartesian planning followed by bounded joint-path checks. Before jaw motion it checks sampled jaw positions against whole-robot state validity.
6. Provide a momentary physical hold-to-run control publishing a live `std_msgs/Bool` heartbeat from the named local publisher, initially false. The station must observe release followed by a held press. Stop publishing or release the switch to interrupt a pending action. ROS cancellation is asynchronous. The local stop and the physical driver must stop the hardware if communications fail. Set `commissioned` to true in the **site copy** only after verifying this entire equipment chain.

## Timing and limits

| Setting | Example template | Meaning |
|---|---|---|
| `startup_timeout_s`, `deadman_timeout_s` | 30 s, 0.35 s | Startup discovery/arming window and maximum age of the held heartbeat. More than one publisher on the deadman or feedback topic fails admission. |
| `feedback_max_age_s`, `sync_tolerance_s` | 0.4 s, 0.15 s | Maximum age of the physical sensor values and maximum image-to-joint / image-to-info timestamp difference. |
| `joint_limits_rad`, `joint_tolerance_rad` | Six pairs, 0.01 rad | Site-qualified physical limits and allowable measured endpoint / start-state disagreement. |
| `camera_tf_tolerance_m`, `camera_tf_tolerance_rad`, `intrinsic_tolerance_px` | 0.002 m, 0.015 rad, 0.05 px | Maximum accepted differences from the calibrated transform and camera projection matrix. |
| `planning_step_m`, `jaw_validation_step_rad` | 0.001 m, 0.01 rad | Cartesian interpolation spacing and maximum spacing between gripper collision samples. |
| `max_joint_velocity_rad_s` | 0.12 rad/s | Velocity used to retime physical arm trajectory segments. The gripper action controller separately enforces its qualified speed and effort. |
| `gripper_open_rad`, `gripper_closed_rad`, `gripper_max_effort` | 0.75 rad, 0 rad, 0.3 | Site-calibrated jaw endpoints and controller effort cap. Each approved step is also limited by the handover's joint-step envelope. |

The process preserves the policy's world-frame action convention. It rotates the translation and rotation deltas into the actual arm base, checks the planned path and then waits for new measured encoder feedback. A model action arriving after `max_observation_age_s` expires without movement. A missing acknowledgement ends that trial. An interrupted trial retains its trace so an operator can inspect its last confirmed step. [Station runner](../dozo/hardware/deployment/physical_trial.py)

Run `python3 -m dozo.hardware.deployment.physical_trial --help` to see local input options. The supplied unit suite uses simulated ROS messages and mocked service/action clients. Hardware-specific latency, controller cancellation under network loss, kinematic alignment and real task success require separate commissioning and physical trials.

The default SSH model deadline is 120 s for a complete request and reply, including partial pipe writes and reads. Each idle input on the worker also expires after 120 s. A separate 126 s process deadline (model plus control budget) bounds blocked native inference or checkpoint loading and releases its GPU lease. Each ROS dispatch has a 6 s budget for planning, action acknowledgement, completion and measured feedback; a capture older than 3 s cannot start dispatch. On exit the station allows up to 6 s for a pending goal acknowledgement and another 6 s for the cancel response. A lost controller connection still requires the site's independent physical stop.

The native grasp policy measures the grasp site 0.113 m along link5 Z with the link orientation. MoveIt plans for its attached driver tool. The stock Waveshare hand_tcp sits 0.115428 m along link5 Z and uses XYZ roll/pitch/yaw [1.5708, −1.5708, 0] radians. Commission policy_parent_frame and the fixed driver_tcp_xyz_m and driver_tcp_rpy_rad with the robot description. DOZO verifies that static TF, applies each rotation around the policy grasp site, then converts the target pose back to the driver TCP. [Vendor fixed joint](../third_party/roarm_ws/src/roarm_main/roarm_description/urdf/roarm_m3/roarm_m3.xacro)

The accepted D455 calibration maps optical points into firmware coordinates. Survey the firmware origin against the robot asset root using independent paired landmarks and include the fitted rigid registration and its held-out checks in the measured capture. In the pinned URDF, base_link is fixed 0.0701 m above that asset root. The handover composes these frames to obtain the driver-base camera transform and the driver-base orientation for actions. A measured capture lacking a surveyed registration can be retained and viewed. It cannot qualify a present-day physical handover.

### Match the native starting pose

Open the handover JSON and read `policy_initial_state.joint_names` and `joints_rad`. These are the measured first joint positions from the selected native evaluation. The first five values are the positioning joints in the vendor URDF order, in radians. For the sixth value, the station converts the measured opening fraction between the simulator’s closed and open jaw endpoints into the commissioned gripper’s encoder range. Confirm that the physical encoders follow the URDF axes and zero convention during commissioning.

Use the station’s supervised manual controls to prepare the arm. At the first exposure the station compares all six encoder readings with the expected values using `joint_tolerance_rad`. A discrepancy stops the trial before a policy action can move the arm. For example, with a tolerance of 0.01 rad, a positioning joint that differs by 0.05 rad needs manual adjustment before restarting the trial. Historical runs without an initial encoder record remain available for offline review.


---

<a id="chapter-project-operations"></a>

# DOZO project operations and engineering audit

This guide covers the two-host DOZO installation, the route from a saved scene to a trained policy, and the evidence to inspect when something goes wrong. [Chinese edition](../docs/project-operations.zh-CN.md) · [Scene editor](#chapter-scene-studio) · [Open the workbench](/workbench/?studio=scene#simulation)

## Who owns each record

| Component | Authoritative data and responsibility |
| --- | --- |
| React workbench in `workbench/src` | The Scene editor edits a draft and selects IDs. Shared controls in `ui/` own menus, video and notices. The research service returns the saved revision, eligibility, active run and final score. Browser preferences store window layout and notice choices. |
| Project and experiment settings in `configs/` | `project/site.json` owns host roles, camera, polling and notifications. `simulation/scene-runtime.json` owns the authored-scene physics, camera and policy budgets. Research settings and track recipes keep their own schemas and revision hashes. Shared Python code resolves the authored tree through `dozo/core/paths.py`. See the [configuration reference](#chapter-configuration). |
| Versioned scene library in `dozo/scenes/` | Scene files point to immutable layout revisions and pinned assets. A launch captures the scene, engine, target robot, parameters and checkpoint digest under `var/dozo/scenes/runs/<run-id>/`. Native camera frames and state originate in `simulation/isaac/` or `simulation/mujoco/`. |
| Data and training in `dozo/data/`, `dozo/training/` | `var/dozo/datasets/catalog.sqlite3` indexes datasets. `var/dozo/training/queue.sqlite3` owns CPU job admission. An admitted job keeps its augmentation recipe or an explicit empty value. `var/dozo/vla/runs/<id>/` owns VLA training, model artifacts and benchmarks. Dataset versions, training input manifests and checkpoint digests link these stores. |
| Research tracks | `dozo/robot_learning/policies/vla/` implements OpenVLA training and prediction. `dozo/robot_learning/policies/agentic_robotics/` owns tool-using policies. `dozo/robot_learning/world_models/` reads action-conditioned transitions. The shared scene runtime selects a compatible policy adapter and delegates observation and actuation to the native simulator. |
| Web handlers and Jetson processes | The research host hosts the workbench, sign-in and research APIs under `web/`. It owns simulator and training state and retrieves physical observations from the Jetson. The scene policy interface sends commands to a simulated articulation on the research host. |
| Deployment and long-lived files | The common logical install root is `/opt/dozo/current`. Role overlays manage authored code, web assets, defaults and manuals. Installed receipts live in `var/dozo/releases/`. Model caches, downloaded assets, recordings, job state and operator research overrides have independent lifetimes. |

## Trace a failed request

In the browser Network tab, copy the response header `X-Request-ID`. The gateway generates a fresh ID for each HTTP request. Find the same `request_id` with `journalctl -u dozo-sim-viewer -o cat --since "15 minutes ago" | grep -F 'REQUEST_ID'`. A completed request records its route family, method, HTTP status, outcome and elapsed milliseconds. Use `wait_ms` for the wait until headers are parsed, `handler_ms` for processing until the response status is chosen and `duration_ms` for processing including transmission. Connection admission and TLS setup happen before request IDs exist. For numerical job failures use the job ID with `journalctl -u dozo-training`.

Gateway and training services write one JSON event per line to stderr. The host journal controls retention and rate limits. The formatter preserves exception type and up to eight module, function and line references. Keep messages free of credentials, prompts, query strings, private paths and raw exception text. The account audit trail and experiment evidence have separate retention rules. See [remote study logs](../docs/compute.en.md) for the size limit and where to find a retained original.

## Build, test and release

When reporting an issue, include the request ID, time, workspace and relevant run ID. A response status alone cannot confirm that the entire body reached the client. Check the outcome for a disconnect or timeout.


Publish the complete research platform from the intended checkout with one command. For a terminal sudo prompt append `--sudo-interactive`. The deployer builds and seals the UI and handbook, bundles the assistant worker, installs the runtime dependencies, creates and restores a backup, compares protected state, activates the release and checks the live HTTPS entry. Read the [agent deployment guide](../docs/agent-deployment.en.md) for requirements, receipt fields and retries.

```bash
python3 scripts/deploy_project.py simulation --deploy
```

To inspect the target before deployment, use `--preflight`. The manual staging and recovery procedure follows below. In a development checkout, run `make test` and `make check` to exercise the offline suites and repository checks.

A new research host defaults to the four standard optional components. The opt-in `rsi` component is never part of the default or of `full`. For a gateway that schedules remote jobs, select `core` during preflight and deployment. A new core installation runs the HTTPS gateway and CPU training service. Both the builder and a new host still need the standard workbench build and core research dependencies.

```bash
python3 scripts/deploy_project.py simulation --preflight --research-components core
python3 scripts/deploy_project.py simulation --deploy --research-components core
```

Use `full` or a comma-separated selection of `studio` (MuJoCo and the Studio listener), `usd` (OpenUSD and OpenCV), `assistant` (Node worker), `astra` (pinned world tools) and `rsi` (recursive self-improvement, opt-in). RSI is not part of `full`, and a missing receipt does not enable it. It is installed only when named. `--research-components full,rsi` is not valid. Use `studio,usd,assistant,astra,rsi` to enable everything. Each explicit selection replaces the previous set. Omitting the option retains the deployed selection. Older installations default to the four standard components. For example, `--research-components studio,usd` enables those two components. An upgrade retains existing environments, data and account settings. The candidate installs and probes the selected runtimes before exchanging the release. A failed check restores the previous service set. **Settings → Components** shows the published selection.

A research deployment normally requires an idle GPU. If another project is running independent Python GPU jobs, identify its physical directory explicitly. Run the same command with `--deploy` after reviewing `gpu_processes.exempt`, `gpu_processes.blocking` and `pending_work`. Each exempt PID must have its working directory and Python entry script inside that project. An ambiguous process, DOZO service, job or held DOZO lease still blocks publication. The deployment leaves external jobs running.

```bash
python3 scripts/deploy_project.py simulation --preflight --external-gpu-root /srv/experiments/other-training
```

With `rsi` installed, preflight lists active lines under `pending_work` and blocks deployment until admissions have stopped. On the research host, run the command printed after `run`. It sets `PYTHONPATH` to the installed runtime and invokes its virtual environment. The drain waits for any admission already in progress. Repeat preflight until all generation runs finish. **Every gateway restart clears the drain marker.** If the gateway restarts before deployment, drain again and repeat preflight. To cancel maintenance, use the same command with `undrain`. [RSI releases](../docs/rsi.en.md#code-changes-and-releases)

The separate `jetson` role is for device-service changes. A research host platform release uses the existing account database and requires no Jetson installation.

An existing SSH multiplex connection can be selected with `--ssh-control /path/to/socket`. Use `--user` or `--root` for a different deployment account or existing install root. Local development installs Node dependencies in `workbench/node_modules/` and builds into `workbench/dist/`. The research host receives the packaged UI at `/opt/dozo/current/workbench/`. The Jetson receives the device service. The three new locked dependencies are Radix Select 2.4.1 for fixed choices, Downshift 9.5.0 for editable suggestions and Media Chrome 4.19.5 for playback. [Radix Select](https://www.radix-ui.com/primitives/docs/components/select) · [Downshift](https://www.downshift-js.com/use-combobox/) · [Media Chrome](https://www.media-chrome.org/docs/en/react/get-started)

On a host with a separate system disk, add `--backup-dir $HOME/dozo-backups` to the deployment command to store the new backup and verified restore there. The default is the `dozo-backups` directory beside the installation. The command prints the final journal path.

### Publish and recover a research release

For separate upload and maintenance windows, first run the staging command from the checkout.

```sh
python3 scripts/deploy_project.py simulation --stage-only --preserve-owners
```

Staging verifies files and returns a private temporary directory on the research host plus an `activate_on_host` command. The active service continues serving while that upload runs. For the short maintenance window, drain accepted jobs, confirm no other experiment writers, and stop the active research viewer, training supervisor and MuJoCo Studio units. Record which units were active so you restart exactly those units afterward. On a mixed-owner installation, run `sudo -v` in the same research-host terminal as activation. The installer uses sudo for filesystem copies and cleanup. Dependency installation and account provisioning run as the service user.

The Studio service holds only its loopback listener until the first connection. It loads the native viewer for that session, advances replay while browsers watch the state stream, and reclaims the renderer after 60 seconds without viewers. A later connection on the same tunnel wakes it again. The release check deliberately opens the real Studio page once.

Create a protected backup on the research host. The following example uses the scripts in the uploaded overlay. Set `stage` to the unique directory printed during staging. The create operation prints a SHA-256 of the manifest. Retain it separately from the backup, which contains account and private key material.

```sh
root=/opt/dozo/current
backup_parent="$(dirname "$root")/dozo-backups"
install -d -m 700 "$backup_parent"
backup="$backup_parent"/state-$(date -u +%Y%m%dT%H%M%SZ)
python3 "$stage/overlay/deploy/research_backup.py" create "$root" "$backup"
```

Run the printed activation command. A sibling candidate shares unchanged ordinary files with the previous installation. Its Python environment, accounts and private keys are independent copies. Activation checks the entire candidate, the account credential rows and the bundle, then exchanges both directories with a single filesystem operation. Linux requires same-filesystem directories with support for `renameat2` exchange. An installed root containing a separate mount is rejected before copying. Retain sufficient disk space for private copies and new files. Retry an interrupted release from the verified stage. A leftover candidate after a host interruption is private maintenance material and may contain stale state. Always retry against the current installation. Restart the previously active services and verify the installed role from the checkout.

```sh
python3 scripts/deploy_project.py simulation --verify-only
```


Restore into a **new** installation-state directory and check its contents before service cutover. The destination must be absent. Repeating the command against an existing destination fails. Both backup and recovery verify file bytes, paths, modes and links. For a drill, sign in as differently scoped users, open an owned run and replay, inspect the linked dataset and curves, and rehash a checkpoint and a downloaded model file. Record backup age and recovery duration from the output.

```sh
python3 "$stage/overlay/deploy/research_backup.py" verify "$backup" --manifest-sha256 "$manifest_sha256"
python3 "$stage/overlay/deploy/research_backup.py" restore "$backup" "$recovery_root" --manifest-sha256 "$manifest_sha256"
```

The [recovery regression](../tests/test_research_recovery.py) exercises these applications against a separate restored root. The [activation regression](../tests/test_project_release.py) kills the installer at publication boundaries, starts a fresh disposable HTTP reader, checks frontend, backend and receipt identities, and retries the release.

## Migrate an earlier source layout

Preflight, publication and backup check for installations that stored experiment runs beneath a source checkout. A partial migration can leave those runs on disk even after the old Python package and release receipt have been removed. If this check stops the operation, keep the original installation intact. Stop its writers and use the backup tool from that installed release. Restore to a separate directory and verify its manifest. Copy each native run into the new installation’s `var/runs/`, preserving run IDs, nested directories and bytes. Retain the sealed backup and original receipts. Verify replay hashes, account access, dataset paths and checkpoint bindings on the migrated copy before switching services. Historical configuration or records containing absolute paths may need an explicit site-specific mapping.

To audit older installations, run `python3 scripts/check_publications.py --root /path/to/install` from your checkout. It checks active dataset, training, VLA, scene, scene-run and web simulation grants. It reports missing native records and pending or failed publications without changing them. Check the scene file index or the per-run report before repairing a legacy grant. A launch plan or empty log alone cannot establish that a run was published. Current failed publications are recorded in the administrator audit log.


---

<a id="chapter-configuration"></a>

# Configure DOZO

Create a private `configs/project/site.local.json` with the setup tool. See `python3 scripts/setup_site.py --help` for fields and examples. Enter your host addresses, browser origins, trusted operator clients, display names and USB identifiers. Public defaults use local addresses. Enroll only the devices you intend to monitor. A physical station needs independently measured calibration for physical coordinates. [Installation](#chapter-deployment)

| Owner | What to configure |
| --- | --- |
| Site | Edit [site YAML](../configs/project/site.example.yaml) or use setup flags. Both publish the same private profile for host identity, HTTPS origins and hardware bindings. [Apply changes](#chapter-site-setup) The hosts are named **Simulation Computer** and **Onboard Computer** unless the profile's own `labels.research` or `labels.workcell` names them. A device counts as configured only when `network.workcell.enabled` is true and, for the camera, `camera.serial` is set or, for an arm, `arms.ports` lists it, for example `"arm_A": "/dev/serial/by-id/usb-…"`. The workbench hides unconfigured devices and the gateway refuses to include them. Saved participation choices for them are kept and return once the device is configured. |
| Agentic robotics | The [policy profile](../configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.json) selects the decision provider, model and budget. |
| Vision-language-action | [VLA profiles](../configs/robot_learning/policies/vla) define checkpoints and fine-tuning settings. |
| World action models and shared workers | [Training settings](../configs/research/workbench.json) control recipe admission, queue parameters and budgets. |
| Simulation | The [simulation catalog](../configs/simulation/workbench.json) declares supported engine/task/method combinations and allowed model choices. `execution.gpu_index` is the physical card index, as `nvidia-smi` numbers it, for simulation work: scene runs, study runs that need a GPU and world learning campaigns (integer, at least 0, default `0`, for example `1` on a host whose card 0 serves other work). A run is refused while another process computes on that card. Changing it affects only runs started afterwards. |
| Research assistant | The [assistant profile](../configs/assistant/assistant.json) accepts integer `schema_version` 1. Every provider in `workspace_defaults.providers` ships with `enabled: false`. An editor turns one on after it is verified: a hosted provider's key listed models, the Local server answers, or a plan is open to the editor's account and signed in on the Simulation Computer. Workspaces that saved a provider as on keep it on. Set the supported stable Node floor with `worker.minimum_node_version` (major.minor.patch, default `22.19.0`, for example `22.23.1`). A site can raise the minimum above the bundled Pi SDK’s floor. An incompatible interpreter makes the worker unavailable. `worker.local_endpoints` lists the http(s) model server URLs a workspace may use (default three loopback servers, for example `http://127.0.0.1:11434/v1`). `worker.plans.claude-code` and `worker.plans.codex` each take a `command` (an executable name searched in `DOZO_RA_TOOL_PATH` when set, else `PATH`, or an absolute path; default `claude` and `codex`) and `accounts` (DOZO account names allowed to use that plan, default empty, for example `["ana"]`). A site administrator opens a plan to further accounts in **Research assistant → Settings → Subscription plans**. The gateway stores that choice in the operator override `configs/assistant/plans.local.json` (an object from `claude-code` or `codex` to a list of account names, for example `{"codex": ["ana"]}`), which releases and backups keep. Each change names the revision the administrator opened, and a stale revision is refused. An account may use a plan when either list names it, and with both lists empty the plan is off. Existing profile lists keep working. Each provider's `known` list records only published model facts: `id`, optional `aliases`, `name`, `window` in tokens or `null`, `efforts` from `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra` and `ultracode`, and `effort_default` or `null`. The gateway refuses a profile with an unknown level, an alias that names another model, or Ultracode or Ultra outside Claude Code and Codex. New workspaces use the profile defaults. Account settings saved with the earlier `thinking` preference read as that effort for each place whose model lists it. `off` reads as `none`, or as the model's lowest level where it lists no `none`. A place whose model lists no such level, or that the registry does not describe, keeps the provider's default. A local key saved before keys named their server stays with the Local server of that time when an editor later moves the workspace's Local server. Each settings save submits the complete values and revision for each changed scope. |

The numerical training service advertises ready execution slots. Idle slots share the supervisor PID. A local queue submission wakes the supervisor after the SQLite commit. The configured idle interval also bounds how long it waits before checking for changes when a notification is unavailable. It starts executors for eligible work. After completing a CPU job, an executor waits up to one heartbeat interval for nearby submissions and then exits if the queue stays empty.


## What the browser remembers

**Workcell** groups Spatial and Depth camera. **Experiments** groups Simulation, Data and Training in workflow order. Select an item to inspect it and open its details for identifiers, files and provenance. Window positions, visibility and the browser's last selection are operator preferences on the viewing device. A submitted experiment configuration or selected dataset version belongs to its durable server record. Moving a panel or resetting a browser layout does not modify those records.

[Chinese configuration guide](../docs/configuration.zh-CN.md) · [Full platform architecture](../docs/architecture.en.md)

### Scene policy and notices

Edit `configs/simulation/scene-runtime.json` under `policy`. Every submitted run retains its resolved settings. For example, a 32-step trial uses `"steps": 32`; its duration and scoring become comparable only to runs with appropriate budgets.

| Key | Shipped value | Effect |
| --- | --- | --- |
| task_id (top level) | roarm.sweep-left-return.v1 | Select the implemented sweep generator, prompt and scorer together. Each new task needs its own registered binding. |
| steps | 16 | Maximum decisions in this fixed-length rollout; each consumes a new native RGB image. |
| timeout_s | 600 | Total wall-clock budget for a policy run, in seconds. |
| response_timeout_s | 210 | Maximum seconds to wait for one inference, including initial model startup. |
| max_translation_m | 0.025 | Clip the norm of a single requested translation to 2.5 cm. |
| max_rotation_rad | 0.15 | Clip each requested rotation vector to a maximum norm of 0.15 radians. |
| max_joint_step_rad | 0.18 | Limit each arm joint's update in one decision before applying mechanical bounds. |
| orientation_weight_m | 0.12 | Lever arm weighting angular error against positional error in the inverse kinematics objective. |
| ik_damping_m | 0.008 | Stabilize the inverse kinematics solve near a singularity. A larger value reduces joint changes. |
| left_excursion_min_m | 0.015 | Require at least 15 mm of positive lateral travel relative to the initial arm heading. |
| return_error_max_m | 0.008 | Require the final tool position to be within 8 mm of its initial world position. |

Under `ui` in `configs/project/site.json`, `notice_duration_ms: 6000` gives each upper-right notification six seconds of visible time. The range is 1000–3600000 ms. `notice_stack_limit: 3` retains the three newest notifications (allowed 1–10). Hover or keyboard focus pauses the countdown. Choose checkpoint, benchmark and device notices for this browser under **This browser** on the **Notifications** page; finished runs, machines and review requests follow each account's [notification preferences](#notification-settings). `monitor_stale_s: 4` is the telemetry freshness threshold. [Project operations](#chapter-project-operations)

The top-level `container_cleanup` settings govern Isaac teardown after a worker failure. `command_timeout_s: 20` allows 20 seconds per removal attempt and `retry_delay_s: 2` waits two seconds before retrying if Docker is unavailable. The guardian retains the GPU lease until that run’s container is gone.

Under `spatial_reference` in `configs/project/site.json`, `base_spacing_m: 0.3` spaces the optional estimated arm bases 30 cm apart. `base_center_y_m: 0.0` places their midpoint at the tabletop origin. Both values use meters. Spacing must be positive and the center offset may be any finite number. For example, `base_center_y_m: -0.1` shifts the midpoint 10 cm along negative Y. Both values are display assumptions for the estimated-base layer. Calibrated overlays use the measured rigid transforms.

## Inspect recorded host telemetry

Telemetry responses use the current site display name in `host`. Set `labels.research` or `labels.workcell` to a single line of 1–80 printable characters, for example `Training server`. Renaming a host leaves recorded samples and device IDs unchanged. The Simulation Computer card shows utilization, networking, disk throughput and free storage. When a workcell is configured, its charts read its own archive. Select **History**, choose a date and time in the Settings time zone, then **Show** to inspect the window ending at that time. The arrow buttons move by one configured chart window. Each chart restores recent observations when you reload. Gaps indicate missing readings or time when the recorder was stopped.

The **Hardware status** summary in the sidebar, **Hardware → Status** and the workcell **Status** panel show the last successful feedback time. Machines take their state from their compute report and devices from the Onboard Computer telemetry, so every page shows the same state for the same host. A failed telemetry read is retried with growing intervals up to `ui.insights_poll_ms`, and charts say **Telemetry unavailable · retrying** meanwhile. **State since** is the first continuous observation of the current state. A recorder outage displays **Stale** and the last known observation time. Gaps break continuity when recording resumes. A dash means the recorder has no timestamp for that device. Open a device’s **History** to review its timestamped state changes. **Collection resumed** records the first observation after a collection gap, and the **Disconnected** row below it spans the time without observations. Both the journal and host samples follow the same retention period.

Each machine stores its archive at `var/telemetry/observations.sqlite3` under its local runtime root. The Jetson task feed and the research preview service each own their writer. On a Jetson upgrade, install the shipped `environment/dozo-task-feed.service` to `/etc/systemd/system/`, run `sudo systemctl daemon-reload` and restart `dozo-task-feed`. Its write permission is limited to the new archive directory within the protected filesystem. Sampling begins with service startup and continues with all browsers closed. The first installation starts a new archive. SQLite commits each measurement with its device states in one transaction. The last known device timestamps survive expiration of raw samples.

On the signed-in research host origin, read `GET /api/telemetry` for Jetson measurements or `GET /api/sim/telemetry` for research host measurements. Query `?seconds=3600&before=1795600000` for an hour ending at that Unix timestamp. With `has_more: true`, repeat with the same `before` and `seconds` plus `after=<last sample time>`. Use `?status_only=1` to retrieve current recorded device states. For journal entries request `?device=arm_B&limit=8` on Jetson or `?device=research&limit=8` on the research host. To read the next older page, append `before=<oldest event time>`. Sampling gaps remain absent and unavailable numeric measurements are JSON `null`.

## Workspace resource storage

The research host keeps workspace grants, uploaded files and resource-management events in `var/dozo/access/resources.sqlite3`. Back up this database with the account directory and native archives. Use a SQLite online backup or stop the service before copying a live database with WAL files. Administrator assignment of a historical dataset or checkpoint requires its input records to belong to the target workspace first. An archived upload still counts toward its workspace quota. Administrators can permanently delete an archived upload to release that space.

The following settings are in [resource-access.json](../configs/project/resource-access.json). Deploy the profile to both services and restart them to pick up edits.

| Setting | Default | Effect and example |
| --- | ---: | --- |
| `inventory_page_size` | 100 | Up to 100 resources per result page. Change to 50 to show 50 at a time. The administrator's resource audit uses the same limit for recent events. |
| `max_upload_bytes` | 16777216 | Maximum bytes per uploaded file. The default accepts a 12 MiB file. |
| `workspace_storage_bytes` | 1073741824 | Total uploaded bytes per workspace. A workspace with 1 GiB of archived and active uploads must release space before accepting more bytes. |
| `workspace_file_limit` | 10000 | Maximum number of uploaded files per workspace, including empty and archived files. |
| `max_parallel_uploads` | 4 | Maximum simultaneous uploads handled by one research service process. The fifth concurrent transfer receives a busy response and can retry. |

The online asset catalog uses the lab's shared publisher models. Administrators install or register packages there. Each workspace owns its saved scenes, simulations, training runs, dataset versions and uploaded files. Archiving a resource changes its visibility. Existing authorized versions retain the bytes they pinned when created.

Administrators can transfer uploaded files between workspaces if the destination has enough free quota. The file keeps its ID and its download permission changes immediately. Native experiments stay in their assigned workspace to preserve their input and checkpoint references. A workspace can retire once it owns no active or archived resources. Retiring it reserves its ID.

Retirement also checks the workspace study registry, runs, sweeps and RSI lines. A queued run, an archived study or a line from a disabled RSI installation still belongs to the workspace. Saved simulation templates, world studies, world families, calibration fits, Arena leaderboards, papers, submissions and evidence also keep it active. Wait for any Arena source reads to finish. If retirement finishes before the gateway saves a new record, the gateway declines the submission. A failed retirement leaves membership and running jobs intact.

### Sign-in and listener policy

A fresh gateway reserves the administrator ID. Set its password on the host console before first sign-in. Existing installations retain saved accounts, factors and the configured policy for legacy device-bound credentials. Administrators manage that policy in **Settings → Sign-in policy**. Each account enrolls a second factor on **Account & access**. [Site setup](#chapter-site-setup)

| Settings | Shipped values and effect |
| --- | --- |
| `factory_login_mode` | `operator_device` by default. `operator_or_authenticator` permits an existing legacy factory credential on other devices with the account’s enrolled authenticator or an unused recovery code. |
| `password_min_chars`, `password_max_chars` | 15 and 128 characters for new or changed passwords. |
| `pbkdf2_iterations` | 600000 rounds of salted PBKDF2-HMAC-SHA256 per password. Successful legacy logins upgrade weaker stored hashes. |
| `session_lifetime_s`, `remember_lifetime_s`, `session_idle_s` | 43200, 2592000 and 3600 seconds. A remembered session can expire after one idle hour. |
| `max_sessions_per_account` | 8 sessions per account. Issuing another retires an older session. |
| `login_window_s`, `login_account_attempts`, `login_client_attempts` | Within 900 seconds, the limits are 8 failed attempts per account and 30 per connecting client. A correct password followed by a request for a verification code counts only toward the client limit. |
| `audit_retention_days` | Retain account and sign-in events for 90 days. |
| `mfa_enrollment_s`, `recovery_code_count` | Complete enrollment within 600 seconds. Each enrollment issues 8 single-use recovery codes. |
| `http_max_connections`, `http_read_timeout_s` | Each listener admits 96 concurrent requests with a 30-second socket inactivity deadline. At capacity the research gateway closes new connections before selecting a protocol. Clients should retry with backoff. |

## Component admission and monitoring

The `arms.supply_voltage_range_v` pair specifies the lower and upper rated supply voltage used for the workbench status. The RoArm-M3 profile uses [7, 12.6] V. The `ui.monitor_confirmation_samples` count defaults to 2. An outage requires that many consecutive expired checks; recovery requires advancing fresh samples. Hugging Face import limits, inference runtimes and external sensor limits each have a site-wide profile. [Integration setup](#chapter-integrations)

### Run history indexing

The gateway watches simulation archives and the top-level run logs. The history panel polls at `ui.library_poll_ms` (30000 ms). `ui.history_reconcile_s` (300 seconds) controls a full reconciliation to recover missed filesystem events. Unchanged requests reuse a revision scoped to the signed-in user and workspace. Integrations can request `GET /api/runs/library?limit=25`, pass back the returned `next_cursor`, and restart pagination when a changed scope or revision invalidates that cursor.


<a id="hardware-library-settings"></a>

## Hardware library settings

The research gateway reads `configs/project/hardware-library.json` when it first serves the library. Restart the gateway to apply a change. Limits apply to new uploads and imports. Stored packages and library entries are unaffected.

| Parameters | Defaults and example |
| --- | --- |
| `upload_bytes` | 134,217,728 bytes (128 MB) for one uploaded .zip. The site-wide `max_upload_bytes` does not apply to this route. |
| `package_bytes`, `package_files` | An unpacked package holds at most 268,435,456 bytes and 2,000 files. A six-joint arm with STL meshes is typically 2 to 20 MB and under 20 files. |
| `import_files` | One import from a linked source copies at most 400 supported files from the chosen folder. Choose the root for a small single-model repository. |
| `draft_retention_s`, `draft_sweep_s` | Positive integer seconds. Never-saved uploads expire after 86,400 seconds (24 hours). The gateway checks every 3,600 seconds and after library writes. For a three-day review window use 259,200. The cleanup preserves every package ever bound to a model revision. Administrators can inspect drafts and retained versions at `GET /api/hardware/library/packages`. The `unclassified` list identifies files without a lifecycle record, including pre-upgrade packages. Cleanup preserves these files for manual review. |
| `network_timeout_s`, `max_metadata_bytes` | Each GitHub or Hugging Face request has 30 seconds. A repository file listing may be up to 16,777,216 bytes. |
| `kinds` | The types offered for each hardware category. The keys must equal the categories in `web/hardware_registry.py`, for example `"Camera": ["Depth camera", "RGB camera", "Event camera"]`. Removing a type leaves saved entries unchanged; edit them to choose a listed type. |
| `file_suffixes` | File types accepted in a package, such as `.urdf`, `.stl`, `.dae`, `.glb` and `.usd`. LICENSE, NOTICE and README files are always accepted. Executable code is never accepted. |
| `suggested_sources` | One-click links on the Sources tab, each with `kind` (`github` or `huggingface`), `repository`, `label` and `formats`. Prefix a Hugging Face dataset with `datasets/` in a manual link. The first GitHub entry is offered as **Link …** when **Add to library** finds no public library. |
| `catalog_sections` | Maps each gallery group in a linked library's README to a category and type, as `[category, type or null]`. The category must be one of the library categories and the type one of its `kinds` or `null`. Default covers every MuJoCo Menagerie group, for example `"Arms": ["Robot arm", "Arm"]` and `"End-effectors": ["Gripper", null]`. A model under an unmapped group keeps an empty category and type, and the editor chooses them. |
| `makers` | Maps a model folder prefix to the maker's name, single-line text up to 80 characters. The prefix matches the whole folder or the part before an underscore, and the longest match wins, for example `"universal_robots": "Universal Robots"` names `universal_robots_ur5e`. An unmatched folder leaves the maker empty. |

Packages are stored in `var/dozo/hardware/packages/<sha256>` and source file listings, cached per commit, in `var/dozo/hardware/sources`. Parsed galleries are cached per commit in `var/dozo/hardware/catalogs`, and gallery pictures, at most 2 MiB each, by their pinned digest in `var/dozo/hardware/images`. Adding or changing `catalog_sections` or `makers` affects the next gallery read; saved library entries keep their values. Library entries live in the accounts database next to the hardware registry. [Using the library](../docs/handbook/workcell.en.md#keep-a-hardware-library)

<a id="compute-settings"></a>

## Compute settings

The research gateway reads `configs/project/compute.json` and the operator override `configs/project/compute.local.json` on each use, so a change applies to the next request; `history_minutes` applies to a machine's history after a gateway restart. Platform administrators change `night_window` and `scheduled` on **Compute → Placement rules**. The gateway validates the result, compares the revision the editor opened and replaces `compute.local.json` atomically with only the differences from `compute.json`. Releases and backups keep that file. Registered machines, their keys and rules, and the GPU-hour ledger are kept in `var/dozo/compute/registry.sqlite3`; changing a setting keeps them. [Monitor compute and add machines](../docs/compute.en.md)

| Parameters | Defaults and example |
| --- | --- |
| `heartbeat_s` | Seconds between agent reports and Simulation Computer readings. Default 2. Agents read the value from each reply, so a change reaches them without reinstalling. A machine's **Live** charts read again at this interval, at least every 2 s, and draw each report of the last five minutes. |
| `offline_after_s` | Seconds without a report before a machine shows **Not answering**. Default 60. |
| `join_code_ttl_s` | Lifetime of a join code in seconds. Default 900 (15 minutes). A code works once. |
| `history_minutes` | Per-minute history kept in memory for each machine. Default 1440 (one day). |
| `max_machines`, `max_request_bytes`, `max_processes` | At most 32 registered machines, 65 536 bytes per agent request and 64 GPU processes per report. |
| `recent_jobs_h` | Hours a finished job stays in **Queue**. Default 24. |
| `job_silence_s` | Seconds a study run placed on a registered machine may go without a report before it ends as `supervisor_lost`. Default 120. Applies to runs placed after the change. |
| `max_upload_bytes` | Largest single file an agent may upload from a placed study run. Default 4 294 967 296 (4 GiB). |
| `scheduled` | Kinds of work DOZO places on registered machines. Default `["studies"]`. Only `studies` can be scheduled; `[]` keeps studies on the Simulation Computer. Other kinds in `accepts` are recorded for planning. Editable on **Placement rules**. |
| `night_window` | When **Nights and weekends** machines take new runs, in the gateway's local time. Default `{"start_hour": 20, "end_hour": 8, "weekends": true}`, which spans midnight. Hours are 0 to 23 and differ. Runs already placed continue outside the window. Editable on **Placement rules**; for example `{"start_hour": 19, "end_hour": 7, "weekends": false}` opens 19:00–07:00 every day and not all weekend. |
| `usage_retention_days` | Days of GPU-hour records kept for **Usage**. Default 400. Each accounting pass removes runs that ended before the retention; lowering it removes older records on the next minute. **Usage** shows at most 30 days. |
| `local_disks` | Paths whose disk use the Simulation Computer reports, for example `["/", "/lab"]`. The filesystem that holds the DOZO data root is always reported first, and paths on the same filesystem are reported once. |
| `kinds`, `accepts` | **Machine label and limits** lists the hardware labels from `kinds`. **Work** lists the tasks from `accepts`. The label alone grants no scheduling or device access. |

<a id="notification-settings"></a>

## Notification settings

The research gateway reads `configs/project/notifications.json` when it starts and when a notification is recorded. Restart the gateway to apply a change to `watch_s`. Notifications, read state and each account's preferences are kept in `var/dozo/notifications/notifications.sqlite3`; changing a setting keeps them, and a saved account preference is never replaced by a new default. [Follow notifications](../docs/handbook/workspace.en.md#follow-notifications)

| Parameters | Defaults and example |
| --- | --- |
| `max_events_per_workspace` | The newest notifications kept for each workspace, and for platform events about machines. Default 500. Older ones are removed when a new one arrives. For a lab with many short sweeps, 2000 keeps a few weeks. |
| `max_age_days` | Days a notification is kept. Default 30, at least 2. A transition is never announced twice while its record is younger than this. |
| `page_size` | Most notifications one list read returns. Default 100. |
| `watch_s` | Seconds between the gateway's checks for ended training runs and machines that stopped answering or came back. Default 10. A machine counts as silent after `offline_after_s` in [Compute settings](#compute-settings). |
| `defaults` | Preferences of an account that has not saved its own. `kinds` sets `app` (a notice while the workbench is open) and `browser` (a system notification while its tab is in the background) for `finished`, `failed`, `machine` and `review`. `quiet_hours` sets `enabled`, `start` and `end` as `HH:MM` in UTC, for example `{"enabled": true, "start": "22:00", "end": "07:00"}`. During quiet hours only failures and silent machines notify. |

<a id="arena-import-settings"></a>

## Arena import settings

The research gateway reads the following positive integers from `configs/model_arena/imports.json` at startup. Limits apply to new requests. Reducing a quota leaves stored boards and snapshot bytes intact.

| Parameters | Defaults and example |
| --- | --- |
| `max_request_bytes`, `remote_bytes`, `upload_bytes` | Up to 524,288 bytes for an import form, 1,048,576 bytes for a downloaded source, and 65,536 bytes for an uploaded UTF-8 document. The envelope includes field names and model mappings. |
| `request_timeout_seconds`, `redirects`, `concurrent_fetches` | A 12-second network budget, at most 3 redirects and 4 simultaneous publisher fetches per gateway process. If all four slots are busy, retry when a download finishes. |
| `max_rows`, `max_columns` | Up to 1,000 model entries and 80 publisher fields per source. Choose one model column and one score column for each board. |
| `preview_seconds`, `previews_per_workspace` | A preview remains available for 900 seconds. Up to 12 previews per workspace are retained. Preview again after expiry. |
| `paper_bytes`, `paper_timeout_seconds`, `paper_pages` | An arXiv HTML page or a PDF may be up to 67,108,864 bytes, downloaded within 60 seconds. A PDF may have up to 80 pages. For example, the OpenVLA-OFT PDF is about 27 MB and its HTML version about 320 KB. Reading PDFs needs PyMuPDF on the research host. |
| `boards_per_workspace`, `snapshot_bytes_per_workspace` | 36 saved boards and 536,870,912 bytes of source history per workspace, enough for several paper PDFs. Refreshes reuse identical source bytes within a board. Existing boards are unaffected by the larger quota. |
| `example` | Prefills the import form. Set a public `source_url`, `label`, protocol description, source `model_column` and `score_column`, metric label, unit and `higher_is_better`. For the LIBERO Space the columns are `Model` and `Average`, the unit is `fraction`, and the direction is `true`. |

The gateway stores preferences in `var/dozo/arena/preferences.sqlite3` and imported source history in `var/dozo/arena/leaderboards.sqlite3`. [Matrix and import workflows](../docs/workbench.en.md#model-arena)

In `configs/model_arena/matrix.json`, `local_snapshot_seconds` (default 30) and `source_refresh_seconds` (default 86400) are positive intervals in seconds for the native evaluation index and registered source checks. For example, 3600 schedules hourly source checks. `tracked_models` adds registry IDs to the default list, initially `openvla`. A gateway restart applies interval changes and retains saved results and account preferences.

### Workspace simulation templates

In the sidebar, open **Scene editor**, place the assets, save the scene and choose the engine and run mode. Under **Save as a workspace task template**, name the composition. A physics preview can score the final world X, Y or Z coordinate of a chosen dynamic box against a range in meters. Demonstrations, controls and policy tests use their registered task and robot. Launch the saved task from Simulation. A host without MuJoCo Studio can save a MuJoCo template. Enable Studio to launch or repeat it. Saving the same name creates a revision. **Repeat original template revision** reuses the archived scene, experiment settings and goal. The built-in grasp and camera examples remain available under **Built-in example tasks**. Choose **Open saved composition** to review or edit its engine, placements and position goal in the Scene editor.

To copy a built-in example, select its method and model under **Built-in example tasks**, enter a workspace name, then choose **Save example template**. The MuJoCo example also accepts a seed. Saved examples share the workspace template list. An example saved before a vision model is installed can be reopened and versioned once the model is available. Camera examples use the existing workcell admission checks.

Under Settings → Research defaults, workspace editors can set the numerical training recipe, epochs and learning rates for training and fine-tuning. Empty fields inherit the site values. A stale edit is rejected. Site maxima still apply. Other workspaces and existing jobs keep their own settings.

The numerical training form starts with the effective workspace values. A launch records the site revision, workspace revision, submitted overrides and effective hyperparameters. API clients may send a previously recorded `workspace_revision` to `POST /api/training/jobs` along with the original dataset, recipe and overrides. A repeated request ID returns its original job. Use a fresh request ID for a new execution.

In Settings → Gateway & nodes, administrators set the research node idle policy for all its workspaces. A CPU worker reads its keep-warm duration after each completed CPU job (default 4 s, zero retires immediately). A new Studio child reads its idle timeout (default 60 s, minimum 1 s). Initial browser startup gets at least 60 s to connect. A connected viewer keeps the renderer alive. After retirement the listener can start a new child. Both timers accept up to 86400 s. The node stores only these timers in `var/node-reclamation.json`.


---

<a id="chapter-research-config"></a>

# Research workbench configuration


Open **Settings** in the sidebar or mobile menu. The modal keeps the active scene or training workspace open. Under **Site administration**, an administrator opens **Site defaults**, edits training, dataset, loader or refresh defaults and chooses **Save changes**. Workspace editors set their own workspace's training defaults in **Research defaults**. The Simulation Computer returns the saved revision. A concurrent save returns a conflict and preserves your draft for review. **Reload shared defaults** replaces that draft with the current values. Existing records keep their pinned settings. A workspace with an older revision offers **Reload workspace defaults** before you start another job.

Workspace defaults and shared defaults can be edited in the same window. **Save changes** applies workspace overrides first against the site revision you opened. If a later section fails, check the saved sections in the message and retry only the outstanding edits. A change in the account directory refreshes access without clearing unrelated drafts. A session or permission change can still close a protected editor.

The workbench uses a single dark palette and compact tables. Old theme and row density choices are ignored. **Preferences → Time zone** (UTC by default, or Local) sets how this browser writes every time in the workbench and also requires **Save changes**. Notifications are set on the Notifications page. Closing with the header, backdrop, Escape or Back offers **Keep editing** and **Discard changes**. **Devices & access** displays configured endpoints and calibration, and links to **Hardware → Status** for the live hardware status of machines and devices and device participation.

The research service validates editable parameters against the installed limits and writes `configs/research/workbench.overrides.json` by atomic replacement. This file contains just the operator's differences from `workbench.json` and survives code deployments. The corresponding HTTP operation is `PUT /api/research/config` with action `settings` and the current `X-Dozo-Config` revision. An authorized browser can use either workstation entry point.

## Change a setting

For example, set `training.default_epochs` to `24` to prefill 24 epochs in new training runs. Keep the value at or below `training.max_epochs`. On the research host edit a copy in the same directory, then rename it over the operator file. Reload the page to review the new values. The HTTP service checks the complete file on its next request. A worker observing a changed revision releases its lease and its supervisor restarts with the new settings. A malformed configuration returns HTTP 503. Restore the previous valid file or correct the field reported in the service log.

Training stores the effective recipe, epochs, rate, dataset digest and parent run. A resumed training run uses these recorded values even when the defaults have changed. A dataset retains the actual split of each source. Reusing identical source content and split assignments under the same name returns the original published version and provenance.

## Fields

Examples below are values in the shipped file. The server rejects duplicate keys, unsupported schema versions, unknown or missing fields, type errors, nonfinite values and inconsistent limits. Numerical model features, action units and compatibility IDs are versioned channel/recipe contracts.

| Field | Example | Effect |
| --- | --- | --- |
| `schema_version` | `1` | Settings format understood by the installed service. |
| `dataset.max_sources`, `max_name_length` | `256`, `100` | Maximum distinct runs per version and printable characters per dataset name. |
| `dataset.preview_page_size`, `max_preview_page_size` | `8`, `64` | Default sample rows in the inspector and maximum rows per preview response. |
| `dataset.capture_threads` | `4` | Concurrent capture threads shared by requests in one web process. |
| `dataset.validation_fraction` | `0.2` | Hold out the first fraction of unique episode hashes in sorted order, rounded down. With at least two unique episodes, reserve at least one for validation. One unique episode remains in training. |
| `training.default_recipe` | `state-transition-linear` | A new training run in the workbench uses this recipe only when available for the selected dataset. Otherwise choose a recipe. A direct API call that omits the recipe falls back to the first compatible numerical recipe. Fine-tuning inherits the parent recipe. |
| `training.default_epochs`, `max_epochs` | `12`, `500` | Number of updates in a new training run and the largest accepted count. |
| `training.default_learning_rate`, `finetune_learning_rate`, `max_learning_rate` | `0.03`, `0.01`, `1` | Initial values for training and fine-tuning and the highest accepted positive rate. |
| `training.workers` | `2` | Service process count and concurrent job limit. A standalone worker may request fewer processes. |
| `training.heartbeat_seconds`, `lease_seconds`, `idle_seconds` | `4`, `30`, `0.25` | Worker heartbeat interval, claim lifetime and maximum wait between queue checks. A local submission can wake the supervisor early. Heartbeat and idle intervals must be shorter than the lease. |
| `training.shutdown_grace_seconds` | `4` | Time for all child processes to close cooperatively. Keep this below the service stop timeout. |
| `training.jobs_per_page`, `max_jobs_per_page` | `100`, `1000` | Default and maximum number of recent records returned by the job list. |
| `loader.batch_size`, `max_batch_size` | `64`, `4096` | Default and maximum transitions in a PyTorch batch. |
| `loader.workers`, `max_workers` | `0`, `32` | Default and maximum PyTorch data-reading subprocesses per rank. Zero reads in the caller. |
| `loader.prefetch`, `max_prefetch`, `pin_memory` | `2`, `8`, `false` | Default/maximum prefetched batches per data worker and default use of pinned host memory. Prefetch applies when workers are enabled. |
| `api.max_body_bytes` | `131072` | Largest accepted research write request body in bytes. |
| `api.stream_chunk_bytes`, `spool_memory_bytes` | `65536`, `1048576` | Copy/hash block size and maximum in-memory verified export buffer. Larger exports spill to temporary disk. |
| `api.sqlite_timeout_seconds` | `10` | How long a database operation waits for a lock in the dataset catalog or job queue. |
| `ui.versions_poll_ms`, `sources_poll_ms` | `30000`, `60000` | Refresh intervals for version lists and eligible archive sources, in milliseconds. |
| `ui.jobs_poll_ms`, `detail_poll_ms` | `2500`, `60000` | Refresh intervals for live jobs and immutable dataset details, in milliseconds. |

The Simulation Computer publishes the effective `ui` intervals, including a saved operator override, in `/workbench/site.js` as `research_ui`. The data and training pages poll at those intervals from their first read, so they do not wait for `/api/research/workspace-defaults`. A change applies to a browser tab when it loads the workbench again.

## API clients and provenance

Read `GET /api/research/config`, review the desired inputs and copy `revision` into the `X-Dozo-Config` header on every dataset or training write, including cancel and retry. The usual operator, Origin and action-header checks also apply. A missing revision returns HTTP 428. A stale revision returns HTTP 409 before the operation can commit. Fetch and review the current configuration before submitting again. A stable request ID retains its original settings.

Each newly published dataset or submitted job records the configuration revision. Read `GET /api/research/config/<revision>` for its original settings. These snapshots are verified by SHA-256 and stored below `/opt/dozo/current/var/dozo/config/research/`. Include `var/dozo/config`, `var/dozo/datasets` and `var/dozo/training` together in a consistent backup. Records created before this feature have no configuration revision. Their original dataset splits, job parameters and checkpoint bytes remain available.

[Data and training operations](#chapter-data-training) · [Chinese configuration reference](../docs/research-config.zh-CN.md)

## Registered studies

`configs/robot_learning/studies.json` contains run limits and the internal RSI generation handler. A new workspace starts with no user studies. Install the recipe module and use [Register a study](../docs/studies.en.md#register-a-study-from-the-page) in each workspace that needs it. The gateway stores revisions in `var/dozo/studies/registry/<workspace>.json`. Use the catalog revision returned by that workspace in `X-Dozo-Study-Config` when starting or cancelling runs. It covers both the release and the workspace registrations. A malformed registry must be corrected before use.

A run keeps the registry revision, the digest of its study entry and the limits it was admitted under. Changing or removing an entry leaves existing runs readable and their pinned files downloadable. A parent run from an earlier revision can still be chosen while its study ID and phase ID exist.

| Field | Unit and range | Shipped value | Effect |
| --- | --- | --- | --- |
| `schema_version` | `1` | `1` | Registry format understood by the installed service. |
| `limits.max_active_runs_per_study` | Runs, at least 1 | `1` | Queued or running runs of one study allowed in one workspace. A further start returns a conflict. |
| `limits.run_timeout_s` | Seconds, at least 1 | `86400` | Wall-time limit from admission. The supervisor stops the recipe and records `timeout`. For example, `7200` stops a run after two hours. |
| `limits.max_request_bytes` | Bytes, at least 1 | `65536` | Largest accepted start request body. |
| `limits.max_report_bytes` | Bytes, at least 1 | `4194304` | Largest `report.json` that is validated and shown. A larger report fails the run with `invalid_report`. |
| `limits.max_artifact_files` | Files, at least 1 | `512` | Most files one run may leave in its folder. More files fail the run. |
| `limits.max_string_chars` | Characters, at least 1 | `256` | Longest accepted value of a `string` parameter. |
| `limits.log_tail_bytes` | Bytes, at least 1 | `16384` | Log excerpt returned with a run. Agent 0.3.1 can reserve this much of the 64 MiB remote download for the final output, up to 32 MiB. For example, `32768` keeps the final 32 KiB. Existing runs keep their recorded limit. |
| `limits.max_sweep_runs` | Runs, at least 1 | `64` | Most runs one sweep may start, the product of its listed values. For example 5 seeds × 2 flip counts is 10. Existing sweeps are unaffected. |
| `limits.max_workspace_studies` | Studies, at least 1 | `64` | Most active studies a workspace may register from the page. Archived studies do not count. Lowering it keeps existing studies. |
| `studies[].id` | Lowercase slug, 1 to 48 characters | — | Stable identifier stored in every run. Keep it when editing an entry. |
| `studies[].title`, `description` | Text, up to 120 and 1200 characters | — | Shown on the page. |
| `studies[].module` | Dotted Python module path | — | Module with a `__main__` entry, importable by the study interpreter. |
| `studies[].needs_gpu` | `true` or `false` | — | `true` reserves the research GPU for the run and exposes one card. `false` hides every card from the recipe. |
| `studies[].gpu_memory_gb` | Number, above 0 and at most 1024 | Absent | Optional, GPU studies only. Free memory the recipe needs on one GPU, in GB, for example `18`. Placement on a registered machine requires that much after the machine's reserve. Existing runs are unaffected. |
| `studies[].phases[]` | `id`, `title`, `description`, `requires` | — | Run order. `requires` lists earlier phase IDs whose completed run must be chosen as a parent. |
| `studies[].parameters[]` | `name`, `type`, `default`, `doc`, optional `unit` and `phases` | — | One form field. `type` is `int`, `float`, `string`, `choice` or, with RSI installed, `rsi_revision`. An RSI revision has an empty default and no bounds, choices or unit. Numbers need `min` and `max`. A choice needs `choices`. `phases` restricts the field to the listed phases. Omit it to offer the field in every phase. |

For example, `{"name": "histories", "type": "int", "default": 32, "min": 1, "max": 512, "unit": "histories", "doc": "Independent supervisor histories.", "phases": ["sealed"]}` offers a whole number from 1 to 512 on the sealed phase only and prefills 32. The shipped registry lists one study, `rsi-generation`, which only the RSI driver launches (see below). It is omitted from the catalog while the RSI component is not installed.

## RSI

RSI (recursive self-improvement) is an opt-in research component. It is not part of `full` and is installed only when `rsi` is named in `--research-components`. With the component off, the RSI routes and navigation entry are absent and the `rsi-generation` study is omitted from the Studies catalog. [Run RSI lines](../docs/rsi.en.md) describes the lines, their states and the plug-in contract.

`configs/robot_learning/rsi.json` supplies limits, defaults and an optional example. To choose the plug-ins offered on one host, create `configs/robot_learning/rsi.local.json` in the installed configuration directory. It accepts exactly `schema_version` (integer `1`) and `plugins` (a complete replacement list using the fields below). For example, `{"schema_version":1,"plugins":[]}` prevents new lines until the site registers a plug-in. Without the file only the example is offered. No plug-in is preselected.

Replace the file atomically. Invalid entries block the catalog until corrected. The gateway rereads changes and hashes the effective profile for the catalog revision. Line creation may override each `line_defaults` value within the limits. Existing lines keep their settings. If their plug-in changes or disappears, they pause before another generation. Restore a compatible entry and review the line before resuming. Keep this file on the host and in its private backups.

`rsi-generation` is a managed study in `studies.json` with `"managed_by": "rsi"`. Only the RSI driver starts it. The Studies page lists its runs read-only, and an HTTP launch is refused. A workspace cannot register a study with `managed_by`, and it cannot reuse the ID `rsi-generation`. Its `generation` parameter has a maximum of `limits.max_generations - 1`, so change the two together.

| Field | Unit and range | Shipped value | Effect |
| --- | --- | --- | --- |
| `schema_version` | `1` | `1` | Profile format understood by the installed service. |
| `limits.max_lines_per_workspace` | Lines, at least 1 | `32` | Lines of one workspace that have not ended. Ended lines stay readable and do not count. A further line is refused. |
| `limits.max_active_lines_per_workspace` | Lines, from 1 to `max_lines_per_workspace` | `4` | Lines of one workspace that may run a generation at once. Others wait. For example `2` runs two lines at a time. |
| `limits.max_generations` | Generations, at least 1 | `64` | Generations one line may run. Existing lines keep the value they were created with. |
| `limits.max_ledger_cases` | Cases, at least 1 | `64` | Failure keys one generation collects to charge the credit ledger. A larger value gives credit more evidence and costs more target executions. |
| `limits.max_promotion_cases` | Cases, at least 1 | `64` | Most paired development checks one generation spends to decide on a candidate. |
| `limits.max_library_cases` | Cases, at least 1 | `64` | Most cases a line's case library keeps for replay. |
| `line_defaults.stream_key` | Integer, at least 0 | `0` | Replay stream a new line draws from, together with its seed. Change it to rerun a line with fresh random draws. |
| `line_defaults.ledger_cases` | Cases, from 1 to `limits.max_ledger_cases` | `12` | Failure keys one generation collects for the credit ledger. A create request may override it within the limit. |
| `line_defaults.promotion_cases` | Cases, from 1 to `limits.max_promotion_cases` | `24` | Paired development checks one generation spends on a candidate. |
| `line_defaults.library_cases` | Cases, from 1 to `limits.max_library_cases` | `48` | Cases a line's library keeps for replay. |
| `line_defaults.shortlist_cases` | Cases, from 1 to `limits.max_library_cases` | `12` | Stored cases the `search` proposer scores each candidate on. |
| `line_defaults.shortlist` | Candidates, at least 1 | `8` | Candidates the `search` proposer keeps after scoring. |
| `line_defaults.min_predicted_gain` | Rate difference, at least 0 | `0.02` | Least predicted gain for the `search` proposer to put a candidate forward. For example `0.05` is stricter. |
| `plugins[].id` | Lowercase slug, 1 to 48 characters | `example` | Stable identifier stored in every line. Keep it when editing an entry. |
| `plugins[].title`, `description` | Text, up to 120 and 1200 characters | — | Shown when a line is created. |
| `plugins[].module` | Dotted module path under `dozo.robot_learning.` | `dozo.robot_learning.rsi.example.improver` | The improver module. The profile check never imports it. The study process imports it and checks it against the entry. |
| `plugins[].artifact_kind` | Lowercase name | `rule_table_v1` | The kind of artifact a line improves. It must equal the module's `ARTIFACT_KIND`. |
| `plugins[].credit` | Names | `outcome`, `forecast_miss`, `random` | Credit rules a line may choose. Each is built in (`outcome`, `forecast_miss`, `random`) or listed in `plugin_credit`. |
| `plugins[].plugin_credit` | Names, optional | Absent | Credit rules the plug-in module itself defines. The study process confirms them when it loads the module. |
| `plugins[].proposers` | Names | `single_rule`, `search` | Proposers a line may choose. The module must support each. |
| `plugins[].gates` | `paired_fixed`, `paired_sequential` | both | Gates a line may choose. |
| `plugins[].predictor` | `true` or `false` | `true` | Whether the plug-in scores artifacts on stored cases. `paired_sequential` requires `true`. |
| `plugins[].needs_gpu`, `gpu_memory_gb` | `false`; `0`, optional | `false`, `0` | RSI plug-ins run without a GPU lease in this release, so `needs_gpu` must be `false` and `gpu_memory_gb` absent or `0`. The profile check refuses `needs_gpu: true` with "RSI plug-ins run without a GPU lease in this release; set needs_gpu to false." |
| `plugins[].parameters[]` | As `studies[].parameters[]` without `phases` | — | One line setting. `type` is `int`, `float`, `string` or `choice`, with `min` and `max` or `choices`. The shipped `difficulty` is a choice of `none`, `default` and `hard`, default `default`. |
| `gate_defaults.paired_fixed.gain_margin` | Rate difference, number or `null` | `null` | Minimum difference between candidate and incumbent verified rates over assigned cases. For example, 0.05 means five percentage points. `null` means the line form must supply it. |
| `gate_defaults.paired_fixed.healthy_loss_tolerance` | Fraction, at least 0, or `null` | `null` | Maximum pass-to-fail count divided by all paired healthy starts. `null` means the line form must supply it. |
| `gate_defaults.paired_sequential.accept` | Probability, above `reject` and below 1 | `0.95` | Posterior probability of a positive gain at which the test stops early and promotes. |
| `gate_defaults.paired_sequential.reject` | Probability, above 0 and below `accept` | `0.05` | Posterior probability below which the test stops early and rejects. |
| `gate_defaults.paired_sequential.final_accept` | Probability, above 0 and below 1 | `0.8` | Posterior probability needed to promote when the cases run out without an early stop. |
| `gate_defaults.paired_sequential.rollback` | Probability, above 0 and below 1 | `0.2` | A provisional artifact is rolled back when the probability that it beats the one it replaced falls to `rollback` or below. For example `0.1` rolls back less often. |
| `gate_defaults.paired_sequential.min_signal` | Prior standard deviations, at least 0 | `1.0` | A candidate is tested only when its predicted gain reaches this many prior standard deviations. `0` tests every candidate. |
| `gate_defaults.paired_sequential.outcome_variance_floor` | Variance, above 0 | `0.05` | Lower bound on the variance of paired differences, so a few identical outcomes do not look certain. |
| `gate_defaults.paired_sequential.untrusted_bias` | Rate difference, at least 0 | `0.5` | Forecast bias assumed before enough deployment residuals exist. Larger values make the prior more cautious. |
| `gate_defaults.paired_sequential.healthy_loss_tolerance` | Fraction, at least 0 | `0.0` | Maximum pass-to-fail count divided by previously passing healthy starts. For example, `0.05` allows one failure among twenty previous passes. |

In **New line**, invalid generations, seeds or gate settings disable **Start line**. A healthy loss tolerance above 1 allows every loss. The form warns about this because 3% is entered as 0.03. The browser accepts whole-number seeds from −9007199254740991 to 9007199254740991. Review the pinned gate values in the summary, especially a negative gain or one beyond a full rate difference. Existing profiles keep their saved values.

For example, raising `gate_defaults.paired_sequential.accept` to `0.97` makes the gate stop early less often. It changes new lines only, because a running line keeps the gate settings it was created with.


---

<a id="chapter-grasp-protocol"></a>

# Yellow-cube grasp protocol

[Grasp configuration](../configs/simulation/grasp.json) · [Chinese guide](../docs/grasp-protocol.zh-CN.md)

Both engines load one versioned experiment description. A web launch freezes it in the launch plan at submission. A directly invoked simulator reads the file beside the installed simulation workbench settings. Set `DOZO_GRASP_CONFIG` to an archived launch plan or a complete protocol JSON to replay a particular revision. The simulator validates the entire protocol and writes `grasp-config.json` in the new run directory before initializing physics. Its canonical SHA-256 appears as `grasp_config_revision` in the native result. Archive comparisons group trials by this revision. Historical trials without a recorded protocol appear in a separate group.

The values below are the original grasp setup. Lengths are meters unless marked mm. Array order matters.

| Shared fields | Default and purpose |
| --- | --- |
| `schema_version`, `localizer_timeout_s` | Format 1. Allow 180 wall-clock seconds for the separate single-image target-selection process. The agentic policy has its own model budget. |
| `scene.image_size_px`, `scene.overhead_position_m` | Images are [640,480] pixels in width–height order. The downward-looking camera is at world XYZ [0.21,0,0.62]. Rendering and pixel-to-table projection use the same camera. H.264 requires even dimensions. |
| `scene.cube_edge_m`, `scene.cube_mass_kg`, `scene.blue_xy_m` | Both cubes have 0.020 m edges and 0.009 kg mass. Blue starts at XY [0.29,−0.067]. The nominal yellow top face for pixel projection is one edge above the table. |
| `scene.home_arm_rad`, `motion.open_jaw_rad` | Five arm angles [−0.72,0.30,1.45,1.25,−1.57] plus a jaw angle of 0.75 rad define the six-joint home pose. The open-jaw control keeps the latter angle throughout the attempted grasp. |
| `motion.approach_z_m`, `grasp_z_m`, `lift_z_m`, `hold_seconds` | Tool-center heights are 0.100, 0.011 and 0.103 m. Hold the final pose for 1.0 simulated second and measure every physics step. |
| `motion.ik_axis_weights`, `ik_position_tolerance_m`, `ik_axis_tolerance` | Orientation residuals for tool Z and X axes have weights [0.12,0.05]. Accept a fit with position residual norm ≤0.002 m and maximum absolute weighted orientation residual ≤0.003. |
| `evaluation.min_lift_mm`, `min_bilateral_fraction`, `max_table_contact_steps` | During hold, minimum lift above the settled height must be ≥50 mm, both pads must contact the cube on ≥0.95 of native steps, and table contact is allowed for 0 steps. The physics evidence retains the underlying measurements. |

| Engine fields | Isaac Sim | MuJoCo |
| --- | --- | --- |
| `physics_hz`, `render_fps`, `settle_steps` | 240 Hz, 15 fps, 120 settling steps. `warmup_renders` is 8 additional initial render calls. | 500 Hz, 20 fps, 300 settling steps. Physics frequency must be an integer multiple of render fps. |
| `closed_jaw_rad`, `phase_seconds` | 0 rad; [2,1.6,1.2,2] s for approach, descend, close, lift. | 0.04 rad; [1.5,1.2,0.7,1.5] s in the same order. |
| Placement | `target_xy_m` [0.257,0.013]. Add `approach_offset_xy_m` [−0.006,0] to the measured XY before inverse kinematics. | `model_target_xy_m` [0.257,0.013] in MJCF. At initialization, sample XY between `target_xy_min_m` [0.248,−0.028] and `target_xy_max_m` [0.27,0.028]. The execution seed comes from the simulation workbench or the explicit CLI argument. |
| `spawn_clearance_m`, initial contact | Cube bottom starts 0.0001 m above table. Settled center Z must lie strictly inside `initial_cube_z_range_m` [0.008,0.012]. The contact force norm must exceed `contact_threshold_n` 0.001 N. | Initial bottom clearance is 0.001 m. A pad/table contact is an active native contact constraint. |
| Cameras | `overhead_focal_px` 580 px. `overview_position_m` [0.60,−0.53,0.35] looks towards `overview_look_at_m` [0.15,0,0.13]. | `overhead_fovy_deg` 38°, `overview_fovy_deg` 36°. `overview_position_m` [0.66,−0.65,0.52]; `overview_xyaxes` [0.82,0.57,0,−0.30,0.43,0.85] contains camera X then Y direction. |
| `yellow_mask` | Red must exceed `min_red` 90; green must exceed red × `min_green_red_ratio` 0.56; blue must be below green × `max_blue_green_ratio` 0.65. Accepted connected area is `area_px` [16,2000], inclusive. | Red >90, green >`min_green` 65, green/red >0.58, blue/green <0.60. Accepted area [16,2500] pixels. Both operate on 8-bit RGB. |
| `jpeg_quality`, `solver_iterations` | Quality 83. PhysX articulation iterations [32 position,8 velocity]. | Quality 80. MJCF solver iterations 80. |
| `friction`, contact | [1,1] for dynamic and static material friction. `contact_offset_m` 0.0005 m. | [1,0.005,0.0001] for sliding, torsional and rolling friction. |
| Drives | `arm_drive` [160,2,5] and `jaw_drive` [4,0.08,0.35] specify stiffness per radian, damping per radian/second and maximum torque in N·m. The USD builder converts angular gains to the engine's per-degree convention. | `position_gains` [85,110,90,45,22,3] in actuator order. `arm_max_force_nm` 5 and `jaw_max_force_nm` 0.5 limit torque symmetrically. Hinge `joint_damping` is 0.08 and `joint_armature` is 0.001. |

For a two-second hold study, set `motion.hold_seconds` to 2.0 and keep the evaluator fixed. At default frequencies this yields 480 Isaac hold measurements and 1,000 MuJoCo measurements. Use the new revision as the cohort label and compare against a matched run on that engine. Numerical durations are rounded to the nearest native physics step. These settings apply to simulated RoArm grasps.


---

<a id="chapter-data-training"></a>

# From a recorded run to a trained model

DOZO can fit two numerical dynamics models on the Simulation Computer from measurements saved by its simulators. Use the same workbench to choose the source runs, inspect exactly what the model will see, train against a pinned version and download the learned weights. No simulator, camera or physical arm needs to be running during training. [Datasets](/workbench/#data) · [Training](/workbench/#training) · [Chinese guide](../docs/data-training.zh-CN.md)

The numerical limits and examples below describe the shipped profile. Your live form uses the installed [research settings](#chapter-research-config).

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
| Research runs, checkpoint provenance and Torch VLA data contracts | [Job registry](../dozo/training/queue.py), leased workers, committed epoch checkpoints, compatible fine-tunes and a worker-sharded loader. | Two CPU recipes fit numerical dynamics. The GPU training workspace fine-tunes OpenVLA on hash-pinned LIBERO RGB, instructions and Cartesian actions. [OpenVLA training and task benchmarks](#chapter-training-benchmarks) |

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


---

<a id="chapter-training-benchmarks"></a>

# Training and evaluating a robot policy in DOZO

Select a publisher model under **Training → Foundation models** to see supported pre-training and fine-tuning recipes. [Foundation training guide](#chapter-foundation-training)

Open **Training → Overview** on the Simulation Computer workbench. The page is titled **Training**. The Simulation Computer stores the model, training data, jobs and evaluations. Software training and benchmarks can run with the Onboard Computer offline.

## Select training hardware and a time limit

Open **Training → Manage runs → Recipes** to check the Simulation Computer before launching. A free CUDA GPU and the files for the selected recipe are separate requirements. If all GPUs are busy or reserved, wait for a free card. If the host reports no CUDA GPU, ask its administrator to check GPU visibility with `nvidia-smi` under the service account.

For missing runtime files, give the Simulation Computer administrator the recipe ID and the messages on its card. The administrator can follow the [OpenVLA setup instructions](#chapter-openvla-finetune) to check the executable Python environment selected by `vla-monitor.json`, restore the bundled trainer if missing, and run `openvla_prepare` with the matching `finetune.json` to prepare the base weights and their manifest. Only the LIBERO recipe also checks for the configured demonstration files. Scene editor and World transfer recipes use their own demonstrations. The catalog checks file presence. The worker verifies the pinned artifacts when loading them. A workspace editor can submit once the requirements are met.

1. Sign in to the research workbench with edit access to the destination workspace. Open **Training → Manage runs → New training run** and choose a GPU recipe under **Recipe**. A compatible numerical default may already be selected. Choosing a GPU recipe displays its own training data and compute controls. For a Scene editor recipe, select a completed demonstration run from that scene.
2. Under **Training parameters → Compute allocation**, choose **Execution mode**, a **GPU device** or the participating GPUs, and the **Wall time limit (seconds)**. The card index and name come from the Simulation Computer. The same controls appear in the Scene editor and in the benchmark dialog according to the workload.
3. Click **Start fine-tuning**. The run opens after the server accepts it. Keep the URL or run ID. In **Run details**, check **Requested GPUs** and **Wall time limit**. The run record pins the physical GPU UUIDs, the configuration revision and the absolute deadline in UTC once the worker starts.
4. Follow **Training curves** as optimizer steps arrive. Close the tab, then reopen the same run in **Manage runs** to see its curves and outcome. A completed training run publishes its checkpoint under **Checkpoints**. To stop an active run, choose **Cancel run → Confirm cancellation** and wait for its terminal state.

| Workload | Available execution |
| --- | --- |
| OpenVLA LoRA on LIBERO or scene demonstrations | One available CUDA GPU, or single-host distributed data parallel (DDP) with two or more available cards and an NCCL-enabled runtime. Select the participating cards in the form. Each card needs space for a complete bfloat16 model replica. |
| OpenVLA benchmark | One selected GPU per evaluation. |
| Numerical dynamics models | Initial fitting runs on CPU. A numerical fine-tune takes a parent checkpoint and one selected CUDA GPU. |

On a single-GPU host select **Single GPU → GPU 0**. On a multi-card host, selecting physical indices 1 and 3 for LoRA creates two ranks. The launcher pins the cards by UUID, preserves their selected order, and uses one rank per card. The current trainer consumes one example per rank and microstep, so the effective global batch size is `participating GPUs × accumulation_steps`. With two cards and two accumulation steps, each optimizer update uses four examples. Rank 0 publishes the checkpoint and metrics reduced across ranks. To compare runs at the same effective batch size, adjust the per-rank accumulation in the recipe. Jobs on distinct GPU UUIDs can run together. Legacy workers and renderers that require the entire host take an exclusive host reservation.

Scene, world and physical demonstrations are prepared on the run volume before allocating GPUs. The launcher checks available bytes and file entries, checks each archived file before copying it and rechecks space for the launch configuration after preparing the inputs. A full volume or a filesystem quota error during preparation releases the staging directory.

The deployment profile [vla-monitor.json](../configs/research/vla-monitor.json) defines the following fields. An admitted VLA run keeps its deadline when the profile changes.

| Setting | Default and effect | Example |
| --- | --- | --- |
| `execution.default_wall_time_s` | 3,600 s for a new OpenVLA fit or benchmark. The web form accepts a positive whole number up to the configured maximum. | Enter 900 for a 15-minute job. |
| `execution.max_wall_time_s` | 86,400 s. Must be at least the default wall time. | Set 7,200 to cap submissions at two hours. |
| `execution.inventory_cache_s` | 4 s. Hardware polling reuses the detected GPU list for 1–60 s. Admission checks availability again. | Set 2 to refresh more frequently. |

On expiry the supervisor requests termination, allows the existing `training.shutdown_grace_seconds` (4 s by default), then stops remaining processes in the job's group. A timed-out run retains its completed optimizer rows, records `wall_time_exceeded` and releases ownership. User cancellation records `operator_cancelled`. The numerical queue upgrades existing records in place with nullable allocation fields. Historical rows retain their original device provenance.


## Read the training dashboard

Open **Training → Overview** for the latest OpenVLA run. The notices show when each record was last updated, in the Settings time zone. Select a notice or **Run details** to inspect the source record. The two colored run selectors identify the primary checkpoint and a compatible comparison. Primary is blue and Compare is orange, here, in **Compare checkpoints** and in Model arena. Their six-character ID suffixes distinguish repeated fits with the same name. Choose **No comparison** for a single run. Both run cards show the same measurements in the same order. A measurement that neither run recorded is left out, and one that only one run recorded reads **Not recorded** or **Not run** on the other card. When both runs saved policy weights, **Compare checkpoints** in the header opens them in Compare.

Under **Robot benchmarks**, select a suite to see its aggregate and per-task scores. The overview reads the latest evaluation attempt for each selected checkpoint and suite. Click the corresponding **Report** to see which trials were scored. The native simulation suite measures task completion. The held-out suite measures agreement with demonstration actions. Each displayed score keeps its own denominator.

**Compare** shows up to three checkpoint reports. Hover over a task to read the grouped bars. Success rates use a 0–100% axis. Translation error uses native controller units. Check the labels below the bars for partial results, unscored attempts and tasks that have no run. A held-out score receives a directional change only when the dataset and normalization digests match. Normalized action error and gripper agreement also require valid predictions on every frame. Simulation scores require the same recorded protocol and complete episode coverage. Use **Benchmarks** to inspect each checkpoint’s raw task matrix and the latest complete report’s paired comparison with its own base.

Under **Training curves**, hover for the recorded value and click a legend to hide or restore that trace. The same section has group navigation, search and an expanded chart with its definition and per-run statistics. Older links to the separate Metrics view open this section. **Step** uses optimizer updates for OpenVLA. CPU training runs use **Epoch**. **Time** uses elapsed trainer seconds when recorded. **Log** plots positive values. Smoothing displays an exponential moving average independently for each run. Set it to zero for raw curves. **Copy chart link** opens the same metric and checkpoints from another browser with lab access. [Live overview](/workbench/#training)

The arrows beside the latest readings show the change since the first plotted value. Each run keeps its own recorded times. Missing measurements break the line and restart smoothing. A dot marks an isolated measurement. If several readings share a timestamp, hover to see them in recording order. In an expanded chart, select **SVG** to save the visible curves with the current scale and legend. Research charts load Apache ECharts on demand. Live device charts use uPlot.

**Manage runs** contains the launch forms, full library, cancellations, checkpoint downloads and benchmark replays. Existing links containing only a job ID still open its full record. [Manage runs](/workbench/?view=runs#training)


## Run the quick experiment

1. Open **Manage runs → New training run**, select **OpenVLA 7B · LoRA** (`openvla-lora`) and click **Start fine-tuning**. This example uses the published OpenVLA 7B weights and trains LoRA adapters on aligned LIBERO RGB frames, instructions and seven-dimensional end-effector commands. Four training demonstrations contribute 24 selected frames. Two separate demonstrations contribute six held-out frames.
2. Open the run in the library. Follow optimizer updates, then compare the original and adapted policies on the six reserved frames. The checkpoint consists of adapter weights, their configuration and action normalization. Keep it with its pinned base model and task data.
3. Select **Run benchmark**, choose the completed checkpoint and the **two-task smoke** suite. Each simulated camera observation feeds the saved policy. LIBERO executes its action and evaluates the native task predicate. Inspect each task, action count, termination, replay and trace.
4. Run the **held-out action** suite to repeat the offline comparison on exactly the same frames. The **LIBERO Spatial · ten tasks** suite runs one initial state for each spatial instruction. The two-task smoke is the quick installation and data-flow check.
5. In **Manage runs**, use **Panels** to restore hidden cards. Metric groups, chart detail and per-task drilldown keep the overview compact. A job link restores the selection after a refresh. A completed benchmark links back to its training run.

## Read the panels together

| Evidence | Question it answers | Interpretation |
| --- | --- | --- |
| Optimization | Is the adapter updating? | Inspect action-token training loss, gradient norm and learning rate against optimizer step or elapsed time. A drop on a small batch can reflect its examples. |
| Action prediction | Does the policy reproduce the demonstration? | Training accuracy uses teacher-forced tokens. The held-out comparison generates actions from images and instructions; report sample counts and invalid predictions alongside normalized error, per-axis errors and gripper agreement. |
| Runtime | Can the system sustain the experiment? | Samples/s, elapsed time and peak allocated CUDA memory cover the trainer. Per-action inference latency includes model inference and is tied to the run conditions. |
| Task outcomes | Did the saved policy complete the instruction? | Inspect native successes over scored episodes, planned episodes, errors, action count and replay. Each smoke instruction has one initial state. Different initial conditions, seeds and demonstrations are needed to measure generalization. |

## Configuration and artifacts

The [monitor profile](../configs/research/vla-monitor.json) registers metric groups, featured series, the training interpreter, selectable recipes and suites. [Fine-tuning settings and examples](#chapter-openvla-finetune) cover data identity, splits, tensor shapes and adapter parameters. [Benchmark settings and examples](#chapter-robot-benchmarks) cover task names, simulation horizons, camera inputs and metric denominators.

Each run lives under `/opt/dozo/current/var/dozo/vla/runs/<run-id>/` on the research host. Inspect the actual configuration, dataset manifest, per-step metrics, held-out predictions, adapter or benchmark artifacts from run details. Recover the launch-time monitor definitions from the catalog snapshot. Completed evaluations verify their parent checkpoint before reuse. A busy GPU, superseded settings or missing verified weights prevent admission. If a worker stops before finalization, the run records an interruption. Resubmitting creates a separate run. The existing numerical CPU recipes and job history remain accessible in the same library.

The dashboard layout draws on the overview, metric groups and chart detail in [Xiaomi MiMo](https://mimo.xiaomi.com/rl/). The robot experiments use [OpenVLA](https://github.com/openvla/openvla) and [LIBERO](https://libero-project.github.io/main.html).

[Chinese guide](../docs/training-benchmarks.zh-CN.md)

## Manage checkpoints

Open **Checkpoints** for the complete CPU and OpenVLA inventory, including models from runs older than the recent jobs list. Filter by recipe, tag, favorite or evaluation status. Sort by saved date, name or stored size. **Performance** is the headline score of the checkpoint's latest saved evaluation, with its benchmark. A checkpoint without one shows a training measurement labeled **Training**, or **Not evaluated**. Select a checkpoint's name to open its page, for example `/workbench/?checkpoint=<id>#checkpoints`. The page shows the latest evaluation, every evaluation run on these exact weights, the published weights or parent checkpoint it started from, its training data and run, its training measurements and each file's size. **Run benchmark** on that page opens the evaluation dialog for the checkpoint. A training or evaluation run has its own page at `/workbench/?view=runs&run=<id>#training`. **Manage** edits tags and moves the checkpoint to or from Trash. For a LoRA adapter the total covers the adapter package, including its configuration and normalization. The pretrained 7B model lives separately.

Use **Save tags** to persist tags and the favorite flag on the Simulation Computer. If another operator updates the same checkpoint while its dialog is open, **Load latest** reloads the current revision. **Move to Trash** hides downloads and prevents new fine-tunes or benchmarks from starting with those weights. Admitted work and historical results remain available. Open the **Trash** collection to restore the same checkpoint.

To release unreferenced weights, open their record in **Trash**, choose **Delete weights permanently**, review the size and enter the full checkpoint ID. **Deletion history** retains the identity, file count, removed logical bytes and metrics. A child training run or benchmark pins its parent's weights. The service names the blocking run. A shared hard-linked VLA file or an unexpected package entry also blocks permanent removal. CPU checkpoint JSON is held in SQLite and its freed pages can be reused. Adapter deletion removes the sealed adapter files. Database allocation, compression and filesystem snapshots can change the free-space reading.

Catalog reads use `GET /api/training/checkpoints`. Writes use `PUT /api/training/checkpoints/<id>` from an authorized workspace editor or administrator, with the same-origin `Origin`, `X-Workcell-Action: train` and `X-Dozo-Config` from the catalog response. The body pins the displayed artifact `digest` and card `revision` and supplies either `changes` or `action: "purge"`, the exact ID in `confirmation` and integer `bytes`. A stale revision returns HTTP 409. Downloads always recheck the saved artifact.


---

<a id="chapter-openvla-finetune"></a>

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

The preparation command verifies the pinned model and dataset file digests. Configure storage locations in the [training profile](../configs/robot_learning/policies/vla/openvla/finetune.json); an existing artifact with the expected digest can be reused. [OpenVLA weights](https://huggingface.co/openvla/openvla-7b) · [Official LIBERO demonstrations](https://huggingface.co/datasets/yifengzhu-hf/LIBERO-datasets)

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

[Chinese guide](../dozo/robot_learning/policies/vla/openvla/openvla-finetune.zh-CN.md)


---

<a id="chapter-robot-benchmarks"></a>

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

[Chinese guide](../docs/robot-benchmarks.zh-CN.md) · [Data and training](#chapter-data-training)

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


---

<a id="chapter-monitoring-metrics"></a>

# Operational metrics and trends

The **System utilization** chart combines CPU, GPU, shared RAM and disk busy percentages on the Onboard Computer. The **Simulation Computer utilization** chart has separate curves for CPU, GPU, host RAM and VRAM. Host RAM usage uses MemAvailable. GPU 0 dedicated-memory usage is 100 × used MiB / total MiB from nvidia-smi. Click a legend item to hide or restore that series. Hover for timestamp-aligned values; unavailable readings appear as gaps.

Use **Instruments → Trends** to select a curve. The workbench samples about once per second and keeps up to 120 samples per browser. Each chart has time and value axes, a hover readout and a separate-window action. Read [workbench controls](#chapter-workbench) for docking and remote access.

## Reading the connection card

Open **Hardware → Status** to see the last controller reply, the supply reading when available, and the link history. With a fresh reply, **Online** for a RoArm-M3 means its reported supply is within the manufacturer's 7–12.6 V range. **Controller only** means the controller reports 0 V. **Power unverified** means the feedback includes no usable voltage. **Voltage out of range** shows when the reported value is positive and outside the specified range. Controller feedback alone still drives the joint display. Motion requires a separate supervised procedure. [Waveshare RoArm-M3 electrical specifications](https://www.waveshare.com/wiki/RoArm-M3)

The default controller query interval is 0.5 s. The reply expires after 2 s (or two query intervals for slower profiles). Spatial polls the monitor every 650 ms. The workcell archives host and device measurements every 2 s and keeps 30 days of samples. The sidebar checks the latest archive every 2 s and marks the recorder stale after 6 s. Its **Camera & arms** count includes a live camera and arms with fresh feedback and an in-range supply measurement. Open the device history to see controller-link transitions. The voltage recorded with each sample provides the power evidence.

The workcell monitor expires after 4 s without a fresh publication. On Spatial and Depth camera, two consecutive expired checks at the 2.5 s notification interval produce one alert for an ongoing outage. Two advancing fresh publications confirm recovery. Navigation and an already-offline monitor on startup stay quiet. Freshness uses the source clock and elapsed browser time.

## Measurements

| Display | Source and interpretation |
| --- | --- |
| Capture / Publish / displayed FPS | Native capture and saved-image rates come from Onboard Computer counters. Each live image shows the frame rate decoded by this browser. |
| Valid depth pixels (%) | Latest valid-pixel fraction from native camera capture. Missing/stale camera data stays unavailable. |
| Native depth-frame gaps per second | Difference of the SDK's cumulative frame-number-gap counter. It records gaps, not a diagnosed transport failure rate. The total is retained in the summary. |
| Arm feedback received (Hz) | Received valid `T1051` packets per second, separately for A and B. A firmware stream and B query replies can have different rates. |
| Feedback age / online state | Time since the latest valid six-joint controller reply. A fresh controller can continue reporting joint values over USB after the servo supply is switched off. |
| Six joint-angle trends per arm | Raw measured `b,s,e,t,r,g`, converted from radians to degrees. These are not commanded angles, velocity estimates, or end-effector calibration. |
| Supply voltage | Firmware `v / 100` volts, per official M3 source. A's older feedback currently omits this field, so it shows N/A. Missing/stale voltage is never replaced by zero or a nominal value. |
| Onboard Computer CPU / RAM | Aggregate CPU tick differences from `/proc/stat`; RAM pressure as `1−MemAvailable/MemTotal` from `/proc/meminfo`. These describe the host, not just the monitor process. |
| CPU/GPU/SoC thermal readings | Available `/sys/class/thermal/thermal_zone*/{type,temp}` zones with their native names. Temperatures are converted from millidegrees Celsius. Missing zones show N/A. |
| Camera age, cloud size | Server-side file freshness and current measured cloud vertex count; neither is browser end-to-end latency. |
| GPU utilization and clock | Tegra GA10B engine load from sysfs (0–1000 converted to percent) and current devfreq clock in MHz. Orin uses shared host RAM. |
| RAM and swap | Available RAM and used swap in GiB from Linux meminfo, alongside RAM usage as a percent. |
| Network receive and transmit | MiB/s on the lowest-metric IPv4 default route, currently wlan0. Linux interface byte counter differences exclude duplicate overlay traffic. Changing interfaces or resetting counters starts a fresh baseline. |
| Disk read/write and busy time | Linux block device backing the experiment directory, currently mmcblk0p1. Read/write sectors of 512 bytes yield MiB/s. Busy time is the fraction of the sampling interval spent serving I/O. Activity includes all users of that device. |
| Storage headroom | GiB available to an unprivileged process at the experiment directory, using statvfs. |
| Thermals | CPU, GPU and peak SoC temperature trends in °C. Board power is unavailable to the monitor account on this installation. |


## Jetson dependency lock: requirements.lock.txt

```text
certifi==2026.10.23
charset-normalizer==3.5.2
idna==3.20
packaging==26.3
pyserial==3.5
requests==2.34.2
-e git+https://github.com/waveshareteam/waveshare_roarm_sdk.git@d9893632aa7f5a9cb283136ab024faf3143ea7db#egg=roarm_sdk
setuptools==84.2.1
simplejson==4.3.0
urllib3==2.8.0
wheel==0.48.0
```


## Jetson dependency lock: workbench-requirements.lock.txt

```text
numpy==2.5.5
pyserial==3.5
```


## Jetson dependency lock: firmware-requirements.lock.txt

```text
argcomplete==3.7.2
bitstring==5.0.0
cffi==2.1.1
cryptography==50.0.2
ecdsa==0.19.2
esptool==4.8.1
intelhex==2.3.0
pycparser==3.12
pyserial==3.5
PyYAML==6.0.3
reedsolo==1.7.0
six==1.17.0
tibs==2.0.2
```
