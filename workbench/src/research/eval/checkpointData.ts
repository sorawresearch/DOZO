// The checkpoint catalog (GET /api/training/checkpoints) and how Checkpoints, a checkpoint's page and the Home
// widgets describe one checkpoint: its training data, size, performance and whether Compare accepts it. The
// catalog lists the saved weights of both training paths in the active workspace, newest saved first: numerical
// dynamics models from the training queue and VLA adapter and foundation checkpoints from the VLA run registry.
import { displayMetric } from "../api";
import { formatAt } from "../../ui/time";
import { evaluationHeadline, formatMetric, isNum } from "./evalData";

/** The editable checkpoint card the server keeps beside the weights. */
export type Card = {
  /** Incremented on every card write. A write sends the revision it read and the server rejects a stale one. */
  revision: number;
  tags: string[];
  starred: boolean;
  /** In Trash: downloads are hidden and new training or evaluation from it is refused. Reversible. */
  trashed: boolean;
  /** The weights were permanently deleted; the run and evaluation records remain. */
  purged?: boolean;
  /** Logical bytes the purge removed. */
  removed_bytes?: number;
  /** When the weights were purged, in UNIX seconds. */
  purged_at?: number;
};
/** Scalar metrics by key. A key ending in `_at` holds a time in UNIX seconds; null is unmeasured. */
export type Scores = Record<string, number | null>;
/** One saved checkpoint as the catalog lists it. Times are UNIX seconds. */
export type Checkpoint = {
  id: string;
  label: string;
  recipe: string;
  /** `dynamics`: a numerical model from the training queue; `adapter`: an OpenVLA fine-tune; `foundation`: a
   * foundation-model run. Only the last two are policies that benchmarks score. */
  kind: "adapter" | "dynamics" | "foundation";
  stage?: "pretrain" | "finetune";
  model_id?: string;
  /** A dynamics recipe whose archive verified and which registers a predictor, so Test predictions can run. */
  inference_available?: boolean;
  /** The training run's state, such as "running" or "completed". */
  state: string;
  created_at: number;
  /** When the run last updated its record; the catalog is sorted by this, newest first. */
  saved_at: number;
  /** The dataset version ID (dynamics), the dataset ID or digest the run recorded (VLA), or null. */
  dataset: string | null;
  scene_input?: { scene_id: string; run_id: string; scene_revision: string; manifest_sha256: string } | null;
  scene_policy?: { compatible: boolean; reason: string | null; action_schema: string | null; task_id?:string | null;
    contract?:{observer:string;clock:string|null;tasks:string[];engines:string[];executor:string|null;station:boolean;scorer:string|null} };
  /** The checkpoint this one was fine-tuned from (dynamics only; VLA runs always start from published weights). */
  parent_id: string | null;
  /** The published model a VLA run started from; null for dynamics models. */
  base_model: string | null;
  /** The SHA-256 of the sealed weights. Card writes send it so a write cannot apply to different weights. */
  digest: string;
  /** Total stored bytes; 0 after a purge, null when some weight file is unavailable. */
  bytes: number | null;
  files: {
    name: string;
    bytes: number | null;
    sha256: string;
    /** The download URL; null while the checkpoint is in Trash or the file is unavailable. */
    url: string | null;
  }[];
  card: Card;
  /** Why the recorded run settings could not be verified. Downloads, inference and card changes are withheld. */
  archive_error?: string;
  /** Why the weights cannot be purged now (a dependent run or scene, an unavailable or hard-linked file, an
   * unverified archive); null when purge is allowed. */
  purge_blocked: string | null;
  /** Measurements the training run recorded with these weights. */
  metrics: Scores;
  /** IDs of the benchmark suites that fit this checkpoint; empty while it is in Trash. */
  benchmark_suites?: string[];
  /** Completed benchmarks whose record names this run but not the weights' digest, so they are not listed here. */
  unverified_benchmarks?: number;
  /** Completed benchmarks of these exact weights, newest attempt first. */
  benchmarks: {
    id: string;
    label: string;
    suite: string;
    kind: string;
    headline_metric?: "translation_rmse" | "token_accuracy" | "success_rate";
    config_revision?: string;
    protocol_id?: string | null;
    /** The suite's display name. Older services omit it. */
    suite_label?: string;
    created_at?: number;
    saved_at: number;
    metrics: Scores;
    /** Scored episodes (simulation suites); null when the report does not say. */
    episodes: number | null;
    /** Scored frames (offline suites); null when the report does not say. */
    samples: number | null;
  }[];
};
/** The catalog response. */
export type Catalog = {
  /** Whether the reader may edit research records in this workspace (card edits, Trash, purge, benchmarks). */
  operator: boolean;
  /** The research configuration revision; card writes send it as `X-Dozo-Config` and fail when it moved on. */
  revision: string;
  checkpoints: Checkpoint[];
};

/** The checkpoint catalog. `PUT {checkpointPath}/{id}` edits one checkpoint's card or purges its weights. */
export const checkpointPath = "/api/training/checkpoints";

/** The data a checkpoint trained on: a saved dataset version by name, else the recorded ID. An OpenVLA adapter's
 * data reads "Demonstrations" with the first eight characters of its recorded ID.
 * @param versions Saved dataset versions; absent while they load, which shows the raw ID. */
export function datasetLabel(r: Checkpoint, versions?: { id: string; name: string; version: number }[]) {
  if (!r.dataset) return "Dataset not recorded";
  if (r.kind === "adapter") return "Demonstrations · " + r.dataset.slice(0, 8);
  const v = versions?.find((x) => x.id === r.dataset);
  return v ? v.name + " · v" + v.version : r.dataset;
}

/** A byte count in binary units (B, KiB, MiB, GiB). Null reads "Unavailable". */
export function bytes(n: number | null) {
  if (n === null) return "Unavailable";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
  if (n < 2 ** 30) return (n / 2 ** 20).toFixed(1) + " MiB";
  return (n / 2 ** 30).toFixed(2) + " GiB";
}
/**
 * The input for Test predictions, or null when the checkpoint cannot run inference: only a completed dynamics
 * model with a registered predictor, outside Trash and with a recorded dataset version qualifies.
 * @returns The run ID and the dataset version whose samples the predictor reads.
 */
export function inferenceJob(item?: Checkpoint) {
  return item?.kind === "dynamics" && item.inference_available && item.state === "completed" && !item.card.trashed && item.dataset
    ? { id: item.id, version_id: item.dataset }
    : null;
}
/** A checkpoint's display name: its label and the last six characters of its ID. */
export function checkpointTitle(r: Checkpoint) {
  return r.label + " · " + r.id.slice(-6);
}
/** A metric key as words: the two keys with fixed names, else the key with underscores as spaces, capitalized. */
export function metricLabel(key: string) {
  if (key === "action_mae") return "Normalized action MAE";
  if (key === "token_accuracy") return "Token accuracy";
  return key.replace(/_/g, " ").replace(/^./, (s) => s.toUpperCase());
}
/**
 * A training or evaluation measurement as text. Keys ending in accuracy, fraction or success_rate are 0–1 fractions
 * shown as percentages; keys ending in `_at` are times in the shared format; whole numbers get digit grouping.
 * Missing and non-finite values read "—".
 */
export function formatScore(key: string, value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (/accuracy$|fraction$|success_rate$/.test(key))
    return (value * 100).toFixed(1) + "%";
  // Times in a metrics record are UNIX seconds; numbers read like the training pages.
  if (/_at$/.test(key)) return formatAt(value);
  return Number.isInteger(value) ? value.toLocaleString() : displayMetric(value);
}

/** Units of a native evaluation score that is not a fraction. The scene held-out action suite scores in meters and
 * radians; other suites score in the controller's own units. Other metrics have no unit (""). */
export function scoreUnit(key: string, suite: string) {
  if (key === "translation_rmse") return suite === "scene-heldout-actions" ? "m" : "native controller units";
  if (key === "rotation_rmse") return suite === "scene-heldout-actions" ? "rad" : "native controller units";
  return "";
}

/** An evaluation's headline score: a percentage, or a native value at full precision. */
export function evaluationText(e: Checkpoint["benchmarks"][number]) {
  const { spec, value } = evaluationHeadline(e);
  return spec.fraction ? formatMetric(value, spec) : formatScore(spec.key, value);
}

/** What Checkpoints, its detail page and Home show as a checkpoint's performance: the headline
 * score of its latest saved evaluation, else a training measurement labeled as such.
 * The training fallback is the validation loss for a dynamics model; for a policy, token accuracy, then
 * normalized action MAE, then the first finite metric the run recorded.
 * @returns null when nothing was measured; otherwise the formatted value, metric label, unit, source (suite label
 *   or "Training"), the time it was saved (UNIX seconds) and, for an evaluation, the evaluation itself. */
export function performance(r: Checkpoint) {
  const latest = r.benchmarks[0];
  if (latest) {
    const { spec, value } = evaluationHeadline(latest);
    return { value: evaluationText(latest), metric: spec.label, unit: spec.fraction ? "" : scoreUnit(spec.key, latest.suite),
      source: latest.suite_label ?? latest.suite, when: latest.saved_at, evaluation: latest };
  }
  const key = r.kind === "dynamics" ? "validation_loss"
    : ["token_accuracy", "action_mae", ...Object.keys(r.metrics)].find(k => isNum(r.metrics[k]));
  if (!key || !isNum(r.metrics[key])) return null;
  return { value: formatScore(key, r.metrics[key]), metric: metricLabel(key), unit: "", source: "Training", when: r.saved_at };
}

/** Compare checkpoints accepts saved policy checkpoints that have a benchmark suite.
 * @returns The sentence that says why this checkpoint cannot be compared (shown beside its disabled checkbox),
 *   or "" when it can. */
export function compareBlocker(r: Checkpoint) {
  if (r.kind === "dynamics") return "Dynamics models are compared by their training curves.";
  if (r.card.trashed) return "Restore from Trash to compare.";
  if (r.kind === "foundation" && !r.benchmark_suites?.length) return "No benchmark suite fits this checkpoint.";
  return "";
}
