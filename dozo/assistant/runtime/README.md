# Assistant runtime maintenance

DOZO's production worker is built from the two exact versions in `dozo/assistant/runtime/package.json` and their npm integrity entries. The gateway owns the tool policy and storage. Keep integration changes in the worker adapter and exercise its JSON-lines protocol with the gateway.

## Track upstream

The **Research assistant upstream watch** workflow runs Mondays at 06:17 UTC on the default branch and supports manual runs. It compares npm's stable agent and provider SDKs with the GitHub release, compares the pinned release tag to the reviewed `piCommit` in the worker manifest and verifies the package manifests at that commit. The job summary shows the reviewed commit, candidate commit, package changes and Node engine. Changes produce a failed check with an explicit review annotation. Network or source verification failures also fail the job. The workflow has read-only repository permissions.

Run the same check from a checkout:

```sh
python3 dozo/assistant/runtime/upstream.py --watch
python3 -m unittest discover -s tests -p test_assistant_upstream.py
```

An exit code of 0 means the reviewed source matches the canonical release. Exit code 3 means a version or commit change requires review. Other nonzero exits indicate verification or connectivity failed. For the reviewed version alone, use `python3 dozo/assistant/runtime/upstream.py --checkout /tmp/dozo-assistant-reviewed` with a new destination.

DOZO pins both SDKs at **1.7.0**, commit `fb0fe823539f6d04850f6e34748c01f01f212e1f`. The worker uses Pi’s public `Agent`, `createModels`, provider factories and streaming APIs. Its Node.js floor is **22.19.0**. [Publisher release](https://github.com/earendil-works/pi/releases/tag/v1.7.0) · [Pinned SDK documentation](https://github.com/earendil-works/pi/blob/fb0fe823539f6d04850f6e34748c01f01f212e1f/packages/ai/README.md).

## Review an upgrade

Run these commands from a DOZO review branch. Each destination must be a new directory. The first command retrieves the stable tagged source for inspection. The second records the verified release commit, updates both SDK pins and resolves the npm lock. Both use the current publisher directly. Both commands leave the DOZO working tree untouched.

```sh
python3 dozo/assistant/runtime/upstream.py --checkout-latest /tmp/dozo-pi-source
python3 dozo/assistant/runtime/upstream.py --prepare-upgrade /tmp/dozo-pi-packages
```

Compare the revision printed by `--prepare-upgrade` with `git -C /tmp/dozo-pi-source rev-parse HEAD` so both reviews cover the same release. Compare the candidate manifest and lock with the reviewed files. After review, copy that pair into `dozo/assistant/runtime/`, compare `pi-LICENSE` with the new checkout’s root license, and update the Pi entry in `THIRD_PARTY.md`. If the Node requirement changes, update the [SDK floor](../node_version.py), the assistant profile, the installer’s fallback runtime, the CI floor and the paired operator manuals together. Adapt SDK exports and model calls in `ra-worker.mjs`. [Pi message projection](../pi_messages.py) translates SDK usage and message blocks into the stable DOZO transcript fields. The private replay message remains available for subsequent turns. The worker imports both SDKs directly from the official `@earendil-works` scope. The gateway supplies the model, workspace credential and allowed tools over stdin and retains ownership of tool execution, approval and transcripts.

```sh
npm --prefix dozo/assistant/runtime ci
npm --prefix dozo/assistant/runtime run build
python3 -m unittest discover -s tests -p 'test_assistant*.py'
python3 -m unittest discover -s tests -p test_world_assistant.py
python3 -m unittest discover -s web/tests -p test_ra_api.py
make test-browser
make check
```

Run the built bundle on supported Node releases before promoting the new pin. A candidate may introduce an incompatible API or engine. Release a tested DOZO revision through the regular staging and rollback process. Dependabot groups both SDKs. Regenerate the candidate manifest and lock when reviewing a version update so the source commit advances with the packages.
