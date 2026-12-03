# Research workbench configuration


Open **Settings** in the sidebar or mobile menu. The modal keeps the active scene or training workspace open. In **Research defaults**, edit training, dataset, loader or refresh defaults and choose **Save changes**. The research host returns the saved revision. A concurrent save returns a conflict and preserves your draft for review. **Reload shared defaults** replaces that draft with the current values. Existing records keep their pinned settings. A workspace with an older revision offers **Reload workspace defaults** before you start another job.

**Preferences** controls the current browser's appearance, clock and notifications. These edits also require **Save changes**. Closing with the header, backdrop, Escape or Back offers **Keep editing** and **Discard changes**. **Devices & access** displays live status, configured endpoints and calibration.

The research service validates editable parameters against the installed limits and writes `configs/research/workbench.overrides.json` by atomic replacement. This file contains just the operator's differences from `workbench.json` and survives code deployments. The corresponding HTTP operation is `PUT /api/research/config` with action `settings` and the current `X-Dozo-Config` revision. An authorized browser can use either workstation entry point.

## Change a setting

For example, set `training.default_epochs` to `24` to prefill 24 epochs in new jobs. Keep the value at or below `training.max_epochs`. On the research host edit a copy in the same directory, then rename it over the operator file. Reload the page to review the new values. The HTTP service checks the complete file on its next request. A worker observing a changed revision releases its lease and its supervisor restarts with the new settings. A malformed configuration returns HTTP 503. Restore the previous valid file or correct the field reported in the service log.

Training stores the effective recipe, epochs, rate, dataset digest and parent job. A resumed job uses these recorded values even when the defaults have changed. A dataset retains the actual split of each source. Reusing identical source content and split assignments under the same name returns the original published version and provenance.

## Fields

Examples below are values in the shipped file. The server rejects duplicate keys, unsupported schema versions, unknown or missing fields, type errors, nonfinite values and inconsistent limits. Numerical model features, action units and compatibility IDs are versioned channel/recipe contracts.

| Field | Example | Effect |
| --- | --- | --- |
| `schema_version` | `1` | Settings format understood by the installed service. |
| `dataset.max_sources`, `max_name_length` | `256`, `100` | Maximum distinct runs per version and printable characters per dataset name. |
| `dataset.preview_page_size`, `max_preview_page_size` | `8`, `64` | Default sample rows in the inspector and maximum rows per preview response. |
| `dataset.capture_threads` | `4` | Concurrent capture threads shared by requests in one web process. |
| `dataset.validation_fraction` | `0.2` | Hold out the first fraction of unique episode hashes in sorted order, rounded down. With at least two unique episodes, reserve at least one for validation. One unique episode remains in training. |
| `training.default_recipe` | `state-transition-linear` | Preferred registry ID for a fresh job. An incompatible default falls back to the first compatible registered recipe. A fine-tune inherits the parent recipe. |
| `training.default_epochs`, `max_epochs` | `12`, `500` | Number of updates in a new job and the largest accepted count. |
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

## API clients and provenance

Read `GET /api/research/config`, review the desired inputs and copy `revision` into the `X-Dozo-Config` header on every dataset or training write, including cancel and retry. The usual operator, Origin and action-header checks also apply. A missing revision returns HTTP 428. A stale revision returns HTTP 409 before the operation can commit. Fetch and review the current configuration before submitting again. A stable request ID retains its original settings.

Each newly published dataset or submitted job records the configuration revision. Read `GET /api/research/config/<revision>` for its original settings. These snapshots are verified by SHA-256 and stored below `/opt/dozo/current/var/dozo/config/research/`. Include `var/dozo/config`, `var/dozo/datasets` and `var/dozo/training` together in a consistent backup. Records created before this feature have no configuration revision. Their original dataset splits, job parameters and checkpoint bytes remain available.

[Data and training operations](data-training.en.md) · [Chinese configuration reference](research-config.zh-CN.md)

## Registered studies

`configs/robot_learning/studies.json` lists the studies the **Studies** page can run and the limits that apply to every run. It is a release-owned file. Edit it in the source tree and deploy it with the code that contains the study module. The service reads the file again when it changes and gives it a new revision, the SHA-256 of its canonical JSON. Browsers and API clients send that revision in `X-Dozo-Study-Config` with every start or cancel. A malformed file makes the study routes return an error until it is corrected. The [study guide](studies.en.md) describes the page, the recipe process and the report.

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
| `limits.log_tail_bytes` | Bytes, at least 1 | `16384` | Size of the log excerpt returned with a run. The full log stays downloadable. |
| `limits.max_sweep_runs` | Runs, at least 1 | `64` | Most runs one sweep may start, the product of its listed values. For example 5 seeds × 2 flip counts is 10. Existing sweeps are unaffected. |
| `limits.max_workspace_studies` | Studies, at least 1 | `64` | Most active studies a workspace may register from the page. Archived studies do not count. Lowering it keeps existing studies. |
| `studies[].id` | Lowercase slug, 1 to 48 characters | — | Stable identifier stored in every run. Keep it when editing an entry. |
| `studies[].title`, `description` | Text, up to 120 and 1200 characters | — | Shown on the page. |
| `studies[].module` | Dotted Python module path | — | Module with a `__main__` entry, importable by the study interpreter. |
| `studies[].needs_gpu` | `true` or `false` | — | `true` reserves the research GPU for the run and exposes one card. `false` hides every card from the recipe. |
| `studies[].gpu_memory_gb` | Number, above 0 and at most 1024 | Absent | Optional, GPU studies only. Free memory the recipe needs on one GPU, in GB, for example `18`. Placement on a registered machine requires that much after the machine's reserve. Existing runs are unaffected. |
| `studies[].phases[]` | `id`, `title`, `description`, `requires` | — | Run order. `requires` lists earlier phase IDs whose completed run must be chosen as a parent. |
| `studies[].parameters[]` | `name`, `type`, `default`, `doc`, optional `unit` and `phases` | — | One form field. `type` is `int`, `float`, `string` or `choice`. Numbers need `min` and `max`. A choice needs `choices`. `phases` restricts the field to the listed phases. Omit it to offer the field in every phase. |

For example, `{"name": "histories", "type": "int", "default": 32, "min": 1, "max": 512, "unit": "histories", "doc": "Independent supervisor histories.", "phases": ["sealed"]}` offers a whole number from 1 to 512 on the sealed phase only and prefills 32. The shipped registry has an empty `studies` list.
