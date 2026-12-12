import { displayMetric } from "../api";
import { utcLabel } from "../trainingMetricSeries";

export type Card = {
  revision: number;
  tags: string[];
  starred: boolean;
  trashed: boolean;
  purged?: boolean;
  removed_bytes?: number;
  purged_at?: number;
};
export type Scores = Record<string, number | null>;
export type Checkpoint = {
  id: string;
  label: string;
  recipe: string;
  kind: "adapter" | "dynamics" | "foundation";
  stage?: "pretrain" | "finetune";
  model_id?: string;
  inference_available?: boolean;
  state: string;
  created_at: number;
  saved_at: number;
  dataset: string | null;
  scene_input?: { scene_id: string; run_id: string; scene_revision: string; manifest_sha256: string } | null;
  scene_policy?: { compatible: boolean; reason: string | null; action_schema: string | null; task_id?:string | null;
    contract?:{observer:string;clock:string|null;tasks:string[];engines:string[];executor:string|null;station:boolean;scorer:string|null} };
  parent_id: string | null;
  base_model: string | null;
  digest: string;
  bytes: number | null;
  files: {
    name: string;
    bytes: number | null;
    sha256: string;
    url: string | null;
  }[];
  card: Card;
  archive_error?: string;
  purge_blocked: string | null;
  metrics: Scores;
  benchmark_suites?: string[];
  unverified_benchmarks?: number;
  benchmarks: {
    id: string;
    label: string;
    suite: string;
    kind: string;
    headline_metric?: "translation_rmse" | "token_accuracy" | "success_rate";
    config_revision?: string;
    protocol_id?: string | null;
    saved_at: number;
    metrics: Scores;
    episodes: number | null;
    samples: number | null;
  }[];
};
export type Catalog = {
  operator: boolean;
  revision: string;
  checkpoints: Checkpoint[];
};

export const checkpointPath = "/api/training/checkpoints";

export function bytes(n: number | null) {
  if (n === null) return "Unavailable";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
  if (n < 2 ** 30) return (n / 2 ** 20).toFixed(1) + " MiB";
  return (n / 2 ** 30).toFixed(2) + " GiB";
}
export function inferenceJob(item?: Checkpoint) {
  return item?.kind === "dynamics" && item.inference_available && item.state === "completed" && !item.card.trashed && item.dataset
    ? { id: item.id, version_id: item.dataset }
    : null;
}
export function checkpointTitle(r: Checkpoint) {
  return r.label + " · " + r.id.slice(-6);
}
export function metricLabel(key: string) {
  if (key === "action_mae") return "Normalized action MAE";
  if (key === "token_accuracy") return "Token accuracy";
  return key.replace(/_/g, " ").replace(/^./, (s) => s.toUpperCase());
}
export function formatScore(key: string, value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (/accuracy$|fraction$|success_rate$/.test(key))
    return (value * 100).toFixed(1) + "%";
  // Times in a metrics record are UNIX seconds; numbers read like the training pages.
  if (/_at$/.test(key)) return utcLabel(value) + " UTC";
  return Number.isInteger(value) ? value.toLocaleString() : displayMetric(value);
}
