# DOZO browser services

The research host serves the [DOZO workbench](../docs/workbench.en.md), sign-in and all browser requests on port 8765. Its React/TypeScript source lives in [workbench/src](../workbench/src). The research host serves simulation media locally and requests live observations from the Jetson device service at `192.0.2.11:8768`.

The native simulation preview and MuJoCo pages in this directory also support the simulation command-line workflows. The [source map](../docs/source-map.md) lists the collectors, capture process, browser and simulator boundaries.

The simulation page reads its compatible tasks and methods from `GET /api/sim/catalog`. New clients send both the preset and native task ID to `POST /api/launch`. `GET /api/runs/library` includes active, historical and trashed records. The operator can move a specific record to Trash or restore it. The archive retains its original logs, measurements and media. Collection, search, launch and recovery instructions are in the [English workbench guide](../docs/workbench.en.md) and [Chinese workbench guide](../docs/workbench.zh-CN.md).
