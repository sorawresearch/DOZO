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
  config: { heartbeat_s: number; offline_after_s: number; join_code_ttl_s: number; kinds: string[]; accepts: string[];
    scheduled: string[]; night_window: { start_hour: number; end_hour: number; weekends: boolean } } };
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

export function manage<T = { machines: Machine[]; code?: string; expires?: number }>(body: Record<string, unknown>) {
  return readJson<T>("/api/compute/machines", {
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
