// RSI lines over HTTP. The shapes follow the route table in web/rsi_api.py.
import { readJson } from "../../access/api";
import { readSnapshot } from "../../responseCache";
import { submitRun } from "../../runSubmission";
import type { Parameter } from "../studies/api";

export const rsiPath = "/api/rsi";
export const catalogPath = rsiPath + "/catalog";
export const linesPath = rsiPath + "/lines";
export const linePath = (id: string) => linesPath + "/" + encodeURIComponent(id);
/** The download of one revision's artifact, checked against its SHA-256 before the first byte. */
export const revisionHref = (id: string, rev: string) => linePath(id) + "/revisions/" + encodeURIComponent(rev) + ".json";

export type RsiState = "running" | "paused" | "awaiting_approval" | "failed" | "completed" | "cancelled";
export type RsiAction = "pause" | "resume" | "cancel" | "approve" | "decline" | "retry" | "rollback";
export type RsiApproval = "auto" | "editor";
export type RsiGateName = "paired_fixed" | "paired_sequential";
export type RsiRevisionKind = "initial" | "promote" | "approve" | "rollback" | "adjust";
export type RsiOutcome = "promote" | "reject" | "skip" | "rollback" | "none";
export type RsiVerdict = "auto" | "approve" | "decline" | "manual";

/** One plug-in entry of the RSI profile (configs/robot_learning/rsi.json). */
export type RsiPlugin = {
  id: string;
  title: string;
  description: string;
  module: string;
  artifact_kind: string;
  credit: string[];
  proposers: string[];
  gates: RsiGateName[];
  predictor: boolean;
  needs_gpu: boolean;
  gpu_memory_gb?: number;
  plugin_credit?: string[];
  parameters: Parameter[];
};
/** Gate settings by gate; a null default must be set before a line starts. */
export type RsiGateDefaults = Record<RsiGateName, Record<string, number | null>>;
export type RsiLineDefaults = {
  stream_key: number;
  ledger_cases: number;
  promotion_cases: number;
  library_cases: number;
  shortlist_cases: number;
  shortlist: number;
  min_predicted_gain: number;
};
export type RsiLimits = {
  max_lines_per_workspace: number;
  max_active_lines_per_workspace: number;
  max_generations: number;
  max_ledger_cases: number;
  max_promotion_cases: number;
  max_library_cases: number;
};
export type RsiCatalog = {
  /** Profile revision; every RSI write sends it as X-Dozo-RSI-Config. */
  revision: string;
  workspace: string;
  can_edit: boolean;
  plugins: RsiPlugin[];
  gate_defaults: RsiGateDefaults;
  line_defaults: RsiLineDefaults;
  limits: RsiLimits;
};

export type RsiPending = { generation: number; kind: "promote" | "rollback" };
/** A revision as the line list carries it. */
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
  reason: string | null;
  /** Index of the next generation; `generation / generations` have completed. */
  generation: number | null;
  generations: number | null;
  approval: RsiApproval | null;
  current: string | null;
  current_sha256: string | null;
  pending: RsiPending | null;
  active_run: string | null;
  /** The line's revision counter; a write sends it as base_revision. */
  n: number | null;
  created_by: string | null;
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
  decision: string | null;
  at: string;
};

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
export type RsiGeneration = {
  generation: number;
  run: string | null;
  /** The run's Studies state, or null when its record is gone. */
  run_state: string | null;
  /** Whether the run's result was read into the line. */
  completed: boolean;
  /** The verdict that settled the outcome; null while it awaits an editor or before it is completed. */
  verdict: RsiVerdict | null;
  decision: RsiDecision | null;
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
/** line.json as stored. */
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
export type RsiLineDetail = {
  line: RsiStoredLine;
  revisions: RsiRevision[];
  generations: RsiGeneration[];
  active_run: { id: string; state: string | null; message: string | null; progress: { stage: string; done: number; total: number } | null } | null;
  pending: (RsiPending & { sha256: string | null }) | null;
  credit: { generation: number; rows: { rule: string; score: number }[] } | null;
  gains: { generation: number; rule: string; predicted_gain: number | null; interval: [number, number] | null; measured_gain: number | null; outcome: RsiOutcome }[];
  calibration: { generations: { generation: number; cases: number; predicted: number | null; observed: number | null }[]; residuals: number[] };
};

/** The line page reads its head and its generations as two parts: the head draws before any generation is read. */
export type RsiLineHead = Pick<RsiLineDetail, "line" | "revisions" | "active_run" | "pending">;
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

export const fetchCatalog = (signal?: AbortSignal) => readSnapshot<RsiCatalog>(catalogPath, signal);
export const fetchLines = (signal?: AbortSignal) => readSnapshot<{ lines: RsiLine[] }>(linesPath, signal);
export const fetchLine = (id: string, signal?: AbortSignal) => readSnapshot<RsiLineDetail>(linePath(id), signal);

function write<T>(path: string, revision: string, body: object) {
  return readJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workcell-Action": "rsi", "X-Dozo-RSI-Config": revision },
    body: JSON.stringify(body),
  });
}

/** Create and start a line. A retried submission reuses its request ID, so it cannot create a second line. */
export function createLine(body: NewLine, revision: string) {
  // The catalog revision authorizes this attempt. The server deduplicates by actor, request ID and body.
  return submitRun("rsiLine", null, body, (key) => write<RsiLine>(linesPath, revision, { ...body, request_id: key }));
}

/** One editor action on a line. `base_revision` is the line's `n` as last read. */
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
export function lineHref(id: string) {
  return location.pathname + "?line=" + encodeURIComponent(id) + "#rsi";
}

/** Paused and awaiting lines need an editor, so their badges use the warn tone. */
export const stateTone = (state: RsiState) => (state === "paused" || state === "awaiting_approval" ? "warn" : undefined);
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
export const short = (value: string | null | undefined, keep = 8) => (value ? value.slice(-keep) : "—");
export const digest = (value: string | null | undefined) => (value ? value.slice(0, 12) : "—");
export function when(at: string | null | undefined) {
  if (!at) return "Time unavailable";
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at : time.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
