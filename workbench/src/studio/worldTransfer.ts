import type { WorldArchive } from "./WorldArchive";
import { sceneApi, type SceneObject, type SceneRun } from "./sceneApi";

export const transferPath = sceneApi + "/worlds";
export const graspTask = "roarm.grasp-yellow-cube-hold.v1";
export const sweepTask = "roarm.sweep-left-return.v1";
export const examplePath = "/docs/examples/world-transfer/";
export type ExampleLayout = { name: string; objects: SceneObject[] };

export type WorldSummary = {
  id: string;
  name: string;
  revision: number;
  scene_id: string;
  world_count: number;
  accepted_count: number;
  capture_origin: "measured" | "simulated";
  real_validation: string;
};
export type WorldProfile = {
  limits: { max_capture_bytes: number; max_worlds: number; max_offset_m: number };
  defaults: { count: number; seed: number; offset_xy_m: number };
};
export type WorldsCatalog = { profile: WorldProfile; experiments: WorldSummary[] };
export type World = {
  id: string;
  accepted: boolean;
  cousin?: Record<string,unknown>;
  native_physics: string;
  seed: number | null;
  offset_xy_m: number[];
  reasons: string[];
  checks: Record<string, boolean>;
  target_position_m?: number[];
};
export type WorldEvent = {
  event: string;
  created_at?: number;
  receipt: {
    scene_id?: string;
    world_id?: string;
    run_id?: string;
    device_id?: string;
    checkpoint_id?: string;
    checkpoint_digest?: string;
    task_success?: boolean | null;
    trial_id?: string;
    outcome?: string;
    steps_completed?: number;
    source?: string;
    verdict?: string;
    note?: string;
    reviewer?: string;
  };
};
export type Transfer = WorldSummary & {
  archive?: WorldArchive;
  variation_profile?:string;
  physics_calibration?:{origin:string; sliding_friction:number; holdout_rmse_m:number};
  robot_id: string;
  target_id: string;
  support_id?: string;
  task_id: string;
  capture: {
    device_id: string;
    camera_serial?: string;
    base_registration?: { schema: string };
    origin: string;
    captured_at: string;
    rgb: { shape: number[]; sha256: string };
    depth?: { shape: number[]; sha256: string } | null;
    calibration_id?: string;
    robot_device_id?: string;
    base_from_color?: number[][];
    target_pixel?: [number, number];
  };
  measured_parent?: { family_id: string };
  grounding?: { status: string; surface_error_m?: number | null; world_xyz_m?: number[] };
  worlds: World[];
  events: WorldEvent[];
};

export function worldScene(experiment: Transfer, world: World) {
  if (world.id === "reference") return experiment.scene_id;
  return experiment.events.find((e) => e.receipt.world_id === world.id && e.event === "materialized")?.receipt
    .scene_id;
}

export function eligibleEvaluation(run: SceneRun, sceneId: string | undefined, family: Transfer, world: World) {
  return (
    run.world_binding?.family_id === family.id &&
    run.world_binding.world_id === world.id &&
    run.scene_id === sceneId &&
    run.task_id === family.task_id &&
    run.mode === "policy" &&
    run.state === "completed" &&
    Boolean(run.checkpoint_id && run.checkpoint_digest)
  );
}

// How each world is used. Splits come from the newest training run that names this family;
// a sealed world has a prospective evaluation reservation. Unused accepted worlds stay unassigned.
export type WorldRole = "reference" | "train" | "validation" | "sealed" | "rejected" | "unassigned";
export const roleLabels: Record<WorldRole, string> = {
  reference: "Reference", train: "Train", validation: "Validation", sealed: "Held out · sealed",
  rejected: "Rejected", unassigned: "Unassigned",
};
type TrainingRun = { id: string; created_at: number; scene_input?: { sources?: { family_id: string; world_id: string; split: string }[] } };

export function latestTraining<T extends TrainingRun>(family: Transfer, runs: T[]) {
  return runs
    .filter((r) => r.scene_input?.sources?.some((s) => s.family_id === family.id))
    .sort((a, b) => b.created_at - a.created_at)[0];
}

export function worldRole(family: Transfer, world: World, training?: TrainingRun): WorldRole {
  if (!world.accepted) return "rejected";
  if (family.events.some((e) => e.event === "evaluation_reserved" && e.receipt.world_id === world.id)) return "sealed";
  const split = training?.scene_input?.sources?.find((s) => s.family_id === family.id && s.world_id === world.id)?.split;
  if (split === "train" || split === "validation") return split;
  return world.id === "reference" ? "reference" : "unassigned";
}

export type TransferTab = "worlds" | "evidence" | "training" | "transfer";

export function rememberTransfer(experiment: string, world: string, open: boolean, tab: TransferTab = "worlds") {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries({
    worldExperiment: experiment, world, transfer: open ? "open" : "", transferTab: open && experiment && tab !== "worlds" ? tab : "",
  })) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  history.replaceState(history.state, "", url);
}

export function asBase64(file: File | null): Promise<string | undefined> {
  if (!file) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(Error("Could not read " + file.name));
    reader.readAsDataURL(file);
  });
}
