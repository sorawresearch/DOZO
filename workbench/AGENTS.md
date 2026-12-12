# Workbench contributor guide

The [root guide](../AGENTS.md) applies throughout. These notes cover the signed-in React application under this directory and its browser fixtures. The server-side assistant worker and its dependencies belong to [dozo/assistant/runtime](../dozo/assistant/runtime).

## Place a UI change

- [src/routes.ts](src/routes.ts) defines page identity and navigation. [src/main.tsx](src/main.tsx) composes the shell and lazy pages. Keep a new page's data lifecycle and feature logic with its owner under [studio](src/studio), [research](src/research), [integrations](src/integrations), [access](src/access), [hardware](src/hardware), [spatial](src/spatial), [camera](src/camera), [simulation](src/simulation), [settings](src/settings) or [assistant](src/assistant). Put reusable interaction controls in [ui](src/ui).
- Use the existing select, suggestion input, prompt, chart and media controls when they fit. Preserve keyboard, focus, narrow-layout, close/reopen and detached-panel behavior for the surfaces you change. Use the existing site profile for polling and timeouts. [Configuration](../docs/configuration.en.md)
- [theme.css](src/theme.css) defines the single dark palette and compact tables. Ignore legacy theme and density fields. Keep browser clock and notification choices independent of the account's Home layout. Verify a saved legacy preference, an OS color change, keyboard use, mobile width and a reopened panel.
- Use [Charts.tsx](src/Charts.tsx) with uPlot for streaming telemetry. Use [ResearchPlot](src/ui/ResearchPlot.tsx) with lazy ECharts for study, comparison and assistant charts. Preserve missing samples, units, scale and accessible values. Reuse the chart instance across updates and release it on unmount.
- Preserve deep links and in-document navigation through [appNavigation.ts](src/appNavigation.ts). A dirty editor needs a discard decision before the draft can be lost through page navigation, account/workspace changes or closing the tab. Exercise each affected exit path and a stale-revision save.

## Handle session and data lifetime

- [auth.ts](src/auth.ts) supplies the session, active workspace and workspace-aware write headers. Derive controls from the effective capability. Every API change also needs the corresponding server-side ownership and role check.
- Reuse [responseCache.ts](src/responseCache.ts) for eligible reads. It shares concurrent requests, revalidates ETags and clears on identity or workspace changes. Cancel abandoned requests. Keep a late response from replacing newer data or entering another workspace.
- Every page and custom reader keeps its last successful same-scope value mounted through a refresh, a timeout or a failed decode. Apply the next successful result in place, including zero, false and empty lists. Clear protected content on access loss or confirmed deletion. Never use historical readiness to authorize an operation.
- Mount the page layout and table headers while the first authorized read is pending. Use the shared loading state with a real completed/total count only when the total is known. Read list metadata first, then fetch samples, recordings or detailed reports for the selected panel. Keep rendering independent panels during a temporary read failure.
- Keep [public loading states](src/ui/LoadingState.tsx) independent of the signed-in UI, site profile and session. Use `PanelPending` from [ui](src/ui/index.tsx) for a signed-in panel with its own retry. Test invalid bookmarks without any profile or API requests.
- Keep the assistant page and floating window consistent. Hold sends and forks until a model change is confirmed. Clear source details on access loss. Exercise delayed replies, conflicting saves, a conversation switch and keyboard submission.
- Keep static scene objects, the user's camera, and GPU buffers across telemetry updates. Apply changes only to the geometry, pose or marker that received new measurements. An access denial discards private measurements.
- Separate loading, empty, stale, failed and measured zero. Show units, capture times and measurement sources where they affect interpretation. Recover curves, recordings and task results from their server IDs after a fresh login. Store presentation preferences in the browser, except the Home layout, which follows the account and is stored on the research host.

## Verify through the operator's entry point

From the repository root, run `make build` for type checking and the sealed distribution. Run `make test-browser` for offline browser coverage. To iterate on integrations and cache handling, use the following checks.

```sh
PYTHONPATH=. python3 workbench/tests/settings_fixture.py --integrations-only
PYTHONPATH=. python3 workbench/tests/settings_fixture.py --entry-only
PYTHONPATH=. python3 workbench/tests/settings_fixture.py --panels-only
PYTHONPATH=. python3 workbench/tests/arena_fixture.py --assistant-only
node workbench/tests/response-cache.mjs
node workbench/tests/auth-observation-order.mjs
```

The [settings fixture](tests/settings_fixture.py) uses disposable identities and a local gateway. The [simulation fixture](tests/simulation_fixture.py) uses a temporary research root. Check changed screens through the same links, tabs and controls an operator uses, including reopening a saved record. Record native GPU or physical evidence separately when the feature depends on it.
