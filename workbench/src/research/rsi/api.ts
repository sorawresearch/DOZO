// RSI lines over HTTP: the paths, response shapes, write helpers and labels shared by the RSI page (RsiPage,
// RsiLine, NewLineDialog, EvolutionTree) and by Studies, which lists RSI revisions as study inputs. The shapes
// follow the route table in web/rsi_api.py. The server partitions every record by the session's active workspace.
// Reads go through the shared response cache, which clears on an account or workspace change. Every write is a
// same-origin POST with `X-Workcell-Action: rsi` and the catalog's profile revision in `X-Dozo-RSI-Config`; a write
// on a line also sends the line's `n` as `base_revision`. A missing revision answers 428 and a stale one 409.
import { readJson } from "../../access/api";
import { readSnapshot } from "../../responseCache";
import { submitRun } from "../../runSubmission";
import type { Parameter } from "../studies/api";

/** Root of the RSI routes. While the RSI research component is off, every path under it answers 404. */
export const rsiPath = "/api/rsi";
/** GET: the RSI profile as this workspace sees it (RsiCatalog), including the revision every write must send. */
export const catalogPath = rsiPath + "/catalog";
/** GET: every line of the workspace, newest first, ended lines included (`{ lines: RsiLine[] }`). POST: createLine. */
export const linesPath = rsiPath + "/lines";
/**
 * One line. GET answers its RsiLineDetail, or one part of it with `?part=line` (RsiLineHead) or
 * `?part=generations` (RsiLineGenerations); POST `<path>/<action>` is an editor action (act).
 */
export const linePath = (id: string) => linesPath + "/" + encodeURIComponent(id);
/**
 * The download of one revision's artifact JSON, checked against its SHA-256 before the first byte.
 * `id` is the line ID and `rev` the revision ID. useArtifact also reads it as JSON to show the rule table.
 */
export const revisionHref = (id: string, rev: string) => linePath(id) + "/revisions/" + encodeURIComponent(rev) + ".json";

/**
 * A line's state. `running` admits and runs generations; `paused` and `awaiting_approval` wait for an editor;
 * `failed` waits for Retry, a rollback or Cancel; `completed` and `cancelled` are final.
 */
export type RsiState = "running" | "paused" | "awaiting_approval" | "failed" | "completed" | "cancelled";
/** An editor action, posted to `linePath(id) + "/" + action`. Which ones a state accepts is decided by the server. */
export type RsiAction = "pause" | "resume" | "cancel" | "approve" | "decline" | "retry" | "rollback";
/** `auto` applies each gate outcome at once; `editor` holds a promotion or rollback in `awaiting_approval`. */
export type RsiApproval = "auto" | "editor";
/**
 * The paired gate that decides a candidate. `paired_fixed` runs a fixed number of paired development checks and
 * then a margin test; `paired_sequential` adds checks one at a time and may stop early with a provisional result.
 */
export type RsiGateName = "paired_fixed" | "paired_sequential";
/** How a revision was written: the first artifact, a promotion, an approval, a rollback, or an adjustment after a rejection. */
export type RsiRevisionKind = "initial" | "promote" | "approve" | "rollback" | "adjust";
/**
 * The gate outcome of one generation. `skip` means the forecast was below the minimum signal, so no paired check
 * ran; `rollback` means the rollback check fired; `none` means the proposer put no candidate forward.
 */
export type RsiOutcome = "promote" | "reject" | "skip" | "rollback" | "none";
/**
 * The verdict that settled a generation's outcome: `auto` (automatic approval, or an outcome that needs no
 * editor), the editor's `approve` or `decline`, or `manual` when an editor's rollback superseded it.
 */
export type RsiVerdict = "auto" | "approve" | "decline" | "manual";

/** One plug-in entry of the RSI profile (configs/robot_learning/rsi.json). */
export type RsiPlugin = {
  id: string;
  title: string;
  description: string;
  module: string;
  artifact_kind: string;
  /** Credit rules, proposers and gates the plug-in accepts. The new-line dialog falls back to the first of each. */
  credit: string[];
  proposers: string[];
  gates: RsiGateName[];
  /** Whether the plug-in forecasts gains; without a predictor the line has no calibration record. */
  predictor: boolean;
  needs_gpu: boolean;
  /** Free memory a generation run needs on one GPU, in GB, when the plug-in declares it. */
  gpu_memory_gb?: number;
  plugin_credit?: string[];
  /** The plug-in's own settings, typed and bounded like study parameters (parseParameter checks them). */
  parameters: Parameter[];
};
/** Gate settings by gate; a null default must be set before a line starts. */
export type RsiGateDefaults = Record<RsiGateName, Record<string, number | null>>;
/**
 * Line settings the profile supplies. The server copies them into a new line's settings, where the line page
 * shows them as pinned; the new-line dialog lets the operator change only `stream_key`.
 */
export type RsiLineDefaults = {
  stream_key: number;
  ledger_cases: number;
  promotion_cases: number;
  library_cases: number;
  shortlist_cases: number;
  shortlist: number;
  min_predicted_gain: number;
};
/** Profile limits. The list page shows `max_active_lines_per_workspace` beside the count of lines running now. */
export type RsiLimits = {
  max_lines_per_workspace: number;
  max_active_lines_per_workspace: number;
  max_generations: number;
  max_ledger_cases: number;
  max_promotion_cases: number;
  max_library_cases: number;
};
/** GET /api/rsi/catalog: the profile (configs/robot_learning/rsi.json) as the active workspace sees it. */
export type RsiCatalog = {
  /** Profile revision; every RSI write sends it as X-Dozo-RSI-Config. */
  revision: string;
  /** The workspace the server answered for. */
  workspace: string;
  /** Whether the user has editor access to this workspace. Viewers read lines and download revisions only. */
  can_edit: boolean;
  plugins: RsiPlugin[];
  gate_defaults: RsiGateDefaults;
  line_defaults: RsiLineDefaults;
  limits: RsiLimits;
};

/** The generation whose result waits for an editor, and whether it would promote a candidate or roll back. */
export type RsiPending = { generation: number; kind: "promote" | "rollback" };
/**
 * A revision as the line list carries it. `superseded` marks a revision that cannot be reached from the current
 * one: a generation run whose result the line did not apply wrote it. It can be downloaded but not restored.
 */
export type RsiListedRevision = { id: string; kind: RsiRevisionKind; generation: number; sha256: string; superseded: boolean };
/**
 * One row of GET /api/rsi/lines and the reply to every write. A line whose records cannot be read has
 * `integrity_error` set; its other fields may be null and `revisions` is empty.
 */
export type RsiLine = {
  id: string;
  title: string | null;
  plugin: string | null;
  state: RsiState | null;
  /** Why the line paused or failed, as a code such as `code_changed` (reasonText words it); null otherwise. */
  reason: string | null;
  /** Index of the next generation; `generation / generations` have completed. */
  generation: number | null;
  generations: number | null;
  approval: RsiApproval | null;
  /** The current revision and its artifact digest; null until the first generation writes the initial revision. */
  current: string | null;
  current_sha256: string | null;
  pending: RsiPending | null;
  /** The Studies run of the generation in progress, or null. */
  active_run: string | null;
  /** The line's revision counter; a write sends it as base_revision. */
  n: number | null;
  created_by: string | null;
  /** ISO 8601 times; the pages convert them with secondsFromIso for the shared time format. */
  created_at: string | null;
  updated_at: string | null;
  /** The newest generation result the line applied, from its history; null before any. */
  last_decision: { generation: number; outcome: RsiOutcome } | null;
  revisions: RsiListedRevision[];
  integrity_error: string | null;
};

/** A revision of a line, oldest first in the detail. */
export type RsiRevision = RsiListedRevision & {
  parent: string | null;
  /** For a rollback, the earlier revision whose artifact it restored. */
  restored: string | null;
  /** The decision that wrote the revision, as the server words it; the lineage shows it beside the parent. */
  decision: string | null;
  /** When the revision was written, ISO 8601. */
  at: string;
};

/**
 * What the gate saw for one candidate: paired checks assigned, how many the candidate and the incumbent passed,
 * healthy starts the candidate lost, and, for the sequential gate, its probability and whether it stopped early.
 * The prior and bias fields come from the predictor when the plug-in has one.
 */
export type RsiGateRecord = {
  gate: RsiGateName;
  cases: number;
  decision: "promote" | "reject" | "skip";
  assigned: number;
  incumbent: number;
  candidate: number;
  healthy_flipped: number;
  probability: number | null;
  executions: number;
  provisional: boolean;
  stopped_early: boolean;
  prior_mean?: number | null;
  prior_variance?: number | null;
  bias?: number | null;
  worth_testing?: boolean;
};
/** The candidate the proposer put forward: the rules it changed, the base and candidate digests and the forecast. */
export type RsiProposal = {
  rule: string;
  /** `[[rule, option], ...]` */
  changed: [string, unknown][];
  base_sha256: string;
  candidate_sha256: string;
  predicted_gain: number | null;
  standard_error: number | null;
  /** 95% normal interval of the predicted gain, or null without a standard error. */
  interval: [number, number] | null;
  proposer: string;
  credit: string;
};
/** One edit the proposer scored; the evolution tree draws the best ones it passed over below the trunk. */
export type RsiScoredEdit = { changed: [string, unknown][]; predicted_gain: number; standard_error: number | null };
/** The decision record dozo.rsi.decision.v1 without schema, replay and credit. */
export type RsiDecision = {
  generation: number;
  outcome: RsiOutcome;
  approval: RsiApproval;
  previous: { generation: number | null; outcome: string | null; verdict: RsiVerdict } | null;
  incumbent_sha256: string;
  adjusted_sha256: string | null;
  proposal: RsiProposal | null;
  /** Every edit the proposer scored on the whole library, best first; absent from records written before it was kept. */
  considered?: RsiScoredEdit[];
  gate: RsiGateRecord | null;
  rollback: { checked: boolean; fired: boolean; probability: number | null; parent_sha256: string | null };
  cases: { keys: number; handled: number; succeeded: number; failed: number; abstained: number; executions: number };
  calibration: { cases: number; predicted: number | null; observed: number | null } | null;
  executions: number;
  provisional: boolean;
};
/** One generation of a line, listed oldest first in the detail. */
export type RsiGeneration = {
  generation: number;
  /** The Studies run named in the generation's run.json, or null. */
  run: string | null;
  /** The run's Studies state, or null when its record is gone. */
  run_state: string | null;
  /** Whether the run's result was read into the line. */
  completed: boolean;
  /** The verdict that settled the outcome; null while it awaits an editor or before it is completed. */
  verdict: RsiVerdict | null;
  /** The generation's decision record; null before it is copied into the line. */
  decision: RsiDecision | null;
  /** The editor's answer to a pending promotion or rollback, or null. */
  approval: { generation: number; actor: string; verdict: "approve" | "decline"; at: string } | null;
};
/** One change of a line: an editor's action, or the driver's (admitted, run_ended, code_changed, ...). */
export type RsiHistoryEntry = {
  state: RsiState;
  action?: string;
  actor: string;
  at: string;
  generation?: number;
  run?: string | null;
  reason?: string | null;
  message?: string | null;
  /** The gate outcome of a `generation` entry. */
  outcome?: RsiOutcome | null;
  /** The attempt of an `admit` entry. */
  attempt?: number | null;
};
/**
 * line.json as stored: the settings pinned when the line started, its state and current revision, the retry
 * attempts and its history, oldest first. `n` is the revision counter a write sends as `base_revision`.
 */
export type RsiStoredLine = {
  id: string;
  workspace: string;
  title: string;
  plugin: string;
  plugin_digest: string;
  profile_revision: string;
  settings: {
    params: Record<string, number | string>;
    credit: string;
    proposer: string;
    gate: RsiGateName;
    gate_params: Record<string, number>;
    approval: RsiApproval;
    generations: number;
    seed: number;
  } & RsiLineDefaults;
  state: RsiState;
  reason: string | null;
  generation: number;
  current: string | null;
  current_sha256: string | null;
  active_run: string | null;
  pending: RsiPending | null;
  next_verdict: RsiVerdict | null;
  code_revision: unknown;
  attempts: Record<string, number>;
  created_by: string;
  created_at: string;
  request_id: string | null;
  n: number;
  history: RsiHistoryEntry[];
};
/**
 * GET /api/rsi/lines/<id>: the stored line, its revisions and generations (both oldest first), the active run,
 * the pending approval, the latest credit table, the gain per generation and the calibration record. A line whose
 * records do not match their digests answers 409.
 */
export type RsiLineDetail = {
  line: RsiStoredLine;
  revisions: RsiRevision[];
  generations: RsiGeneration[];
  /** The generation run in progress, with its Studies state (null when the record is gone) and reported progress. */
  active_run: { id: string; state: string | null; message: string | null; progress: { stage: string; done: number; total: number } | null } | null;
  /** The pending approval with the digest of the artifact it would apply; a null `sha256` means it could not be verified. */
  pending: (RsiPending & { sha256: string | null }) | null;
  /** Credit by rule after `generation`, highest score first; null until a generation has completed. */
  credit: { generation: number; rows: { rule: string; score: number }[] } | null;
  gains: { generation: number; rule: string; predicted_gain: number | null; interval: [number, number] | null; measured_gain: number | null; outcome: RsiOutcome }[];
  calibration: { generations: { generation: number; cases: number; predicted: number | null; observed: number | null }[]; residuals: number[] };
};

/** The line page reads its head and its generations as two parts: the head draws before any generation is read. */
export type RsiLineHead = Pick<RsiLineDetail, "line" | "revisions" | "active_run" | "pending">;
/**
 * `?part=generations`. `line_id` and `n` name the line revision the records were read at, so the page pairs them
 * only with a head of the same `n`.
 */
export type RsiLineGenerations = Pick<RsiLineDetail, "generations" | "credit" | "gains" | "calibration"> & { line_id: string; n: number };

/** The body of POST /api/rsi/lines without its request ID. */
export type NewLine = {
  plugin: string;
  title: string;
  params: Record<string, number | string>;
  credit: string;
  proposer: string;
  gate: RsiGateName;
  gate_params: Record<string, number>;
  approval: RsiApproval;
  generations: number;
  seed: number;
  stream_key: number;
};

// One-shot reads through the shared response cache; `signal` abandons the read. The RSI pages poll these paths
// with usePoll, which reads through the same cache, so concurrent reads of one address share a single request.
export const fetchCatalog = (signal?: AbortSignal) => readSnapshot<RsiCatalog>(catalogPath, signal);
export const fetchLines = (signal?: AbortSignal) => readSnapshot<{ lines: RsiLine[] }>(linesPath, signal);
export const fetchLine = (id: string, signal?: AbortSignal) => readSnapshot<RsiLineDetail>(linePath(id), signal);

/**
 * POST `body` as JSON with the RSI action header and the catalog `revision`. Resolves with the parsed reply;
 * rejects with an Error whose `httpStatus` is the HTTP status (see needsReload).
 */
function write<T>(path: string, revision: string, body: object) {
  return readJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workcell-Action": "rsi", "X-Dozo-RSI-Config": revision },
    body: JSON.stringify(body),
  });
}

/**
 * Create and start a line. A retried submission reuses its request ID, so it cannot create a second line.
 * `revision` is the catalog revision the settings were checked against. Resolves with the new line's row;
 * rejects when the account or workspace changed before sending, or when the reply does not confirm an
 * `rsi-line-` ID (submitRun), as well as on any HTTP error.
 */
export function createLine(body: NewLine, revision: string) {
  // The catalog revision authorizes this attempt. The server deduplicates by actor, request ID and body.
  return submitRun("rsiLine", null, body, (key) => write<RsiLine>(linesPath, revision, { ...body, request_id: key }));
}

/**
 * One editor action on a line. `base_revision` is the line's `n` as last read; `body.revision` names the revision
 * a rollback restores; `revision` is the catalog revision. Resolves with the saved line's row, whose `n` the line
 * page waits for before it re-enables its controls.
 */
export function act(id: string, action: RsiAction, body: { base_revision: number; revision?: string }, revision: string) {
  return write<RsiLine>(linePath(id) + "/" + action, revision, body);
}

/** 409 (stale) and 428 (missing) revisions are answered by reading the catalog and the line again. */
export function needsReload(error: unknown) {
  const status = (error as { httpStatus?: number } | null)?.httpStatus;
  return status === 409 || status === 428;
}

/** The line ID in the address, `?line=<id>#rsi`. */
export function lineParam() {
  return new URLSearchParams(location.search).get("line") ?? "";
}
/** The in-app address of one line on the RSI page, on the current path, so a reload reopens it. */
export function lineHref(id: string) {
  return location.pathname + "?line=" + encodeURIComponent(id) + "#rsi";
}

/** Paused and awaiting lines need an editor, so their badges use the warn tone. */
export const stateTone = (state: RsiState) => (state === "paused" || state === "awaiting_approval" ? "warn" : undefined);
// Operator labels for each state, revision kind, verdict and gate outcome.
export const stateLabel: Record<RsiState, string> = {
  running: "Running", paused: "Paused", awaiting_approval: "Awaiting approval", failed: "Failed",
  completed: "Completed", cancelled: "Cancelled",
};
export const kindLabel: Record<RsiRevisionKind, string> = {
  initial: "Initial", promote: "Promoted", approve: "Approved", rollback: "Rolled back", adjust: "Adjusted after a rejection",
};
export const verdictLabel: Record<RsiVerdict, string> = {
  auto: "Automatic", approve: "Approved", decline: "Declined", manual: "Replaced by a rollback",
};
export const outcomeLabel: Record<RsiOutcome, string> = {
  promote: "Promote", reject: "Reject", skip: "Skip", rollback: "Roll back", none: "No candidate",
};
/** The last `keep` characters of an ID (its random part), or "—" when it is missing. */
export const short = (value: string | null | undefined, keep = 8) => (value ? value.slice(-keep) : "—");
/** The first 12 hex digits of a SHA-256 digest, or "—" when it is missing. */
export const digest = (value: string | null | undefined) => (value ? value.slice(0, 12) : "—");
