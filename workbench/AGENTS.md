# Workbench contributor guide

The [root guide](../AGENTS.md) applies throughout. These notes cover the signed-in React application under this directory and its browser fixtures. The server-side assistant worker and its dependencies belong to [dozo/assistant/runtime](../dozo/assistant/runtime).

## Place a UI change

- [src/routes.ts](src/routes.ts) defines page identity and navigation. [src/main.tsx](src/main.tsx) composes the shell and lazy pages. Keep a new page's data lifecycle and feature logic with its owner under [studio](src/studio), [research](src/research), [integrations](src/integrations), [access](src/access), [hardware](src/hardware), [spatial](src/spatial), [camera](src/camera), [simulation](src/simulation), [settings](src/settings) or [assistant](src/assistant). Put reusable interaction controls in [ui](src/ui).
- Use the existing select, suggestion input, prompt, chart and media controls when they fit. Preserve keyboard, focus, narrow-layout, close/reopen and detached-panel behavior for the surfaces you change. Use the existing site profile for polling and timeouts. [Configuration](../docs/configuration.en.md)
- Preserve deep links and in-document navigation through [appNavigation.ts](src/appNavigation.ts). A dirty editor needs a discard decision before the draft can be lost through page navigation, account/workspace changes or closing the tab. Exercise each affected exit path and a stale-revision save.

## Handle session and data lifetime

- [auth.ts](src/auth.ts) supplies the session, active workspace and workspace-aware write headers. Derive controls from the effective capability. Every API change also needs the corresponding server-side ownership and role check.
- Reuse [responseCache.ts](src/responseCache.ts) for eligible reads. It shares concurrent requests, revalidates ETags and clears on identity or workspace changes. Cancel abandoned requests. Keep a late response from replacing newer data or entering another workspace.
- Every page and custom reader keeps its last successful same-scope value mounted through a refresh, a timeout or a failed decode. Apply the next successful result in place, including zero, false and empty lists. Clear protected content on access loss or confirmed deletion. Never use historical readiness to authorize an operation.
- Mount the page layout and table headers while the first authorized read is pending. Use the shared loading state with a real completed/total count only when the total is known. Read list metadata first, then fetch samples, recordings or detailed reports for the selected panel. Keep rendering independent panels during a temporary read failure.
- Keep static scene objects, the user's camera, and GPU buffers across telemetry updates. Apply changes only to the geometry, pose or marker that received new measurements. An access denial discards private measurements.
- Separate loading, empty, stale, failed and measured zero. Show units, capture times and measurement sources where they affect interpretation. Recover curves, recordings and task results from their server IDs after a fresh login. Store presentation preferences in the browser.

## Verify through the operator's entry point

From the repository root, run `make build` for type checking and the sealed distribution. Run `make test-browser PYTHON=python3` for offline browser coverage. To iterate on integrations and cache handling, use the following checks.

```sh
PYTHONPATH=. python3 workbench/tests/settings_fixture.py --integrations-only
node workbench/tests/response-cache.mjs
node workbench/tests/auth-observation-order.mjs
```

The [settings fixture](tests/settings_fixture.py) uses disposable identities and a local gateway. The [simulation fixture](tests/simulation_fixture.py) uses a temporary research root. Check changed screens through the same links, tabs and controls an operator uses, including reopening a saved record. Record native GPU or physical evidence separately when the feature depends on it.
