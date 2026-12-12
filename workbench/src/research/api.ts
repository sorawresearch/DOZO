
export type Source = {
  id: string;
  name: string;
  channel: string;
  simulator: string;
  task: string;
  method?: string;
  model?: string;
  state: string;
  outcome: string | boolean | null;
  updated_at: number;
  capture_session_id?: string;
  /** In any saved version. Absent on hosts that predate the field. */
  versioned?: boolean;
};
export type Dataset = {
  id: string;
  name: string;
  channel: string;
  version: number;
  created_at: number;
  digest: string;
  run_count: number;
  sample_count: number;
  splits: { train: number; validation: number };
  split_policy?: { mode?: string; plan_id?: string; seed?: number; validation_fraction: number };
  features: string[];
  /** Working label counts. Absent on hosts that predate annotations. */
  labels?: { labeled: number; review: number };
  /** Label snapshot frozen into this version when it was created from an earlier one. */
  annotations?: { sha256: string; count: number; from_version: string };
};
export type Sample = {
  run_id: string;
  split: string;
  t_s: number;
  dt_s: number;
  state: number[];
  action?: number[];
  next_state: number[];
};
export type DatasetDetail = Dataset & {
  schema: Record<string, unknown> | string;
  preview?: Sample[];
  config_revision?: string;
  sources: {
    run_id: string;
    simulator: string;
    task: string;
    method: string;
    model?: string;
    sha256: string;
    channel_sha256: string;
    split_group?: string;
    group_label?: string;
    group_origin?: string;
    result_sha256: string;
    split: string;
    sample_count: number;
    outcome?: string | null;
  }[];
};
export type Metrics = {
  epoch: number;
  recorded_at?: number;
  cuda_peak_allocated_bytes?: number;
  train_loss: number;
  validation_loss: number | null;
  train_samples: number;
  validation_samples: number;
  train_persistence_loss?: number;
  validation_persistence_loss?: number | null;
};
export type Job = {
  launch_settings?: {workspace_revision: string | null; overrides: Record<string, unknown>} | null;
  id: string;
  version_id: string;
  recipe: string;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  mode: string;
  parent_job_id: string | null;
  compute_device?: "CPU" | "CUDA";
  gpu_index?: number | null;
  epochs: number;
  learning_rate: number;
  epoch: number;
  created_at: number;
  updated_at: number;
  metrics: Metrics | null;
  error: string | null;
  archive_error?: string;
  has_checkpoint: boolean;
  checkpoint_card?: { trashed: boolean; purged?: boolean };
  config_revision?: string | null;
  dataset_digest: string;
};
export type Recipe = {
  id: string;
  label: string;
  available: boolean;
  inference_available?: boolean;
  device: string;
  description: string;
  loss_label?: string;
  finetune_device?: "CUDA" | null;
  channel: string | null;
};
export const versionsPath = "/api/data/versions";
export const jobsPath = "/api/training/jobs";
export function resource(base: string, id: string) {
  return base + "/" + encodeURIComponent(id);
}
export async function submit<T>(
  path: string,
  action: "dataset" | "train",
  body: object,
  revision: string,
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Workcell-Action": action,
      "X-Dozo-Config": revision,
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = result.error || "Request failed (" + response.status + ")";
    throw new Error(
      response.status === 428
        ? error + " Reload this page to review the current settings."
        : error,
    );
  }
  return result;
}
export function initialParam(name: string) {
  return new URLSearchParams(location.search).get(name) || "";
}
export function recordHref(
  page: "data" | "training" | "simulation" | "annotation" | "augmentation" | "runs",
  params: Record<string, string> = {},
) {
  const url = new URL(location.pathname, location.origin);
  url.search = new URLSearchParams(params).toString();
  url.hash = page;
  return url.href;
}
export function rememberSelection(
  page: "data" | "training" | "annotation" | "augmentation",
  id: string | null,
) {
  const key = page === "training" ? "job" : "version";
  const url = new URL(location.href);
  const channel = page === "data" && !url.searchParams.has("source") && url.searchParams.get("channel");
  url.search = id ? new URLSearchParams({ [key]: id }).toString() : "";
  if (channel) url.searchParams.set("channel", channel);
  history.replaceState(history.state, "", url);
}
export function timestamp(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds)) return "Time unavailable";
  return new Date(seconds * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
export function displayMetric(n?: number | null) {
  return n == null || !Number.isFinite(n)
    ? "—"
    : n !== 0 && Math.abs(n) < 1e-3 ? n.toExponential(3) : Number(n.toPrecision(5)).toString();
}
export function splitName(value: string) {
  return value === "train"
    ? "Training"
    : value === "validation"
      ? "Validation"
      : value;
}

export const datasetChannels: ReadonlyMap<string, string> = new Map([
  ["grasp-telemetry-v1", "Grasp telemetry"],
  ["robodojo-joint-control-v1", "Joint control"],
]);

export function sourceHint(channel: string) {
  if (channel === "grasp-telemetry-v1") return "Use a completed Yellow cube grasp run in MuJoCo or Isaac Sim with a saved trajectory.";
  if (channel === "robodojo-joint-control-v1") return "Use a completed RoboDojo run with recorded joint commands and measured arm states.";
  return "Use completed simulation trajectories for numerical training.";
}

export function channelName(id: string) {
  return datasetChannels.get(id) ?? id;
}

export type Media = {
  cameras: string[];
  step_frames: boolean;
  replay: boolean;
  still: boolean;
  reason: string | null;
};
export type LabelStatus = "labeled" | "review";
export type Episode = {
  run_id: string;
  split: string;
  sample_count: number;
  simulator: string;
  task: string;
  method: string | null;
  model?: string | null;
  outcome: string | null;
  start_s?: number | null;
  facts_loaded?: boolean;
  duration_s: number | null;
  instruction: string | null;
  /** Null when the host does not index media; then the run archive endpoints are tried directly. */
  media: Media | null;
  annotation: { status: LabelStatus; updated_at: number } | null;
};
export type Box = [number, number, number, number, number, string];
export type Point = [number, number, number, string];
export type Segment = [number, number, string];
export type Label = {
  instruction: string | null;
  outcome: "success" | "unsuccessful" | "error" | null;
  quality: "good" | "usable" | "exclude" | null;
  tags: string[];
  note: string | null;
  segments: Segment[];
  boxes: Box[];
  points: Point[];
};
export type LabelRecord = {
  run_id: string;
  status: LabelStatus | null;
  revision: string | null;
  updated_at: number | null;
  label: Label | null;
};
export type LabelSchema = {
  outcomes: string[];
  qualities: string[];
  tags: string[];
  segment_labels: string[];
  object_labels: string[];
  limits: Record<string, number>;
};
type Toggle<P> = { enabled: boolean } & P;
export type AugmentRecipe = {
  image: {
    crop: Toggle<{ min_scale: number }>;
    color_jitter: Toggle<{ strength: number; hue: number }>;
    camera_shift: Toggle<{ pixels: number }>;
    noise: Toggle<{ sigma: number }>;
    background: Toggle<object>;
  };
  trajectory: {
    action_noise: Toggle<{ sigma: number }>;
    temporal_stride: Toggle<{ max_stride: number }>;
    mirror: Toggle<object>;
  };
  language: { paraphrase: Toggle<{ variants: string[] }> };
  copies: number;
  seed: number;
};
export type AugmentInfo = {
  operator: boolean;
  channel: string;
  saved: { recipe: AugmentRecipe; revision: string; updated_at: number } | null;
  limits: Record<string, Record<string, Record<string, [number, number, boolean]>>>;
  max_paraphrases: number;
  unavailable: Record<string, string>;
  training: { applied: boolean; reason: string };
  save_as_version: { available: boolean; reason: string };
};

export const cameraNames: Record<string, string> = {
  cam_high: "Observation",
  cam_left_wrist: "Left wrist",
  cam_right_wrist: "Right wrist",
};
/** One recorded camera image of measured state `step` (an observation folder of the run archive). */
export function frameUrl(versionId: string, runId: string, step: number, camera: string) {
  return (
    resource(versionsPath, versionId) +
    "/sources/" +
    encodeURIComponent(runId) +
    "/frames/" +
    step +
    "/" +
    camera
  );
}
/** Episode-level recordings served from the run archive on every research host. */
export function runMedia(runId: string, kind: "frame" | "replay" | "left-wrist" | "right-wrist") {
  return "/api/runs/" + encodeURIComponent(runId) + "/" + kind;
}
/** Replace one editable record (labels or a recipe). The server checks the revision you loaded. */
export async function put<T>(path: string, body: object, revision: string): Promise<T> {
  const response = await fetch(path, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "X-Workcell-Action": "dataset",
      "X-Dozo-Config": revision,
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Request failed (" + response.status + ")");
  return result;
}
export function outcomeView(outcome: string | null | undefined): {
  text: string;
  tone: "success" | "danger" | "neutral";
} {
  if (!outcome) return { text: "No outcome recorded", tone: "neutral" };
  const text = outcome.replaceAll("_", " ");
  const tone = /pass|success|held/.test(outcome) ? "success" : /fail|error/.test(outcome) ? "danger" : "neutral";
  return { text: text[0].toUpperCase() + text.slice(1), tone };
}
export function taskName(task: string) {
  const text = task.replaceAll("_", " ");
  return text[0]?.toUpperCase() + text.slice(1);
}
export function seconds(value: number | null | undefined) {
  return value == null ? "—" : value.toFixed(value < 10 ? 2 : 1) + " s";
}
