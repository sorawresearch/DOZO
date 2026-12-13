# Monitor compute and add machines

**Compute** shows every machine that runs DOZO work: the Simulation Computer that hosts this gateway, GPU servers and workstations, cloud GPU pods and Jetson computers. For each GPU it shows the job or process holding it, its memory, utilization, temperature and power. **Queue** lists the training runs, VLA runs, study runs and simulations that run or wait, with the machine each one uses. **Usage** counts the GPU-hours each workspace held on each machine. **Placement rules** shows the night window and every machine's rules together. The instructions below use DOZO's English navigation labels.

## Read the machines

1. Open [Compute](/workbench/#compute). The five figures at the top count busy GPUs, GPU memory in use, running and waiting jobs, and machines that answer. A process on the GPU or positive utilization counts as activity. Memory allocation alone does not tell you whether a GPU is available.
2. Read each GPU on its machine card. With multiple machines, expand **Compare GPUs** to see all reported GPUs together. The chip names the DOZO job holding it, for example a study run, or the process name when the work was started outside DOZO. The bar shows dedicated memory in use; a Jetson shares its memory with the CPU and says so.
3. Machine cards wrap to fit the available width. Open a card for its history. Before the first sample, **Awaiting first report** distinguishes missing initial data from a timeout. Each header shows the last report time once available. Hover over it for the timestamp. GPU, CPU, memory and disk readings refresh every two seconds while the page is visible. CPU is the share of all hardware threads, so an idle many-core machine reads below 1 %; values below 10 % keep one decimal. A machine that has not reported for 60 seconds shows **Not answering**. Its last values stay visible. Platform administrators get a [notification](handbook/workspace.en.md#follow-notifications) when a registered machine stops answering and when it answers again.
4. Select a machine for its GPU utilization, GPU memory, temperature and CPU, and the processes on its GPUs. **Live** draws every report of the last five minutes and reads them again at the report interval while the page is visible. **Last day** draws one point per minute. The CPU scale grows from 5 % to 100 % with the highest reading shown. Process reports carry a module or script name, never a full command line. Move over a chart to inspect a sample, click to pin it and press Escape to clear the reading.
5. **Hardware** lists the host, system, CPU, memory, GPUs, driver and CUDA, and under **Network** each interface with its addresses and MAC address. Addresses help tell machines apart; they change with DHCP and VPNs such as Tailscale, so DOZO identifies a machine only by the **Machine ID** it receives when it joins. An agent reports its hardware when it starts and again every ten minutes; the Simulation Computer reads its own every minute. Interfaces are read with `ip` from iproute2; a machine without it reports none. Network details for a restricted worker are visible only to administrators and members working in an allocated workspace. Only administrators can see network interfaces on the built-in research gateway. This does not affect job placement.

History is kept in the gateway's memory. After a gateway restart the charts start again.

## Read the queue

If the gateway cannot list Study runs, **Compute** and **Running work** on Home still show the other queues. Counts and timelines exclude Study jobs until the storage is readable again. Use **Retry** in Compute to refresh immediately. New placement decisions still require a complete check of occupied slots.

**Queue** draws the last 12 hours of each machine: blocks are DOZO jobs, the shaded line is average GPU utilization. The jobs list shows what each job needs (GPUs, or CPU only), the machine and GPU it runs on, its state and position in line, and its time. Select a job for its progress and the GPU memory its processes hold. Cancel or retry a job from its own page, where its rules apply: **Open study run** or **Open training run**.

Each queue keeps its own rules. An Isaac Sim preview or a sealed trial holds the Simulation Computer's GPU alone. A study has one active run per workspace, and a CPU study runs with the GPU hidden beside GPU work. A job of another workspace shows its kind, state and machine without its name or owner.

Study runs can be placed on a registered machine; see [Run studies on a registered machine](#run-studies-on-a-registered-machine). Training and simulation stay on the Simulation Computer. A job you start on a cloud pod or workstation yourself, for example a batch job, appears under its process name.

## Add a machine

Platform administrators use **Add a machine** for every machine. Under **Machine label and limits**, the label describes the hardware. Changing this label leaves work selection and access permissions intact. Set the simultaneous job limit and GPU memory reserve here if needed.

1. Name the machine and choose **Work**. Start with **Training** and **Batch** or select **Edge inference** first to replace the defaults. For the first edge machine, a configured workcell can suggest a name. Review it before joining. Choose **Studies** to allow study placement, subject to the workspace and capacity rules. Other work types describe intended use and require manual launch.
2. Select **Create join command** and run the command on the new machine. It downloads the agent from the gateway and joins with a one-time code that expires after 15 minutes. When the gateway uses its own certificate authority, the command has four lines: it fetches the CA, prints its SHA-256 fingerprint, then downloads the agent and joins trusting that CA. Compare the printed fingerprint with the one in the dialog and stop if it differs. The agent saves its machine key in `~/.config/dozo-agent/key.json` with permissions 600.
3. When a matching machine reports, verify that its displayed ID matches the agent terminal. Keep the agent running, for example as a systemd service:

```ini
[Unit]
Description=DOZO compute agent
After=network-online.target

[Service]
ExecStart=/usr/bin/python3 /opt/dozo/dozo-agent.py --server https://lab.example
Restart=always
User=dozo

[Install]
WantedBy=multi-user.target
```

The agent uses only the Python standard library. It reads `nvidia-smi` on GPU machines and `tegrastats` on a Jetson and opens only outgoing requests. It runs no command it receives: the only work it starts is a registered study phase placed on the machine, described below. Start it with `--no-jobs` to report measurements only. The gateway accepts machine reports over HTTPS or on its loopback address. A cloud pod that cannot reach the gateway can use an SSH tunnel from the Simulation Computer, for example `ssh -R 9101:127.0.0.1:8080 pod`, and run the agent with `--server http://127.0.0.1:9101`. Add `--ca <file>` when the gateway uses a lab certificate and `--disk <path>` for each disk to report.

## Rename, pause or remove a machine

On a machine's page, **Rename** changes the name shown on Compute, Queue and Usage. The machine ID stays the same, so its key, rules and recorded usage are kept. The name is saved against the revision you opened; if another administrator changed the machine first, the save is refused with HTTP 409 and the page shows the current name and revision.

**Stop taking new jobs** marks it paused; running work is not stopped. **Remove** then **Confirm removal** deletes the machine and its key. Its agent receives HTTP 401 at the next report and exits. The Simulation Computer is managed by its deployment and cannot be removed here.

**What this machine is for** lists the kinds of work, workspaces, jobs at once, memory to keep free per GPU and availability. Administrators change them on the machine's page; **Keep free per GPU** and **Availability** can also be changed for every machine on **Placement rules**. Study placement applies all of them. **Keep free per GPU** is subtracted from each GPU's free memory before a GPU study is placed. **Nights and weekends** takes new runs only inside the night window (default 20:00–08:00 gateway time) and at weekends. **Only when chosen by name** is skipped by **Any free machine**. Kinds marked **placed** are scheduled by DOZO; the others record what the machine is for.

**Hold new jobs**, at the top of Compute, stops every registered machine from receiving new study runs until **Release new jobs**. Runs already placed continue, and studies can still run on the Simulation Computer.

On a machine's page, **Health** checks that the machine reports, that its agent can run studies (version 0.2.0 or later), which Python it runs, and that its first disk has at least 10% free. A machine that is **Not answering** shows the command that starts its agent again; the agent keeps its key, so no new join code is needed.

## Read GPU usage

**Usage** counts GPU-hours: the time a DOZO run held a GPU, times the GPUs it asked for. Choose **7 days**, **14 days** or **30 days**; the window starts at midnight, gateway time, and runs to now.

1. **GPU-hours allocated per day by workspace** stacks each day's hours by workspace. Weekends are shaded. A run held over midnight counts on both days.
2. **Measured GPU use while held** is the mean GPU utilization of the held GPU, from the machine's per-minute history, over the minutes it was sampled. When a run does not report its GPU index, the busiest GPU of its machine is used. **Held but idle** counts held GPU time below 5% utilization. Minutes while the gateway was stopped have no samples and count only as held time.
   Each closed minute contributes only its overlap with the run. On multiple assigned cards each observed GPU contributes its own reading. Missing readings stay unknown. The ledger retains historical whole-minute totals separately and omits them from sampled utilization until there is source telemetry.
3. **By workspace and machine** splits the hours by workspace and machine. **No workspace** is work without a workspace, such as an unassigned legacy job.
4. **Export CSV** downloads one row per day, workspace and machine: `date`, `workspace`, `machine`, `machine_name`, `gpu_hours`.

A member sees the usage of the active workspace only. A platform administrator sees every workspace. The gateway accounts each run from its start and end once a minute. Opening **Usage** reads the latest committed ledger. The numerical queue records each native claim through its release or finish, including retries between sampler passes. Runs without a known start count from the first observation of the running state. GPU work started outside DOZO and CPU-only runs are not counted. The ledger is kept in `var/dozo/compute/registry.sqlite3` for `usage_retention_days`, so it survives restarts.

## Change placement rules

**Placement rules** shows the night window, the kinds of work DOZO schedules, the reporting settings and a table of every machine. Members see it read-only.

1. Platform administrators choose the night window's **Starts** and **Ends** hours and whether **Weekends** are open **All day** or follow the nights. The week grid shows the open hours; the chip shows the gateway's time now and whether it is inside the window.
2. **Scheduled by DOZO** turns placement of studies on registered machines on or off. With studies off, every registered machine shows **Studies are not scheduled on registered machines.** and studies run on the Simulation Computer. Other kinds are started by hand.
3. In **What each machine is for**, change a registered machine's **Keep free per GPU** and **Availability**. **Largest run now** shows the largest GPU run each machine can take after its reserve, from its latest report; the line under the table shows the arithmetic for the machine you edited.
4. Select **Save rules**. Global rules and each machine keep the revision from your first edit. A refresh updates untouched rows. If another administrator changes a row you edited, the page warns you or the save returns HTTP 409. Check which rows were saved, then use **Discard** to reload the others before reapplying your changes. Leaving with a draft asks for confirmation.

The night window and scheduled kinds are written to `configs/project/compute.local.json`, which holds only the differences from `compute.json` and survives releases. Restoring the profile's values removes the file. The change applies to the next placement without a restart.

## Run studies on a registered machine

The gateway includes linked JSON examples in the remote bundle under their configuration paths. Local overrides, including `workbench.overrides.json`, stay on the gateway.

1. Give the machine **Studies** under **What this machine is for**, and the workspaces that may use it.
2. Run the agent with an interpreter that has the recipe's packages, for example `python3 dozo-agent.py --server https://lab.example --python /opt/venv/bin/python`. The default is the interpreter that runs the agent.
3. On [Studies](/workbench/#studies), **Run on** offers the Simulation Computer, **Any free machine** (the least busy machine that can take it) and each registered machine. A machine that cannot take the run is disabled with the reason: not answering, not taking new jobs, not set up for studies, not open to this workspace, no GPU for a GPU study, an old agent, or its jobs at once already used.

The agent only runs a phase from DOZO's study registry. It downloads the code bundle the gateway names (the `dozo` package, the recipe's package and `configs/`, Python and JSON files only), checks its SHA-256, downloads each parent run's pinned files and checks them against their digests, and starts `python -m <module> --phase … --out … --request …` with `CUDA_VISIBLE_DEVICES` set to the GPU with the most free memory, or empty for a CPU study. Every two seconds it sends the log and `progress.json`. When the recipe exits, it uploads every file it wrote with its SHA-256. The gateway then validates the report and pins the files exactly as for a local run. By default the worker keeps code and runs below `~/.cache/dozo-agent`.

Agent 0.3 persists each run's delivery journal under `--work/runs/<run-id>/delivery.json`. It records immutable file hashes, sizes, acknowledged files and the log byte offset. On reconnection or restart it sends pending output to the same gateway using the same machine credentials. After verifying the final receipt the agent atomically renames the result directory before deleting it. If cleanup is interrupted, the next poll reclaims the remaining bytes. A conflicting receipt, a revoked key or a run the gateway already closed marks the journal `blocked` and retains the files for operator inspection. Blocked runs do not count toward `--outbox-bytes`. Delete `--work/runs/<run-id>` after inspection to reclaim the disk. Upgrade the gateway before installing the 0.3 agent. Existing 0.2 agents still use the previous delivery protocol.

The gateway accepts up to 64 MiB of log output per remote run. With agent 0.3.1 and a gateway that offers tail capture, a larger log downloads as the first bytes followed directly by the last `limits.log_tail_bytes` bytes (default 16 KiB, up to 32 MiB). **Log** gives the original size and the length of each segment. An older gateway receives the prefix alone. Older runs without a reported size cannot establish completeness.

Agent 0.3.1 retains the entire oversized log at `<work>/retained-logs/<run-id>.log` before cleanup. This private directory uses hard links on the same filesystem as `<work>/runs`. Archive the file before removing it to reclaim space. Retained logs have no automatic expiry and consume free space outside the pending delivery budget.

From agent 0.3.3, if a helper still has the log open when the recipe finishes, the agent freezes the gateway copy for delivery and retries. Later output stays in the original under `<work>/retained-logs/`, even for a small log.

From agent 0.3.2, an archive failure still allows results to reach the gateway. After the receipt arrives, the worker keeps the complete log in `<work>/runs/<run-id>/log.txt` and records the archive error in `delivery.json`. Verify the receipt and archive the log before removing that run directory.

`--outbox-bytes` sets the retained-run byte threshold for admitting new jobs (default 10 GiB, for example `--outbox-bytes 2147483648` for 2 GiB). The agent also reserves up to 1 GiB of free disk before starting more work. Results already produced stay available for delivery even above the threshold. Size the volume for active recipes as well as pending delivery.

**Cancel run** reaches a connected agent at its next report. A disconnected 0.3 run shows that it awaits reconciliation and continues to hold its slot. Explicit cancellation while disconnected releases the slot and records that remote execution is unconfirmed. The agent enforces the remaining run time sent by the gateway with its own monotonic clock, so a skewed machine clock cannot shorten a run; a recipe whose exit status was lost in a restart is reported as interrupted, with recoverable files retained. Removing a registered machine closes its active reservations. A 0.2 worker that exceeds `job_silence_s` ends as `supervisor_lost`.

### Local GPU reservations

VLA preparation copies and verifies selected scene data before reserving devices. The launcher checks the selected GPU indices, UUIDs and configuration again before publishing the job. A local VLA or numerical worker reserves its selected physical UUIDs; disjoint cards can serve different jobs. A multi-card selection gets all devices together. Older workers that reserve every GPU of the Simulation Computer still exclude these jobs. The Training device picker includes held reservations before the native process appears in GPU telemetry.

Isaac pins its container to the selected GPU when its UUID is available. Headless MuJoCo with the EGL backend conservatively reserves the host because the EGL and CUDA device numbers can differ. An explicitly configured software renderer (`MUJOCO_GL=osmesa` on the research service) permits CPU-only previews and demonstrations, provided OSMesa is installed. A GPU policy still reserves its inference card. The physical inference session selects its configured GPU at startup and leaves a busy device untouched.

## Settings

`configs/project/compute.json` holds the report interval, the silence after which a machine is **Not answering**, the join-code lifetime, the history length, the limits on machines, request size and processes, how long a placed run may go without a report, the largest file an agent may upload, and how long usage is kept. The night window and scheduled kinds can be changed on **Placement rules**. [Configuration reference](configuration.en.md#compute-settings)
