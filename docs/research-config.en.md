# Research workbench configuration


Open **Settings** in the sidebar or mobile menu. The modal keeps the active scene or training workspace open. Under **Site administration**, an administrator opens **Site defaults**, edits training, dataset, loader or refresh defaults and chooses **Save changes**. Workspace editors set their own workspace's training defaults in **Research defaults**. The Simulation Computer returns the saved revision. A concurrent save returns a conflict and preserves your draft for review. **Reload shared defaults** replaces that draft with the current values. Existing records keep their pinned settings. A workspace with an older revision offers **Reload workspace defaults** before you start another job.

Workspace defaults and shared defaults can be edited in the same window. **Save changes** applies workspace overrides first against the site revision you opened. If a later section fails, check the saved sections in the message and retry only the outstanding edits. A change in the account directory refreshes access without clearing unrelated drafts. A session or permission change can still close a protected editor.

The workbench uses a single dark palette and compact tables. Old theme and row density choices are ignored. **Preferences → Time zone** (UTC by default, or Local) sets how this browser writes every time in the workbench and also requires **Save changes**. Notifications are set on the Notifications page. Closing with the header, backdrop, Escape or Back offers **Keep editing** and **Discard changes**. **Devices & access** displays configured endpoints and calibration, and links to **Hardware → Status** for the live hardware status of machines and devices and device participation.

The research service validates editable parameters against the installed limits and writes `configs/research/workbench.overrides.json` by atomic replacement. This file contains just the operator's differences from `workbench.json` and survives code deployments. The corresponding HTTP operation is `PUT /api/research/config` with action `settings` and the current `X-Dozo-Config` revision. An authorized browser can use either workstation entry point.

## Change a setting

For example, set `training.default_epochs` to `24` to prefill 24 epochs in new training runs. Keep the value at or below `training.max_epochs`. On the research host edit a copy in the same directory, then rename it over the operator file. Reload the page to review the new values. The HTTP service checks the complete file on its next request. A worker observing a changed revision releases its lease and its supervisor restarts with the new settings. A malformed configuration returns HTTP 503. Restore the previous valid file or correct the field reported in the service log.

Training stores the effective recipe, epochs, rate, dataset digest and parent run. A resumed training run uses these recorded values even when the defaults have changed. A dataset retains the actual split of each source. Reusing identical source content and split assignments under the same name returns the original published version and provenance.

## Fields

Examples below are values in the shipped file. The server rejects duplicate keys, unsupported schema versions, unknown or missing fields, type errors, nonfinite values and inconsistent limits. Numerical model features, action units and compatibility IDs are versioned channel/recipe contracts.

| Field | Example | Effect |
| --- | --- | --- |
| `schema_version` | `1` | Settings format understood by the installed service. |
| `dataset.max_sources`, `max_name_length` | `256`, `100` | Maximum distinct runs per version and printable characters per dataset name. |
| `dataset.preview_page_size`, `max_preview_page_size` | `8`, `64` | Default sample rows in the inspector and maximum rows per preview response. |
| `dataset.capture_threads` | `4` | Concurrent capture threads shared by requests in one web process. |
| `dataset.validation_fraction` | `0.2` | Hold out the first fraction of unique episode hashes in sorted order, rounded down. With at least two unique episodes, reserve at least one for validation. One unique episode remains in training. |
| `training.default_recipe` | `state-transition-linear` | A new training run in the workbench uses this recipe only when available for the selected dataset. Otherwise choose a recipe. A direct API call that omits the recipe falls back to the first compatible numerical recipe. Fine-tuning inherits the parent recipe. |
| `training.default_epochs`, `max_epochs` | `12`, `500` | Number of updates in a new training run and the largest accepted count. |
| `training.default_learning_rate`, `finetune_learning_rate`, `max_learning_rate` | `0.03`, `0.01`, `1` | Initial values for training and fine-tuning and the highest accepted positive rate. |
| `training.workers` | `2` | Service process count and concurrent job limit. A standalone worker may request fewer processes. |
| `training.heartbeat_seconds`, `lease_seconds`, `idle_seconds` | `4`, `30`, `0.25` | Worker heartbeat interval, claim lifetime and maximum wait between queue checks. A local submission can wake the supervisor early. Heartbeat and idle intervals must be shorter than the lease. |
| `training.shutdown_grace_seconds` | `4` | Time for all child processes to close cooperatively. Keep this below the service stop timeout. |
| `training.jobs_per_page`, `max_jobs_per_page` | `100`, `1000` | Default and maximum number of recent records returned by the job list. |
| `loader.batch_size`, `max_batch_size` | `64`, `4096` | Default and maximum transitions in a PyTorch batch. |
| `loader.workers`, `max_workers` | `0`, `32` | Default and maximum PyTorch data-reading subprocesses per rank. Zero reads in the caller. |
| `loader.prefetch`, `max_prefetch`, `pin_memory` | `2`, `8`, `false` | Default/maximum prefetched batches per data worker and default use of pinned host memory. Prefetch applies when workers are enabled. |
| `api.max_body_bytes` | `131072` | Largest accepted research write request body in bytes. |
| `api.stream_chunk_bytes`, `spool_memory_bytes` | `65536`, `1048576` | Copy/hash block size and maximum in-memory verified export buffer. Larger exports spill to temporary disk. |
| `api.sqlite_timeout_seconds` | `10` | How long a database operation waits for a lock in the dataset catalog or job queue. |
| `ui.versions_poll_ms`, `sources_poll_ms` | `30000`, `60000` | Refresh intervals for version lists and eligible archive sources, in milliseconds. |
| `ui.jobs_poll_ms`, `detail_poll_ms` | `2500`, `60000` | Refresh intervals for live jobs and immutable dataset details, in milliseconds. |

The Simulation Computer publishes the effective `ui` intervals, including a saved operator override, in `/workbench/site.js` as `research_ui`. The data and training pages poll at those intervals from their first read, so they do not wait for `/api/research/workspace-defaults`. A change applies to a browser tab when it loads the workbench again.

## API clients and provenance

Read `GET /api/research/config`, review the desired inputs and copy `revision` into the `X-Dozo-Config` header on every dataset or training write, including cancel and retry. The usual operator, Origin and action-header checks also apply. A missing revision returns HTTP 428. A stale revision returns HTTP 409 before the operation can commit. Fetch and review the current configuration before submitting again. A stable request ID retains its original settings.

Each newly published dataset or submitted job records the configuration revision. Read `GET /api/research/config/<revision>` for its original settings. These snapshots are verified by SHA-256 and stored below `/opt/dozo/current/var/dozo/config/research/`. Include `var/dozo/config`, `var/dozo/datasets` and `var/dozo/training` together in a consistent backup. Records created before this feature have no configuration revision. Their original dataset splits, job parameters and checkpoint bytes remain available.

[Data and training operations](data-training.en.md) · [Chinese configuration reference](research-config.zh-CN.md)

## Registered studies

`configs/robot_learning/studies.json` contains run limits and the internal RSI generation handler. A new workspace starts with no user studies. Install the recipe module and use [Register a study](studies.en.md#register-a-study-from-the-page) in each workspace that needs it. The gateway stores revisions in `var/dozo/studies/registry/<workspace>.json`. Use the catalog revision returned by that workspace in `X-Dozo-Study-Config` when starting or cancelling runs. It covers both the release and the workspace registrations. A malformed registry must be corrected before use.

A run keeps the registry revision, the digest of its study entry and the limits it was admitted under. Changing or removing an entry leaves existing runs readable and their pinned files downloadable. A parent run from an earlier revision can still be chosen while its study ID and phase ID exist.

| Field | Unit and range | Shipped value | Effect |
| --- | --- | --- | --- |
| `schema_version` | `1` | `1` | Registry format understood by the installed service. |
| `limits.max_active_runs_per_study` | Runs, at least 1 | `1` | Queued or running runs of one study allowed in one workspace. A further start returns a conflict. |
| `limits.run_timeout_s` | Seconds, at least 1 | `86400` | Wall-time limit from admission. The supervisor stops the recipe and records `timeout`. For example, `7200` stops a run after two hours. |
| `limits.max_request_bytes` | Bytes, at least 1 | `65536` | Largest accepted start request body. |
| `limits.max_report_bytes` | Bytes, at least 1 | `4194304` | Largest `report.json` that is validated and shown. A larger report fails the run with `invalid_report`. |
| `limits.max_artifact_files` | Files, at least 1 | `512` | Most files one run may leave in its folder. More files fail the run. |
| `limits.max_string_chars` | Characters, at least 1 | `256` | Longest accepted value of a `string` parameter. |
| `limits.log_tail_bytes` | Bytes, at least 1 | `16384` | Log excerpt returned with a run. Agent 0.3.1 can reserve this much of the 64 MiB remote download for the final output, up to 32 MiB. For example, `32768` keeps the final 32 KiB. Existing runs keep their recorded limit. |
| `limits.max_sweep_runs` | Runs, at least 1 | `64` | Most runs one sweep may start, the product of its listed values. For example 5 seeds × 2 flip counts is 10. Existing sweeps are unaffected. |
| `limits.max_workspace_studies` | Studies, at least 1 | `64` | Most active studies a workspace may register from the page. Archived studies do not count. Lowering it keeps existing studies. |
| `studies[].id` | Lowercase slug, 1 to 48 characters | — | Stable identifier stored in every run. Keep it when editing an entry. |
| `studies[].title`, `description` | Text, up to 120 and 1200 characters | — | Shown on the page. |
| `studies[].module` | Dotted Python module path | — | Module with a `__main__` entry, importable by the study interpreter. |
| `studies[].needs_gpu` | `true` or `false` | — | `true` reserves the research GPU for the run and exposes one card. `false` hides every card from the recipe. |
| `studies[].gpu_memory_gb` | Number, above 0 and at most 1024 | Absent | Optional, GPU studies only. Free memory the recipe needs on one GPU, in GB, for example `18`. Placement on a registered machine requires that much after the machine's reserve. Existing runs are unaffected. |
| `studies[].phases[]` | `id`, `title`, `description`, `requires` | — | Run order. `requires` lists earlier phase IDs whose completed run must be chosen as a parent. |
| `studies[].parameters[]` | `name`, `type`, `default`, `doc`, optional `unit` and `phases` | — | One form field. `type` is `int`, `float`, `string`, `choice` or, with RSI installed, `rsi_revision`. An RSI revision has an empty default and no bounds, choices or unit. Numbers need `min` and `max`. A choice needs `choices`. `phases` restricts the field to the listed phases. Omit it to offer the field in every phase. |

For example, `{"name": "histories", "type": "int", "default": 32, "min": 1, "max": 512, "unit": "histories", "doc": "Independent supervisor histories.", "phases": ["sealed"]}` offers a whole number from 1 to 512 on the sealed phase only and prefills 32. The shipped registry lists one study, `rsi-generation`, which only the RSI driver launches (see below). It is omitted from the catalog while the RSI component is not installed.

## RSI

RSI (recursive self-improvement) is an opt-in research component. It is not part of `full` and is installed only when `rsi` is named in `--research-components`. With the component off, the RSI routes and navigation entry are absent and the `rsi-generation` study is omitted from the Studies catalog. [Run RSI lines](rsi.en.md) describes the lines, their states and the plug-in contract.

`configs/robot_learning/rsi.json` supplies limits, defaults and an optional example. To choose the plug-ins offered on one host, create `configs/robot_learning/rsi.local.json` in the installed configuration directory. It accepts exactly `schema_version` (integer `1`) and `plugins` (a complete replacement list using the fields below). For example, `{"schema_version":1,"plugins":[]}` prevents new lines until the site registers a plug-in. Without the file only the example is offered. No plug-in is preselected.

Replace the file atomically. Invalid entries block the catalog until corrected. The gateway rereads changes and hashes the effective profile for the catalog revision. Line creation may override each `line_defaults` value within the limits. Existing lines keep their settings. If their plug-in changes or disappears, they pause before another generation. Restore a compatible entry and review the line before resuming. Keep this file on the host and in its private backups.

`rsi-generation` is a managed study in `studies.json` with `"managed_by": "rsi"`. Only the RSI driver starts it. The Studies page lists its runs read-only, and an HTTP launch is refused. A workspace cannot register a study with `managed_by`, and it cannot reuse the ID `rsi-generation`. Its `generation` parameter has a maximum of `limits.max_generations - 1`, so change the two together.

| Field | Unit and range | Shipped value | Effect |
| --- | --- | --- | --- |
| `schema_version` | `1` | `1` | Profile format understood by the installed service. |
| `limits.max_lines_per_workspace` | Lines, at least 1 | `32` | Lines of one workspace that have not ended. Ended lines stay readable and do not count. A further line is refused. |
| `limits.max_active_lines_per_workspace` | Lines, from 1 to `max_lines_per_workspace` | `4` | Lines of one workspace that may run a generation at once. Others wait. For example `2` runs two lines at a time. |
| `limits.max_generations` | Generations, at least 1 | `64` | Generations one line may run. Existing lines keep the value they were created with. |
| `limits.max_ledger_cases` | Cases, at least 1 | `64` | Failure keys one generation collects to charge the credit ledger. A larger value gives credit more evidence and costs more target executions. |
| `limits.max_promotion_cases` | Cases, at least 1 | `64` | Most paired development checks one generation spends to decide on a candidate. |
| `limits.max_library_cases` | Cases, at least 1 | `64` | Most cases a line's case library keeps for replay. |
| `line_defaults.stream_key` | Integer, at least 0 | `0` | Replay stream a new line draws from, together with its seed. Change it to rerun a line with fresh random draws. |
| `line_defaults.ledger_cases` | Cases, from 1 to `limits.max_ledger_cases` | `12` | Failure keys one generation collects for the credit ledger. A create request may override it within the limit. |
| `line_defaults.promotion_cases` | Cases, from 1 to `limits.max_promotion_cases` | `24` | Paired development checks one generation spends on a candidate. |
| `line_defaults.library_cases` | Cases, from 1 to `limits.max_library_cases` | `48` | Cases a line's library keeps for replay. |
| `line_defaults.shortlist_cases` | Cases, from 1 to `limits.max_library_cases` | `12` | Stored cases the `search` proposer scores each candidate on. |
| `line_defaults.shortlist` | Candidates, at least 1 | `8` | Candidates the `search` proposer keeps after scoring. |
| `line_defaults.min_predicted_gain` | Rate difference, at least 0 | `0.02` | Least predicted gain for the `search` proposer to put a candidate forward. For example `0.05` is stricter. |
| `plugins[].id` | Lowercase slug, 1 to 48 characters | `example` | Stable identifier stored in every line. Keep it when editing an entry. |
| `plugins[].title`, `description` | Text, up to 120 and 1200 characters | — | Shown when a line is created. |
| `plugins[].module` | Dotted module path under `dozo.robot_learning.` | `dozo.robot_learning.rsi.example.improver` | The improver module. The profile check never imports it. The study process imports it and checks it against the entry. |
| `plugins[].artifact_kind` | Lowercase name | `rule_table_v1` | The kind of artifact a line improves. It must equal the module's `ARTIFACT_KIND`. |
| `plugins[].credit` | Names | `outcome`, `forecast_miss`, `random` | Credit rules a line may choose. Each is built in (`outcome`, `forecast_miss`, `random`) or listed in `plugin_credit`. |
| `plugins[].plugin_credit` | Names, optional | Absent | Credit rules the plug-in module itself defines. The study process confirms them when it loads the module. |
| `plugins[].proposers` | Names | `single_rule`, `search` | Proposers a line may choose. The module must support each. |
| `plugins[].gates` | `paired_fixed`, `paired_sequential` | both | Gates a line may choose. |
| `plugins[].predictor` | `true` or `false` | `true` | Whether the plug-in scores artifacts on stored cases. `paired_sequential` requires `true`. |
| `plugins[].needs_gpu`, `gpu_memory_gb` | `false`; `0`, optional | `false`, `0` | RSI plug-ins run without a GPU lease in this release, so `needs_gpu` must be `false` and `gpu_memory_gb` absent or `0`. The profile check refuses `needs_gpu: true` with "RSI plug-ins run without a GPU lease in this release; set needs_gpu to false." |
| `plugins[].parameters[]` | As `studies[].parameters[]` without `phases` | — | One line setting. `type` is `int`, `float`, `string` or `choice`, with `min` and `max` or `choices`. The shipped `difficulty` is a choice of `none`, `default` and `hard`, default `default`. |
| `gate_defaults.paired_fixed.gain_margin` | Rate difference, number or `null` | `null` | Minimum difference between candidate and incumbent verified rates over assigned cases. For example, 0.05 means five percentage points. `null` means the line form must supply it. |
| `gate_defaults.paired_fixed.healthy_loss_tolerance` | Fraction, at least 0, or `null` | `null` | Maximum pass-to-fail count divided by all paired healthy starts. `null` means the line form must supply it. |
| `gate_defaults.paired_sequential.accept` | Probability, above `reject` and below 1 | `0.95` | Posterior probability of a positive gain at which the test stops early and promotes. |
| `gate_defaults.paired_sequential.reject` | Probability, above 0 and below `accept` | `0.05` | Posterior probability below which the test stops early and rejects. |
| `gate_defaults.paired_sequential.final_accept` | Probability, above 0 and below 1 | `0.8` | Posterior probability needed to promote when the cases run out without an early stop. |
| `gate_defaults.paired_sequential.rollback` | Probability, above 0 and below 1 | `0.2` | A provisional artifact is rolled back when the probability that it beats the one it replaced falls to `rollback` or below. For example `0.1` rolls back less often. |
| `gate_defaults.paired_sequential.min_signal` | Prior standard deviations, at least 0 | `1.0` | A candidate is tested only when its predicted gain reaches this many prior standard deviations. `0` tests every candidate. |
| `gate_defaults.paired_sequential.outcome_variance_floor` | Variance, above 0 | `0.05` | Lower bound on the variance of paired differences, so a few identical outcomes do not look certain. |
| `gate_defaults.paired_sequential.untrusted_bias` | Rate difference, at least 0 | `0.5` | Forecast bias assumed before enough deployment residuals exist. Larger values make the prior more cautious. |
| `gate_defaults.paired_sequential.healthy_loss_tolerance` | Fraction, at least 0 | `0.0` | Maximum pass-to-fail count divided by previously passing healthy starts. For example, `0.05` allows one failure among twenty previous passes. |

In **New line**, invalid generations, seeds or gate settings disable **Start line**. A healthy loss tolerance above 1 allows every loss. The form warns about this because 3% is entered as 0.03. The browser accepts whole-number seeds from −9007199254740991 to 9007199254740991. Review the pinned gate values in the summary, especially a negative gain or one beyond a full rate difference. Existing profiles keep their saved values.

For example, raising `gate_defaults.paired_sequential.accept` to `0.97` makes the gate stop early less often. It changes new lines only, because a running line keeps the gate settings it was created with.
