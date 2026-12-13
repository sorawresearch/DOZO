# Run a registered study

A study is a Python recipe that the Simulation Computer runs in ordered phases, for example a pilot, a development phase and a sealed phase. The **Studies** page starts a phase, follows its progress and shows the report the recipe wrote. Each run keeps its parameters, its parent runs, the code revision and a SHA-256 digest of every file it produced. The instructions below use DOZO's English navigation labels.

A launch with an unacknowledged response can be retried using the same `request_id` (16–96 letters, digits, underscores or hyphens). The gateway scopes it to the workspace, actor and operation. Repeating the same payload returns the reserved run ID. Changing a pinned request while reusing the key returns a conflict. The workbench keeps the key until a response arrives. After acknowledgement another launch creates a new experiment.

The code revision hashes the executed project sources and configuration. Installed runs also identify the active release receipt when available. The local recipe guard records the interpreter and installed runtime versions. If its supervisor disappears, it stops the owned recipe group before releasing the run and device leases. Historical UI-bundle revisions remain labeled in the run details.


A new workspace starts without experiments. Install your recipe on the host and select **Register a study** in [Studies](/workbench/#studies). The editor starts with one blank phase and no parameters. Define your own phases and add a seed only when your recipe uses one. On a later visit the page prefers a workspace study. A direct link opens the requested study or run.

## Run a phase and read its report

1. Choose your workspace and open [Studies](/workbench/#studies). With several registered studies, pick one in the header. The card states whether the study uses the research GPU. A CPU study runs with the GPU hidden from its process, so it can run beside a GPU job.
2. Each phase card shows the state of its latest run. **Run phase** opens the form. A phase that requires an earlier phase stays locked until that phase has a completed run in the same workspace.
3. Review the parameters. Every field shows its description, range, unit and default. Seeds are ordinary parameters, and the platform adds no randomness of its own. For a phase with a required phase, choose the run to build on. The form selects the eligible run you opened or the only eligible run. With several candidates and none selected, choose one explicitly. Select a run ID in a comparison to open its report. Start a dependent phase from that column to use that run as its parent. **Pinned** identifies inputs reported by the recipe that were not supplied as launch parameters. The CSV keeps these values in separate columns. Each **Parent** column gives the full run ID for that prerequisite phase.
4. Select **Start run**. The page opens the new run and keeps its ID in the address, so the link reopens the same record after a reload or a new sign-in. By default one run of a study is active per workspace. Other workspaces have their own allowance.
5. While the recipe runs, the run card shows the stage and the completed and total counts the recipe reports, and the machine it runs on with a link to [Compute](/workbench/?view=queue#compute). When registered machines accept studies, **Run on** in the form chooses the Simulation Computer, any free machine or a named one; see [Run studies on a registered machine](compute.en.md#run-studies-on-a-registered-machine). **Cancel run** stops the recipe and its child processes.
6. A completed run shows the recipe's headline, summary metrics with their intervals and sample counts, charts, tables, pinned inputs and stated limitations. **Files** lists every pinned file with its size and digest. **Log** shows the latest captured output and links to the available log. For remote logs above 64 MiB, check the segment lengths and the [location of the original on the agent](compute.en.md#run-studies-on-a-registered-machine). **Provenance** shows the module, interpreter, code revision and registry revision.

Starting and cancelling a run need editor access to the workspace. A viewer can read runs, reports and files. Runs of another workspace are not listed and cannot be opened, downloaded or used as a parent.

## Queue a run, run a sweep and compare runs

Use the same optional `request_id` when retrying a run or sweep after a lost response. Use 16–96 letters, digits, underscores or hyphens. Reusing it with different inputs conflicts. If preparation stops before every run is recorded, the dispatcher cancels the incomplete batch. Inspect it and start a new sweep.

The workbench keeps an unsaved note open if you decline to leave. A concurrent save returns HTTP 409. Copy the draft, cancel, then reopen the latest note to merge your edits.

**Queue a run.** While a run of the study is active in the workspace, the form offers **Queue this run**. The run is admitted as **Waiting** with its parameters and parents pinned, and starts by itself when the active run ends. **Cancel run** ends a waiting run at once.

**Run a sweep.** In the form choose **Sweep** and list values separated by commas in any parameter, for example `seed` 1, 2, 3 and `flips` 40, 200. Each combination becomes one ordinary run with its own parameters, parents, machine, report and pinned files, up to `limits.max_sweep_runs` (default 64) runs. **Run on** offers **Spread over free machines** (registered machines that can take a run, then the Simulation Computer), the Simulation Computer, or one machine. **Runs at once** (1 to 16) caps how many run together, and **Stop the sweep after** a number of failures cancels the runs that have not started (0 never stops early). The sweep card lists its runs in queue order with their machine and state; **Pause queue**, **Resume queue**, **Cancel waiting** and **Stop all** control it. A sweep's runs do not count against the study's one active run. The research gateway starts waiting runs, so a sweep started from the shell progresses while the gateway runs. Waiting runs appear in [Compute](/workbench/?view=queue#compute) as queued and **Not placed yet**.

**Compare runs.** Tick two to six runs in **Runs in this workspace** and select **Compare**. The URL reopens the selection. Differing parameters are highlighted. Each run keeps its metrics, intervals and notes. Charts with the same title and axes share a plot. The cross-run mean and 95% Student t interval require completed reports, a common phase, study definition, code revision, parent runs and matching non-seed parameters. Each distinct seed combination counts as one independent sample. Check that this assumption fits the study. A metric must use the same unit across runs. Missing measurements do not count toward its sample size. **Run again** fills the current form with the original parameters and parent runs. If a required parent is unavailable, explicitly choose a replacement. **Files** downloads the run's pinned files as one archive, each checked against its digest. **Export CSV** saves the individual measurements with their units. When starting a dependent phase, the form prefers the eligible parent you have open. Check its ID and parameters before starting.

**Notes.** On a run, **Notes → Edit** stores a note of up to 2000 characters and up to eight tags. Notes describe the run; they are not pinned and do not change its digests. Tags appear in the runs table.

## Register a study from the page

The **Registry** view lists the release's studies, read-only, and the studies this workspace registered. Each row shows the number of runs in the current workspace. Select **Only studies with runs in this workspace** to find prior work. Reloading keeps the filter and brings the study in view back into focus when available. Open a study and select **Workspace runs** to jump to the run list. Use the browser Back button to return to the filtered registry. A link to a missing study keeps its original address and offers a return to the registry. An editor selects **Register a study**, or **Edit** on a workspace study, and fills in the ID, title, recipe module, description, whether it is a GPU study and the optional GPU memory it needs, its phases (ID, title, the earlier phases it requires, description) and its parameters (name, type, default, range or choices, unit, the phases it applies to, description).

The first phase has no prerequisites. For each later phase, enter any required earlier phase IDs in **Requires**, separated by commas. Leave it blank to run the phase independently. A parameter’s **Phases** field accepts any listed phase ID once each. Leave it empty for all phases. Renaming or removing a phase rechecks every reference before saving.

**Check module** imports the module with the study interpreter and runs `python -m <module> --help`, which must mention `--phase`, `--out` and `--request`. The module must already be installed on the research host; for a run on a registered machine its package travels in the code bundle.

**Save revision N** stores a new revision. Every run pins the revision and the full entry it was admitted under, so revising a study never changes an earlier run or what its parameters meant. If someone else saved the study after you opened it, the save is refused; reload and edit again. **Archive** hides a study from new runs and keeps its revisions and runs; **Restore** brings it back. A workspace study cannot reuse a release study's ID, and a workspace has at most `limits.max_workspace_studies` (default 64) active studies. Workspace studies are kept in `var/dozo/studies/registry/<workspace>.json` and are part of the research backup.

## Take an RSI revision as an input

With the RSI component installed, a study parameter can have the type `rsi_revision`. Its default is always `""` and it has no range, choices or unit. Choose a revision ID (`rsi-rev-` and 32 hex characters) of a line in the active workspace. An empty value is refused with "Choose a revision for <name>." At admission the platform copies the revision's artifact into the run folder as `rsi-revision-<name>.json` and pins its SHA-256 in the run record's `inputs_sha256`. The run record also gains `rsi_inputs`, which maps each parameter name to `{"revision", "sha256", "line"}`, while `params` keeps the revision ID. A recipe reads the artifact from that file. If the file changes before the run closes, the run fails with `input_changed`.

A run that takes a revision runs on the Simulation Computer only: any placement other than `local` is refused with "RSI inputs run on the Simulation Computer." A revision of another workspace is refused. A sweep cannot take a revision, so start each run on its own. Studies that declare this type are listed and launchable only while RSI is installed, and a workspace cannot save such a study otherwise ("RSI is not installed."). The release registry still loads with RSI off. [Run RSI lines](rsi.en.md) describes the lines that hold revisions.

## Runs that RSI manages

The release study `rsi-generation` is started by RSI lines, never from Studies. Its runs appear on the Studies page like other runs, read-only, and the study is listed only while RSI is installed. An HTTP request to launch it returns HTTP 400 "This study is started by RSI." These runs cannot be cancelled or annotated from Studies either: the cancel request returns HTTP 400 "Cancel the RSI line instead." and the notes request HTTP 400 "This run is managed by RSI." Cancel or pause its line instead ([Run RSI lines](rsi.en.md)). Such a run record has an `owner` (`{"kind": "rsi", "line", "cap"}`) and an `inputs_sha256` map of the input files RSI placed in its folder, each fixed at admission. Runs with an owner do not count toward `limits.max_active_runs_per_study`, and RSI limits how many of its runs are active per workspace.

## How a run ends

| Outcome | State | Meaning |
| --- | --- | --- |
| `completed` | Completed | The recipe exited with status 0 and its report passed validation. Its files are pinned. |
| `cancelled` | Cancelled | An operator cancelled the run. Files written so far are kept and are not pinned. |
| `exit_code` | Failed | The recipe exited with a nonzero status. The exit status and log are kept. |
| `invalid_report` | Failed | The recipe exited with status 0 but wrote no report or a malformed one. The reason is shown in place of the report. |
| `timeout` | Failed | The run reached `limits.run_timeout_s`. |
| `supervisor_lost` | Failed | The supervising process stopped, for example after a host restart. Files written so far are kept. |
| `input_changed` | Failed | Studies checks each pinned input before local execution and again when it validates the results. A missing, replaced or changed input stops the recipe from starting or prevents its results from being accepted. |

A run that is still **Waiting** has not started; it has no outcome yet. A failed or cancelled run cannot be used as a parent. Start the phase again to get a new run. Earlier completed runs are never modified.

Before a phase starts, the platform rehashes every pinned file of each parent run. If a file is missing or changed, the phase is refused with a conflict and the parent run reports the same integrity error on download. Restore the file from a verified backup, or run the parent phase again.

## Prepare a workspace study definition

In a blank registration form, select **Load study JSON** and open a local JSON file up to 4 MiB with a single definition or a collection containing `{"studies":[...]}`. Choose one entry and select **Use draft**. Review the module and parameters before selecting **Save revision 1**. The file stays in the browser. Saving registers the chosen definition in the current workspace. Keep personal studies out of the release catalog. **Runs from unlisted studies** links to previous reports even after an upgrade removes a definition.

The [configuration reference](research-config.en.md#registered-studies) describes each field. This example requires your own installed recipe module.

```json
{
  "id": "coin-flip",
  "title": "Two-arm coin flip",
  "description": "Two seeded coins are flipped and their head rates compared.",
  "module": "my_package.coin_flip",
  "needs_gpu": false,
  "phases": [
    {"id": "pilot", "title": "Pilot", "description": "Flip both coins.", "requires": []},
    {"id": "confirm", "title": "Confirmation", "description": "Repeat on a fresh stream.", "requires": ["pilot"]}
  ],
  "parameters": [
    {"name": "seed", "type": "int", "default": 7, "min": 0, "max": 1000000, "doc": "Seed of the flip stream."},
    {"name": "flips", "type": "int", "default": 40, "min": 1, "max": 100000, "unit": "flips", "doc": "Flips per arm."}
  ]
}
```

The platform starts the recipe as `<python> -m <module> --phase <phase> --out <run folder> --request <run folder>/request.json`. The interpreter is `.mujoco-venv/bin/python` under the installation root when it exists. Otherwise it is the gateway's own interpreter. For local development set `DOZO_STUDY_PYTHON` to another interpreter before starting the gateway.

`request.json` contains `study_id`, `phase`, the validated `params` with defaults filled in, `parents` as a map from each required phase ID to the absolute folder of the chosen parent run, and `seed_note`. The recipe writes its files into the run folder.

- `progress.json` is optional and may be rewritten at any time. It holds `{"stage": "Development", "done": 12, "total": 64}`. `done` and `total` are counts of finished and planned units of work.
- `report.json` is required for a completed run. Its fields are `schema_version` (`1`), `study`, `phase`, `headline`, `summary`, `tables`, `series`, `pins` and `limitations`. All are required. Numbers must be finite.
  - `summary` rows have a `label` and a `value`, and may add `unit`, `ci_low`, `ci_high`, `n` and `note`. Use `null` for a value that was not measured. State the interval's confidence level in `note` or `limitations`.
  - `tables` rows have one cell per column. A cell is text, a number, true, false or `null`.
  - `series` charts have `title`, `x_label`, `y_label` and `lines`. A line has a `name` and `points`. A point is `[x, y]` or `[x, y, low, high]`. Shading spans consecutive points with both bounds in order. A vertical stroke marks a single interval. Open **Values and intervals** to inspect the original numbers. Toggle traces with their readings and use **SVG** to save the visible curves.
  - `pins` is a free-form object for seeds, simulator versions and configuration digests. `limitations` is a list of sentences.
- Any other regular file in the run folder is pinned with the report when the run completes. File names use letters, digits, `.`, `_` and `-`. Symbolic links are rejected.

Exit with status 0 only when the report is complete. A nonzero status marks the run as failed and keeps the log.

## HTTP interface

All routes need a signed-in session and the active workspace. The gateway checks your account, workspace and read access again before sending a file or archive. If access changes during preparation, refresh the page before retrying. Writes also need editor access, a same-origin request, the header `X-Workcell-Action: study` and the current catalog revision in `X-Dozo-Study-Config`. The catalog revision covers the release registry and the workspace's studies, so it changes when a workspace study is saved or archived. A missing revision returns HTTP 428 and a stale one returns HTTP 409.

| Route | Method | Result |
| --- | --- | --- |
| `/api/studies/catalog` | GET | Release and workspace studies (each with its `source`, and a workspace study's `revision`), limits, the catalog `revision`, the interpreter, registered machines and whether the caller may start runs. |
| `/api/studies/registry` | GET | The workspace's registered studies with their revisions, and the release study IDs. |
| `/api/studies/registry` | POST | `{"action": "save", "study", "base_revision"}` saves a revision (`base_revision` null for a new study), `{"action": "archive", "id", "archived", "base_revision"}` archives or restores, `{"action": "check", "module"}` runs the module checks. |
| `/api/studies/runs` | GET | Runs of the active workspace, newest first. `?study=<id>` filters by study. |
| `/api/studies/runs` | POST | Start a phase. Body: `{"study_id", "phase", "params", "parents": {"<phase id>": "<run id>"}, "placement"}`. `placement` is `local` (default), `auto`, `spread` or a machine ID from the catalog's `machines`. With `"queue": true` a run that cannot start now waits. Returns HTTP 202 with the run. |
| `/api/studies/sweeps` | GET | Sweeps of the workspace with their runs, newest first. `?study=<id>` filters by study. |
| `/api/studies/sweeps` | POST | Start a sweep. Body: a run's fields plus `"vary": {"<parameter>": [values]}`, `"max_parallel"` and `"stop_after_failures"`. Returns HTTP 202 with the sweep. |
| `/api/studies/sweeps/<sweep id>/<action>` | POST | `pause`, `resume`, `cancel` (the runs that have not started) or `stop` (also cancel the running ones). No body. |
| `/api/studies/runs/<run id>` | GET | The run record, latest progress, validated report or the validation error, pinned files and the end of the log. |
| `/api/studies/runs/<run id>/files/<name>` | GET | One pinned file, verified against its digest before the first byte is sent, or `log.txt`. |
| `/api/studies/runs/<run id>/cancel` | POST | Request cancellation. The request has no body. |
| `/api/studies/runs/<run id>/notes` | POST | `note`, `tags` and optional `base_revision` (0 for a new note): a note of up to 2000 characters and up to eight tags. |
| `/api/studies/runs/<run id>/archive.zip` | GET | Every pinned file of the run in one archive, each verified against its digest first. |

## Shell interface

On the research host, `python -m dozo.robot_learning.evaluation.study_cli --root <installation root>` runs the same admission, supervision and sealing without a browser. A run started from the shell appears on the **Studies** page, and a run started on the page can be read from the shell. The gateway's account and capability checks do not apply here: whoever can write the installation root can start a run. `--workspace` (default `local`) selects the workspace and `--actor` (default: the login name) is recorded on the run.

| Command | Result |
| --- | --- |
| `catalog` | Registered studies with their phases, parameters and the registry revision. |
| `launch <study> <phase> [--param name=value ...] [--parent <phase>=<run id> ...]` | Start a phase. Values are converted to the type the registry declares, so `--param flips=40` is sent as an integer. Prints the queued run. |
| `list [--study <id>]` | Runs of the workspace, newest first, one JSON line each with the latest progress. |
| `show <run id> [--log]` | State, progress, report headline and summary, and pinned file names. `--log` prints the end of the log instead. |
| `wait <run id> [--interval <seconds>]` | Block until the run ends. Exit status 0 for `completed`, 1 otherwise. Default interval 10 s. |
| `cancel <run id>` | Request cancellation. |

Example: `python -m dozo.robot_learning.evaluation.study_cli --root /srv/dozo launch my-study pilot --param seed=7`.
