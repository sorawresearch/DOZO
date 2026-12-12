// Model arena data: published results with sources, lab benchmark results and source pulls.
// Server: dozo/model_arena/leaderboards.py through web/preview_server.py. Source: design/prototype/Arena*.dc.html.
import { site } from "../../site";
import { usePoll } from "../../data";
import { readSnapshot } from "../../responseCache";
import type { ImportedBoard, ImportConfig } from "./importTypes";

export type Provenance = "stated" | "measured" | "estimated";
export type Memory = { gb: number; bound: "min" | "approx" | "exact"; kind: Provenance; source: string | null } | null;
export type Family = { id: string; name: string; monogram: string; color: string; hf_org: string | null; logo_url?: string | null; logo_source?: string | null };
export type Computers = Record<"simulation" | "onboard",{label:string; card:string; gb:number; capacity_gib:number}>;
export type Model = {
  workspace_registration?: string; registration_revision?: string;
  hardware_capacity_gb?: Record<keyof Computers, number>;
  id: string;
  family: string;
  name: string;
  summary: string;
  series?: string; logo_url?: string | null; logo_source?: string | null; parent_model?: string | null; weights_url?: string | null;
  checkpoint_metadata?: { url: string; revision: string; format: string; bytes: number; file_count: number; parameter_count?: number | null; label: string } | null;
  resource_profile?: {
    stages: string[]; notes?: string | null; artifact_bytes?: number | null; source_url: string | null;
    weights: { id: string; label: string; url: string }[];
    modes: { stage: string; variant: string | null; min_gpus: number; min_total_memory_gib: number | null;
      min_memory_gib_per_gpu: number | null; guidance: string; source_url: string | null }[];
  };
  released: string | null;
  hf_repo?: string;
  foundation_id?: string;
  params: { value: number | null; kind: Provenance; source: string | null; evidence_url?: string; source_revision?: string };
  inputs: ("language" | "third_person" | "wrist" | "proprio")[] | null;
  arms: string | null;
  license: string | null;
  open_weights: boolean | null;
  checkpoints?: string[];
  memory: Record<"inference" | "lora" | "full" | "int4", Memory>;
};
export type SourceState = "current" | "changed" | "unreachable" | "reading" | "waiting" | "unconfirmed";
export type Source = {
  id: string;
  title: string;
  url: string;
  kind: "arxiv" | "github" | "huggingface" | "page" | "robodojo";
  reporter: "self" | "third";
  version: string | null;
  checked_at: number | null;
  state: SourceState;
  note: string | null;
  took: number | null;
  unconfirmed: number;
  extracts_scores?: boolean;
};
export type Published = {
  key: string;
  model: string;
  benchmark: string;
  suite: string;
  value: number;
  source: string;
  protocol: "reference" | "deviation";
  deviation: string | null;
  third_party: boolean;
  status: "confirmed" | "unconfirmed" | "changed";
  reported_model?: string | null; successes?: number | null;
  evidence_url?: string | null;
  locator?: string | null;
  source_revision?: string | null;
  source_sha256?: string | null;
  checked_at?: number | null;
  episodes?: number | null;
  protocol_note?: string | null;
  contributor?: string | null; edition?: string | null; artifact_url?: string | null;
  verification?: string | null;
  metric_unit?: string; official_rank?: number; ranked_entries?: number;
  confirmed_by: string | null;
  confirmed_at: number | null;
};
export type LabTask = { label: string; base_metrics?: Record<string,number>; metrics: Record<string,number>; episodes?: number; successes?: number; samples?: number; errors?: number };
export type LabResult = { tasks?: LabTask[]; checkpoint: string; suite: string; suite_kind?: string; value: number; episodes: number | null; run_id: string; at: number | null;
  metric: string; unit?: string; higher_is_better?: boolean; protocol_id: string | null; comparable: boolean; reason?: string | null; planned_episodes?: number | null;
  successes?: number | null; errors?: number | null; samples?: number | null; evidence_url?: string;
  metrics?: Record<string, number>; base_metrics?: Record<string, number> | null };
export type LabAttempt = { run_id: string; checkpoint: string; suite: string; state: string; at: number | null; reason: string | null };
export type Checkpoint = { available?: boolean; compatible_suites?: string[]; id: string; label: string; base_model: string | null; created_at: number | null };
export type SampleCounts = { episodes?: number; successes?: number };
export type Pending = SampleCounts & { previous_counts?: SampleCounts; id: string; source: string; kind: "version" | "value" | "score"; label: string; was: unknown; now: unknown; model?: string; benchmark?: string; suite?: string; source_revision?: string; fingerprint?: string; locator?: string; evidence_url?: string; found_at: number };
export type Pull = {
  id: string;
  started_at: number;
  finished_at?: number;
  by: string;
  state: "running" | "stopping" | "stopped" | "done";
  sources: Record<string, { state: SourceState; note?: string | null; took?: number; version?: string }>;
  /** Present when the pull read only these sources; the others keep their last readings. */
  only?: string[];
};
export type Suite = { id: string; label: string; metric_unit?: string; episodes?: number | null };
export type Protocol = { label: string; reference: string; primary_summary_suite?: string; suites: Suite[] };
export type MatrixPreferences = { default_benchmarks: string[]; visible_benchmarks: string[]; revision: string };
export type Breakdown = { dimensions: Record<string,[number,number]>; tasks: Record<string,[number,number]> };
export type Arena = {
  full_list: boolean; tracked_models: string[]; lab_snapshot_ready?: boolean; breakdowns: Record<string, Breakdown>;
  matrix: MatrixPreferences;
  imports?: ImportedBoard[];
  import_config?: ImportConfig;
  computers: Computers;
  revision: string;
  operator: boolean;
  can_review?: boolean;
  protocols: Record<string, Protocol>;
  families: Family[];
  models: Model[];
  sources: Source[];
  published: Published[];
  lab: LabResult[];
  lab_attempts?: LabAttempt[];
  checkpoints: Checkpoint[];
  lab_suites: { id: string; label: string; kind?: string; description?: string }[];
  pending: Pending[];
  pull: Pull | null;
  log: { at: number; source: string; what: string; decision: string; by: string }[];
  history: { at: number; counts: Partial<Record<SourceState, number>> }[];
};

export const arenaPath = "/api/arena";
/** What the Sources view reads with part=sources: no imported board, matrix preference or workspace evaluation. */
export type ArenaSources = Pick<Arena, "sources" | "pending" | "pull" | "log" | "history" | "can_review" | "operator" | "revision"
  | "protocols" | "families" | "models" | "published" | "full_list" | "tracked_models" | "lab_snapshot_ready">;

/** Poll faster while a pull is running so its progress moves. */
export function useArena(revision = 0, pulling = false, focus = "", details = "", population: string | null = null, part = "") {
  const query = new URLSearchParams();
  if (part) query.set("part", part);
  if (population === "full" || population === "tracked") query.set("list", population);
  if (focus) query.set("models", focus);
  if (details) query.set("details", details);
  return usePoll<Arena>(arenaPath + (query.size ? "?" + query : ""), pulling ? site.ui.run_poll_ms : site.ui.insights_poll_ms, revision);
}

export async function arenaWrite<T = Arena>(path: "/api/arena/pull" | "/api/arena/stop" | "/api/arena/review" | "/api/arena/preferences" | `/api/arena/imports/${"preview"|"save"|"refresh"|"remove"|"jobs"|"jobs/table"|"papers/save"|"credentials/issue"|"credentials/revoke"|"submissions/review"}`, body: object = {}): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workcell-Action": "arena" },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Request failed (" + response.status + ")");
  return result as T;
}


export async function arenaGet<T>(suffix: string, signal?: AbortSignal): Promise<T> {
  return readSnapshot<T>("/api/arena/imports/" + suffix, signal);
}
