# Install DOZO at your site

[Chinese edition](deployment-guide.zh-CN.md) · [Agent setup and acceptance](agent-deployment.en.md) · [Configuration](configuration.en.md) · [Release operations](project-operations.en.md)

## Prepare the roles

DOZO: An Open Platform for Physical AI Research. A capture enters simulation, datasets and training, then returns through evaluation to a hardware deployment. Use a Linux research host for the HTTPS gateway, persistent experiment data and workers. Native simulation and GPU training also need the engine, GPU driver, weights and environment required by the chosen method. A separate device station is optional until that deployment. It supplies observations and, once commissioned, runs the trial. Select an installation directory your service account can manage. Atomic updates require permission to create a sibling directory under its parent. Before upgrading an earlier layout, back up its private state and follow the layout instructions reported by preflight.

## Configure your hosts

From the source checkout run the setup tool. Replace the example IP addresses before use. Omit the station argument for a research-only installation.

```bash
python3 scripts/setup_site.py --research-host 192.0.2.10 --workcell-host 192.0.2.11
python3 scripts/setup_site.py --help
```

The private profile is `configs/project/site.local.json`. Configure reachable addresses, browser origins, operator clients, descriptive device labels and optional USB bindings. Add provider credentials through the provider's local login or the corresponding private environment. For browser sign-in, configure a trusted HTTPS entry for your own host and provision an administrator using the release procedure. [Gateway HTTPS](gateway-https.en.md)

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

Open `https://<research-host>:<port>/workbench/`. Installed first-party Python code lives in `runtime/`, experiment runs in `var/runs/`, and private databases, checkpoints, calibration and credentials have their own lifetimes. Use the deployer's backup and validation workflow for upgrades. Keep its receipt with the private installation. Register and enable hardware only after the corresponding device and driver are available. [Physical station](physical-station.en.md)
