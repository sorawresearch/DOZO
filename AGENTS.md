# Working on DOZO

DOZO: An Open Platform for Physical AI Research, developed by CyPhAI Labs. One record runs from a hardware capture through simulation, data and training, then back to evaluation and a station deployment. The RTX research host serves the browser gateway, accounts, experiment records, simulation and training. The Jetson owns the physical workcell. Start here from any checkout. The [shared research guide](dozo/AGENTS.md), [workbench guide](workbench/AGENTS.md) and [Jetson guide](jetson/AGENTS.md) add instructions for those directories.

## Deploy the research platform

For an authorized release, verify the target in the site profile, then run `python3 scripts/deploy_project.py simulation --deploy` from the intended checkout. One command builds and installs the workbench, backend, agent worker, runtime dependencies and research services. For remote authentication, preflight, recovery and the release receipt, follow the [agent deployment guide](docs/agent-deployment.en.md). [Chinese installation runbook](docs/agent-deployment.zh-CN.md)

## Find the owner before editing

| If the change concerns | Start here | Boundary to preserve |
| --- | --- | --- |
| Observation, frame or projection | [dozo/core](dozo/core) | Keep shared types lightweight. A model sees the public state and named images. The evaluator owns the terminal verdict. |
| Simulator or scene | [dozo/simulation](dozo/simulation), [dozo/scenes](dozo/scenes), [simulation](simulation) | Share transport, scene revisions, capture and policy contracts in Python. Put engine-specific physics, rendering and host launchers under the engine or host directory. |
| Policy, learning method or evaluation | [agentic_robotics](dozo/robot_learning/policies/agentic_robotics), [vla](dozo/robot_learning/policies/vla), [world_action_model](dozo/robot_learning/world_models), [evaluation](dozo/robot_learning/evaluation) | Put a method in its track. Keep comparison protocols and metrics independent of the method being evaluated. Preserve the published module entry points. |
| Data, training or model artifacts | [dozo/data](dozo/data), [dozo/training](dozo/training) | The dataset catalog owns versions and splits. The queue or VLA run owns its job state. Link checkpoints, episodes, curves and replays back to their source IDs. |
| External models, datasets or algorithms | [dozo/hub](dozo/hub), [dozo/integrations](dozo/integrations), [examples/adapters](examples/adapters) | Hub imports yield pinned files. Standalone inference uses a versioned runtime and a validated manifest. Scene execution additionally needs a compatible action and observation binding. Follow the [integration contract](docs/integrations.en.md). |
| Registered studies and RSI | [study catalog](configs/robot_learning/studies.json), [RSI](dozo/robot_learning/rsi), [study execution](dozo/robot_learning/evaluation/study_runs.py) | Keep recipes, protocols and tests together. Pin the inputs and evaluator for each generation. |
| Identity, workspace resources or HTTP | [web](web) | Start with the [gateway](web/access_gateway.py), [capabilities](web/access_capabilities.py) and [resource scope](web/workspace_scope.py). Use the relevant domain handler and store. |
| Operator interface or devices | [workbench/src](workbench/src), [jetson/src](jetson/src) | React renders the server's state. Device services own measurements, calibration inputs and the control transport. |
| Configuration, packaging or evidence | [configs](configs), [scripts](scripts), [third_party](third_party), [verification](verification) | Edit authored sources or canonical profiles. Vendor gitlinks identify the reference versions. Dated verification records describe individual experiments. |

The import root is the repository root. Installed Python modules and profiles have different parents on the research host. Use [dozo/core/paths.py](dozo/core/paths.py). Use the dozo.robot_learning namespace for new track imports and commands. Use one canonical package for each feature. Update launchers, fixtures and consumers together. Keep recorded recipe IDs stable. Changes to shipped package data or launchers need an installed-layout check as well as a checkout test. [Architecture](docs/architecture.en.md) · [Release layout](scripts/stage_modules.py)

## Keep a change consistent end to end

- Trace a request from the normal entry point through authorization, the domain store or worker, and the response the operator sees. New resource types need a rule for listing, direct access, dependent objects, downloads and writes. Test a viewer, an editor and a different workspace when the change affects access.
- Keep the release study catalog free of workspace experiments. Register studies in the owning workspace. Put site RSI plug-ins in the installed host’s `configs/robot_learning/rsi.local.json`. Never commit local settings or experiment records as release defaults. Test an empty installation and an upgrade with pinned history.
- Put configurable defaults in the owning profile under `configs/`. Use the existing validator and revision mechanism. Document units, range, default, a realistic example and effects on existing records in both language editions. Preserve operator overrides, account state and existing passwords across releases. [Configuration reference](docs/configuration.en.md)
- Pin the inputs needed to replay a result. Record the scene or dataset version, split, model and runtime revision, task, seed, and evaluator where applicable. Include shape, dtype, axis order, units, reference frame and timestamp semantics at a new research boundary. For example, a scene recording pairs RGB `uint8[T,H,W,3]` with actions `[T,7]` under the [scene action schema](dozo/scenes/action_schema.py). The native dual-arm transition reader uses a different contract. [Research guide](docs/research.en.md)
- On a write that can be retried, interrupted or submitted concurrently, preserve ownership, revision and previous good data. Exercise the retry or conflict using a disposable root. File names, timestamps and browser state are insufficient identifiers for immutable artifacts.
- Check the expected revision inside the same transaction as a shared update. Reuse [record publication](dozo/core/records.py) for atomic JSON and streaming digests. Recheck access and identity before returning an artifact. The read-only command `python3 scripts/check_publications.py --root ROOT` lists incomplete grants for investigation. Keep logs scoped to a run or request. Preserve the last valid record and omit credentials and private payloads from failure reports.
- Use [service logging](dozo/core/service_logging.py) for gateway and training diagnostics. Configure it at process startup. Keep request IDs separate from job IDs and idempotency keys. Test concurrent read sharing with fresh per-request access checks. Verify standalone Studio imports outside the main runtime and open the listener before declaring it healthy.
- Use the workbench's single dark presentation and compact rows. Use uPlot for streaming telemetry and the shared ECharts component for research results. Follow the [UI guide](workbench/AGENTS.md) for loading, authorization and direct links.
- Use English for first-party files, including comments, interface text, link labels and examples. Reserve Chinese prose for the localized manuals and their translation catalog. Keep both editions current when operator behavior changes. Keep credentials, local overrides, model caches, raw private captures and build output out of commits.

## Choose verification that covers the change

For a production review, inspect ownership, imports, configuration, packaging, persistence and failure paths first. Reproduce issues with isolated fixtures, then have fresh reviewers try the complete workflow and direct module entry without prior findings. Check both desktop and narrow layouts. Repeat the relevant checks and independent trials after a fix. Record the source revision and distinguish a local build against a test service from a deployed release.

From the checkout root, initialize the pinned submodules on a new clone and run `make setup`. It installs the locked UI dependencies and creates `.venv` on the Python version in `.python-version` (3.12) with `requirements-dev.txt`. Python targets use `.venv` and refuse another minor version. Native simulator and model environments keep their own locks. The browser fixtures use local Chromium/Chrome. Some native tests also need CUDA, PyTorch, OpenUSD or Linux-specific transports. Report skips and the environment that ran each check.

```sh
git submodule update --init --recursive
make setup
make build
make check
make test-python
make test-browser
```

For a narrow change, start with its owning suite. `tests/` covers shared research code and release mechanics. `web/tests/` covers the HTTP, account and workspace layer. `jetson/tests/` uses disposable device inputs. Browser fixtures exercise flows in a temporary installation. Run the broader checks when changing a shared contract or preparing a release. A completed fixture, an archived native run and a new physical test are different pieces of evidence.

## Deliver and operate

Review the diff against the requested scope and preserve unrelated edits. Record tests, skips and observed failures. Keep repeatable measurements under [verification](verification) when an experiment calls for a record. For a requested release, follow the [operations guide](docs/project-operations.en.md), choose the requested role and compare the installed receipt with the intended revision. A documentation edit, a fixture run and a research-host release each have their own scope. Physical execution has a separate supervised workflow.
