# Run RSI lines

RSI (recursive self-improvement) improves one artifact, such as a supervisor's rule table, over a series of generations. A **line** holds the artifact's revisions and the settings it was started with. In each generation the line's current revision, the incumbent, handles a panel of development failures, a credit rule blames the rules that caused misses, a proposer edits the artifact, and a gate compares the candidate with the incumbent on paired development checks. The gate promotes the candidate, rejects it or skips it. Each generation runs as one ordinary run of the managed study `rsi-generation`, so it appears on the **Studies** page with its report and pinned files. The **RSI** page starts lines, follows them and takes an editor's decisions. The instructions below use DOZO's English navigation labels.

Every revision, generation record and approval is written once and kept. A promotion or a rollback adds a revision and never rewrites an earlier one. A line pins its plug-in entry, every setting with its defaults resolved, its seed and its stream key, so the same inputs replay the same generations on any installation. Line IDs have the form `rsi-line-` and 32 hex characters, revision IDs `rsi-rev-` and 32 hex characters. Records live under `var/dozo/rsi/<workspace>/<line id>/` and are part of the research backup.

## Turn the component on

RSI is an opt-in research component. It is not part of `full` and is installed only when `rsi` is named in `--research-components`, as described in [Build, test and release](project-operations.en.md#build-test-and-release). **Settings → Components** shows RSI as Installed or Not installed. The profile `configs/robot_learning/rsi.json` holds the limits, the line defaults, the plug-in entries and the gate defaults; every field is listed in [RSI configuration](research-config.en.md#rsi).

With the component off:

- the **RSI** navigation entry is absent and [RSI](/workbench/#rsi) shows the not-found page;
- every `/api/rsi/` route returns HTTP 404;
- the study `rsi-generation` is omitted from the Studies catalog, and a workspace study that declares an `rsi_revision` parameter disappears from the catalog and cannot be saved;
- the gateway starts no RSI driver, and `python -m dozo.robot_learning.rsi.cli` exits with status 2.

Records under `var/dozo/rsi/` stay on disk and in the research backup. They reappear when the component is switched on again, and a generation run that completed in the meantime is recorded then.

## Start a line

1. Choose your workspace and open [RSI](/workbench/#rsi). **Lines in this workspace** lists every line, including those that have ended.
2. Select **New line**. Under **What to improve**, choose a plug-in to reveal its settings. No plug-in is selected by default. Enter a **Title** of up to 120 characters.
3. Review the plug-in's parameters under **What to improve**. Each shows its range or choices, unit, default and description. The built-in **Example rule table** has one parameter, `difficulty`.
4. Under **How each generation improves it**, choose the **Credit rule**, **Proposer** and **Gate** among the cards the plug-in offers. Each gate value is marked with its default or **Required: no default**.
   - Credit rules. `outcome` charges every rule a case consulted and counts a failure when the deployed correction did not succeed. `forecast_miss` charges a rule for every readout that fell outside the forecast committed by a decision that consulted it. `random` picks an open rule at random. Ties go to the artifact's review priority.
   - Proposers. `single_rule` edits the rule that credit picks. Under `paired_sequential` it chooses the option the plug-in's predictor scores best on stored cases; otherwise it draws the option. `search` scores every artifact the grammar reaches with the predictor and puts the best one forward when its predicted gain reaches `min_predicted_gain`. Search allows at most 65,535 combinations, counting the option to leave each rule unchanged and excluding the all-unchanged result. A larger grammar stops before scoring. Narrow the grammar or use `single_rule`. Only the best `shortlist` candidates advance to full-library scoring, with earlier edits winning ties.
   - Gates. `paired_fixed` runs `promotion_cases` paired development checks and promotes when the candidate's verified rate exceeds the incumbent's by at least `gain_margin` and at most `healthy_loss_tolerance` of healthy starts go from pass to fail. Both values have no default and must be entered. `paired_sequential` needs a predictor. It adds paired checks one at a time, promotes at `accept`, rejects at `reject` and, when the checks run out, promotes at `final_accept`. On the last generation the gate uses the full panel and decides at `final_accept`. In earlier generations a promotion that stopped early is provisional, and the next generation rolls it back when the probability that it beats its parent falls to `rollback` or below. An adjustment that changes the incumbent ends any outstanding provisional check because later measurements belong to a different artifact. A candidate whose predicted gain is below `min_signal` prior standard deviations is skipped without a check.
5. Under **Who keeps the result**, choose the **Approval** mode. With **An editor approves** a promotion or an automatic rollback waits for an editor before it changes the current revision. With **Automatic** the gate's decision applies at once.
6. Under **Length and replay**, enter **Generations** (1 to `limits.max_generations`, default 8 in the form), **Seed** and **Stream key** (default `line_defaults.stream_key`). The same seed and stream key replay the same line.
7. Check the **This line** panel beside the form. It restates the choices in the order a generation runs them and lists each required gate value that is still empty. Select **Start line**. The page opens the new line and keeps its ID in the address (`?line=<id>#rsi`), so the link reopens it after a reload or a new sign-in.

The line pins the plug-in entry's digest, the profile revision and every setting. The case counts `ledger_cases`, `promotion_cases`, `library_cases`, `shortlist_cases`, `shortlist` and `min_predicted_gain` take the profile's `line_defaults`; an HTTP client may set them within the limits. A workspace holds at most `limits.max_lines_per_workspace` (default 32) lines that have not ended; a further line is refused with a conflict. At most `limits.max_active_lines_per_workspace` (default 4) lines of a workspace run a generation at once, and the other generation runs wait. A create request with an unacknowledged response can be retried with the same `request_id`, as on Studies.

## Read a line

The page opens with **Needs an editor**, one card for each line that awaits approval, is paused or has failed, with a link to answer it. Four tiles count the generation runs running against `limits.max_active_lines_per_workspace`, the lines waiting on an editor, the generations recorded and the promotions kept.

**Lines in this workspace** filters to All, Active, Needs an editor or Ended. Each row shows the line's **Title** and plug-in, its **State** with the detail (the pending promotion, the pause or failure reason), **Generations** as a track with one mark per planned generation and the completed count over the planned number, the **Current revision** with its kind, the **Last decision** (the gate outcome of the newest recorded generation, whatever the editor's verdict on it) and when it was **Updated**. The track marks a generation as promoted or approved, rejected, no change, rolled back, awaiting an editor, running or failed. A line whose records cannot be read stays in the list as **Unreadable** with the reason, and the other lines are unaffected.

Open a line to see:

- the header with its state, the reason when it is paused or failed, the plug-in, the approval mode, the credit rule, proposer and gate, and the actions an editor can take; **RSI** in the breadcrumb returns to the list;
- **Evolution**, the tree of the line described below, with the generation counter and the target executions spent;
- the pending approval card, when a generation waits for an editor. It shows the change from the current revision, the predicted gain, the paired checks of candidate and incumbent, and the gate probability against its threshold or the margin against `gain_margin`;
- the active generation run with its progress and a link to the run on Studies;
- **Current revision**, its rules in review priority, with the rule a pending approval would change marked;
- **Gain per generation**, the measured paired gain of each candidate with the proposer's forecast and its 95% interval, beside the count of each decision, the target executions and the mean forecast residual;
- **Generations**: one row per generation with its run, the candidate and the rules it changes, the predicted gain with its 95% interval, the measured paired result (candidate minus incumbent verified rate, with the counts), the gate probability, the target executions spent, the **Decision** (Promote, Reject, Skip, Roll back or No candidate, marked provisional when the promotion stopped early) and the **Verdict** (Automatic, Approved, Declined, Replaced by a rollback, or Awaiting approval);
- the calibration chart of predicted against observed deployment success over generations, with the mean forecast residual, when the plug-in has a predictor; Hover over a generation for the measured values and forecasts. A gap in the calibration curve means no reading was reported. A short mark on the baseline of the gain chart indicates a measured zero.
- **Credit** after the newest completed generation, one row per rule, highest score first;
- **Lineage**, newest first, each with its kind (Initial, Promoted, Approved, Rolled back or Adjusted after a rejection), generation, parent, the revision it restores, a download link and **Roll back to this revision**. The current revision is marked **Current**;
- **Settings**, with every pinned value, the plug-in and profile digests and the line ID, and **History**, with every state change, its actor and time.

The Studies credit preview shows at most 2,000 rows within a 2 MiB row budget. Long rule IDs are shortened to 400 characters with a digest suffix. Use `decision.json` for every original ID and score.

**The evolution tree.** The trunk runs left to right through the revision the line kept after each generation, from the initial revision. Each generation's candidate branches off the trunk: a promotion joins the trunk, and a rejected, declined or skipped candidate ends above it. Below the trunk, a fan shows the other edits the proposer scored with the predictor and did not put forward, best first and at most eight per generation: the rest of the `search` shortlist, or the other options of the rule `single_rule` selected. In a generation with no candidate, the fan holds the scored edits that stayed below `min_predicted_gain`. A rollback curves back to the revision it restores. A generation that awaits an editor or is running is drawn at the end of the trunk. Hover or focus a node to read its revision, change, forecast, paired result and verdict; a scored edit shows its change, forecast and rank against the chosen one. Select it, or press Enter or Space, to trace its path from the initial revision and mark its row in **Generations**; select it again to clear the trace. Only the generations recorded so far are drawn, and the rest of the plan is shown as a count. A proposer that drew its option without a predictor scores nothing, so its generations have no fan.

Starting a line and every action need editor access to the workspace. A viewer can read lines, generations and history and download revisions. Lines of another workspace are not listed and cannot be opened, downloaded or changed.

## Line states

| State | Meaning | Editor actions |
| --- | --- | --- |
| `running` | The driver admits the next generation run and records each finished one. | **Pause**, **Cancel** |
| `awaiting_approval` | Editor mode: a generation proposes a promotion or a rollback. No generation runs until an editor answers. | **Approve**, **Decline**, **Pause**, **Cancel**, **Roll back to this revision** |
| `paused` | An editor paused the line, a rollback ended a pending approval, or the code changed (`code_changed`). A generation run active at the pause is still recorded; nothing new is admitted. | **Resume**, **Cancel**, **Roll back to this revision** |
| `failed` | A generation run failed or was cancelled, or the driver could not admit or record a generation. The reason is shown. | **Retry**, **Cancel**, **Roll back to this revision** |
| `completed` | The line recorded its last generation, and its last pending approval was answered. | None |
| `cancelled` | An editor cancelled the line. Its active generation run was cancelled too. | None |

```text
running            --generation recorded----------> running, or completed after the last generation
paused with a run  --generation recorded----------> paused, with the approval pending when it awaits an editor
running            --promote or rollback, editor--> awaiting_approval
awaiting_approval  --approve or decline-----------> running, or completed after the last generation
running            --pause------------------------> paused
awaiting_approval  --pause------------------------> paused, approval still pending
paused             --resume-----------------------> running, or awaiting_approval with a pending approval
running, paused    --code changed-----------------> paused (code_changed)
running, paused    --run failed or cancelled------> failed
failed             --retry------------------------> running (same input, new run)
paused, failed     --rollback---------------------> same state, new current revision
awaiting_approval  --rollback---------------------> paused, pending approval cleared
any but completed or cancelled --cancel-----------> cancelled
```

An action the state does not allow is refused with "A line that is <state> cannot <action>." Every action carries the line revision `n` the editor read; if the line changed in between, the action is refused and the page offers **Reload**. A pause keeps the generation run that was active. The line records this run's result while paused and admits nothing until **Resume**. A result that awaits an editor stays pending until **Resume**, and a run that fails while the line is paused makes the line Failed with the run's reason.

## Approve, decline and roll back

**Editor mode.** When the gate promotes, the line becomes Awaiting approval and the card shows the candidate's digest, the changed rules, the predicted gain, the gate probability and the paired result. **Approve** makes the candidate the current revision (kind Approved). **Decline** keeps the current revision and records the edit as rejected; the next generation may adjust the incumbent through the plug-in's `after_reject`, which adds an Adjusted revision. When a provisional promotion fails its rollback check, the generation stops with the decision Roll back and proposes nothing. **Approve** then restores the parent as a new Rolled back revision, and **Decline** keeps the current revision. Each answer is written once to `approvals/<g>.json`; when another editor answered first, the action is refused with a conflict. A line paused while it awaited approval keeps the pending approval and returns to Awaiting approval on **Resume**. The exception is a rollback while it is paused: the rollback drops the pending approval, and **Resume** then goes to Running.

The driver pins the SHA-256 of the scored candidate or rollback target when recording a pending decision. **Approve** checks the exact bytes it will apply. A changed file leaves the approval and current revision untouched. Restore the original file from a verified backup before retrying. For older decisions without a digest in the line, approval verifies the original Studies run. If that evidence is unavailable, choose **Decline** or roll back to an existing revision.

If `decision.json` is missing or unreadable, an editor with a current view of the line can still **Decline** an unanswered proposal. Restore the original decision before continuing to the next generation. If approval was recorded before an interruption, retrying keeps the original editor on the receipt. When the approved artifact can no longer be verified, **Keep current revision and pause** records a rollback to the current artifact and preserves that receipt.

**Automatic mode.** A promotion applies when the generation is recorded. A failed rollback check restores the parent, and the same generation proposes and checks a new candidate.

**Roll back to this revision.** An editor can make an earlier revision of the line current again while the line is Paused, Awaiting approval or Failed and no generation run is active. A line that awaits approval, a failed line and a line paused for `code_changed` have no active run. A line paused during a generation keeps its run until the run ends; the line records the result while paused, and the rollback is available from then on. The rollback writes a new revision of kind Rolled back that names the revision it restores, so the history is kept. The next generation resets the ledger, the rejected edits and the provisional state and keeps the case library, because stored cases are evidence about the environment, not about the artifact that handled them. A rollback counts as a new attempt of the current generation, so the next generation is a new run with the new incumbent. After the rollback:

- a Paused line stays Paused until **Resume**;
- a Failed line stays Failed until **Retry**;
- a line that was Awaiting approval becomes Paused. The pending approval is cleared, its generation's verdict reads Replaced by a rollback, and the editor resumes the line.

Only revisions on the line's history can be restored. A revision written by a superseded generation run (see below) is refused with "That revision is not on this line."

## Code changes and releases

**Code changes.** A line pins its plug-in entry's digest when it is created, and the code revision of the executed sources and configuration each time a generation is admitted. Before the next admission the driver compares both with the current ones. If either changed, the line pauses with the reason `code_changed` instead of running on other code; it does not fail. A generation run that Studies ended with `code_changed`, because the sources changed while it ran, pauses the line the same way, and the next admission is a new run. **Resume** accepts the new code: it checks the line's settings against the current plug-in entry, pins the new digest and code revision, and continues. The history records the boundary. When the plug-in is no longer registered, or its parameters no longer accept the line's settings, **Resume** is refused and the line stays paused. Restore the entry or cancel the line.

**Releases.** Check `pending_work` with `python3 scripts/deploy_project.py simulation --preflight --root /srv/dozo --user dozo`. Use the same `--root`, `--user` and, if applicable, `--ssh-host` as the deployment command. If it requests an RSI drain, run the following on the research host, replacing `/srv/dozo` with the installation root.

```sh
ROOT=/srv/dozo
PYTHONPATH="$ROOT/runtime" "$ROOT/runtime/.venv/bin/python" -P -m dozo.robot_learning.rsi.cli --root "$ROOT" drain
```

The command waits for admissions already in progress to publish their Studies runs before writing `var/dozo/rsi/drain.json`. Lines can finish their current generation, and editors can still pause, resume and answer approvals. Repeat the preflight and wait for live runs to finish before deploying. **A gateway restart clears the marker.** If it restarts during preparation, drain again and repeat the preflight. A release that changes the code revision pauses each running line with `code_changed` before its next generation until an editor resumes it. After a crash, the driver can reconnect a line to its already published run during drain. An editor can then cancel the run from that line without reopening admission.

To cancel release preparation and admit new generations, run the following on the research host.

```sh
ROOT=/srv/dozo
PYTHONPATH="$ROOT/runtime" "$ROOT/runtime/.venv/bin/python" -P -m dozo.robot_learning.rsi.cli --root "$ROOT" undrain
```

## Generation runs on Studies

Each generation is one run of the release study `rsi-generation`, phase `generation`, with the parameters `line`, `generation` and `input_sha256`. The driver admits it on the Simulation Computer with an `owner` that names the line, and writes its inputs into the run folder before it starts, where they are pinned:

- `input.json` (`dozo.rsi.input.v1`): the line, workspace, generation, seed, stream key, plug-in entry and its digest, the loop settings, and the digests of the files below;
- `incumbent.json`, the current artifact, from the second generation on;
- `carried.json`, the state the previous generation carried: case library, credit ledger, forecast residuals, provisional promotion, rejected edits and pending decision;
- `previous-decision.json`, the previous generation's decision.

The recipe checks every digest before it imports the plug-in, runs the generation and writes `decision.json`, `next-carried.json`, `cases.jsonl`, the artifacts `initial.json`, `candidate.json`, `adjusted.json` or `rollback.json` when they exist, and a Studies report with the headline, the verified rates, the deployment success rate, the credit and gate tables and the limitations. Open the run from the line's **Generations** table. On Studies it is read-only, as described in [Runs that RSI manages](studies.en.md#runs-that-rsi-manages).

The run's request ID is derived from the line, the generation and the attempt, so a driver restarted between admitting a run and recording it finds the same run instead of starting a second one. When the run completes, the driver checks its pinned digests, the incumbent and every revision it implies before it writes anything, then copies the records into the line's store.

Before starting the next generation, the driver checks `carried.json` and `decision.json` against the output digests saved in the line history. Older entries need the original Studies run record for those digests. Restore missing or changed records from a verified backup before retrying. A manual rollback can proceed without the previous decision file.

| Path under `var/dozo/rsi/<workspace>/<line id>/` | Written | Content |
| --- | --- | --- |
| `line.json` | Replaced atomically under `line.lock`. Its revision `n` rises by one per write. | Settings, state, reason, current revision and digest, generation counter, active run, pending approval, attempts and history. |
| `revisions/<revision id>.json` | Write-once, read-only | The artifact and its SHA-256, parent, generation, kind (`initial`, `promote`, `approve`, `rollback` or `adjust`), decision, and `restored` for a rollback. |
| `generations/<g>/` | Write-once files of the run whose result the line recorded | `run.json` (the run ID), `input.json`, `decision.json`, `carried.json`, `cases.jsonl` and the artifacts. |
| `generations/<g>.superseded-<run id>/` | Moved aside, never removed | Records of an earlier run of generation `g` that the line did not record. |
| `approvals/<g>.json` | Write-once | `approve` or `decline`, the actor and the time. |

When a run fails or is cancelled, the line becomes Failed with the run's outcome as its reason, for example `exit_code` or `timeout` ([How a run ends](studies.en.md#how-a-run-ends)). The driver also fails a line with `integrity` when a record does not match its digest, `admission` when the next run cannot be admitted, or `driver` for another error while recording; the history entry carries the message. **Retry** admits a new run of the same generation. Its inputs are rebuilt from the line, so they are the same bytes unless a rollback or an accepted code change came in between.

If recording stopped part way and the line later records another run of the same generation, after a retry or a rollback, the earlier run's folder moves to `generations/<g>.superseded-<run id>/`. Nothing is deleted. Revisions that run wrote stay downloadable and are marked **Superseded**, but they are not on the line's history and cannot be restored or chosen as a study input on the page.

## Use a revision as a study input

A study run can pin any revision of a line in its workspace. Declare a parameter of type `rsi_revision`, and the Studies launch form offers a picker that lists, for each readable line, the revisions on its history with the current revision first; superseded revisions are not offered. The platform copies the artifact into the run folder and pins its digest, so a sealed evaluation of a revision runs as an ordinary study. The file name, placement on the Simulation Computer, sweeps and refusals are described in [Take an RSI revision as an input](studies.en.md#take-an-rsi-revision-as-an-input). To keep a revision outside DOZO, download it from the line's **Lineage** list; the file is checked against its SHA-256 before it is sent.

## HTTP interface

All routes need a signed-in session and the active workspace. While the component is off, every `/api/rsi/` route returns HTTP 404 `{"error": "Unknown research route."}`. Writes are `POST` requests and also need editor access, a same-origin request, the header `X-Workcell-Action: rsi` and the catalog `revision` in `X-Dozo-RSI-Config`. A missing catalog revision returns HTTP 428 and a stale one HTTP 409. An action on a line also needs the line's `n` as `base_revision` in the body: missing 428, stale 409. Errors are `{"error": message}`: 400 an invalid request or an action the line's state does not allow, 403 a viewer or a cross-origin request, 404 a line or revision in the address that this workspace does not hold (a rollback body that names a revision the line does not hold is a 400 "Choose a revision of this line."), 409 a stale revision, a reused request ID with another body, a full workspace or a record that does not match its digest, 503 unavailable storage.

| Route | Method | Result |
| --- | --- | --- |
| `/api/rsi/catalog` | GET | `revision` (send it as `X-Dozo-RSI-Config`), `workspace`, `can_edit`, `plugins` (the profile entries with their parameters, credit rules, proposers and gates), `gate_defaults`, `line_defaults` and `limits`. |
| `/api/rsi/lines` | GET | `{"lines": [row]}`, newest first, ended lines included. |
| `/api/rsi/lines` | POST | Create and start a line. Body: `plugin`, `title`, `credit`, `proposer`, `gate`, `approval` (`auto` or `editor`), `generations`, `seed`, and optionally `params`, `gate_params`, `request_id` and the `line_defaults` fields `stream_key`, `ledger_cases`, `promotion_cases`, `library_cases`, `shortlist_cases`, `shortlist` and `min_predicted_gain`. Returns HTTP 202 with the row. |
| `/api/rsi/lines/<line id>` | GET | `line` (the stored record with `settings`, `history`, `attempts` and `next_verdict`), `revisions`, `generations`, `active_run`, `pending`, `credit`, `gains` and `calibration`. |
| `/api/rsi/lines/<line id>/<action>` | POST | `pause`, `resume`, `cancel`, `approve`, `decline` or `retry` with `{"base_revision"}`, or `rollback` with `{"base_revision", "revision"}`. Returns HTTP 200 with the saved row. |
| `/api/rsi/lines/<line id>/revisions/<revision id>.json` | GET | The revision's canonical artifact JSON as a download, checked against its SHA-256 before the first byte is sent. `HEAD` returns the headers only. |

A row has `id`, `title`, `plugin`, `state`, `reason`, `generation` (completed generations), `generations` (planned), `approval`, `current`, `current_sha256`, `pending` (null or `{"generation", "kind", "sha256"}` with the kind `promote` or `rollback`), `active_run`, `n`, `created_by`, `created_at`, `updated_at`, `last_decision`, `revisions` (`{"id", "kind", "generation", "sha256", "superseded"}`) and `integrity_error`.

- `last_decision` is `{"generation", "outcome"}` of the newest generation result the line recorded, whatever the editor's verdict on it, or null before the first. The outcome is `promote`, `reject`, `skip`, `rollback` or `none`.
- `integrity_error` is null, or the message for a line whose records cannot be read. Such a row stays in the list with `revisions` empty; when `line.json` itself is unreadable its other fields are null and it sorts last. Its detail returns HTTP 409.
- In the detail, `revisions` are listed oldest first. `superseded` is true for a revision that cannot be reached from the current revision through `parent` and `restored` links.
- Each entry of `generations` has `generation`, `run` (the run named in the folder's `run.json`), `run_state` (its Studies state, null when the record is gone), `completed`, `verdict`, `decision` (the decision record `dozo.rsi.decision.v1` without `schema`, `replay` and `credit`) and `approval`. The decision's `considered` lists every edit the proposer scored on the whole library, best first, as `{changed, predicted_gain, standard_error}`; the chosen edit is the entry whose `changed` equals `proposal.changed`. Decisions recorded before the field existed have no `considered`. `completed` is true once the line has recorded the run's result. `verdict` is the verdict that settled the outcome: `auto` (automatic mode, or an outcome that needs no editor), `approve`, `decline`, `manual` (a rollback replaced it), or null while the generation awaits an editor or is not completed.
- `pending.sha256` is the digest of the artifact awaiting a verdict. `credit` is the newest credit table, highest score first. `gains` lists the predicted gain, its interval and the measured gain of each proposal. `calibration` holds the predicted and observed deployment success of each generation and the forecast residuals so far.

Generation runs are Studies runs. Read them through `/api/studies/runs/<run id>`.

## Shell interface

On the research host, use the installed interpreter and runtime path shown below to drive lines without the gateway. Anyone who can write the installation root can drive lines directly. Every command exits with status 2 when the component is absent.

| Command | Result |
| --- | --- |
| `step` | Run the driver's step once: record finished generation runs, move lines to their next state and admit the next generations, then start the waiting RSI generation runs that have room. Prints one line per event. Waiting runs of other studies are left to the gateway. |
| `drain` | Write `var/dozo/rsi/drain.json`. No new generation is admitted until `undrain` or the next gateway start. |
| `undrain` | Remove the marker. |
| `list [--workspace <id>]` | One JSON object per line, newest first, with `id`, `workspace`, `title`, `state`, `reason`, `generation`, `current`, `active_run`, `pending` and `generations`. Without `--workspace` it lists every workspace. |

For example, list the lines in the `local` workspace.

```sh
ROOT=/srv/dozo
PYTHONPATH="$ROOT/runtime" "$ROOT/runtime/.venv/bin/python" -P -m dozo.robot_learning.rsi.cli --root "$ROOT" list --workspace local
```

## Write a plug-in

A plug-in teaches RSI a new kind of artifact. Each entry in the site plug-in catalog names the improver module and states its credit rules, proposers, gates, predictor, GPU need and parameters ([RSI configuration](research-config.en.md#rsi)). The gateway reads only the entry. Only the generation's study process imports the module. Put a plug-in in its track under `dozo/robot_learning/`. The built-in [example plug-in](../dozo/robot_learning/rsi/example) is the worked example.

**The improver module** is the entry's `module`.

| Name | Contract |
| --- | --- |
| `ARTIFACT_KIND` | A non-empty string equal to the entry's `artifact_kind`, such as `"rule_table_v1"`. An artifact is a JSON object; its digest is the SHA-256 of its canonical JSON. |
| `initial(params)` | The first artifact of a line. `params` are the line's plug-in parameters. |
| `grammar(artifact)` | `{rule: [options]}`: the alternative options of each rule. |
| `apply(artifact, rule, option)` | A new artifact with one rule set to `option`. The input is not changed. |
| `environment(params, streams)` | The improver side of the environment (below). |
| `predictor(params)` | A predictor (below), or `None`. `search` and `paired_sequential` need one. |
| `CREDIT` | Tuple of the credit rules the plug-in supports. |
| `PROPOSERS` | Tuple of the proposers it supports, from `single_rule` and `search`. |
| `EVALUATOR` | Dotted path of the separate evaluator module, under `dozo.robot_learning.`. |
| `after_reject(incumbent, candidate)` | Optional. The incumbent adjusted after a rejection, or `None`. It becomes a revision of kind `adjust`. |
| `label(artifact)`, `priority(artifact)` | Optional. A short name, and the review order of rule names that breaks credit ties. Without `priority` the order is the sorted rule names. |

The entry must not claim credit rules or proposers the module does not support; the study process checks this when it loads the module.

**The environment** returned by `environment` has two methods and an optional third.

- `handle(artifact, key, streams)` handles the failure of development key `key` with `artifact` and returns a case with `deployment` null, or `None` when the key has no failure.
- `deploy(artifact, case, key, streams)` runs the later deployment of the correction the case submitted and returns `{"success": bool, "readings": list}`.
- `attach_deployment(case, deployment)` returns a new case with `deployment` stored and its readings added as `deployment` readouts of the decision that committed those forecasts. The loop calls it before charging the ledger, so `forecast_miss` sees deployment misses. Without it the loop only stores `case["deployment"]`.

A case follows `dozo.rsi.case.v1`. `consulted` is required. `pivotal`, `chosen` and `rival` are optional, and a credit rule that needs them refuses cases without them: `forecast_miss` needs `chosen` and `rival` on every readout. An `interval` is the list of bins a forecast allows, not a numeric range: `forecast_miss` tests membership (`value in interval`) and counts a miss when the readout's `value` is not in the chosen interval. For example `{"value": "high", "chosen": {"interval": ["low", "level"]}}` is a miss; a plug-in with numeric readings bins them before it records them.

```json
{
  "key": "ledger-g3-0017-9f3c21aa",
  "artifact": "SHA-256 of the artifact that handled the case",
  "decisions": [
    {"action": {}, "consulted": ["rule names"], "pivotal": ["rules whose removal changes the action"],
     "readouts": [{"stage": "attempt", "value": "a bin",
                   "chosen": {"interval": ["bins the forecast allows"]}, "rival": {"interval": ["bins"]}}]}
  ],
  "submitted": true,
  "deployment": {"success": true, "readings": []},
  "evidence": "plug-in specific, opaque to the loop, used by its predictor"
}
```

**The predictor** scores artifacts on stored cases without spending target executions. It has `replays_per_case` (an integer: the grid step of a case's mean is its inverse, which floors a zero prior variance), `gain(candidate, incumbent, library, streams)` returning the mean paired difference of candidate minus incumbent over the library and its standard error, `deployment(case, key, streams)` returning the forecast probability that the submitted correction succeeds when deployed, and `pool()` returning the number of stored cases behind the most recent gain. When an earlier edit makes a later option incompatible, `apply` may raise `dozo.robot_learning.rsi.proposers.IncompatibleEdit` to skip that combination. Errors on the first edit still stop the generation.

**The evaluator module** defines `development_check(artifact, key, streams, params)`. It returns `{"verified": bool, "healthy_before": [bool], "healthy_after": [bool], "executions": int}` for one artifact on `key`, or `None` when the key has no failure to assign. Whether a key has a failure must not depend on the artifact, so the incumbent and the candidate checked on the same key both return a row or both return `None`. `params` are the line's plug-in parameters, as for the environment.

**The improver and evaluator boundary.** The improver must never see evaluator-only state, such as a target's hidden mechanism. Both modules run in the generation's one process, but the loop passes only improver objects to credit rules, proposers and the predictor, and only the gate receives the evaluator module. The improver module's import graph must not reach its evaluator module or `dozo.robot_learning.rsi.gates`. `dozo.robot_learning.rsi.plugins.improver_imports` reads that graph from source: inside the plug-in's own package every import counts, including one inside a function; in other modules only imports that run at import time count; `if TYPE_CHECKING:` blocks are skipped; `importlib.import_module` is not followed. `tests/test_rsi_plugins.py` walks the improver of every entry in the profile and fails when the graph reaches either module.

**Replay.** Draw every random number from the stream factory `streams(purpose, *parts)`, never from a global generator. The loop binds it to `records.stream(seed, purpose, stream_key, generation, *parts)`, a `random.Random` seeded from the SHA-256 of the joined parts. Name a stream by its purpose and the key it belongs to, for example `streams("device", key)`, so the incumbent and the candidate checked on the same key see the same noise and the same seed and stream key replay the same line on any installation. The loop uses the purposes `ledger`, `promotion`, `select` and `propose` itself. The stream scheme and the carried state (library, ledger, residuals, provisional state, outcomes, rejected edits, an opaque `plugin_state` and the pending decision) are versioned as `dozo.rsi.replay.v1`; a change is a new version.

**A credit rule of the plug-in.** Register a `dozo.robot_learning.rsi.credit.CreditRule` with `credit.register` when the improver module is imported, name it in `CREDIT`, and list it in both `credit` and `plugin_credit` of the entry.

**Add a plug-in.**

1. Write the improver and evaluator modules in your track under `dozo/robot_learning/`.
2. On the installation host, add the entry to `plugins` in `configs/robot_learning/rsi.local.json` with `schema_version` set to `1`. Include every plug-in you intend to offer. Parameters use the Studies schema.
3. From the checkout containing your plug-in, point the test at the exact site file or a private copy. Replace `my_plugin` with the new entry's ID. The test requires that ID, loads each improver and evaluator, and checks the import boundary. The release tests use a separate copy of the shipped example.

   ```sh
   DOZO_TEST_RSI_CATALOG=/srv/dozo/configs/robot_learning/rsi.local.json \
   DOZO_TEST_RSI_PLUGIN=my_plugin PYTHONPATH=. \
     .venv/bin/python -m unittest tests.test_rsi_plugins.SiteCatalogTest
   ```

4. Deploy with the code. The release changes the code revision, so running lines pause with `code_changed` at their next generation.

**The example plug-in.** `dozo.robot_learning.rsi.example` is a rule-table supervisor (`rule_table_v1`) that repairs a tilted lift on a simulated target whose fault has one of two hidden explanations, an off-center payload or a tool offset. The artifact sets five rules, `preferred_explanation`, `check_other_side`, `on_miss`, `local_retest` and `submit_rule`, and keeps a review priority. The initial artifact assumes the payload explanation and never lifts from the other side, so its corrections fail whenever the hidden explanation is the tool. [`improver.py`](../dozo/robot_learning/rsi/example/improver.py) holds the artifact, the grammar, the environment, `after_reject` (which moves the rejected rules to the back of the review priority) and a closed-form predictor. [`evaluator.py`](../dozo/robot_learning/rsi/example/evaluator.py) holds `development_check`. [`target.py`](../dozo/robot_learning/rsi/example/target.py) simulates the robots; the improver reaches them only through `target.execute`, which returns readings, and a test checks that only the evaluator reads the hidden installation. Its cases carry forecasts but no `pivotal`. The `difficulty` parameter chooses `none` (no key fails), `default` or `hard`.

## Limits of this release

- RSI runs only in simulation, on the plug-in's own target. A revision reaches a physical station only through the supervised deployment workflow.
- The loop decides on development checks only. Evaluate a revision on sealed data as a separate study that takes it as an `rsi_revision` input.
- Generation runs execute on the Simulation Computer; they are not placed on registered machines.
- The proposers are `single_rule` and `search`. A plug-in cannot add its own proposer, and there is no language-model proposer yet.
- Sites can replace the plug-in list. Limits and defaults remain release values.
- The line form does not offer the case counts; set them over HTTP.
- Lines have no archive action. Ended lines stay listed and do not count toward `limits.max_lines_per_workspace`.
- A revision cannot yet be chosen as a policy on the **Simulation** page.
