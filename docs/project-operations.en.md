# DOZO project operations and engineering audit

This guide covers the two-host DOZO installation, the route from a saved scene to a trained policy, and the evidence to inspect when something goes wrong. [Chinese edition](project-operations.zh-CN.md) · [Scene Studio](scene-studio.en.md) · [Open the workbench](/workbench/?studio=scene#simulation)

## Who owns each record

| Component | Authoritative data and responsibility |
| --- | --- |
| React workbench in `workbench/src` | Scene Studio edits a draft and selects IDs. Shared controls in `ui/` own menus, video and notices. The research service returns the saved revision, eligibility, active run and final score. Browser preferences store window layout and notice choices. |
| Project and experiment settings in `configs/` | `project/site.json` owns host roles, camera, polling and notifications. `simulation/scene-runtime.json` owns the authored-scene physics, camera and policy budgets. Research settings and track recipes keep their own schemas and revision hashes. Shared Python code resolves the authored tree through `dozo/core/paths.py`. See the [configuration reference](configuration.en.md). |
| Versioned scene library in `dozo/scenes/` | Scene files point to immutable layout revisions and pinned assets. A launch captures the scene, engine, target robot, parameters and checkpoint digest under `var/dozo/scenes/runs/<run-id>/`. Native camera frames and state originate in `simulation/isaac/` or `simulation/mujoco/`. |
| Data and training in `dozo/data/`, `dozo/training/` | `var/dozo/datasets/catalog.sqlite3` indexes datasets. `var/dozo/training/queue.sqlite3` owns CPU job admission. An admitted job keeps its augmentation recipe or an explicit empty value. `var/dozo/vla/runs/<id>/` owns VLA training, model artifacts and benchmarks. Dataset versions, training input manifests and checkpoint digests link these stores. |
| Research tracks | `dozo/robot_learning/policies/vla/` implements OpenVLA training and prediction. `dozo/robot_learning/policies/agentic_robotics/` owns tool-using policies. `dozo/robot_learning/world_models/` reads action-conditioned transitions. The shared scene runtime selects a compatible policy adapter and delegates observation and actuation to the native simulator. |
| Web handlers and Jetson processes | The research host hosts the workbench, sign-in and research APIs under `web/`. It owns simulator and training state and retrieves physical observations from the Jetson. The scene policy interface sends commands to a simulated articulation on the research host. |
| Deployment and long-lived files | The common logical install root is `/opt/dozo/current`. Role overlays manage authored code, web assets, defaults and manuals. Installed receipts live in `var/dozo/releases/`. Model caches, downloaded assets, recordings, job state and operator research overrides have independent lifetimes. |

## Trace a failed request

In the browser Network tab, copy the response header `X-Request-ID`. The gateway generates a fresh ID for each HTTP request. Find the same `request_id` with `journalctl -u dozo-sim-viewer -o cat --since "15 minutes ago" | grep -F 'REQUEST_ID'`. A completed request records its route family, method, HTTP status, outcome and elapsed milliseconds. Use `wait_ms` for the wait until headers are parsed, `handler_ms` for processing until the response status is chosen and `duration_ms` for processing including transmission. Connection admission and TLS setup happen before request IDs exist. For numerical job failures use the job ID with `journalctl -u dozo-training`.

Gateway and training services write one JSON event per line to stderr. The host journal controls retention and rate limits. The formatter preserves exception type and up to eight module, function and line references. Keep messages free of credentials, prompts, query strings, private paths and raw exception text. The account audit trail and experiment evidence have separate retention rules. See [remote study logs](compute.en.md) for the size limit and where to find a retained original.

## Build, test and release

When reporting an issue, include the request ID, time, workspace and relevant run ID. A response status alone cannot confirm that the entire body reached the client. Check the outcome for a disconnect or timeout.


Publish the complete research platform from the intended checkout with one command. For a terminal sudo prompt append `--sudo-interactive`. The deployer builds and seals the UI and handbook, bundles the assistant worker, installs the runtime dependencies, creates and restores a backup, compares protected state, activates the release and checks the live HTTPS entry. Read the [agent deployment guide](agent-deployment.en.md) for requirements, receipt fields and retries.

```bash
python3 scripts/deploy_project.py simulation --deploy
```

To inspect the target before deployment, use `--preflight`. The manual staging and recovery procedure follows below. In a development checkout, run `make test` and `make check` to exercise the offline suites and repository checks.

A new research host defaults to the four standard optional components. The opt-in `rsi` component is never part of the default or of `full`. For a gateway that schedules remote jobs, select `core` during preflight and deployment. A new core installation runs the HTTPS gateway and CPU training service. Both the builder and a new host still need the standard workbench build and core research dependencies.

```bash
python3 scripts/deploy_project.py simulation --preflight --research-components core
python3 scripts/deploy_project.py simulation --deploy --research-components core
```

Use `full` or a comma-separated selection of `studio` (MuJoCo and the Studio listener), `usd` (OpenUSD and OpenCV), `assistant` (Node worker), `astra` (pinned world tools) and `rsi` (recursive self-improvement, opt-in). RSI is not part of `full`, and a missing receipt does not enable it. It is installed only when named. `--research-components full,rsi` is not valid. Use `studio,usd,assistant,astra,rsi` to enable everything. Each explicit selection replaces the previous set. Omitting the option retains the deployed selection. Older installations default to the four standard components. For example, `--research-components studio,usd` enables those two components. An upgrade retains existing environments, data and account settings. The candidate installs and probes the selected runtimes before exchanging the release. A failed check restores the previous service set. **Settings → Devices & access** shows the published selection.

A research deployment normally requires an idle GPU. If another project is running independent Python GPU jobs, identify its physical directory explicitly. Run the same command with `--deploy` after reviewing `gpu_processes.exempt`, `gpu_processes.blocking` and `pending_work`. Each exempt PID must have its working directory and Python entry script inside that project. An ambiguous process, DOZO service, job or held DOZO lease still blocks publication. The deployment leaves external jobs running.

```bash
python3 scripts/deploy_project.py simulation --preflight --external-gpu-root /srv/experiments/other-training
```

With `rsi` installed, `pending_work` also holds the line `rsi: <n> lines active; run python -m dozo.robot_learning.rsi.cli --root <root> drain` while an RSI line is Running or Awaiting approval or a generation run is live, and `--deploy` refuses to continue. Run the `drain` command that line names on the research host. It admits no new generation: each line records its current one and waits. Repeat the preflight until `pending_work` lists no generation run, then deploy. The gateway of the new release removes the marker when it starts. To call off the release instead, run the same command with `undrain`. [RSI releases](rsi.en.md#code-changes-and-releases)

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
