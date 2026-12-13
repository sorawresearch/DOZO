// Compute: machines that run DOZO work and the jobs of every queue. Served by web/compute_api.py
// (/api/compute/state, /api/compute/machines/<id>/history, /api/compute/usage, POST /api/compute/machines and
// /api/compute/settings). Read by the Compute page, the Home widgets, Hardware status and the setup checklist.
// Sizes are bytes, times Unix seconds, utilization percent, temperatures °C and power W unless a name says otherwise.
import { useMemo } from "react";
import { readJson } from "../access/api";
import { usePoll } from "../data";
import { site } from "../site";

/** The machines and jobs endpoint. Add `?part=machines` or `?part=jobs` to read one half. */
export const statePath = "/api/compute/state";

/**
 * One GPU in a machine's latest sample. Any reading the driver did not give is null. `shared_memory` marks an
 * integrated GPU, such as a Jetson's, whose memory is the system memory: its use includes CPU allocations.
 */
export type Gpu = { index: number | null; util: number | null; memory_used: number | null; memory_total: number | null;
  temperature: number | null; power: number | null; power_limit: number | null; shared_memory?: boolean };
/**
 * A process holding GPU memory. `label` is the agent's readable name for it. `job` is the ID of the DOZO job it
 * belongs to, when known. For a non-administrator, a process of no visible job has null `name` and `label`.
 */
export type Process = { pid: number; gpu_index: number | null; memory_used: number | null; name: string | null; label: string | null; job?: string | null };
/** One report from a machine's agent: `time` of the reading, CPU percent of the whole machine, load average over 1 minute. */
export type Sample = { time: number; cpu_percent: number | null; memory_used: number | null; memory_total: number | null; load1: number | null;
  disks: { path: string | null; used: number | null; total: number | null }[]; gpus: Gpu[]; processes: Process[] };
/** What the agent reports about the machine; every field may be missing on an older agent. */
export type Hardware = { agent?: string | null; python?: string | null; hostname?: string | null; os?: string | null; cpu_model?: string | null; cpu_count?: number | null;
  memory_total?: number | null; driver?: string | null; cuda?: string | null; jetson?: boolean;
  gpus?: { index: number | null; name: string | null; memory_total: number | null }[];
  /** Attributes that tell machines apart; the machine ID is the identity. */
  interfaces?: { name: string | null; mac: string | null; ips: string[] }[] };
/**
 * What a machine is for and its limits. `accepts` lists the kinds of work it takes; `workspaces` limits whose work
 * it takes; `max_jobs` is jobs at once; `keep_free_gb` is GiB kept free on each GPU; `availability` is always, only
 * inside the night window, or only when chosen by name; `note` is free text for operators.
 */
export type Rules = { accepts: string[]; workspaces: "all" | string[]; max_jobs: number; keep_free_gb: number; availability: "always" | "nights" | "manual"; note: string };
/**
 * A registered machine. `builtin` is the gateway's own host (the Simulation Computer), which cannot be renamed,
 * paused or removed. `status` is "offline" when no report arrived within the offline limit; `last_seen` is null
 * before the first report. `revision` changes on every saved edit and guards concurrent edits.
 */
export type Machine = { id: string; name: string; kind: "server" | "cloud" | "edge"; builtin: boolean; status: "online" | "offline" | "paused";
  hardware: Hardware; sample: Sample | null; rules: Rules; paused: boolean; revision: string | null; created_by: string | null;
  created_at: number | null; last_seen: number | null };
/**
 * A job of any queue: a study phase, a VLA run, a training run or a simulation run. `kind` is the label shown
 * ("Study", "Training", "Benchmark", "Simulation"). `machine` is the machine ID, or "" while a study phase waits
 * to be placed.
 * `href` opens the job's own page. `position` is its place among waiting jobs, 1 being next. A job the caller may
 * not see, such as one of another workspace, arrives redacted: `workspace` "other", null `id`, `owner`, `href`
 * and times, and a generic title.
 */
export type Job = { id: string | null; source: "study" | "vla" | "training" | "simulation"; kind: string; title: string; workspace: string | null;
  owner: string | null; state: string; created_at: number | null; started_at: number | null; finished_at: number | null;
  progress: { stage?: string; done?: number; total?: number } | null; requests: { gpus: number; note: string | null };
  machine: string; gpu_index: number | null; href: string | null; position?: number };
/** Everything the Compute page shows; `useCompute` assembles it from the two halves of /api/compute/state. */
export type ComputeState = { machines: Machine[]; jobs: Job[]; can_manage: boolean; now: number;
  hold: { on: boolean; by: string | null; at: number | null };
  /** SHA-256 fingerprint of the gateway's release CA; null when it uses a publicly trusted certificate. */
  ca_fingerprint: string | null;
  /** The gateway's local clock, which the night window uses. `weekday` 0 is Monday. */
  clock: { weekday: number; hour: number; minute: number };
  config: { heartbeat_s: number; offline_after_s: number; join_code_ttl_s: number; kinds: Machine["kind"][]; accepts: string[];
    scheduled: string[]; night_window: NightWindow; revision: string; placed: string[]; history_minutes: number; job_silence_s: number;
    max_upload_bytes: number; max_machines: number; usage_retention_days: number };
  /** The jobs part has not answered yet, or its last read failed with this message. */
  jobs_pending?: boolean; jobs_error?: string; study_jobs_unavailable?: boolean };
/**
 * The hours in which a machine kept for nights takes new work, in gateway local time. `start_hour` and `end_hour`
 * are 0 to 23; an end at or before the start wraps past midnight. `weekends` opens all of Saturday and Sunday.
 */
export type NightWindow = { start_hour: number; end_hour: number; weekends: boolean };
/** GPU-hours of a window of local days. Workspace "" is work without a workspace, such as the lab training queue. */
export type Usage = { window_days: number; from: number; until: number; retention_days: number; all_workspaces: boolean; workspaces: string[];
  machines: { id: string; name: string; hours: number }[]; days: { date: string; weekend: boolean; hours: Record<string, number> }[];
  cells: { workspace: string; machine: string; hours: number }[]; total_hours: number; sampled_hours: number;
  legacy_unverified_jobs?: number; busy_percent: number | null; idle_hours: number };
/**
 * One history point. `t` is Unix seconds (the start of the minute in the per-minute history). `cpu` and each
 * GPU's `util`, `temp` and `power` are averages over the minute; `mem` (host memory) and each GPU's `mem` are the
 * minute's peak bytes. `gpus` is keyed by GPU index as a string. A null is a missing reading.
 */
export type Point = { t: number; cpu: number | null; mem: number | null; gpus: Record<string, { util: number | null; mem: number | null; temp: number | null; power: number | null }> };

/** The `?part=machines` answer: machines, settings and clock without reading any queue. */
export type MachinesPart = Omit<ComputeState, "jobs">;
/**
 * The `?part=jobs` answer. `processes` maps a PID on the gateway's host to the job it belongs to, as of the
 * sample taken at `process_sample_time`.
 */
export type JobsPart = Pick<ComputeState, "jobs" | "study_jobs_unavailable" | "can_manage" | "now"> & {
  processes: Record<string, string>; process_sample_time: number | null };
/** The machine ID of the gateway's own host, the only machine whose processes the job read can attribute. */
const LOCAL = "simulation";

/**
 * The machines alone, for a reader that never shows a job, such as the setup checklist. Polls at the site's
 * monitor interval (at least 2 s); `enabled` false stops the read.
 */
export function useMachines(enabled = true) {
  return usePoll<MachinesPart>(statePath + "?part=machines", Math.max(2000, site.ui.monitor_poll_ms), 0, true, { enabled });
}

/**
 * The one rule that names a machine's state on Compute, Home and Hardware: "Awaiting first report",
 * "Not answering", "Not taking new jobs" or "Online".
 */
export function machineState(m: Machine) {
  if (m.status === "offline") return m.last_seen == null ? "Awaiting first report" : "Not answering";
  return m.status === "paused" ? "Not taking new jobs" : "Online";
}

/**
 * The machines and the jobs are separate reads: the machine panels draw as soon as theirs answers, and
 * the job panels and each process's job fill in when the queues have been read.
 *
 * Returns the machines read (its `error`, `delayed` and `readRevision`) with `data` merged from both halves, and
 * the jobs read itself as `jobs`. `data` is null until the machines answer; `jobs_pending` marks that the jobs have
 * not. Bumping `revision` re-reads both at once, for example after a save.
 */
export function useCompute(revision = 0) {
  const interval = Math.max(2000, site.ui.monitor_poll_ms);
  const machines = usePoll<MachinesPart>(statePath + "?part=machines", interval, revision);
  const jobs = usePoll<JobsPart>(statePath + "?part=jobs", interval, revision);
  const data = useMemo<ComputeState | null>(() => {
    if (!machines.data) return null;
    // A failed or delayed jobs read may describe older processes, so it attributes none.
    const attribution = jobs.error || jobs.delayed ? null : jobs.data;
    return {
      ...machines.data, jobs: jobs.data?.jobs ?? [], jobs_pending: !jobs.data, jobs_error: jobs.error,
      study_jobs_unavailable: jobs.data?.study_jobs_unavailable,
      // Attribute the gateway host's processes only when both reads describe the same sample; a PID from
      // another sample may belong to a different process.
      machines: machines.data.machines.map(m => m.id !== LOCAL || !m.sample || attribution?.process_sample_time == null
        || attribution.process_sample_time !== m.sample.time ? m : {
        ...m, sample: { ...m.sample, processes: m.sample.processes.map(p => ({ ...p, job: p.job ?? attribution.processes[String(p.pid)] ?? null })) },
      }),
    };
  }, [machines.data, jobs.data, jobs.error, jobs.delayed]);
  return { ...machines, data, jobs };
}

/**
 * Per-minute history of one machine over the last day, read again every minute; null before the first answer or
 * when `machine` is null. A gap of more than a minute becomes a point of nulls, so a chart line breaks there.
 */
export function useHistory(machine: string | null) {
  const points = usePoll<{ points: Point[] }>(machine && `/api/compute/machines/${machine}/history`, 60_000).data?.points;
  // History omits minutes without reports. One empty point breaks every series across each gap.
  return useMemo(() => points?.flatMap((point, i) => i && point.t - points[i - 1].t > 60
    ? [{ t: points[i - 1].t + 60, cpu: null, mem: null, gpus: {} }, point] : [point]) ?? null, [points]);
}

/**
 * Each report of the last five minutes, read again every report interval while the tab is visible. `heartbeatS`
 * is the report interval in seconds (never polled more often than every 2 s); a null `machine` stops the read.
 */
export function useRecent(machine: string | null, heartbeatS: number) {
  return usePoll<{ points: Point[] }>(machine && `/api/compute/machines/${machine}/history?window=recent`, Math.max(2000, heartbeatS * 1000)).data?.points ?? null;
}

/** GPU-hours of the last `days` local days (7, 14 or 30), read again every minute or when `revision` changes. */
export function useUsage(days: number, revision = 0) {
  return usePoll<Usage>(usagePath(days), 60_000, revision);
}
/** The usage endpoint for `days`; `csv` asks for the same report as a download, one row per day, workspace and machine. */
export const usagePath = (days: number, csv = false) => `/api/compute/usage?days=${days}${csv ? "&format=csv" : ""}`;

/**
 * Save the night window and scheduled kinds against the revision they were edited from. Platform administrators
 * only; a stale revision rejects with the server's conflict message. Resolves with the saved settings and their
 * new revision.
 */
export function saveSettings(body: { revision: string; night_window?: NightWindow; scheduled?: string[] }) {
  return manage<{ config: { revision: string } }>(body, "/api/compute/settings");
}

/**
 * Whether new work may start on a machine kept for nights and weekends, at a weekday (0 = Monday) and hour (0 to 23)
 * of gateway local time. A window whose end is at or before its start wraps past midnight.
 */
export function inNightWindow(w: NightWindow, weekday: number, hour: number) {
  if (w.weekends && weekday >= 5) return true;
  return w.start_hour < w.end_hour ? w.start_hour <= hour && hour < w.end_hour : hour >= w.start_hour || hour < w.end_hour;
}

/**
 * POST a machine action (create_join, update, pause, remove or hold) to /api/compute/machines, or the settings
 * body to `path`. Platform administrators only. Aborts after the site's action timeout; rejects with the server's
 * message. The default answer lists the machines and, for create_join, the one-time `code` and its `expires` time.
 */
export function manage<T = { machines: Machine[]; code?: string; expires?: number }>(body: Record<string, unknown>, path = "/api/compute/machines") {
  return readJson<T>(path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Workcell-Action": "compute" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(site.ui.action_timeout_ms),
  });
}

/** Bytes in one GiB. The interface writes binary sizes as GiB. */
export const GB = 2 ** 30;
/** Bytes as GiB with `digits` decimals, without the unit; a missing value reads "—". */
export const gb = (bytes: number | null | undefined, digits = 1) => bytes == null ? "—" : (bytes / GB).toFixed(digits);
/** Whole-machine CPU use keeps a decimal below 10 %, where an idle many-core host sits. */
export const cpuText = (percent: number) => percent < 10 ? percent.toFixed(1) : String(Math.round(percent));
/** `used` as a percent of `total`, capped at 100; 0 when either is missing or the total is 0. */
export const pct = (used: number | null | undefined, total: number | null | undefined) => used != null && total ? Math.min(100, (used / total) * 100) : 0;

/** A span in seconds as "2 h 5 m", "12 min" or "40 s". */
export function duration(seconds: number) {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} h ${m} m` : m ? `${m} min` : `${Math.round(seconds)} s`;
}

/** The display label of a machine kind. The kind is for display only; the accepted work decides placement. */
export const kindLabel: Record<Machine["kind"], string> = { server: "GPU server", cloud: "Cloud GPU pod", edge: "Edge device" };
/** The label of a kind of work a machine accepts. An unknown kind shows its code. */
export const acceptLabel: Record<string, string> = { training: "Training", studies: "Studies", simulation: "Simulation", batch: "Batch", edge: "Edge inference" };
