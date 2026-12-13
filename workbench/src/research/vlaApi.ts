import { previewReport } from "../responseCache";
import type { Job } from "./api";

export const vlaPath = "/api/training/vla";
export const vlaRunsPath = vlaPath + "/runs";

export type VlaRun = {
  id: string;
  kind: "finetune" | "benchmark" | "foundation";
  model_id?: string;
  policy_id?: string;
  dataset_sha256?: string;
  stage?: FoundationStage;
  dataset_id?: string;
  requested_steps?: number;
  parameters?: TrainingParameters;
  label: string;
  state:
    | "starting"
    | "running"
    | "completed"
    | "failed"
    | "interrupted"
    | "cancelled";
  created_at: number;
  updated_at: number;
  recipe: string | null;
  suite: string | null;
  parent_id: string | null;
  scene_input?: {
    scene_id: string; run_id: string; scene_revision: string; manifest_sha256: string;
    sources?: { family_id: string; world_id: string; run_id: string; split: "train" | "validation" }[];
  };
  has_checkpoint: boolean;
  checkpoint_card?: { trashed: boolean; revision: number };
  cancel_requested?: boolean;
  gpu_indices?: number[];
  parallelism?: "single" | "ddp" | "native";
  wall_time_s?: number;
  deadline_at?: number;
  termination_reason?: string;
  error?: string;
};
export type MetricDefinition = {
  key: string;
  label: string;
  unit: string;
  group: string;
  featured?: boolean;
  description: string;
};
export type FoundationStage = "pretrain" | "finetune";
export const stageLabels = { pretrain: "Pre-training", finetune: "Fine-tuning" } as const;
export type TrainingParameters = Record<string, number | string>;
export type FoundationRecipe = {
  job_parameters?: string[];
  required_dataset_count?: number;
  sample_settings?: TrainingParameters;
  settings_help?: Record<string, string>;
  memory_by_setting?: { key: string; min_total_memory_gib: Record<string, number> };
  description: string;
  weight: string;
  inputs: string;
  hardware: string;
  min_memory_gib?: number;
  min_total_memory_gib?: number;
};
export type FoundationModel = {
  id: string;
  label: string;
  description: string;
  source: { url: string; revision: string; license: string } | null;
  weights: { id: string; url: string; repo?: string; bytes?: number; revision: string; description: string }[];
  stages: Partial<Record<FoundationStage, FoundationRecipe>>;
  availability_note: string;
  references?: { label: string; url: string }[];
  related_releases?: { label: string; url: string; description?: string }[];
};
export type FoundationPreflight = {
  registered_parameters?: TrainingParameters;
  ready: boolean;
  message: string;
  checks: { name: string; ready: boolean; message: string }[];
  datasets: { id: string; label: string }[];
  min_gpus: number;
  max_gpus: number | null;
  min_memory_gib?: number;
  min_total_memory_gib?: number;
};
export type VlaIndex = {
  foundation_models?: FoundationModel[];
  operator: boolean;
  revision: string;
  execution?: {
    ddp_available: boolean; default_gpu_index: number; default_wall_time_s: number; max_wall_time_s: number;
    devices: {index:number; uuid:string; name:string; memory_mib:number; ready:boolean}[];
  };
  recipes: { id: string; label: string; description: string; input?: string; policy_id?: string; multi_gpu?: boolean; readiness?: {ready:boolean; message:string} }[];
  suites: {
    id: string;
    label: string;
    kind: string;
    foundation_model?: string;
    eligible_training_dataset_sha256?: string;
    headline_metric?: "translation_rmse";
    input?: string;
    description: string;
    /** Present when the service publishes the suite's task list. */
    tasks?: { id: string; label: string }[];
  }[];
  metrics: MetricDefinition[];
  runs: VlaRun[];
  /** Issue codes and their sentences, in the same order, when the runtime is not ready. */
  readiness: { ready: boolean; message: string; issues?: string[]; messages?: string[] };
};
export type Step = { step: number } & Record<string, number | null>;
export type ActionEvaluation = {
  samples: number;
  valid_samples?: number;
  gripper_accuracy?: number | null;
  by_task?: Record<string, ActionEvaluation>;
  token_accuracy: number | null;
  action_mae: number | null;
  per_axis_mae?: (number | null)[];
  inference_ms?: number | null;
};
type BenchmarkMetrics = {
  success_rate?: number | null;
  mean_episode_steps?: number | null;
  mean_inference_ms?: number | null;
  token_accuracy?: number | null;
  valid_action_fraction?: number | null;
  translation_rmse?: number | null;
  rotation_rmse?: number | null;
  gripper_accuracy?: number | null;
};
export type BenchmarkTask = {
  id: string;
  label: string;
  description?: string;
  planned_episodes: number;
  episodes: number;
  samples: number;
  successes?: number;
  errors: number;
  metrics: BenchmarkMetrics;
  base_metrics?: BenchmarkMetrics;
  trials?: {
    initial_state: number;
    steps: number;
    status: string;
    termination?: string;
    success?: boolean;
    replay?: string;
    error?: string;
  }[];
};
// Offline evaluators publish the suite header and an empty task list before scoring.
export type Benchmark = Partial<Omit<BenchmarkTask, "id">> & {
  label: string;
  suite: string;
  headline_metric?: "translation_rmse";
  data_source?: { sha256: string; frames: number[] };
  kind: string;
  status?: string;
  config_revision?: string;
  max_steps?: number;
  initial_states?: number[];
  tasks: BenchmarkTask[];
  active_episode?: {
    task_id: string;
    label: string;
    initial_state: number;
    step: number;
    max_steps: number;
    latest_inference_ms: number | null;
    /** A native camera capture of this exact episode and control step. */
    frame_url?: string;
    frame_sha256?: string;
  } | null;
};
export type VlaDetail = VlaRun & {
  metrics_warning?: string | null;
  output_warnings?: string[];
  config_revision: string;
  config_digest?: string;
  artifact_digest?: string;
  gpu_index?: number;
  history: Step[];
  metrics?: MetricDefinition[];
  artifact_links: Record<string, string>;
  report: {
    model?: string;
    method?: string;
    base_revision?: string;
    source_revision?: string;
    dataset_sha256?: string;
    normalization_sha256?: string;
    steps?: number;
    elapsed_s?: number;
    hardware?: string;
    training_samples?: number;
    validation_samples?: number;
    trainable_parameters?: number;
    dtype?: string;
    evaluation?: { base?: ActionEvaluation; adapted?: ActionEvaluation };
  } | null;
  benchmark: Benchmark | null;
};
export function isVla(run: VlaRun | Job): run is VlaRun {
  return "kind" in run;
}

export function suitesForRun(suites: VlaIndex["suites"], run?: VlaRun | null) {
  return suites.filter(suite => {
    if (suite.foundation_model) return run?.kind === "foundation" && run.model_id === suite.foundation_model &&
      run.stage === "finetune" && run.dataset_sha256 === suite.eligible_training_dataset_sha256;
    return run?.kind !== "foundation" && (run?.policy_id ?? "openvla") === "openvla" && (suite.input === "scene_demonstrations") === Boolean(run?.scene_input);
  });
}

/** Restore a completed report only when the workspace registry names the same revision. */
export function recentCompletedReport(run: VlaRun) {
  if (run.state !== "completed") return;
  const detail = previewReport<VlaDetail>(vlaRunsPath + "/" + encodeURIComponent(run.id));
  if (detail?.id === run.id && detail.state === run.state && detail.updated_at === run.updated_at &&
      detail.kind === run.kind && detail.parent_id === run.parent_id && detail.suite === run.suite &&
      (detail.checkpoint_card?.revision ?? 0) === (run.checkpoint_card?.revision ?? 0)) return detail;
}
