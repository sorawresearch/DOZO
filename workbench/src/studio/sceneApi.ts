import { readSnapshot } from "../responseCache";
import { routeHref } from "../routes";
import { recordHref } from "../research/api";

export type Vec3 = [number, number, number];
export type Engine = "mujoco" | "isaac";
export type Asset = {
  id: string;
  label: string;
  kind: "robot" | "box" | "table" | "usd";
  size_m: Vec3;
  home_joints_rad?: number[];
  default_scale?: Vec3;
  color: string;
  engines: Engine[];
  installed: boolean;
  thumbnail_url?: string;
  preview_url?: string;
  material_url?: string;
  source?: Source;
};
export type SceneObject = {
  color?: string;
  id: string;
  asset_id: string;
  position_m: Vec3;
  rotation_deg: Vec3;
  scale: Vec3;
};
export type SceneSummary = {
  id: string;
  name: string;
  created_at: number;
  object_count: number;
};
export type SceneFile = {
  id: string;
  name: string;
  folder: string;
  favorite: boolean;
  trashed: boolean;
  version: number;
  head: string;
  updated_at: number;
  object_count: number;
  revision_count: number;
  revision_ids: string[];
  revisions?: (SceneSummary & {size_bytes: number})[];
};
export type ReconstructedMeshes = Record<string, {url:string; color:string; collision:string; asset_id:string}>;
export type SceneRecord = SceneSummary & {
  reconstructed_meshes?: ReconstructedMeshes;
  file: SceneFile;
  objects: SceneObject[];
  assets: Record<string, Asset>;
};
export type Source = {
  id: string;
  label: string;
  repository: string;
  revision: string;
  license: string;
  package: string;
  entrypoint: string;
};
export type Catalog = {
  operator: boolean;
  can_manage_assets: boolean;
  revision: string;
  assets: Asset[];
  sources: Source[];
  limits: {
    source_page_size: number;
    thumbnail_tile_edge?: number;
    preview_selection_delay_ms: number;
    max_package_bytes: number;
    preview_browser_cache_bytes: number;
    max_objects: number;
    max_name_length: number;
    max_position_m: number;
    max_rotation_deg: number;
    min_scale: number;
    max_scale: number;
  };
};
export type GraspMetrics = {
  task_success?: boolean | null;
  minimum_hold_lift_mm?: number;
  bilateral_hold_fraction?: number;
  table_contact_steps?: number;
  hold_seconds?: number;
};
type AdapterRef = { id: string; version: string; digest: string };
export type AdapterChoice = AdapterRef & { name: string; role: "controller" | "scorer"; observation: "joints" | "tcp" | "object" };
export type AdapterPair = { controller: AdapterRef; scorer: AdapterRef; steps: number; pass_at: number; object_id?: string };
export type TaskTemplate = {
  inputs: {scene_id: string; engine: Engine; mode: SceneRun["mode"]; robot_id?: string; task_id?: string; target_id?: string; checkpoint_id?: string; adapter_pair?: AdapterPair};
  goal: {object: string; axis: string; min_m:number; max_m:number} | null;
};
export type SceneRun = {
  template_revision?: string;
  adapter_versions?: Pick<AdapterPair, "controller" | "scorer">;
  adapter_result?: {score: number; pass_at: number; passed: boolean};
  goal_result?: { passed: boolean; position_m: number };
  id: string;
  state: string;
  engine: Engine;
  mode: "preview" | "demonstrate" | "policy" | "control" | "adapter";
  robot_id?: string | null;
  checkpoint_id?: string | null;
  checkpoint_digest?: string | null;
  instruction?: string | null;
  task_id?: string;
  world_binding?: {family_id:string; world_id:string};
  /** Present on a prospectively sealed policy trial. */
  evaluation_protocol?: string;
  /** The admitted run plan, which pins the task protocol such as grasp thresholds. */
  plan?: string | null;
  trace?: string | null;
  policy_data?: string | null;
  policy_log?: string | null;
  demonstrations_sha256?: string | null;
  metrics?: GraspMetrics & {
    policy_steps?: number;
    tcp_path_length_m?: number;
    mean_inference_ms?: number;
    mean_tracking_error_m?: number;
    max_excursion_m?: number;
    return_error_m?: number;
    left_excursion_m?: number;
  } | null;
  scene_id: string;
  scene_revision: string;
  stage: string;
  progress: number;
  created_at: number;
  updated_at: number;
  latest_frame: string | null;
  frame_revision?: string;
  replay: string | null;
  demonstrations: string | null;
  report: string | null;
  inspection?: string | null;
  visibility?: string | null;
  native_scene?: string | null;
  episodes?: {
    id: string;
    split: string;
    frames: number;
    sha256: string;
    url: string;
    grasp?: GraspMetrics;
  }[];
  log: string | null;
  error: string | null;
};

export const experimentNames: Record<SceneRun["mode"], string> = {
  preview: "Physics preview", demonstrate: "Demonstrations", policy: "Policy test", control: "Open-jaw control", adapter: "Workspace adapters",
};

export function isTrainingRecording(run: Pick<SceneRun, "state" | "mode" | "demonstrations_sha256">) {
  return run.state === "completed" && run.mode === "demonstrate" && !!run.demonstrations_sha256;
}

export function policyOutcome(run: SceneRun) {
  if (run.mode !== "policy" && run.mode !== "control") return "";
  const passed = run.metrics?.task_success;
  if (typeof passed === "boolean") {
    if (run.mode === "control") return passed ? "Unexpected grasp" : "Open-jaw control confirmed";
    return passed ? "Task passed" : "Task failed";
  }
  return run.state === "completed" ? "Task unscored" : "";
}

import { submitRun } from "../runSubmission";

export const sceneApi = "/api/scenes";
/** Operator wording for the GPU state the Simulation Computer reports. The probe text itself is diagnostic. */
export function gpuReason(message = "") {
  return /busy|in use/i.test(message)
    ? "The GPU on the Simulation Computer is busy with another job."
    : "The Simulation Computer has no usable CUDA GPU.";
}
export const liveRun = (run: SceneRun) =>
  run.state === "starting" || run.state === "running";
export async function sceneRequest<T>(
  path: string,
  revision?: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  if (path === sceneApi + "/runs" && body && !("request_id" in body)) {
    return submitRun("scene", revision, body, key => sceneRequest<T>(path, revision, {...body, request_id: key}, signal));
  }
  // Discovery and publisher previews may wait for upstream assets; preserve their
  // caller-controlled lifetime. Local metadata uses the shared, conditional reader.
  if (body === undefined && !/^\/api\/scenes\/(discover|asset-preview)\?/.test(path)) {
    return readSnapshot<T>(path, signal);
  }
  const response = await fetch(
    path,
    body === undefined
      ? { cache: "no-store", signal }
      : {
          method: "POST",
          signal,
          headers: {
            "Content-Type": "application/json",
            "X-Workcell-Action": "scene",
            "X-Dozo-Config": revision!,
          },
          body: JSON.stringify(body),
        },
  );
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw Object.assign(new Error(failure?.error || "HTTP " + response.status), { httpStatus: response.status });
  }
  const value = await response.json();
  if (!value) throw new TypeError("The response was incomplete.");
  return value;
}
export function studioHref(scene?: string, run?: string) {
  const url = new URL(recordHref("simulation", { studio: "scene" }));
  url.hash = "simulation";
  if (scene) url.searchParams.set("scene", scene);
  if (run) url.searchParams.set("sceneRun", run);
  return url.href;
}
export function demonstrationHref(scene?: string) {
  const url = new URL(studioHref(scene));
  url.searchParams.set("sceneMode", "demonstrate");
  return url.href;
}
export function onlineLibraryHref() {
  const url = new URL(routeHref("editor"), location.href);
  url.searchParams.set("assets", "online");
  return url.href;
}

export type AssetSearch = { repository: string; revision: string; q: string };

// A saved scene or a dialog can change the sidebar destination without a navigation.
export function replaceStudioLocation(url: URL) {
  history.replaceState(history.state, "", url);
  window.dispatchEvent(new Event("dozo:studio-location"));
}

export function rememberOnlineLibrary(open: boolean, search?: AssetSearch) {
  const url = new URL(location.href);
  if (open) url.searchParams.set("assets", "online");
  else url.searchParams.delete("assets");
  if (!open || search) {
    for (const [key, value] of [
      ["assetSearch", search?.q], ["assetRepository", search?.repository], ["assetRevision", search?.revision],
    ] as const) {
      if (open && value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
  }
  replaceStudioLocation(url);
}

export function rememberStudio(scene?: string, run?: string, demonstrate = false) {
  const url = new URL(location.href);
  if (url.searchParams.get("scene") !== (scene || null)) {
    for (const key of ["templateRevision", "templateName", "worldExperiment", "world", "transfer", "transferTab", "sceneTask", "sceneMode", "sceneFamily", "sceneWorld", "sceneRobot", "sceneTarget"])
      url.searchParams.delete(key);
    if (demonstrate) url.searchParams.set("sceneMode", "demonstrate");
  }
  for (const [key, value] of [
    ["scene", scene],
    ["sceneRun", run],
  ])
    if (value) url.searchParams.set(key!, value);
    else url.searchParams.delete(key!);
  replaceStudioLocation(url);
}
