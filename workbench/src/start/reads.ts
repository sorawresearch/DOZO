// The reads Home's widgets share. Home reads each endpoint once, and only the endpoints of the widgets on its layout.
import { usePoll } from "../data";
import { site } from "../site";
import { statePath, type JobsPart, type MachinesPart } from "../compute/computeApi";
import { versionsPath, type Dataset } from "../research/api";
import { checkpointPath, type Catalog } from "../research/eval/checkpointData";
import { route as notificationsPath, type Listing } from "../notifications/api";
import { isTrainingRecording, type SceneRun } from "../studio/sceneApi";
import type { Count, LoopInput } from "./loop";

export type Read<T> = { data?: T | null; error?: string; unavailable?: boolean; delayed?: boolean };
/** One row of `/api/runs/library?view=history`. */
export type RunRow = { id: string; name?: string; task?: string; simulator?: string; method?: string; state: string; outcome: string | null; updated_at: number };
export type RunPage = { operator: boolean; records: RunRow[]; page: number; total: number; counts: { runs: number; trash: number } };
export type SceneRuns = { runs: SceneRun[] };
export type Versions = { operator: boolean; versions: Dataset[] };
export type Reads = {
  runs: Read<RunPage>; sceneRuns: Read<SceneRuns>; versions: Read<Versions>;
  checkpoints: Read<Catalog>; jobs: Read<JobsPart>; machines: Read<MachinesPart>; notifications: Read<Listing>;
};

export const studioInstalled = () => site.research_components?.studio !== false;

/** Polls only the endpoints `needs` names; the rest stay unread. */
export function useHomeReads(needs: ReadonlySet<keyof Reads>): Reads {
  const poll = site.ui.library_poll_ms;
  const studio = studioInstalled();
  const url = (key: keyof Reads, path: string, installed = true) => installed && needs.has(key) ? path : null;
  return {
    runs: usePoll<RunPage>(url("runs", "/api/runs/library?view=history&limit=8", studio), poll),
    sceneRuns: usePoll<SceneRuns>(url("sceneRuns", "/api/scenes/runs", studio), poll),
    versions: usePoll<Versions>(url("versions", versionsPath), poll),
    checkpoints: usePoll<Catalog>(url("checkpoints", checkpointPath), poll),
    // The cadence of the Compute page.
    // The cadence of the Compute page. The machines and the queues are separate reads, so the GPU and
    // Machines widgets do not wait for every queue to be read.
    jobs: usePoll<JobsPart>(url("jobs", statePath + "?part=jobs"), Math.max(2000, site.ui.monitor_poll_ms)),
    machines: usePoll<MachinesPart>(url("machines", statePath + "?part=machines"), Math.max(2000, site.ui.monitor_poll_ms)),
    notifications: usePoll<Listing>(url("notifications", notificationsPath + "?limit=10"), poll),
  };
}

/** A read that failed, including one retrying quietly in the background, counts as unreadable. */
export const failed = (read: Read<unknown>) => read.data == null && !!(read.error || read.unavailable || read.delayed);

function count<T>(read: Read<T>, n: (data: T) => number): Count {
  return read.data != null ? n(read.data) : failed(read) ? null : undefined;
}

/** Checkpoints in Trash are left out everywhere on Home. */
export const liveCheckpoints = (catalog: Catalog) => catalog.checkpoints.filter(c => !c.card.trashed);

/** What the loop in `loop.ts` needs from the four Home reads. */
export function loopInput(reads: Reads, editor: boolean): LoopInput {
  const { runs, sceneRuns, versions, checkpoints } = reads;
  return {
    runs: count(runs, d => d.counts.runs),
    sceneRuns: count(sceneRuns, d => d.runs.filter(r => r.state === "completed").length),
    hasDemonstrations: sceneRuns.data?.runs.some(isTrainingRecording) ?? false,
    latestScene: sceneRuns.data?.runs.find(r => r.state === "completed")?.scene_id,
    versions: count(versions, d => d.versions.length),
    checkpoints: count(checkpoints, d => liveCheckpoints(d).length),
    policies: count(checkpoints, d => liveCheckpoints(d).filter(c => c.kind !== "dynamics").length),
    latestVersion: versions.data?.versions.reduce<Dataset | undefined>(
      (newest, v) => !newest || v.created_at > newest.created_at ? v : newest, undefined)?.id,
    evaluated: count(checkpoints, d => liveCheckpoints(d).filter(c => c.benchmarks.length > 0).length),
    studio: studioInstalled(), editor,
  };
}

/** true when every loop read answered and none has a record; undefined while any is loading or failed. */
export function workspaceEmpty(reads: Reads): boolean | undefined {
  const input = loopInput(reads, false);
  // Without MuJoCo Studio there are no runs to read.
  const counts = [input.versions, input.checkpoints, ...(input.studio ? [input.runs, input.sceneRuns] : [])];
  return counts.every(n => typeof n === "number") ? counts.every(n => n === 0) : undefined;
}
