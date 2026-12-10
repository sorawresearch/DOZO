# DOZO design

The workbench UI is built from the prototypes in [`prototype/`](prototype/). They are the visual source of truth: when a screen in `workbench/` and its prototype disagree, the prototype wins unless this file says otherwise.

- Live canvas: https://claude.ai/artifact/UdsRsscFzpWAg36DgK9FHk (private; share it from its Share menu).
- [`prototype/canvas.json`](prototype/canvas.json) lists every artboard, its page and its frame.
- Each `*.dc.html` file is one artboard. `Icon`, `Mark`, `Badge`, `Chart`, `Sidebar`, `ArenaMark` and `ArenaNav` are shared components that the other artboards import.

The `.dc.html` files run inside the Design canvas runtime, so open them through the canvas link rather than directly in a browser. To change a screen, edit it on the canvas, then copy the changed files back here in the same commit as the code change.

## Where each prototype lives in code

| Prototype | Code |
| --- | --- |
| `Main` (colours, type, shape) | `workbench/src/theme.css` |
| `Icons`, `Icon` | `workbench/src/ui/Icon.tsx` |
| `Logo`, `Mark` | `workbench/src/ui/Mark.tsx`, `workbench/src/dozo.svg` |
| `Components`, `Feedback`, `Badge`, `Chart` | `workbench/src/ui/` |
| `Sidebar`, `Mobile` | `workbench/src/ui/AppNav.tsx`, `workbench/src/routes.ts` |
| `Workcell`, `Panels`, `Depth` | `workbench/src/main.tsx`, `Scene.tsx`, `Camera.tsx`, `Charts.tsx` |
| `Simulation`, `Runs`, `RunDetail` | `workbench/src/Simulation.tsx`, `RunHistory.tsx`, `RunInsights.tsx` |
| `Data`, `DatasetBuilder`, `DatasetInspector`, `Annotate`, `Augment` | `workbench/src/research/` (data pages), `web/research_api.py` |
| `Training`, `Metrics`, `Job`, `Launch` | `workbench/src/research/Training*.tsx`, `Vla*.tsx`, `JobInspector.tsx` |
| `Benchmarks`, `Compare`, `Models` | `workbench/src/research/eval/` |
| `Settings` | `workbench/src/settings/SettingsPage.tsx` |
| `Login` | `workbench/src/Login.tsx`, `loginScene.ts`, `login.css`, `auth.ts`; accounts in `web/accounts.py` |
| `ArenaMatrix` (landing page), `ArenaFlow` (navigation map), `ArenaNav`, `ArenaColumns`, `ArenaImport`, `Arena`, `ArenaModel`, `ArenaCompare`, `ArenaSources`, `ArenaParts`, `ArenaMark` | `workbench/src/research/arena/`; registry `configs/model_arena/registry.json`; server `dozo/model_arena/leaderboards.py` |
| `RAChat` (full page), `RAWidget` (window on every page and launcher states), `RARender` (result renderers), `RASettings`, `RAFlow` (architecture), `RAIcon` (the RA robot mark: arm bot by default, antenna bot in Settings → Launcher; implemented in `workbench/src/assistant/RAMark.tsx`) | `workbench/src/assistant/`; worker `dozo/assistant/runtime/ra-worker.mjs`; server `web/ra_api.py`, `dozo/assistant/`; profile `configs/assistant/assistant.json` |
| `HWLibrary`, `HWAsset` (model with a standalone 3D view), `HWDevices` (live switches), `HWLive` (device states and Spatial), `HWSources`, `HWNav`; renders in `hw/` | Implemented in `workbench/src/hardware/HardwarePage.tsx`, `web/hardware_library.py` and `dozo/hardware/`. Device rows grouped by computer, the "Workcell live" master and Arm B diagnosis remain design only. |

## Values the prototypes show

Numbers, run IDs and task results in the prototypes are examples. The code always shows live values from the lab hosts and shows an empty or unavailable state when a value does not exist.
| `ErrorPage` (404 in the workbench), `Errors` (six full-page errors, motion key frames, rules, smaller failures); key frames in `err/`, scene source in `err/scenes/errorScenes.js` | Implemented in `workbench/src/errors/` (`ErrorPage`, `ErrorScene`, `errorScenes.ts`, `pages.tsx`). The workcell-offline and updating pages have no live trigger yet and are reachable with `?error-preview=` |
| `ComputeMachines`, `ComputeQueue`, `ComputeMachine`, `ComputeAdd` | Implemented in `workbench/src/compute/`, `web/compute_api.py` and `dozo/compute/` |
| `Studies`, `StudyRun` | Implemented in `workbench/src/research/studies/` |
| `WorldTransfer`, `SceneSim` (Scene Studio handover scope) | Implemented in `workbench/src/studio/WorldTransferDialog.tsx` and `SceneRuns.tsx`, `SceneGraspScore.tsx` |
| `ComputeJoin`, `ComputeMachineOps`, `ComputeUsage` (audit follow-ups) | Design only. The CA-trusted join command, machine rules and GPU memory placement are implemented; the guided steps, systemd unit, key rotation, removal of a busy machine and usage history are not yet |
| `StudySweep`, `StudyCompare`, `StudyRegister` | Implemented in `workbench/src/research/studies/` (`SweepPanel`, `CompareRuns`, `StudyRegistry`), `web/study_api.py` and `dozo/robot_learning/evaluation/` |
| `StudyRemote` | Placement by GPU memory and machine rules is implemented; dependency checks per machine and upload progress are design only |
| `RSI`, `RSILine`, `RSICreate` | `workbench/src/research/rsi/`; server `web/rsi_api.py` and `dozo/robot_learning/rsi/`. The list, the line detail with its evolution tree, and the new line dialog. The RSI entry is in `Sidebar` and the `improve` glyph in `Icon`. The RSI additions to `Studies` (the revision picker and the managed study), `StudyRun` ("Run by RSI line" and RSI inputs) and `Settings` (the RSI component row) are in code and not yet on those artboards |
| `SimGpuBusy`, `Notifications` | Design only |
