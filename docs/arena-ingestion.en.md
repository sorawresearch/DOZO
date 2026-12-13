# Import evidence and external evaluations

The default Arena matrix includes ready workspace model imports and active algorithm registrations. A model without a public leaderboard identity has its own row for its pinned Hugging Face revision or adapter version. Its cells remain empty until a workspace editor maps a result to that exact row. Open the row to see its origin and any mapped scores. **Has a result** filters the matrix to scored entries.

In **Model arena → Sources → Import**, select the workspace that should own the evidence. Editors can read sources, archive papers, publish comparison columns and review external results. Workspace members can inspect saved results and download their evidence. Personal column selections control which boards appear in the matrix.

## Compare published results

Select two to four models in **Overview** and open **Compare**. A grouped row uses the base model's summary score if available, then the highest reported variant score. The card links to the evaluated variant. Each suite on that card uses the same checkpoint. Specifications and hardware estimates describe the selected model. For exact checkpoints, enable **Variants as rows** or start from **Leaderboards**.

Under **Suite by suite**, switch from **Points** to **Heatmap** to compare verified reference scores from 0 to 100. Percentages and points use separate grids. A dash marks an unavailable or incomparable result. Select a number for its source. In **Leaderboards**, use **Scores by memory budget** to compare model scores against memory on a logarithmic axis. Open **View chart data** for exact values and sources.

**Hardware fit** compares each model's memory needs with two reference budgets. The [Arena registry](../configs/model_arena/registry.json) sets `computers.simulation.capacity_gib` to 24 GiB of dedicated GPU memory and `computers.onboard.capacity_gib` to 64 GiB of shared memory. Both values must be positive. For example, setting the GPU budget to 48 GiB updates the fit indicators and filters after the gateway restarts. Published scores, training requirements and saved runs stay unchanged. Open **Compute** to inspect the machines at your site and their current usage.

Compare opens the benchmark with the most verified reference results for the selection. Reported coverage and column order break ties. Choosing a benchmark or opening a link that names one keeps that benchmark selected. The **Compare** tab restores the selection and explicit benchmark after a visit to Sources. **Copy link** includes both.

A shared leaderboard link keeps the tracked or full model list for that view without saving a preference for the reader. The workspace and its current measurements still determine the rows. The number after the slash counts ranked entries. **Publisher** uses the full official board. **Arena** counts scored rows before search and filters. Overview groups variants by default and Leaderboards counts each checkpoint separately. **Same protocol only** restricts Arena ranks to verified reference scores. Compare uses this restriction for Arena ranks across the current model list and considers only selected reference results for each suite verdict. A **≠** marks another protocol.

Opening a published score or column heading in **Overview** carries the rank setting into **Leaderboards**. On a phone, swipe across the **Overview** matrix beside the pinned model names. **Leaderboards** groups the published scores and their units under each model. Tap a metric above the list to sort or a score to open its source. A missing parameter count appears as **Not stated** without a provenance badge.

**Needs attention** totals pending changes, scores without verified evidence and unreachable sources. The badge on **Sources** counts only changes awaiting review.

If a source changes or becomes unreachable, Compare flags the saved evidence and links to the highlighted row in **Sources → All sources**. **No live version** means no version has been recorded from a live check. **Saved scores available** identifies results you can still inspect. Check the edition or evidence date on the card. In **Sources**, the name stays visible as you scroll to the revision and retry controls.

## Import a leaderboard or paper

1. Choose **Link** for a public HTTPS leaderboard, Hugging Face Space, structured export, DOI landing page or arXiv paper. Choose **Upload CSV, JSON or PDF** for a local copy and supply its publisher citation URL. A PDF file and its publisher URL can refer to different locations, for example a downloaded article and its DOI.
2. Select **Read source**. The Simulation Computer retrieves the source and parses it in the background. You can close the browser. **Recent source reads** reopens a retained job, including failed reads and their messages. The latest 12 jobs per workspace are retained by default.
3. For a paper, choose the table using the caption, page, preview and column names. Switching tables uses the same downloaded bytes. A PDF shows the actual table region. For a scan, article without tables or DOI landing page, use **Save citation and document** to keep the retrieved document. Supply a public or uploaded full-text PDF if the publisher landing page lacks the results. There is no OCR or publisher login. The **Paper library** lists the media type so you can distinguish an HTML landing page from a full-text PDF.
4. Enter the evaluation conditions, metric name, unit and direction. For instance, use **fraction** for 0.925 or **%** for 92.5. Select model and score columns and confirm each proposed model match. Keep a publisher's distinct checkpoint or protocol variant as its own entry. Missing values remain unscored. Ranking uses the central estimate. The board detail preserves a recognized printed ± value, and the archived source provides the original statistical notation.
5. **Add leaderboard** creates an immutable source snapshot and a workspace leaderboard. In the matrix use **Columns** to enable it. **Workspace rank** is calculated from the imported values in the chosen direction. Official rankings carry a separate publisher label. On the detail page, **Download source snapshot** returns the original bytes. A failed refresh retains the previous scores and the date and reason for the failed attempt. Uploaded tables can be replaced through a new import. A changed paper table identity requires a fresh review.

Source permissions follow the active workspace. Imports never execute scripts from a publisher. The gateway downloads public HTTPS resources without forwarding user credentials. Table text uploads default to 64 KiB, PDF uploads and external evidence to 8 MiB. Site operators can adjust limits in `configs/model_arena/imports.json`.

## Connect an external evaluator

An external client runs the researcher's evaluator on their infrastructure. DOZO accepts evidence records and calculates supported metrics. The service uses the built-in validation rules and never executes uploaded evaluator code. A reviewer can inspect the raw artifact and check its origin before approving the submitted result.

1. Expand **External agent submissions → Submission credentials**, enter a meaningful label and choose **Issue credential**. Copy the displayed token into the evaluator's secret store. Its owner must retain editor access to this workspace. It expires after seven days by default, and **Revoke** takes effect immediately. Use the real workbench HTTPS address and trust its lab CA.
2. Send `Authorization: Bearer <token>` to `GET /api/v1/arena/protocols`. The response includes the v1 submission JSON Schema, model IDs, published benchmark/suite IDs and the enabled run profiles with their exact task set, seed, initial states, environment revision and protocol digest. Cookie sessions operate the browser UI. Clients use the token for this API.
3. Upload the underlying bytes to `POST /api/v1/arena/artifacts` using `application/json`, `application/pdf`, `text/html`, `text/csv` or `text/plain`. Keep the returned `sha256`. The service deduplicates the artifact in this workspace.
4. Submit the matching v1 JSON object to `POST /api/v1/arena/submissions` with `Content-Type: application/json` and a stable `Idempotency-Key`. Retry the identical request with the original key. The response contains a receipt ID and starts in `pending_review`; `GET /api/v1/arena/submissions/{id}` retrieves its state for its issuing credential.
5. Open the inbox, inspect the checkpoint, conditions, measurement, source and original evidence, then enter a review note and **Accept result** or **Reject result**. Approval publishes into the existing workspace matrix. Rejection keeps the receipt and evidence without a score in the matrix. In the resulting column, each exact checkpoint displays its latest accepted observation. Earlier evidence remains in the inbox and archived review snapshots.

### Paper-reported result

The following is an **illustration**, using a placeholder URL and digest. Replace all evidence and values with the publisher's actual report before submitting.

```json
{
  "schema_version": 1,
  "kind": "published_claim",
  "model_id": "pi05",
  "checkpoint_revision": "paper-reported variant",
  "benchmark_id": "libero",
  "suite_id": "spatial",
  "source_url": "https://example.org/paper.pdf",
  "locator": "Table 2, Spatial column, variant row",
  "protocol": "Publisher's exact task set, split and evaluation conditions",
  "value": 92.5,
  "artifact_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

The suite supplies the unit. Reviewers compare the claim and its locator against the uploaded artifact. The column groups only the same source digest, suite and stated conditions. A reviewed paper claim is distinct from a local evaluation and from an official leaderboard rank.

### Executed evaluation

Start with the live profile. The initial `libero-spatial-smoke` profile evaluates two LIBERO task identities using one initial state each. It is a smoke test with two planned trials. It is inappropriate to compare its scores with the 500-episode published LIBERO Spatial suite.

Prepare one JSON artifact with exactly these fields:

| Field | Meaning |
| --- | --- |
| `schema_version` | Integer 1 |
| `model_id`, `checkpoint_revision`, `checkpoint_sha256` | Registered model, human-readable revision and SHA-256 fingerprint of the exact evaluated checkpoint |
| `protocol_sha256`, `environment_revision` | Verbatim identifiers from the profile returned by the API |
| `evaluator_revision` | SHA-256 fingerprint of the evaluator implementation used |
| `episodes` | One object per task/initial-state pair with exactly `task`, `initial_state`, `seed`, and an observed `outcome` of `success`, `failure` or `timeout` |

Then submit `schema_version`, `kind: "evaluation_run"`, `model_id`, `checkpoint_revision`, `checkpoint_sha256`, `protocol_id`, `protocol_sha256`, `evaluator_revision` and the uploaded `artifact_sha256`. DOZO checks both records agree, rejects missing or duplicate planned trials and computes success rate as successes divided by all planned trials. A timeout counts as unsuccessful. For example, one observed success and one timeout give 1/2 = 50%. DOZO can attest to the submitted artifact and its arithmetic. The reviewer establishes whether the named evaluator actually produced it.

Use the following commands with a real `episodes.json` file and a matching `submission.json`. Example environment values are shown without a credential:

```sh
export DOZO_URL=https://your-research-host:8765
export DOZO_CA=/path/to/lab-ca.pem
# Provide DOZO_ARENA_TOKEN from your secret store.
curl --fail-with-body --cacert "$DOZO_CA" -H "Authorization: Bearer $DOZO_ARENA_TOKEN" "$DOZO_URL/api/v1/arena/protocols"
curl --fail-with-body --cacert "$DOZO_CA" -H "Authorization: Bearer $DOZO_ARENA_TOKEN" -H 'Content-Type: application/json' --data-binary @episodes.json "$DOZO_URL/api/v1/arena/artifacts"
# Copy the returned digest into submission.json before submitting.
curl --fail-with-body --cacert "$DOZO_CA" -H "Authorization: Bearer $DOZO_ARENA_TOKEN" -H 'Content-Type: application/json' -H 'Idempotency-Key: evaluation-2026-11-26-01' --data-binary @submission.json "$DOZO_URL/api/v1/arena/submissions"
```

A 400 response describes a schema, evidence or protocol mismatch. A 401 means the credential is invalid or expired. A 403 indicates insufficient active access or an unsuitable connection. A 409 indicates an idempotency conflict or a completed review. A 413 indicates a size limit. Fix the underlying condition before retrying. A different submission requires its own key.

## Retention and recovery

Jobs, archived papers, submission receipts, source snapshots, credential digests and accepted imported boards live in the research host's workspace-partitioned `var/dozo/arena/leaderboards.sqlite3`. Include it in normal consistent platform backups. During startup, one worker reclaims interrupted reads. Save papers and leaderboards explicitly to retain them beyond the recent-read history. An approval and its matrix board are committed together. The source snapshot and paper archive can be downloaded independently after closing and reopening DOZO.
