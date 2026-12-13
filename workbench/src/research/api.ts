// Shared client of the dataset and numerical training APIs on the Simulation Computer: the record types the
// Datasets and Training pages read, the write helpers that carry the research settings revision, address helpers
// for deep links between Datasets, Training, Simulation and Run history, and small display formatters. Every
// read and write is scoped by the gateway to the active workspace; the `operator` flag in list answers says
// whether the caller may write.

/**
 * A completed simulation run whose trajectory fits a data channel, as listed by GET /api/data/sources (trashed
 * runs are left out). `updated_at` is seconds since the epoch; `capture_session_id` is the recorded capture
 * session, which keeps the run's split group fixed.
 */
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
/**
 * A dataset version summary as listed by GET /api/data/versions (newest saved first) and returned by
 * POST /api/data/versions. A version is immutable once saved.
 * - `version`: the version number within `name`, allocated by the server; `created_at`: seconds since the epoch.
 * - `digest`: the version's SHA-256 fingerprint over its channel, pinned sources, split plan and frozen labels.
 * - `run_count`: source runs; `sample_count`: transitions; `splits`: transitions in each split.
 * - `split_policy`: the split plan (`plan_id`, its `seed` and the target `validation_fraction`, 0–1); absent on
 *   versions saved with a per-version assignment.
 * - `features`: the channel's state signal names, in state-vector order.
 */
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
/**
 * One transition of a source run: the measured `state` at simulated time `t_s` (seconds), the executed `action`
 * when the channel records commands, and the measured `next_state` after `dt_s` seconds. Vectors follow the
 * version's `features` order.
 */
export type Sample = {
  run_id: string;
  split: string;
  t_s: number;
  dt_s: number;
  state: number[];
  action?: number[];
  next_state: number[];
};
/**
 * A version's full manifest: GET /api/data/versions/ID (with `preview`, the first page of transitions) or
 * GET /api/data/versions/ID/manifest (without it).
 * - `schema`: the channel schema; string arrays such as `units` and `action_features` are read with `channelStrings`.
 * - `config_revision`: the research settings revision the version was built under; absent on older versions.
 * - `sources`: each pinned run with the SHA-256 of its native data, channel projection and result, its split,
 *   its split group and capture-session label (`group_origin` says whether the label was recorded or declared),
 *   and its transition count.
 */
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
/**
 * The metrics of one completed epoch of a numerical training run. Losses are in the recipe's loss units
 * (`Recipe.loss_label`); the persistence losses are the predict-no-change baseline on the same samples.
 * `validation_loss` is null when the version has no validation transitions. `recorded_at` is seconds since the
 * epoch and `cuda_peak_allocated_bytes` the peak GPU memory of a CUDA run.
 */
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
/**
 * A numerical training run under Training → Manage runs, as listed by GET /api/training/jobs and returned by its
 * writes (launch, cancel, retry).
 * - `version_id` and `dataset_digest` pin the dataset version it trains on; `recipe` is a `Recipe.id`.
 * - `mode` is "train", or "fine-tune" when `parent_job_id` names the run whose checkpoint it starts from.
 * - `epoch` counts completed epochs out of `epochs`; `metrics` are the latest epoch's, null before the first.
 * - `created_at` and `updated_at` are seconds since the epoch.
 * - `has_checkpoint` is false once the checkpoint is in Trash; `checkpoint_card` carries its Trash state.
 * - `config_revision` and `launch_settings` record the settings and workspace overrides it was launched with.
 */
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
/**
 * A numerical training recipe from the GET /api/training/jobs catalog. `available` says whether it can train
 * here, `inference_available` whether a finished checkpoint can predict, `channel` the data channel it reads
 * (null for any), and `finetune_device` the device a fine-tune runs on (null when the recipe has no GPU fine-tune).
 */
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
/** The dataset version collection: GET lists, POST creates; per-version paths hang off it. */
export const versionsPath = "/api/data/versions";
/** The numerical training run collection: GET lists runs and recipes, POST launches a run. */
export const jobsPath = "/api/training/jobs";
/** `base` + "/" + the URL-encoded `id`, e.g. resource(versionsPath, id) for one version. */
export function resource(base: string, id: string) {
  return base + "/" + encodeURIComponent(id);
}
/**
 * POST a JSON body as a research write and return the parsed answer.
 *
 * @param path The endpoint, e.g. `versionsPath` or a run's cancel path.
 * @param action The `X-Workcell-Action` the gateway requires for that path: "dataset" for dataset writes,
 *   "train" for training writes. A mismatch is refused.
 * @param revision The research settings revision the form loaded, sent as `X-Dozo-Config`. The server answers
 *   428 when it is missing and 409 when the settings changed after the form loaded them.
 * @returns The response body.
 * @throws Error with the server's message, or "Request failed (status)"; a 428 adds a hint to reload the page.
 */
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
/** The current address's query parameter `name`, or "" when absent. Read at call time, not only on load. */
export function initialParam(name: string) {
  return new URLSearchParams(location.search).get(name) || "";
}
/**
 * An absolute in-app link to a workbench page with the given query, e.g. recordHref("data", { version: id })
 * gives …?version=ID#data. Pages read these parameters on mount and on popstate.
 */
export function recordHref(
  page: "data" | "training" | "simulation" | "runs" | "studies",
  params: Record<string, string> = {},
) {
  const url = new URL(location.pathname, location.origin);
  url.search = new URLSearchParams(params).toString();
  url.hash = page;
  return url.href;
}
/**
 * Record the selected dataset version (`?version=`) or training run (`?job=`) in the current history entry, or
 * clear the query for null. It replaces the entry rather than pushing one, so selecting does not add Back steps.
 * A library channel filter (`?channel=` without `?source=`) on Datasets survives.
 */
export function rememberSelection(
  page: "data" | "training",
  id: string | null,
) {
  const key = page === "training" ? "job" : "version";
  const url = new URL(location.href);
  const channel = page === "data" && !url.searchParams.has("source") && url.searchParams.get("channel");
  url.search = id ? new URLSearchParams({ [key]: id }).toString() : "";
  if (channel) url.searchParams.set("channel", channel);
  history.replaceState(history.state, "", url);
  // A picker can change the sidebar's dataset links without a navigation.
  if (key === "version") window.dispatchEvent(new Event("dozo:dataset-location"));
}
/** The string array `schema[key]` of a version (e.g. "units", "action_features"), or [] when absent or not all strings. */
export function channelStrings(detail: DatasetDetail, key: string): string[] {
  const value =
    typeof detail.schema === "object" ? detail.schema[key] : undefined;
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? value
    : [];
}
/** A metric with five significant digits, exponent notation below 1e-3 in magnitude, and "—" when missing or not finite. */
export function displayMetric(n?: number | null) {
  return n == null || !Number.isFinite(n)
    ? "—"
    : n !== 0 && Math.abs(n) < 1e-3 ? n.toExponential(3) : Number(n.toPrecision(5)).toString();
}
/** The display name of a split ID: "train" → "Training", "validation" → "Validation", anything else as is. */
export function splitName(value: string) {
  return value === "train"
    ? "Training"
    : value === "validation"
      ? "Validation"
      : value;
}

/** The built-in data channels and their display names. The library offers them before any version uses them. */
export const datasetChannels: ReadonlyMap<string, string> = new Map([
  ["grasp-telemetry-v1", "Grasp telemetry"],
  ["robodojo-joint-control-v1", "Joint control"],
]);

/** What kind of run makes eligible source data for `channel`, for empty states; a generic hint for other channels. */
export function sourceHint(channel: string) {
  if (channel === "grasp-telemetry-v1") return "Use a completed Yellow cube grasp run in MuJoCo or Isaac Sim with a saved trajectory.";
  if (channel === "robodojo-joint-control-v1") return "Use a completed RoboDojo run with recorded joint commands and measured arm states.";
  return "Use completed simulation trajectories for numerical training.";
}

/** The display name of a data channel, or its ID when it is not a built-in channel. */
export function channelName(id: string) {
  return datasetChannels.get(id) ?? id;
}

/**
 * Which recordings of a pinned source run are still in the run archive. Frames are not part of a version, so a
 * trashed or deleted run loses them while its transitions remain.
 * - `cameras`: cameras with per-step images (`cam_high`, `cam_left_wrist`, `cam_right_wrist`); `step_frames` is
 *   true when there is at least one.
 * - `replay`: an episode video exists; `still`: a single observation image exists.
 * - `reason`: why nothing can be shown (Trash, workspace access, missing folder or no frames), else null.
 */
export type Media = {
  cameras: string[];
  step_frames: boolean;
  replay: boolean;
  still: boolean;
  reason: string | null;
};
/** A working label's state: settled ("labeled") or flagged for another look ("review"). */
export type LabelStatus = "labeled" | "review";
/**
 * One source run of a version as listed by GET /api/data/versions/ID/episodes: its split, transition count,
 * provenance, outcome, duration and instruction (null when unrecorded, or not yet loaded when `facts_loaded` is
 * false), its media and its working label state (null when unlabeled). Times are seconds.
 */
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
// Frames are indexed by measured state: frame k is the observation before transition k, and frame sample_count is
// the final next_state. Coordinates are normalized to the frame (0–1, origin at the top left).
/** [frame, x, y, width, height, object label]: one object's box on one keyframe (at most one per object and frame). */
export type Box = [number, number, number, number, number, string];
/** [frame, x, y, label]: a keypoint on one frame. */
export type Point = [number, number, number, string];
/** [start frame, end frame, subtask label]: a subtask span; spans of one episode do not overlap. */
export type Segment = [number, number, string];
/**
 * An episode's working label. `outcome` and `quality` are null until judged; `quality: "exclude"` marks an
 * episode to leave out. The server validates text lengths and counts against `LabelSchema.limits`.
 */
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
/**
 * One episode's stored label (GET /api/data/versions/ID/annotations/RUN). `revision` is the stored revision a save
 * must send back, null with `label` null when the episode has never been labeled; `updated_at` is seconds.
 */
export type LabelRecord = {
  run_id: string;
  status: LabelStatus | null;
  revision: string | null;
  updated_at: number | null;
  label: Label | null;
};
/**
 * The label vocabulary of a version (GET /api/data/versions/ID/annotations): the allowed outcomes and qualities,
 * suggested tags and labels (built-in ones plus those already used; any printable label within the limits is
 * accepted) and the server's text and count limits.
 */
export type LabelSchema = {
  outcomes: string[];
  qualities: string[];
  tags: string[];
  segment_labels: string[];
  object_labels: string[];
  limits: Record<string, number>;
};
/** A transform's switch plus its parameters. The workbench sends every parameter, enabled or not. */
type Toggle<P> = { enabled: boolean } & P;
/**
 * A version's augmentation recipe, saved with PUT /api/data/versions/ID/augmentation. Parameter ranges come from
 * `AugmentInfo.limits`; `copies` is the number of augmented copies per sample (1–8) and `seed` (0 to 2^31 − 1)
 * fixes the preview's random draws.
 */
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
/**
 * GET /api/data/versions/ID/augmentation: the saved recipe with its revision (null before the first save), each
 * transform parameter's [min, max, integer] range by group and transform, the paraphrase limit, the transforms
 * this channel cannot use with the reason, and whether training applies the recipe or a version can be saved
 * from it (each with the reason shown to the operator).
 */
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

/** Display names of the recorded cameras by archive camera ID. */
export const cameraNames: Record<string, string> = {
  cam_high: "Observation",
  cam_left_wrist: "Left wrist",
  cam_right_wrist: "Right wrist",
};
/**
 * One recorded camera image of measured state `step` (an observation folder of the run archive), served as PNG by
 * GET /api/data/versions/ID/sources/RUN/frames/STEP/CAMERA. `step` runs from 0 to the source's sample_count; the
 * server refuses a run in Trash or outside the workspace.
 */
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
/**
 * Episode-level recordings of a simulation run, served from the run archive on the Simulation Computer by
 * GET /api/runs/RUN/KIND: "frame" is the main camera image of the last recorded observation, "replay" the
 * finished episode video, and the wrist kinds the last wrist-camera images.
 */
export function runMedia(runId: string, kind: "frame" | "replay" | "left-wrist" | "right-wrist") {
  return "/api/runs/" + encodeURIComponent(runId) + "/" + kind;
}
/**
 * Replace one editable record (labels or a recipe). The server checks the revision you loaded.
 * Sends PUT with `X-Workcell-Action: dataset` and the research settings revision in `X-Dozo-Config`; the
 * record's own loaded revision travels in `body`. A stale record revision is refused with 409, leaving the stored
 * record unchanged.
 *
 * @returns The saved record with its new revision.
 * @throws Error with the server's message, or "Request failed (status)".
 */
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
/**
 * A recorded outcome code (e.g. "grasp_passed") as sentence-case words with a tone: success for pass/success/held,
 * danger for fail/error, neutral otherwise or when no outcome was recorded.
 */
export function outcomeView(outcome: string | null | undefined): {
  text: string;
  tone: "success" | "danger" | "neutral";
} {
  if (!outcome) return { text: "No outcome recorded", tone: "neutral" };
  const text = outcome.replaceAll("_", " ");
  const tone = /pass|success|held/.test(outcome) ? "success" : /fail|error/.test(outcome) ? "danger" : "neutral";
  return { text: text[0].toUpperCase() + text.slice(1), tone };
}
/** A task ID such as "yellow_cube_grasp" in sentence case with spaces. */
export function taskName(task: string) {
  const text = task.replaceAll("_", " ");
  return text[0]?.toUpperCase() + text.slice(1);
}
/** A duration in seconds with two decimals below 10 s and one above, e.g. "4.25 s"; "—" when missing. */
export function seconds(value: number | null | undefined) {
  return value == null ? "—" : value.toFixed(value < 10 ? 2 : 1) + " s";
}
