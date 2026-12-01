# Monitor compute and add machines

**Compute** shows every machine that runs DOZO work: the Simulation Computer that hosts this gateway, GPU servers and workstations, cloud GPU pods and Jetson devices. For each GPU it shows the job or process holding it, its memory, utilization, temperature and power. **Queue** lists the training runs, VLA runs, study runs and simulations that run or wait, with the machine each one uses. The instructions below use DOZO's English navigation labels.

## Read the machines

1. Open [Compute](/workbench/#compute). The five figures at the top count busy GPUs, GPU memory in use, running and waiting jobs, and machines that answer.
2. **Every GPU, now** lists each GPU of every answering machine. The chip names the DOZO job holding it, for example a study run, or the process name when the work was started outside DOZO. The bar shows dedicated memory in use; a Jetson shares its memory with the CPU and says so.
3. Each machine card shows its GPUs, CPU, memory, the first reported disk and the time of its last report. A machine that has not reported for 60 seconds shows **Not answering**. Its last values stay visible.
4. Select a machine for its last day of GPU utilization, GPU memory, temperature and CPU, one point per minute, and the processes on its GPUs. Process reports carry a module or script name, never a full command line.

History is kept in the gateway's memory. After a gateway restart the charts start again.

## Read the queue

**Queue** draws the last 12 hours of each machine: blocks are DOZO jobs, the shaded line is average GPU utilization. The jobs list shows what each job needs (GPUs, or CPU only), the machine and GPU it runs on, its state and position in line, and its time. Select a job for its progress and the GPU memory its processes hold. Cancel or retry a job from its own page, where its rules apply: **Open study run** or **Open training run**.

Each queue keeps its own rules. An Isaac Sim preview or a sealed trial holds the Simulation Computer's GPU alone. A study has one active run per workspace, and a CPU study runs with the GPU hidden beside GPU work. A job of another workspace shows its kind, state and machine without its name or owner.

Study runs can be placed on a registered machine; see [Run studies on a registered machine](#run-studies-on-a-registered-machine). Training and simulation stay on the Simulation Computer. A job you start on a cloud pod or workstation yourself, for example a batch job, appears under its process name.

## Add a machine

Platform administrators add machines.

1. Select **Add a machine**. Name it, choose **GPU server or workstation**, **Cloud GPU pod** or **Jetson or edge device**, and choose the kinds of work it is for. DOZO places **Studies** on registered machines; the other kinds are marked for planning, and you start that work yourself. An edge device is shown for monitoring and edge inference and never receives training work.
2. Select **Create join command** and run the command on the new machine. It downloads the agent from the gateway and joins with a one-time code that expires after 15 minutes. When the gateway uses its own certificate authority, the command has four lines: it fetches the CA, prints its SHA-256 fingerprint, then downloads the agent and joins trusting that CA. Compare the printed fingerprint with the one in the dialog and stop if it differs. The agent saves its machine key in `~/.config/dozo-agent/key.json` with permissions 600.
3. The dialog shows **joined** when the first report arrives. Keep the agent running, for example as a systemd service:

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

## Pause or remove a machine

On a machine's page, **Stop taking new jobs** marks it paused; running work is not stopped. **Remove** then **Confirm removal** deletes the machine and its key. Its agent receives HTTP 401 at the next report and exits. The Simulation Computer is managed by its deployment and cannot be removed here.

**What this machine is for** lists the kinds of work, workspaces, jobs at once, memory to keep free per GPU and availability. Administrators change them on the machine's page. Study placement applies all of them. **Memory to keep free per GPU** is subtracted from each GPU's free memory before a GPU study is placed. **Nights and weekends** takes new runs only inside the night window (default 20:00–08:00 gateway time) and at weekends. **Only when chosen by name** is skipped by **Any free machine**. Kinds marked **placed** are scheduled by DOZO; the others record what the machine is for.

**Hold new jobs**, at the top of Compute, stops every registered machine from receiving new study runs until **Release new jobs**. Runs already placed continue, and studies can still run on the Simulation Computer.

On a machine's page, **Health** checks that the machine reports, that its agent can run studies (version 0.2.0 or later), which Python it runs, and that its first disk has at least 10% free. A machine that is **Not answering** shows the command that starts its agent again; the agent keeps its key, so no new join code is needed.

## Run studies on a registered machine

1. Give the machine **Studies** under **What this machine is for**, and the workspaces that may use it.
2. Run the agent with an interpreter that has the recipe's packages, for example `python3 dozo-agent.py --server https://lab.example --python /opt/venv/bin/python`. The default is the interpreter that runs the agent.
3. On [Studies](/workbench/#studies), **Run on** offers the Simulation Computer, **Any free machine** (the least busy machine that can take it) and each registered machine. A machine that cannot take the run is disabled with the reason: not answering, not taking new jobs, not set up for studies, not open to this workspace, no GPU for a GPU study, an old agent, or its jobs at once already used.

The agent only runs a phase from DOZO's study registry. It downloads the code bundle the gateway names (the `dozo` package, the recipe's package and `configs/`, Python and JSON files only), checks its SHA-256, downloads each parent run's pinned files and checks them against their digests, and starts `python -m <module> --phase … --out … --request …` with `CUDA_VISIBLE_DEVICES` set to the GPU with the most free memory, or empty for a CPU study. Every two seconds it sends the log and `progress.json`. When the recipe exits, it uploads every file it wrote with its SHA-256. The gateway then validates the report and pins the files exactly as for a local run. Work folders sit under `~/.cache/dozo-agent` and are deleted after each run.

**Cancel run** reaches the agent at its next report, which stops the recipe's process group. A run whose machine stops reporting for `job_silence_s` ends as `supervisor_lost`; a run still waiting for its machine ends at the study's wall-time limit. Removing a machine stops its runs at their next report.

## Settings

`configs/project/compute.json` holds the report interval, the silence after which a machine is **Not answering**, the join-code lifetime, the history length, the limits on machines, request size and processes, how long a placed run may go without a report, and the largest file an agent may upload. [Configuration reference](configuration.en.md#compute-settings)
