# Run DOZO on your computer

[Chinese edition](local-app.zh-CN.md) · [Research host installation](agent-deployment.en.md)

`bin/dozo` installs and runs DOZO for one person on macOS or Linux. It needs no systemd, sudo or service account, and listens only on this computer. To share DOZO with a lab, install a [research host](agent-deployment.en.md).

## Start and stop

Install Git, Node.js 22.19 or newer on the 22 LTS line, and [uv](https://docs.astral.sh/uv/). From the checkout, run:

```bash
bin/dozo start
```

The first start downloads several hundred MB of Python packages, then asks for a password for the `admin` account. The browser opens at `https://127.0.0.1:8765/workbench/`. DOZO issues its own certificate on this computer, so the browser shows a warning the first time.

Press Ctrl+C to stop DOZO. An experiment that is already running finishes on its own.

To run `dozo` from any directory, link it into a directory on your `PATH`, for example `ln -s "$PWD/bin/dozo" ~/.local/bin/dozo`.

## What runs

| Feature | Requirement |
| --- | --- |
| Workbench, scene editor, datasets, model arena, CPU training queue | None beyond the tools above |
| Research assistant | A model provider key, entered in the workbench |
| Launching a MuJoCo simulation | Linux with an NVIDIA GPU and driver, plus `ffmpeg`, `libegl1`, `libgl1` and a [configured vision model](configuration.en.md) |
| Isaac Sim, GPU training, physical workcell | The same setup as a research host |
| World transfer reconstruction | Its separate tools, described in [World transfer](world-transfer.en.md) |

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `--home DIR`, before the command, or `DOZO_HOME` | `~/.dozo` | Installation and data directory. Use a directory outside the checkout. |
| `--port N` | 8765 | HTTPS port, 1 to 65535. Saved for later starts. |
| `--studio-port N` | 8769 | MuJoCo Studio port, 1 to 65535, different from the HTTPS port. Saved for later starts. |
| `--no-browser` | Off | Print the address without opening a browser. |
| `--no-update` | Off | Run the installed version without building the checkout. |

For example, `bin/dozo --home /data/dozo start --port 9000` keeps everything in `/data/dozo` and serves port 9000. `DOZO_PYTHON` selects another Python 3.12 or newer interpreter. Installing and updating still need uv.

## Update

Update the checkout and start again:

```bash
git pull
bin/dozo start
```

Each start builds the checkout and compares it with the installed version. An update is published in one step and keeps accounts, settings and experiments. If a job is unfinished, DOZO starts the installed version and updates on a later start.

## Data and recovery

| Path under the home directory | Contents |
| --- | --- |
| `current/var/` | Accounts, private keys, datasets and experiments |
| `current/configs/project/site.local.json` | Ports and other site settings |
| `logs/` | Output of the gateway, training worker and Studio |

Stop DOZO before copying the home directory as a backup. Deleting the directory removes DOZO and all of its data.

- **Forgotten password:** run `bin/dozo set-password`.
- **Port in use:** choose another with `--port` or `--studio-port`.
- **Already running:** the message lists the process IDs. If the terminal was closed abruptly, end those processes with `kill` and start again.
- **A service keeps restarting:** read its file in `logs/`.
