# Contributing to DOZO

[Chinese edition](docs/contributing.zh-CN.md)

DOZO: An Open Platform for Physical AI Research. A contributor can run the scripted policy from a source checkout on a CPU. Start with the [local example](README.md#check-a-checkout) and the [source ownership table](AGENTS.md). The [architecture guide](docs/architecture.en.md) and its [Chinese edition](docs/architecture.zh-CN.md) explain how a capture moves through simulation, the three learning tracks, and a station deployment.

## Choose the owner

- Put a new method in one of the three packages under [dozo/robot_learning](dozo/robot_learning). Put simulator connections in [dozo/simulation](dozo/simulation), dataset contracts in [dozo/data](dozo/data) and shared job lifecycle logic in [dozo/training](dozo/training). Keep the evaluator independent of the policy it scores.
- Put algorithm profile defaults under [configs/robot_learning](configs/robot_learning). The [configuration guide](docs/configuration.en.md) identifies site settings, shared physics, model profiles and administrator overrides. Put sample observations in [examples](examples), keeping their source and terms with the files.
- Use English for code, identifiers, comments, UI and executable examples. Name Python modules and functions in snake_case. Use PascalCase for classes and React components and the existing use-prefixed convention for hooks. Update the English and Chinese operator guides when changing observable behavior.

## Extend the research assistant

Pi supplies the agent loop and provider SDK. DOZO owns the [worker adapter](dozo/assistant/runtime/ra-worker.mjs), the [message projection](dozo/assistant/pi_messages.py), the gateway, tool permissions and conversation storage. The worker accepts `init`, `tool_result` and `abort` as JSON lines and emits `delta`, `message`, `tool` and `end`. Check upstream releases or prepare candidate pins in an independent directory using the [runtime upgrade guide](dozo/assistant/runtime/README.md).

Register a tool with its schema and handler in [tools.py](dozo/assistant/tools.py) and its workspace default in the [assistant profile](configs/assistant/assistant.json). For a gateway tool, omit the local handler and dispatch the registered tool name against the authenticated scope in [ra_resources.py](web/ra_resources.py). Update the gateway, browser and tests together when changing the assistant contract. The settings endpoint accepts a single `changes` object with full values and a revision for each affected scope.

For an existing hosted provider, enable an ID returned by its catalog. A new hosted provider needs a profile entry with `kind`, `base_url`, `run_api` and `key_header`, a workspace default, and a compatible catalog. The [registry](dozo/assistant/registry.py) validates those fields and the `known` model facts. Record only levels, defaults and windows the provider publishes, and leave the rest `null` or empty. The worker never holds a key or provider URL. [routes.py](dozo/assistant/routes.py) resolves each turn to a route, and the [relay](dozo/assistant/relay.py) forwards the worker's request to the provider with the key. Plans run through [plans](dozo/assistant/plans) and local servers are detected by [local_servers.py](dozo/assistant/local_servers.py). Tests use loopback stub servers and fake command-line tools on `DOZO_RA_TOOL_PATH`, never a real key or the operator's Claude Code or Codex sign-in.

Edit the paired [assistant manuals](docs/research-assistant.en.md) for operator changes. The workbench handbook, public docs and standalone guides consume these chapters. Run `make refresh-guide` after editing a chapter, then exercise the assistant and handbook browser fixtures.

## Explain the scientific contract

For an observation or action, document the array shape, axes and units, coordinate frame, control interval, and handling of missing values wherever they affect interpretation. For example, the native dual-arm action has 14 entries. A scene demonstration contains a measured TCP displacement and a gripper label for one interval. These records support different research questions. Keep proposed controls, applied controls and measured outcomes distinguishable in code and tests.

Use comments to explain a non-obvious convention or decision, with the calculation or validation that enforces it. Describe defaults and overrides at the owner of the setting. Use immutable run IDs, dataset revisions and checkpoint IDs to connect steps. Schema names, saved recipe identifiers, CLI module paths and checkpoint loaders may outlive a release. Exercise a saved record and the public entry point when changing them.

## Check a change

Run the CPU checks from the checkout's root in an activated Python 3.12 environment.

```bash
git submodule update --init third_party/roarm_ws
uv pip install -r requirements-dev.txt
make lint PYTHON=python
make test-python PYTHON=python
```

The Python targets run on the minor version in `.python-version`, 3.12, and stop with a message under another version. Without `PYTHON`, they use the `.venv` that `make setup` creates.

The baseline algorithm tests use synthetic inputs. Some domain tests need optional native libraries and report skips when those runtimes are unavailable. Use `make setup` and `make test-browser` for the workbench and its disposable browser fixtures. The full overlay check needs the pinned upstream components and a built workbench. See the [project operations guide](docs/project-operations.en.md) for prerequisites. Record which validations actually ran and keep native simulator results and physical results distinct.

Review [third-party terms](THIRD_PARTY.md) before adding code, models, reference data or marks. Keep local settings, credentials, runtime outputs and private captures out of a source change. The original project code is distributed under the [Apache License 2.0](LICENSE).

## Prepare an independent source distribution

Review the files and submodule pins staged in Git, including any new source files. Keep installation profiles, provider secrets and experimental records in private storage. From the checkout, run `python3 scripts/export_public_source.py ../DOZO-public.bundle`. It copies the selected tree into a repository with one initial commit, checks a fresh clone, and leaves the checkout's branch and remotes untouched. Use `git clone ../DOZO-public.bundle DOZO-public` to inspect the distribution before publishing it to a new remote.
