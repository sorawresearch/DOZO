# Workbench contributor guide

The [root guide](../AGENTS.md) applies throughout. These notes cover the signed-in React application under this directory and its browser fixtures. The server-side assistant worker and its dependencies belong to [dozo/assistant/runtime](../dozo/assistant/runtime).

## Place a UI change

- [src/routes.ts](src/routes.ts) defines page identity and navigation. [src/main.tsx](src/main.tsx) composes the shell and signed-in pages. Keep a new page's data lifecycle and feature logic with its owner under [studio](src/studio), [research](src/research), [integrations](src/integrations), [access](src/access), [hardware](src/hardware), [spatial](src/spatial), [camera](src/camera), [simulation](src/simulation), [settings](src/settings) or [assistant](src/assistant). Put reusable interaction controls in [ui](src/ui).
- Use the existing select, suggestion input, prompt, chart and media controls when they fit. Preserve keyboard, focus, narrow-layout, close/reopen and detached-panel behavior for the surfaces you change. Use the existing site profile for polling and timeouts. [Configuration](../docs/configuration.en.md)
- Use the shared [Dialog](src/ui/index.tsx) for modal surfaces. It labels itself from its title, fades in, and starts focus on the first field or the first control of its body, never on Close. Only windows meant to be resized carry the [resize handle](src/ui/WindowResize.tsx): a wide Dialog without a footer gets it by default, `resizable` opts in or out, and forms, confirmations and the command palette go without. Keep action errors in [Toasts](src/ui/Toasts.tsx) and retry controls in the panel. Put validation under its field with `FieldError` and `invalidProps` from the shared UI: the message sits below the control, the control gets `aria-invalid` and `aria-describedby`, the submit button stays enabled, and focus moves to the first invalid field. Use [ConfirmAction](src/ui/ConfirmAction.tsx) or the workbench prompt for decisions. Await navigation and account changes before dismissing their source. Reserve the browser unload warning for leaving the document.
- Keep the workspace bar, sidebar and [page search](src/ui/PageSearch.tsx) on the same filtered routes. Keep sibling destinations in the sidebar and phone menu. Use page tabs only for views inside a destination. Show the workspace switcher only when the user has multiple memberships. Search lists the visible page and section labels, groups and their keywords first, then records the user can open: each opening reads the list APIs of the pages in the current navigation once, through the shared response cache, and drops a source that is denied or fails. Each record links to its page's deep link, or to the page's list when the record has none. Keep Escape and blur free of navigation, and send selections through the shared navigation guard. The avatar menu holds the account destinations and Sign out; the sidebar footer keeps only the device status. Keep the shortcut list in [KeyboardShortcuts](src/ui/KeyboardShortcuts.tsx) in step with the handlers.
- [theme.css](src/theme.css) defines the single Graphite palette. [Shared controls](src/ui/ui.css) own compact tables. Keep icon sizes in [Icon](src/ui/Icon.tsx) and chart dimensions in [useUiScale](src/ui/useUiScale.ts) aligned with the root font size. Check compact, standard and large windows as well as touch targets. Preserve the independent brand colors in [mark.css](src/ui/mark.css). Ignore legacy theme and density fields. Keep browser clock and notification choices independent of the account's Home layout. Verify a saved legacy preference, an OS color change, keyboard use, mobile width and a reopened panel.
- Use [Charts.tsx](src/Charts.tsx) with uPlot for streaming telemetry. Use the [shared UI](src/ui/index.tsx) export of [ResearchPlot](src/ui/ResearchPlot.tsx) with lazy ECharts for study, comparison and assistant charts. Preserve missing samples, units, scale and accessible values. Reuse the chart instance across updates and release it on unmount. Provide pointer and keyboard access to readings. For compact plots, use [ChartInspector](src/ui/ChartInspector.tsx) with stable sample identities so that polling cannot move a pinned reading to another sample.
- Preserve deep links and in-document navigation through [appNavigation.ts](src/appNavigation.ts). Keep shared readers mounted across sibling views. Test document identity and request counts when changing navigation. A dirty editor needs a discard decision before the draft can be lost through page navigation, account/workspace changes or closing the tab. Exercise each affected exit path and a stale-revision save.

## Terms

UI copy, toasts, the server messages the workbench shows and the operator manuals use one name for each thing. Route IDs, API fields, file names, CSS classes, config keys and Python identifiers keep their names. The [workbench manual](../docs/workbench.en.md#terms) carries the same list for operators.

| Write | For | Not |
| --- | --- | --- |
| Simulation Computer | The RTX research host: gateway, accounts, simulation and training | research host, RTX host, 3090 |
| Onboard Computer | The Jetson that runs the workcell | Jetson, workcell host |
| Scene editor | The scene authoring page | Scene Studio |
| World transfer | The capture, simulation and physical trial page | |
| Import from Hugging Face, Hugging Face imports | Pinned downloads under Integrations | Import from Hub, Hub imports |
| simulation run | A run listed under Run history; a Scene editor run is a scene recording | |
| training run | A run under Training → Manage runs | training job |
| evaluation | A benchmark run of a checkpoint | training |
| job | Any of the above on the Jobs page, and work a machine takes | |
| device | A camera, arm or sensor (Hardware → Devices) | My devices |
| machine | A computer that runs jobs (Compute) | device |
| Hardware status | The state of machines and devices: Hardware → Status and the sidebar popover | Device connections, device status |
| the assistant, Research assistant | The assistant and its page | RA |

Write American spelling: color, behavior, normalize, center, meter. Interpolate counts with `plural()` from [ui/plural.ts](src/ui/plural.ts) so one reads "1 device".

## Keep one visual system

[theme.css](src/theme.css) holds the tokens and [ui.css](src/ui/ui.css) the shared controls. Reuse them before adding a page rule.

- A page opens with `PageHeader`: the title (28 px, 24 px on a phone) at one position, an optional description line under it and the page tools on the right. A detail page adds a back link. No eyebrow above the title and no icon block beside it.
- Views of one page use underlined `PageTabs` (or `.line-tabs` links) under the header. `Segmented` is for filters and modes inside a view. A disabled option passes its reason through `reasons`.
- Buttons are 32 px, or 28 px with `.sm` in dense rows and cards; a phone keeps 40 px for a page's main action (`.lg`). A disabled button shows muted text on an outline; give it a `title` that says why when nothing beside it does.
- Text sizes come from 11, 12, 13, 14, 16, 20, 24 and 28 px: 24 px is for figures and the phone page title. Error and handbook titles share `--fs-display`, and the signed-out hero line has its own `--fs-hero`. Monospace is for IDs, numbers and code; a line that reads as words uses the text face, with `.tabular` when it carries counts.
- `--success`, `--warn`, `--danger` and `--info` mean a state and always come with a label or icon. Data series take `--series-1` to `--series-6` in that order; the order passes the adjacent color-vision checks and holds no status color. Keep any new palette to the same checks: adjacent series stay apart for common color-vision deficiencies and from the status hues.
- Each area keeps its own icon in [routes.ts](src/routes.ts); reuse the route's icon for links to that area. Disclosures use the interface chevron.
- Transitions use `--dur-fast` or `--dur-slow` with `--ease`. Reduced motion turns them off.

## Handle session and data lifetime

- [auth.ts](src/auth.ts) supplies the session, active workspace and workspace-aware write headers. Derive controls from the effective capability. Every API change also needs the corresponding server-side ownership and role check.
- Reuse [responseCache.ts](src/responseCache.ts) for eligible reads. It shares concurrent requests, revalidates ETags and clears on identity or workspace changes. Cancel abandoned requests. Keep a late response from replacing newer data or entering another workspace.
- Every page and custom reader keeps its last successful same-scope value mounted through a refresh, a timeout or a failed decode. Apply the next successful result in place, including zero, false and empty lists. Clear protected content on access loss or confirmed deletion. Never use historical readiness to authorize an operation.
- Import signed-in route layouts with [main.tsx](src/main.tsx). Load large renderers, playback controls and search engines inside their panels. Keep the public entry and access checks separate.
- Mount the page layout and table headers while the first authorized read is pending. Preserve filter input when the first response arrives and disable writes that require a verified record. Use the shared loading state with a real completed/total count only when the total is known. Read list metadata first, then fetch samples, recordings or detailed reports for the selected panel. Keep rendering independent panels during a temporary read failure.
- Keep [public loading states](src/ui/LoadingState.tsx) independent of the signed-in UI, site profile and session. Use `PanelPending` from [ui](src/ui/index.tsx) for a signed-in panel with its own retry. Test invalid bookmarks without any profile or API requests.
- Keep the assistant page and floating window consistent. Place the context ring, provider, model and effort beside Send inside the message field. Anchor a small nonmodal popover to each control without moving the draft. Use the latest matching model call for the usage ring and keep cumulative counts in the transcript. Preserve the draft on dismissal. List only usable providers and their enabled models in the composer. Keep setup in Assistant settings. One searchable list shows recent choices first and groups the rest by provider. A click saves the model at once. The effort levels and context limits below the list belong to the saved model and also apply at once. Keep Auto compatible with saved preferences. A personal context budget may omit older complete turns from a request while preserving the full transcript. Hold sends and forks until a model change is saved. Clear source details on access loss. Exercise delayed replies, conflicting saves, a conversation switch and keyboard submission.
- Automatically render the settled selection in the online asset library, including on open, paging and search. Keep the publisher image available, mark incomplete materials, and never install a package during preview. Verify the rendered textures and camera interaction, late replies, and authorization on reuse.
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
