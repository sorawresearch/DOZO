// Compute: machines that run DOZO work and the jobs of every queue. Served by web/compute_api.py.
import { useMemo } from "react";
import { readJson } from "../access/api";
import { usePoll } from "../data";
import { site } from "../site";

export const statePath = "/api/compute/state";

export type Gpu = { index: number | null; util: number | null; memory_used: number | null; memory_total: number | null;
  temperature: number | null; power: number | null; power_limit: number | null; shared_memory?: boolean };
export type Process = { pid: number; gpu_index: number | null; memory_used: number | null; name: string | null; label: string | null; job?: string | null };
export type Sample = { time: number; cpu_percent: number | null; memory_used: number | null; memory_total: number | null; load1: number | null;
  disks: { path: string | null; used: number | null; total: number | null }[]; gpus: Gpu[]; processes: Process[] };
export type Hardware = { agent?: string | null; python?: string | null; hostname?: string | null; os?: string | null; cpu_model?: string | null; cpu_count?: number | null;
  memory_total?: number | null; driver?: string | null; cuda?: string | null; jetson?: boolean;
  gpus?: { index: number | null; name: string | null; memory_total: number | null }[];
  /** Attributes that tell machines apart; the machine ID is the identity. */
  interfaces?: { name: string | null; mac: string | null; ips: string[] }[] };
export type Rules = { accepts: string[]; workspaces: "all" | string[]; max_jobs: number; keep_free_gb: number; availability: "always" | "nights" | "manual"; note: string };
export type Machine = { id: string; name: string; kind: "server" | "cloud" | "edge"; builtin: boolean; status: "online" | "offline" | "paused";
  hardware: Hardware; sample: Sample | null; rules: Rules; paused: boolean; revision: string | null; created_by: string | null;
  created_at: number | null; last_seen: number | null };
export type Job = { id: string | null; source: "study" | "vla" | "training" | "simulation"; kind: string; title: string; workspace: string | null;
  owner: string | null; state: string; created_at: number | null; started_at: number | null; finished_at: number | null;
  progress: { stage?: string; done?: number; total?: number } | null; requests: { gpus: number; note: string | null };
  machine: string; gpu_index: number | null; href: string | null; position?: number };
export type ComputeState = { machines: Machine[]; jobs: Job[]; can_manage: boolean; now: number;
  hold: { on: boolean; by: string | null; at: number | null };
  /** SHA-256 fingerprint of the gateway's release CA; null when it uses a publicly trusted certificate. */
  ca_fingerprint: string | null;
  /** The gateway's local clock, which the night window uses. */
  clock: { weekday: number; hour: number; minute: number };
  config: { heartbeat_s: number; offline_after_s: number; join_code_ttl_s: number; kinds: string[]; accepts: string[];
    scheduled: string[]; night_window: NightWindow; revision: string; placed: string[]; history_minutes: number; job_silence_s: number;
    max_upload_bytes: number; max_machines: number; usage_retention_days: number };
  /** The jobs part has not answered yet, or its last read failed with this message. */
  jobs_pending?: boolean; jobs_error?: string; study_jobs_unavailable?: boolean };
export type NightWindow = { start_hour: number; end_hour: number; weekends: boolean };
/** GPU-hours of a window of local days. Workspace "" is work without a workspace, such as the lab training queue. */
export type Usage = { window_days: number; from: number; until: number; retention_days: number; all_workspaces: boolean; workspaces: string[];
  machines: { id: string; name: string; hours: number }[]; days: { date: string; weekend: boolean; hours: Record<string, number> }[];
  cells: { workspace: string; machine: string; hours: number }[]; total_hours: number; sampled_hours: number;
  legacy_unverified_jobs?: number; busy_percent: number | null; idle_hours: number };
export type Point = { t: number; cpu: number | null; mem: number | null; gpus: Record<string, { util: number | null; mem: number | null; temp: number | null; power: number | null }> };

export type MachinesPart = Omit<ComputeState, "jobs">;
export type JobsPart = Pick<ComputeState, "jobs" | "study_jobs_unavailable" | "can_manage" | "now"> & {
  processes: Record<string, string>; process_sample_time: number | null };
const LOCAL = "simulation";

/** The machines alone, for a reader that never shows a job, such as the setup checklist. */
export function useMachines() {
  return usePoll<MachinesPart>(statePath + "?part=machines", Math.max(2000, site.ui.monitor_poll_ms));
}

/** The machines and the jobs are separate reads: the machine panels draw as soon as theirs answers, and
 *  the job panels and each process's job fill in when the queues have been read. */
export function useCompute(revision = 0) {
  const interval = Math.max(2000, site.ui.monitor_poll_ms);
  const machines = usePoll<MachinesPart>(statePath + "?part=machines", interval, revision);
  const jobs = usePoll<JobsPart>(statePath + "?part=jobs", interval, revision);
  const data = useMemo<ComputeState | null>(() => {
    if (!machines.data) return null;
    const attribution = jobs.error || jobs.delayed ? null : jobs.data;
    return {
      ...machines.data, jobs: jobs.data?.jobs ?? [], jobs_pending: !jobs.data, jobs_error: jobs.error,
      study_jobs_unavailable: jobs.data?.study_jobs_unavailable,
      machines: machines.data.machines.map(m => m.id !== LOCAL || !m.sample || attribution?.process_sample_time == null
        || attribution.process_sample_time !== m.sample.time ? m : {
        ...m, sample: { ...m.sample, processes: m.sample.processes.map(p => ({ ...p, job: p.job ?? attribution.processes[String(p.pid)] ?? null })) },
      }),
    };
  }, [machines.data, jobs.data, jobs.error, jobs.delayed]);
  return { ...machines, data, jobs };
}

/** Per-minute history of one machine, read again every minute. */
export function useHistory(machine: string | null) {
  const points = usePoll<{ points: Point[] }>(machine && `/api/compute/machines/${machine}/history`, 60_000).data?.points;
  // History omits minutes without reports. One empty point breaks every series across each gap.
  return useMemo(() => points?.flatMap((point, i) => i && point.t - points[i - 1].t > 60
    ? [{ t: points[i - 1].t + 60, cpu: null, mem: null, gpus: {} }, point] : [point]) ?? null, [points]);
}

/** Each report of the last five minutes, read again every report interval while the tab is visible. */
export function useRecent(machine: string | null, heartbeatS: number) {
  return usePoll<{ points: Point[] }>(machine && `/api/compute/machines/${machine}/history?window=recent`, Math.max(2000, heartbeatS * 1000)).data?.points ?? null;
}

/** GPU-hours of the last `days` days, read again every minute. */
export function useUsage(days: number) {
  return usePoll<Usage>(usagePath(days), 60_000);
}
export const usagePath = (days: number, csv = false) => `/api/compute/usage?days=${days}${csv ? "&format=csv" : ""}`;

/** Save the night window and scheduled kinds against the revision they were edited from. */
export function saveSettings(body: { revision: string; night_window?: NightWindow; scheduled?: string[] }) {
  return manage<{ config: { revision: string } }>(body, "/api/compute/settings");
}

/** Whether new work may start on a machine kept for nights and weekends, at a weekday (0 = Monday) and hour. */
export function inNightWindow(w: NightWindow, weekday: number, hour: number) {
  if (w.weekends && weekday >= 5) return true;
  return w.start_hour < w.end_hour ? w.start_hour <= hour && hour < w.end_hour : hour >= w.start_hour || hour < w.end_hour;
}

export function manage<T = { machines: Machine[]; code?: string; expires?: number }>(body: Record<string, unknown>, path = "/api/compute/machines") {
  return readJson<T>(path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Workcell-Action": "compute" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(site.ui.action_timeout_ms),
  });
}

export const GB = 2 ** 30;
export const gb = (bytes: number | null | undefined, digits = 1) => bytes == null ? "—" : (bytes / GB).toFixed(digits);
/** Whole-machine CPU use keeps a decimal below 10 %, where an idle many-core host sits. */
export const cpuText = (percent: number) => percent < 10 ? percent.toFixed(1) : String(Math.round(percent));
export const pct = (used: number | null | undefined, total: number | null | undefined) => used != null && total ? Math.min(100, (used / total) * 100) : 0;

export function ago(seconds: number) {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}

export function duration(seconds: number) {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} h ${m} m` : m ? `${m} min` : `${Math.round(seconds)} s`;
}

export const kindLabel: Record<Machine["kind"], string> = { server: "GPU server", cloud: "Cloud GPU pod", edge: "Edge device" };
export const acceptLabel: Record<string, string> = { training: "Training", studies: "Studies", simulation: "Simulation", batch: "Batch", edge: "Edge inference" };
