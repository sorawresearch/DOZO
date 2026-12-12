# Start here

DOZO: An Open Platform for Physical AI Research. This browser workbench is its operator surface. Select your workspace after signing in. The workbench opens on **Home**. **User guide** opens the chapter for your current page. Use the topic list, full-text search or the language switch to continue.

## Home

DOZO does not prescribe one path. Start wherever your work starts and open any page from the sidebar.

Home is a dashboard of widgets grouped into sections. The widgets read the workspace you have selected. The arrangement belongs to your account. It is stored on the Simulation Computer, so it follows you to another browser or machine. Every signed-in account, viewer or editor, arranges its own Home, and nobody sees or changes another account's arrangement.

Each section shows its title and how many widgets it holds. Inside a section the widgets fill a grid in order, and a small widget moves up to fill a gap beside a larger one. A widget that is still loading shows a placeholder. One whose read fails says **Could not be read**, and the rest of Home keeps working. A widget with nothing to show yet says so in one line and offers one action, for example **Run a scene**. Most widgets open their page from **View all** in their header.

### The default layout

Until you save a layout, Home shows the default for your role. The administrator default is for platform administrators, and every other account gets the member default. Sections appear from top to bottom in the order of this table.

| Section | Member | Administrator |
| --- | --- | --- |
| **Activity** | Running work L, Recent runs M, Activity M | Running work L, Activity M, Recent runs M |
| **Compute** | Not shown | GPU M, Machines M |
| **Results** | Checkpoints M, Benchmark results M, Datasets S, GPU S | Checkpoints M, Benchmark results M, Datasets S |
| **Get started** | Next step M, Start from M | Next step M, Start from M, Closed-loop tools M |

While you use the default, **Get started** moves first when the workspace has no run, scene recording, dataset version or checkpoint yet, and moves last once it has one. While those reads are loading or cannot be read, the sections keep their place, so the page does not jump. A layout you saved is always shown as saved. If your layout cannot be read, Home shows the default under **Your Home layout could not be read. Showing the default.** An installation without accounts shows the administrator default and offers no **Customize**.

### Widgets and sizes

Each widget comes in three sizes, and its content changes with the size. **S** takes one column and one row and shows a number with a note. **M** takes two columns and two rows and shows a short list. **L** takes the full width and two rows and shows a table or a chart. Home has four columns in a wide window. In a narrower window it has two, so M and L take the full width. On a phone it has one column, and an L widget shows its M content.

| Widget | S | M | L |
| --- | --- | --- | --- |
| **Running work** | Jobs of this workspace that run or wait, with the GPU in use | Up to four jobs with their state and progress | Job, kind, state, progress, machine and start |
| **Recent runs** | Run count and the time of the latest | The latest four runs with their state and time | The latest runs with simulator, state, outcome and update time |
| **Activity** | Unread notifications | The latest five events | The latest ten events with their detail |
| **Datasets** | Version count and the newest version | The newest four versions with their runs and samples | Name, version, runs, samples, train and validation split, creation time |
| **Checkpoints** | Checkpoints not in Trash and the newest label | The newest four, each with its newest benchmark result as suite and score | Label, kind, dataset, newest result and save time |
| **Benchmark results** | The newest result with its score, suite and checkpoint | The top four checkpoints by score in the suite of the newest result | The latest results with checkpoint, suite, score, episodes and save time, and the best score so far in the newest result's suite |
| **Next step** | The suggested step's button | Why, and the button | The four stages with their state, then why and the button |
| **This workspace** | Total records | Four counts | Four tiles with their detail line |
| **Start from** | One link per way in | One row per way in with its buttons | The cards |
| **Closed-loop tools** | Tool names | One row per tool with the stages it spans | The cards |
| **GPU** | Utilisation and memory of the busiest Simulation Computer GPU | Utilisation and memory of each GPU, and utilisation over the last hour | Each GPU, and a chart of utilisation and memory over the last hour |
| **Machines** | Machines online out of the total | Each machine with its status and busiest GPU | Machine, kind, status, GPUs, jobs and last report |

**Running work** lists the jobs of this workspace that are running, starting or queued. Jobs of other workspaces are never listed. At size S they are only counted, for example **2 more in other workspaces**, because they hold the GPU.

**Recent runs** needs the MuJoCo Studio component. Without it the widget says so, and **Not installed · Components** opens **Settings → Components**. A workspace with scene recordings and no simulation run yet shows how many scene recordings it has.

**Activity** reads your notifications. Opening an event follows its link and does not mark it read.

**Checkpoints** and **Benchmark results** exclude checkpoints in Trash. Home compares results with the same suite, protocol revision and headline metric. For π0.5 on held-out LIBERO actions, lower translation RMSE in native controller units is better. For token accuracy on offline tasks and success rate on completed episodes, higher is better. Missing scores show **—** and stay out of the ranking.

**This workspace** counts what already exists: runs and scene recordings, dataset versions, checkpoints that are not in Trash, and checkpoints with a benchmark result. Each tile opens its page. A count that cannot be read says **Could not be read**. No default layout includes it, so add it with **Add widget**.

**Closed-loop tools** lists World transfer, Studies and RSI. Each runs several stages as one experiment. A tool whose component is not installed reads **Not installed** and opens **Settings → Components**. That tab lists every research component, what it provides and the command that turns it on during a deployment.

**GPU** shows the GPUs of the Simulation Computer. **Machines** lists every machine registered on Compute. Pause or register machines there.

### Start from and Next step

**Start from** offers ways in:

| Card | For | Opens |
| --- | --- | --- |
| **Fine-tune a model** | You bring a dataset and train a published foundation model on it. | Foundation models, and Integrations → Hub imports to download from Hugging Face |
| **Build a simulation scene** | Save a scene with a robot, preview its physics and record demonstrations for training. Shown only with the MuJoCo Studio component. | Scene editor, Run history |
| **Start from the workcell** | You capture the live workcell and generate simulation worlds from it. Shown only with workcell access. | Spatial, World transfer |

**Next step** uses the records in this workspace. A completed physics preview counts as a scene recording. If you only have previews, **Record demonstrations** reopens the most recently completed scene so you can record training episodes. Once a **Demonstrations** run finishes with a SHA-256 digest for its manifest, **Start a training run** opens the scene training form. If you already have a numerical dataset version, the training suggestion opens the newest version.

After training, Home suggests **Training → Metrics** for state-dynamics models and **Benchmarks** for fine-tuned policies. The **Compare** page needs two fine-tuned policies. Viewers see **Open** followed by the page name because an editor starts the step. While a count is loading or cannot be read, the widget explains why there is no suggestion.

- **Compare training curves.** Select a numerical job in **Manage runs** and click **Compare in Metrics**. Home also offers this link under **Benchmark results** if you have only state-dynamics models. The **Compare** selector appears when another run uses the same recipe and dataset version. To create one, choose **New numerical job** in **Manage runs** and reuse both settings.
- **Test a prediction.** In [Checkpoints](/workbench/#checkpoints), click **Test predictions** under a completed dynamics model that supports inference. Choose a recorded source and transition index, then click **Predict next state**. Compare **Predicted** with **Measured next** in the units shown. You can also open the same dialog with **Manage → Run inference**.

### Customize Home

Select **Customize** in the Home heading to edit a draft of your layout. The heading then shows **Add section**, **Reset to default**, **Cancel** and **Done**. Sections and widgets get a dashed outline, and the links inside widgets do nothing until you finish. On a phone the controls are the same, and dragging works with touch.

Each widget header shows a move handle, a size control with **S**, **M** and **L**, and a button that removes the widget. Each section header shows its title as a text field, buttons that move the section up or down or delete it, and **Add widget**. **Add widget** lists the widgets that are not on Home, each with a line about what it shows. The widget you choose joins the end of that section at size M. Each widget appears on Home at most once. **Add section** adds **New section** at the end. Home holds up to 12 sections, and a section title up to 40 characters. **Done** stays unavailable while a section has no title. Deleting a section returns its widgets to the **Add widget** list.

To move a widget with a mouse or a finger, drag its move handle. Over another widget, the dragged widget takes that place and the others make room. Over a section's header, or over the empty area of another section, it joins the end of that section. Release to drop it. Press **Escape** during a drag to put it back where the drag began.

To move a widget with the keyboard, focus its move handle and press one of these keys:

| Key | Moves the widget |
| --- | --- |
| **Left arrow** or **Up arrow** | One place earlier. From the first place in a section it joins the end of the previous section. |
| **Right arrow** or **Down arrow** | One place later. From the last place in a section it joins the start of the next section. |
| **Home** | To the start of its section |
| **End** | To the end of its section |

Focus stays on the handle, and a screen reader announces the new place, for example "Running work, Activity, position 2 of 3". The keyboard and screen readers follow the stored order, which can differ slightly from the drawn order where a small widget fills a gap.

**Done** saves the draft to your account and leaves edit mode. If nothing changed, it saves nothing. **Cancel** discards the draft, and leaving Home with unsaved changes asks whether to discard them. **Reset to default** replaces the draft with the default for your role, in the order Home would show it. After **Done**, Home follows the role default again, including the moving **Get started** section and any later change to the default.

If your layout was saved from another window or browser after this page read it, **Done** does not overwrite that save. Home shows **Home changed in another window.** with **Reload**. **Reload** shows the saved layout and leaves edit mode, so you can customize it again from there.

### The sidebar

The sidebar groups pages by area: **Simulation**, **Data**, **Training**, **Evaluation**, then **Workcell**, **Loops** and **Platform**. The order is not a sequence. Every page is listed directly under its group; nothing is folded away. Text, controls and the sidebar keep one size: a larger window gives its extra room to the page, and a small desktop window steps down once. **Loops** lists World transfer, Studies and RSI when they are installed. **World transfer** opens the scene editor with its dialog. The Workcell group appears only for accounts with workcell access. On an installation without an Onboard Computer it is named **Monitoring**, and its first page monitors the research host. Other accounts never see the camera and arm pages.

## How the lab fits together

```mermaid
flowchart TD
    Browser[Workbench in your browser] --> Gateway[Simulation Computer and access gateway]
    Gateway --> Store[Workspace records and artifacts]
    Gateway --> GPU[Simulation and training workers]
    Gateway --> Monitor[Onboard Computer telemetry]
    Monitor --> Sensors[Camera and arm controllers]
    GPU --> Store
```

The Simulation Computer serves the workbench and records research jobs. An Onboard Computer reports its own devices, connection status and timestamps, and a commissioned station can also run a deployed trial. You can inspect completed research when the workcell is offline. A simulated robot and a connected arm have different state and control paths.

## Finish the basic setup

Open **Getting started** at the bottom of the sidebar to check your account and optional features. Administrators who have yet to enable two-step verification see **1 setup step left** on Home and Monitoring. A solo workspace can run CPU jobs without a local GPU, an assistant provider or another member.

| Step | Done when | Where |
| --- | --- | --- |
| **Turn on two-step verification** | Your account asks for an authenticator code at sign-in. | [Account & access](/workbench/#access) |
| **Simulation Computer reports its GPUs (optional)** | The Simulation Computer lists at least one GPU. | [Compute](/workbench/#compute) |
| **Turn on a research assistant provider (optional)** | The workspace has a verified provider turned on. This check appears only when the assistant is installed. | [Research assistant](/workbench/?view=settings#assistant) |
| **Create a workspace and invite a member (optional)** | A workspace grants an enabled account other than an administrator, directly or through a team. Administrators see this step. | [Account & access](/workbench/#access) |
| **Connect an Onboard Computer (optional)** | The site profile configures an Onboard Computer. | [Spatial, camera and calibration](workcell.en.md) |

A step reads **Unavailable** when its check cannot answer, for example while a service restarts. Optional checks run only when you open this checklist.

## Monitoring without an Onboard Computer

An installation can run without an Onboard Computer. The sidebar then lists **Monitoring** and **Hardware** under one **Monitoring** group. Monitoring opens on Simulation Computer charts: CPU, GPU utilisation and memory, network and disk. The device list and the Health panel show only the Simulation Computer and configured devices, so no camera or arm appears as **Unknown**. Device participation explains how to connect an Onboard Computer, and the workbench sends no request to one. To connect a workcell, set `STATION_IPV4` to its IPv4 address and run the setup command shown in the checklist from the source checkout. Add the camera and arm bindings you need. Install the updated private `configs/project/site.local.json` on each affected host, validate it and restart the affected services. A release upgrade preserves the installed profile.

## Turn on an assistant provider

Providers start off. An editor turns one on in [Research assistant → Settings](/workbench/?view=settings#assistant) after it is verified:

- **API providers**: save a key that lists models. The switch then becomes available.
- **Local**: start a model server at the selected URL. The switch becomes available while the server answers.
- **Subscription plans**: a site administrator opens Claude Code or Codex to your account under **Who may use it** on its card, and the tool is installed and signed in on the Simulation Computer.

Turning a provider off needs no check. A provider that was on before an upgrade stays on.

## Follow a scene through training and evaluation

```mermaid
flowchart LR
    Scene[Save a scene] --> Preview[Preview physics]
    Preview --> Record[Record demonstrations]
    Record --> Train[Train on recorded episodes]
    Train --> Eval[Evaluate a checkpoint]
    Eval --> Review[Review replay and evidence]
    Review --> Station[Optional supervised station trial]
```

1. Open [Scene Studio](/workbench/?studio=scene#simulation), place a robot and objects, and save the scene revision. Under **Scene simulation**, choose **Preview** and click **Run simulation** to check the layout. You can preview scenes and record demonstrations even if a built-in example in [Simulation](/workbench/#simulation) says **No vision model configured**. See [Build and run a scene](../scene-studio.en.md).
2. Choose **Demonstrations**, select the robot and task, then click **Run simulation**. Check the replay and confirm the recording has frames in both the training and validation splits.
3. Open [Training → Manage runs](/workbench/?view=runs&launch=scene#training) or use **Train from demonstrations** in Scene Studio. Choose the recording, a compatible recipe and the GPU allocation. Submit the job and keep its ID, metrics and output checkpoint.
4. In [Benchmarks](/workbench/#benchmarks) or Scene Studio, select the checkpoint and compatible evaluation protocol. Compare measured outcomes across the same scene revision and protocol. A rendered video alone cannot establish a successful grasp.
5. Reopen [Run history](/workbench/#runs) and the originating training job. Keep the configuration, attempts, measured outcomes and links to artifacts together. [Experiment records](../experiment-records.en.md) explains how to interpret missing or partial evidence.

To compare the same policy across a family of layouts and collect its physical evidence, follow [World transfer](../world-transfer.en.md).

### Choose the right data source

| Training goal | Where to start |
| --- | --- |
| Scene policy | Use a completed **Demonstrations** recording directly. **Preview** checks physics and produces no training episodes. |
| Numerical state prediction | In [Datasets](/workbench/#data), select eligible runs from one data channel and build a version. Check the split before starting [numerical training](../data-training.en.md). |
| Published foundation model | Import a compatible dataset through [Hub imports](/workbench/?tab=hub&import=dataset#integrations). In [Foundation models](/workbench/?view=foundation#training), select the stage and model, then [register the dataset](../foundation-training.en.md). |

If a built-in example says **No vision model configured**, open **Datasets → Create dataset** to check for eligible recordings in your workspace. Scene Studio demonstrations go directly to scene policy training. To record new numerical trajectories, ask the site administrator to set a vision model in the [agentic policy profile](../site-setup.en.md) (`policy.local.json`) and restart the research service. Then run **Yellow cube grasp** in MuJoCo or Isaac Sim and choose **Create dataset from run** once the recording is finalized.

## Find a result you can cite

Use [Model Arena](/workbench/#arena) to find a model and benchmark. Open a score's source and confirm its protocol, metric and split. When importing a paper, preserve its revision and the table or page. See [Model Arena, papers and submissions](../arena-ingestion.en.md). Use [Research Assistant](../research-assistant.en.md) to review the current page or draft a workspace script.

## When a page cannot open

A page that cannot open says what happened, what to do and what is safe. A small animation of the lab's arm acts it out, and **Copy details** copies the address, time and any error for an administrator.

| You see | What it means | What to do |
| --- | --- | --- |
| **This page isn’t on the table** (404) | The address names no page; the link may be old. | **Go back**, or pick a page from the sidebar. |
| **Workcell access required** (403) | The live cameras and robot telemetry need the workcell workspace. | Ask a workspace editor or a platform administrator, or open **Account & access**. |
| **This page could not open** | The page failed while drawing. Nothing was changed. | **Try again**. If it repeats, send the copied details to an administrator. |
| **Your session ended** (401) | The session expired or an administrator signed you out. Signing out yourself goes straight to the sign-in form. | **Sign in again**. |
| **DOZO can’t reach the Simulation Computer** | The research gateway is not answering, for example while it restarts. | Wait: the page retries every 15 seconds. **Retry connection** tries at once. |

With reduced motion turned on, or on a device without WebGL, each page shows a still picture instead of the animation. Administrators can review every error page at `?error-preview=notFound`, `serverError`, `forbidden`, `offline`, `signedOut` or `updating` on any workbench address.
