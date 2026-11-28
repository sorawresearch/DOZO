# Start here

DOZO: An Open Platform for Physical AI Research. This browser workbench is its operator surface. Select your workspace after signing in. The sidebar groups tools by the job you want to do. **User guide** opens the chapter for your current page. Use the topic list, full-text search or the language switch to continue.

## How the lab fits together

```mermaid
flowchart TD
    Browser[Workbench in your browser] --> Gateway[Research host and access gateway]
    Gateway --> Store[Workspace records and artifacts]
    Gateway --> GPU[Simulation and training workers]
    Gateway --> Monitor[Workcell telemetry]
    Monitor --> Sensors[Camera and arm controllers]
    GPU --> Store
```

The research host serves the workbench and records research jobs. A workcell reports its own devices, connection status and timestamps, and a commissioned station can also run a deployed trial. You can inspect completed research when the workcell is offline. A simulated robot and a connected arm have different state and control paths.

## Follow a scene through training and evaluation

```mermaid
flowchart LR
    Scene[Save a scene] --> Record[Record demonstrations]
    Record --> Data[Build a dataset version]
    Data --> Train[Train on selected GPU]
    Train --> Eval[Evaluate a checkpoint]
    Eval --> Review[Review replay and evidence]
    Review --> Station[Deploy on a commissioned station]
```

1. In [Simulation](/workbench/#simulation), open Scene Studio. Save the scene and note its revision. Follow [Build and run a scene](../scene-studio.en.md) to select assets, the simulator, method and task.
2. Run a demonstration and inspect its replay and recording status. In [Datasets](/workbench/#data), build a version from eligible recordings. Record the split and action representation.
3. In [Training](/workbench/#training), select a compatible model and dataset, choose the GPU allocation, submit the job and retain its ID. Open its metrics and output checkpoint.
4. In [Benchmarks](/workbench/#benchmarks) or Scene Studio, select the checkpoint and compatible evaluation protocol. Compare measured outcomes across the same scene revision and protocol. A rendered video alone cannot establish a successful grasp.
5. Reopen [Run history](/workbench/#runs) and the originating training job. Keep the configuration, attempts, measured outcomes and links to artifacts together. [Experiment records](../experiment-records.en.md) explains how to interpret missing or partial evidence.

To compare the same policy across a family of layouts and collect its physical evidence, follow [World transfer](../world-transfer.en.md).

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
