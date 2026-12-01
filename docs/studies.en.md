# Run a registered study

A study is a Python recipe that the research host runs in ordered phases, for example a pilot, a development phase and a sealed phase. The **Studies** page starts a phase, follows its progress and shows the report the recipe wrote. Each run keeps its parameters, its parent runs, the code revision and a SHA-256 digest of every file it produced. The instructions below use DOZO's English navigation labels.

## Run a phase and read its report

1. Choose your workspace and open [Studies](/workbench/#studies). With several registered studies, pick one in the header. The card states whether the study uses the research GPU. A CPU study runs with the GPU hidden from its process, so it can run beside a GPU job.
2. Each phase card shows the state of its latest run. **Run phase** opens the form. A phase that requires an earlier phase stays locked until that phase has a completed run in the same workspace.
3. Review the parameters. Every field shows its description, range, unit and default. Seeds are ordinary parameters, and the platform adds no randomness of its own. For a phase with a required phase, choose the run to build on. The latest completed run is preselected.
4. Select **Start run**. The page opens the new run and keeps its ID in the address, so the link reopens the same record after a reload or a new sign-in. By default one run of a study is active per workspace. Other workspaces have their own allowance.
5. While the recipe runs, the run card shows the stage and the completed and total counts the recipe reports, and the machine it runs on with a link to [Compute](/workbench/?view=queue#compute). When registered machines accept studies, **Run on** in the form chooses the Simulation Computer, any free machine or a named one; see [Run studies on a registered machine](compute.en.md#run-studies-on-a-registered-machine). **Cancel run** stops the recipe and its child processes.
6. A completed run shows the recipe's headline, summary metrics with their intervals and sample counts, charts, tables, pinned inputs and stated limitations. **Files** lists every pinned file with its size and digest. **Log** shows the end of the captured output and links to the full log. **Provenance** shows the module, interpreter, code revision and registry revision.

Starting and cancelling a run need editor access to the workspace. A viewer can read runs, reports and files. Runs of another workspace are not listed and cannot be opened, downloaded or used as a parent.

## How a run ends

| Outcome | State | Meaning |
| --- | --- | --- |
| `completed` | Completed | The recipe exited with status 0 and its report passed validation. Its files are pinned. |
| `cancelled` | Cancelled | An operator cancelled the run. Files written so far are kept and are not pinned. |
| `exit_code` | Failed | The recipe exited with a nonzero status. The exit status and log are kept. |
| `invalid_report` | Failed | The recipe exited with status 0 but wrote no report or a malformed one. The reason is shown in place of the report. |
| `timeout` | Failed | The run reached `limits.run_timeout_s`. |
| `supervisor_lost` | Failed | The supervising process stopped, for example after a host restart. Files written so far are kept. |

A failed or cancelled run cannot be used as a parent. Start the phase again to get a new run. Earlier completed runs are never modified.

Before a phase starts, the platform rehashes every pinned file of each parent run. If a file is missing or changed, the phase is refused with a conflict and the parent run reports the same integrity error on download. Restore the file from a verified backup, or run the parent phase again.

## Register a study

A study is listed in `configs/robot_learning/studies.json`. The [configuration reference](research-config.en.md#registered-studies) describes every field. A minimal entry looks like this.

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
  - `series` charts have `title`, `x_label`, `y_label` and `lines`. A line has a `name` and `points`. A point is `[x, y]` or `[x, y, low, high]`.
  - `pins` is a free-form object for seeds, simulator versions and configuration digests. `limitations` is a list of sentences.
- Any other regular file in the run folder is pinned with the report when the run completes. File names use letters, digits, `.`, `_` and `-`. Symbolic links are rejected.

Exit with status 0 only when the report is complete. A nonzero status marks the run as failed and keeps the log.

## HTTP interface

All routes need a signed-in session and the active workspace. Writes also need editor access, a same-origin request, the header `X-Workcell-Action: study` and the current registry revision in `X-Dozo-Study-Config`. A missing revision returns HTTP 428 and a stale one returns HTTP 409.

| Route | Method | Result |
| --- | --- | --- |
| `/api/studies/catalog` | GET | Registered studies, limits, the registry `revision`, the interpreter and whether the caller may start runs. |
| `/api/studies/runs` | GET | Runs of the active workspace, newest first. `?study=<id>` filters by study. |
| `/api/studies/runs` | POST | Start a phase. Body: `{"study_id", "phase", "params", "parents": {"<phase id>": "<run id>"}, "placement"}`. `placement` is `local` (default), `auto` or a machine ID from the catalog's `machines`. Returns HTTP 202 with the queued run. |
| `/api/studies/runs/<run id>` | GET | The run record, latest progress, validated report or the validation error, pinned files and the end of the log. |
| `/api/studies/runs/<run id>/files/<name>` | GET | One pinned file, verified against its digest before the first byte is sent, or `log.txt`. |
| `/api/studies/runs/<run id>/cancel` | POST | Request cancellation. The request has no body. |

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
