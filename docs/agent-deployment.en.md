# Set up DOZO from a clean checkout

[Chinese edition](agent-deployment.zh-CN.md) · [Site fields](site-setup.en.md) · [Recovery and upgrades](project-operations.en.md)

Use this runbook from the repository root. A Mac or Linux build machine can rehearse the gateway. The complete research installation uses an x86-64 Ubuntu host running systemd. One research installation owns the gateway, Studio and training service names on that OS. Use a separate VM for a second full installation on an occupied host.

## 1. Collect the installation inputs

| Input | What the agent needs |
| --- | --- |
| Source and build machine | Authorized repository checkout and revision, Git, Bash, make, uv, Node 22.19+ in the 22 LTS line and npm. uv installs Python 3.12. Check them with the commands below. |
| Research OS | Ubuntu 24.04 x86-64, [uv](https://docs.astral.sh/uv/) for the service account (on its `PATH`, in `~/.local/bin` or named by `DOZO_UV`), SSH access as the intended **non-root** service account, and sudo for installing packages and units. uv manages every Python interpreter and environment: the deployer installs Python 3.12 in `dozo-python/` beside the release, where the sandboxed Studio service can read it. The host needs network access to Ubuntu mirrors, PyPI, the uv Python downloads, the pinned upstream Git repository and the Node distribution if a compatible Node is absent. |
| Network | Reachable advertised IPv4 address, bind address, HTTPS port and exact additional browser origins if forwarding. An OpenSSH alias can supply a different management address, key, port or jump host. |
| Storage | A physical absolute release path such as `/srv/research/current`. Choose a dedicated writable parent on one filesystem with directory exchange support. Studio's restricted service needs a traversable installation outside private home directories. Allow room for runtimes, a candidate, backups, their verification copy and separately sized datasets. |
| Optional features | GPU driver and container runtime for containerized GPU jobs, installed weights and per-method environments for learned policies, and an enrolled device station for physical experiments. A fresh research gateway can start with all three absent. |

Capture the source revision and versions in the operator's private installation record. Keep account passwords, keys, private site files and CA private keys off Git and out of logs.

## 2. Build and rehearse on the Mac or Linux build machine

```bash
git rev-parse HEAD
git --version
node --version
npm --version
uv python install 3.12
uv venv --python 3.12 .venv
source .venv/bin/activate
uv pip install -r requirements-dev.txt
make setup
make build
make rehearse-gateway PYTHON=python
python -m dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_example --provider scripted
```

The rehearsal stages the built workbench in a private temporary directory. It uses an ephemeral loopback port and its own site profile, CA, database and random administrator password. It verifies the served page against the build hash, the HTTP bookmark redirect, anonymous session rejection, sign-in and session reuse after restarting the gateway. Its files are removed on exit. The CPU example should end with `('target_verified', 2)`. The Linux worker and GPU checks come later.

On a new Mac with Homebrew, `brew install node@22` supplies Node. Prepend `$(brew --prefix node@22)/bin` to `PATH` when using the keg-only Node. `make setup` fetches just the pinned mesh submodule.

## 3. Create a research-only profile and run preflight

Replace the example values. Use an account that already exists on the target. The alias below belongs in the build user's OpenSSH configuration. Without an alias, omit `--ssh-host` and use the advertised address directly.

```bash
export DOZO_USER=installer DOZO_ROOT=/srv/research/current
export DOZO_SSH_ALIAS=research-host
python scripts/setup_site.py --research-host 192.0.2.10 --research-port 8765 --studio-port 8769
ssh "$DOZO_USER@$DOZO_SSH_ALIAS" 'id -un; uname -m; python3 --version; df -h /'
python scripts/deploy_project.py simulation --user "$DOZO_USER" --ssh-host "$DOZO_SSH_ALIAS" --root "$DOZO_ROOT" --preflight
```

For a local SSH tunnel, a loopback-only site profile and an SSH alias can point at the same remote installation. Use equal local and remote ports or explicitly allow the forwarded HTTPS origin. Use `--browser-origin` for each additional origin. Setup writes `configs/project/site.local.json` with mode 0600. Re-running setup requires an explicit `--update`. An upgrade preserves the installed private profile. To change an existing site, intentionally update its private settings and follow the [HTTPS procedure](gateway-https.en.md).

On a clean host expect `new_install: true`, no active research services, no pending work and absent runtime paths. Missing OS utilities are installed by the deployment. If the output describes an existing installation, follow the upgrade procedure. A unit owned by another root identifies an occupied host. Changing the port alone cannot isolate two sets of system services.

## 4. Install, commission and verify

```bash
python scripts/deploy_project.py simulation --user "$DOZO_USER" --ssh-host "$DOZO_SSH_ALIAS" --root "$DOZO_ROOT" --deploy
python scripts/deploy_project.py simulation --user "$DOZO_USER" --ssh-host "$DOZO_SSH_ALIAS" --root "$DOZO_ROOT" --verify-only
```

Append `--sudo-interactive` to **deploy** when the operator needs to enter their sudo password. The deployer installs the dependencies, builds isolated Python environments, provisions HTTPS, starts the three systemd services and records the release. On the research host set the initial password once, at the hidden prompts:

```bash
export DOZO_ROOT=/srv/research/current
cd "$DOZO_ROOT"
runtime/.venv/bin/python deploy/accounts.py --root "$PWD" set-password admin
systemctl is-active dozo-sim-viewer dozo-training dozo-mujoco-studio
openssl x509 -in var/dozo/private/pki/authority/root.crt -noout -fingerprint -sha256
```

For the default release CA, verify its public fingerprint over a trusted channel before installing that public certificate on clients. Open the configured HTTPS origin plus `/workbench/`, sign in and reopen a saved workspace item. Check Studio on its selected loopback port. For example, on the research host run `curl -fsS -o /dev/null http://127.0.0.1:8769/`. An unchanged release should pass a second `--deploy` with `result: already_installed`. On upgrades use the existing password.

| Installed item | Location relative to the release unless specified |
| --- | --- |
| Gateway and browser | `deploy/`, `workbench/`, `runtime/.venv/`; uv's Python 3.12 in `dozo-python/` under the **parent** of the release |
| MuJoCo, USD tools, agent worker | `.mujoco-venv/`, `tools/scene-usd/`, `bin/node` and `runtime/dozo/assistant/runtime/dist/ra-worker.mjs` |
| World transfer tools | `tools/world_transfer/<revision>/` under the **parent** of the release |
| Site identities, experiments and releases | `configs/project/site.local.json`, `var/dozo/`, `var/runs/`, `var/dozo/releases/simulation.json` |
| Maintenance records | The private journal path printed by deploy, by default `dozo-backups/release-*/` beside the release |

For the private handoff record the Git revision, role, path, actual versions (`uv pip list --python runtime/.venv/bin/python`, `bin/node --version`), release receipt, journal path, HTTPS origin, three unit states and features actually exercised. Use the model-specific guides for training or simulator acceptance.

## 5. Diagnose and retry

| Symptom | Next check |
| --- | --- |
| Mesh or JS build fails | Check the pinned submodule status, Node version and `npm ci` output on the build machine. |
| SSH works manually, preflight reaches another host | Pass the same `--ssh-host` and `--user` to preflight, deploy and verification. |
| Installer cannot create a candidate or cache | Inspect ownership and free space on the dedicated parent. World tools and backup journals also use that parent. |
| Dependency install stops | Read the first failing apt, pip, checksum or Git operation in the deploy log. Restore access to that source and retry the same release. |
| Studio appears active but its page fails | Inspect `journalctl -u dozo-mujoco-studio -b -n 80`, the configured Studio port and directory traversal. The restricted unit reads the site through a systemd credential. |
| Certificate or login fails | Verify the configured origin, CA fingerprint and initial console password. Existing operators retain their credentials across releases. |
| A release is interrupted | Inspect the reported journal and active root. Use the same target and release for retry. Follow the recovery guide for an older layout or failed state verification. |

## Where Docker fits

Use the native systemd release for today's research gateway, SQLite stores, training supervisor and MuJoCo viewer. Its updater stops writers, verifies backups and swaps files on the same filesystem. Use Docker for versioned Isaac/CUDA workloads with explicit GPU assignments and persistent data mounts. This also lets different experiments choose different libraries. The device-station service can remain beside its USB drivers. The local gateway rehearsal runs directly on macOS. [Docker storage](https://docs.docker.com/engine/storage/volumes/) · [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)

For GPU acceptance run the [native and container checkpoint recovery check](foundation-training.en.md#single-gpu-acceptance).
