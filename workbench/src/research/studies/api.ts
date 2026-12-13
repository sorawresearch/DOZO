import { readJson } from "../../access/api";

import { submitRun } from "../../runSubmission";

export const studiesPath = "/api/studies";
export const catalogPath = studiesPath + "/catalog";
export const runsPath = studiesPath + "/runs";

export type Parameter = {
  name: string;
  type: "int" | "float" | "string" | "choice" | "rsi_revision";
  default: number | string;
  doc: string;
  min?: number;
  max?: number;
  choices?: string[];
  unit?: string;
  /** Phases the parameter applies to. Absent or empty means every phase. */
  phases?: string[];
};
export type Phase = { id: string; title: string; description: string; requires: string[] };
export type Study = {
  id: string;
  title: string;
  description: string;
  module: string;
  needs_gpu: boolean;
  /** Free memory a GPU study needs on one GPU, in GB, when the study declares it. */
  gpu_memory_gb?: number;
  /** "release" studies ship with DOZO; "workspace" studies are registered here and carry their revision. */
  source?: "release" | "workspace";
  /** Set on a release study that a research component starts; the Studies page does not launch it. */
  managed_by?: string;
  revision?: number;
  author?: string;
  saved_at?: number;
  phases: Phase[];
  parameters: Parameter[];
};
export type Catalog = {
  revision: string;
  studies: Study[];
  can_edit: boolean;
  workspace: string;
  interpreter: { path: string; available: boolean };
  /** Registered machines this workspace may place runs on, with availability for a GPU and for a CPU study. */
  machines?: StudyMachine[];
};
export type Availability = { available: boolean; auto: boolean; reason: string | null };
export type StudyMachine = {
  id: string;
  name: string;
  kind: string;
  gpus: number;
  active: number;
  max_jobs: number;
  load: number;
  availability: "always" | "nights" | "manual";
  gpu_memory: { index: number | null; used_gb: number; total_gb: number }[];
  /** Whether each registered study can be placed here now, by name (available) or as any free machine (auto). */
  studies: Record<string, Availability>;
};
export type RunState = "waiting" | "queued" | "running" | "completed" | "failed" | "cancelled";
export type Run = {
  id: string;
  study_id: string;
  title: string;
  phase: string;
  params: Record<string, number | string>;
  parents: Record<string, { run_id: string; artifact_sha256: Record<string, string> }>;
  actor: string;
  state: RunState;
  reason: string | null;
  message: string | null;
  exit_code: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  registry_revision: string;
  entry_digest: string;
  module: string;
  python: string;
  code_revision: { source: string; revision: string; dirty: boolean } | null;
  /** Set when the run was placed on a registered machine instead of the Simulation Computer. */
  remote?: {
    machine: string;
    silence_s: number;
    assigned_at: number;
    reported_at: number | null;
    connection?: "offline";
    log_capture?: { original_bytes: number; stored_bytes: number; tail_bytes: number; truncated: boolean };
  } | null;
  placement?: string;
  sweep?: string | null;
  position?: number | null;
  study_source?: "release" | "workspace";
  study_revision?: number | null;
  tags?: string[];
  /** Set on a run a research component started; only that component cancels or annotates it. */
  owner?: { kind: string; line?: string; [key: string]: unknown } | null;
  /** The RSI revision each `rsi_revision` parameter pinned, by parameter name. */
  rsi_inputs?: Record<string, { revision: string; sha256: string; line: string }>;
};
/** Compare nested JSON values without depending on the order of object keys. */
export function orderedJson(value: unknown) {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item);
}

export type Notes = { revision?: number; error?: string; note?: string; tags?: string[]; updated_by?: string; updated_at?: number };
export type SweepState = "preparing" | "running" | "paused" | "completed" | "stopped" | "cancelled";
export type Sweep = {
  id: string;
  study_id: string;
  title: string;
  phase: string;
  actor: string;
  fixed: Record<string, number | string>;
  vary: Record<string, (number | string)[]>;
  placement: string;
  max_parallel: number;
  stop_after_failures: number;
  state: SweepState;
  message: string | null;
  created_at: number;
  counts: Partial<Record<RunState, number>>;
  run_rows: (Pick<Run, "id" | "params" | "state" | "reason" | "message" | "remote" | "started_at" | "finished_at"> & { position: number })[];
};
export type RegistryRecord = {
  id: string;
  archived: boolean;
  revision: number;
  entry: Study;
  revisions: { n: number; author: string; at: number }[];
};
export type ModuleCheck = { module: string; interpreter: string; ok: boolean; checks: { label: string; ok: boolean; detail: string | null }[] };
export type SummaryMetric = {
  label: string;
  value: number | null;
  unit?: string | null;
  ci_low?: number | null;
  ci_high?: number | null;
  n?: number | null;
  note?: string | null;
};
export type Cell = string | number | boolean | null;
export type ReportTable = { title: string; columns: string[]; rows: Cell[][] };
export type ReportLine = { name: string; points: (number | null)[][] };
export type ReportChart = { title: string; x_label: string; y_label: string; lines: ReportLine[] };
export type Report = {
  schema_version: number;
  study: string;
  phase: string;
  headline: string;
  summary: SummaryMetric[];
  tables: ReportTable[];
  series: ReportChart[];
  pins: Record<string, unknown>;
  limitations: string[];
};
export type RunDetail = Run & {
  progress: { stage: string; done: number; total: number } | null;
  report: Report | null;
  report_error: string | null;
  log_available: boolean;
  log_tail: string;
  files: { name: string; sha256: string; bytes: number | null }[];
  notes: Notes;
  study_entry?: Study;
  needs_gpu?: boolean;
};

export const active = (run: Pick<Run, "state">) => run.state === "queued" || run.state === "running";
/** Admitted and not ended: started runs and those still waiting for room. */
export const pending = (run: Pick<Run, "state">) => active(run) || run.state === "waiting";
export const sweepsPath = studiesPath + "/sweeps";
export const registryPath = studiesPath + "/registry";
export const archivePath = (id: string) => runPath(id) + "/archive.zip";
export const runPath = (id: string) => runsPath + "/" + encodeURIComponent(id);
export const filePath = (id: string, name: string) =>
  runPath(id) + "/files/" + name.split("/").map(encodeURIComponent).join("/");

function write<T>(path: string, revision: string, body?: object) {
  return readJson<T>(path, {
    method: "POST",
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      "X-Workcell-Action": "study",
      "X-Dozo-Study-Config": revision,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
export function launchRun(
  revision: string,
  body: { study_id: string; phase: string; params: Record<string, number | string>; parents: Record<string, string>; placement: string; queue?: boolean },
) {
  return submitRun("study", revision, body, key => write<Run>(runsPath, revision, {...body, request_id: key}));
}
export function createSweep(
  revision: string,
  body: { study_id: string; phase: string; params: Record<string, number | string>; parents: Record<string, string>; placement: string;
    vary: Record<string, (number | string)[]>; max_parallel: number; stop_after_failures: number },
) {
  return submitRun("sweep", revision, body, key => write<Sweep>(sweepsPath, revision, {...body, request_id: key}));
}
export function controlSweep(revision: string, id: string, action: "pause" | "resume" | "cancel" | "stop") {
  return write<Sweep>(sweepsPath + "/" + encodeURIComponent(id) + "/" + action, revision);
}
export function saveNotes(revision: string, id: string, notes: { note: string; tags: string[]; base_revision: number }) {
  return write<Notes>(runPath(id) + "/notes", revision, notes);
}
export type RegistryReply = { revision: number; registry: { workspace: RegistryRecord[]; release: string[] }; catalog_revision: string };
export function saveStudy(revision: string, study: Study, base: number | null) {
  return write<RegistryReply>(registryPath, revision, { action: "save", study, base_revision: base });
}
export function archiveStudy(revision: string, id: string, archived: boolean, base: number) {
  return write<RegistryReply>(registryPath, revision, { action: "archive", id, archived, base_revision: base });
}
export function checkModule(revision: string, module: string) {
  return write<ModuleCheck>(registryPath, revision, { action: "check", module });
}
export function cancelRun(revision: string, id: string) {
  return write<Run>(runPath(id) + "/cancel", revision);
}

/** Parameters an operator can set for one phase. */
export function phaseParameters(study: Study, phase: string) {
  return study.parameters.filter((p) => !p.phases?.length || p.phases.includes(phase));
}

/** Convert one form field to the registered type, or explain why it cannot be sent. */
export function parseParameter(spec: Parameter, text: string): { value?: number | string; problem?: string } {
  if (spec.type === "string") return { value: text };
  if (spec.type === "rsi_revision") return text ? { value: text } : { problem: "Choose a revision." };
  if (spec.type === "choice")
    return spec.choices?.includes(text) ? { value: text } : { problem: "Choose one of the listed options." };
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value)) return { problem: "Enter a number." };
  if (spec.type === "int" && !Number.isInteger(value)) return { problem: "Enter a whole number." };
  if (value < spec.min! || value > spec.max!)
    return { problem: "Enter a value from " + spec.min + " to " + spec.max + (spec.unit ? " " + spec.unit : "") + "." };
  return { value };
}

export function formatNumber(value: number | null | undefined) {
  if (value == null) return "—";
  if (Number.isInteger(value)) return String(value);
  const magnitude = Math.abs(value);
  return magnitude >= 1000 || (magnitude > 0 && magnitude < 0.001)
    ? value.toExponential(3)
    : String(Number(value.toPrecision(4)));
}

export function duration(run: Pick<Run, "started_at" | "finished_at">, now = Date.now() / 1000) {
  if (run.started_at == null) return "—";
  const seconds = Math.max(0, Math.round((run.finished_at ?? now) - run.started_at));
  if (seconds < 60) return seconds + " s";
  if (seconds < 3600) return Math.floor(seconds / 60) + " min " + (seconds % 60) + " s";
  return Math.floor(seconds / 3600) + " h " + Math.floor((seconds % 3600) / 60) + " min";
}

export const reasons: Record<string, string> = {
  completed: "The recipe finished and its report passed validation.",
  cancelled: "Cancelled by an operator.",
  exit_code: "The recipe exited with an error.",
  invalid_report: "The recipe finished without a valid report.",
  timeout: "The run reached the configured wall-time limit.",
  supervisor_lost: "The supervising process stopped before the recipe finished.",
  supervisor_error: "The supervisor could not close the run normally.",
  launch_failed: "The supervisor could not be started.",
};

export function readParam(name: string) {
  return new URLSearchParams(location.search).get(name) || "";
}
export function studyUrl(params: Record<string, string>) {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  return url;
}
