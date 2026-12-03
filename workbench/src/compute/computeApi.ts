// Compute: machines that run DOZO work and the jobs of every queue. Served by web/compute_api.py.
import { useEffect, useState } from "react";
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
  gpus?: { index: number | null; name: string | null; memory_total: number | null }[] };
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
    max_upload_bytes: number; max_machines: number; usage_retention_days: number } };
export type NightWindow = { start_hour: number; end_hour: number; weekends: boolean };
/** GPU-hours of a window of local days. Workspace "" is work without a workspace, such as the lab training queue. */
export type Usage = { window_days: number; from: number; until: number; retention_days: number; all_workspaces: boolean; workspaces: string[];
  machines: { id: string; name: string; hours: number }[]; days: { date: string; weekend: boolean; hours: Record<string, number> }[];
  cells: { workspace: string; machine: string; hours: number }[]; total_hours: number; sampled_hours: number;
  legacy_unverified_jobs?: number; busy_percent: number | null; idle_hours: number };
export type Point = { t: number; cpu: number | null; mem: number | null; gpus: Record<string, { util: number | null; mem: number | null; temp: number | null; power: number | null }> };

export function useCompute(revision = 0) {
  return usePoll<ComputeState>(statePath, Math.max(2000, site.ui.monitor_poll_ms), revision);
}

/** Per-minute history of one machine, read again every minute. */
export function useHistory(machine: string | null) {
  const [points, setPoints] = useState<Point[] | null>(null);
  useEffect(() => {
    if (!machine) return;
    let closed = false;
    const read = () => readJson<{ points: Point[] }>(`/api/compute/machines/${machine}/history`).then(r => { if (!closed) setPoints(r.points); }).catch(() => undefined);
    void read();
    const timer = setInterval(read, 60_000);
    return () => { closed = true; clearInterval(timer); };
  }, [machine]);
  return points;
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
