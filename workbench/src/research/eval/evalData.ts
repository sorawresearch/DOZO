import { recentCompletedReport, suitesForRun } from "../vlaApi";
// Shared reads and formatting for Benchmarks, Compare and Checkpoints. Read-only: every write
// (benchmark, fine-tune) goes through the launch forms in Manage runs.
import { useEffect, useRef, useState } from "react";
import { site } from "../../site";
import { usePoll } from "../../data";
import { temporaryReadFailure, watchCatalog, retryDelay } from "../../catalogReads";
import { readSnapshot } from "../../responseCache";
import { jobsPath, resource, type Dataset, type Job, type Recipe, versionsPath } from "../api";
import { vlaPath, vlaRunsPath, type Benchmark, type BenchmarkTask, type VlaDetail, type VlaIndex, type VlaRun } from "../vlaApi";

export type BenchmarkMetrics = BenchmarkTask["metrics"];
export type MetricKey = keyof BenchmarkMetrics;
export type MetricSpec = {
  key: MetricKey;
  label: string;
  /** Fractions are shown as percentages and coloured on the success scale. */
  fraction?: boolean;
  unit?: string;
  higher: boolean;
};

export const metricSpecs: MetricSpec[] = [
  { key: "success_rate", label: "Success", fraction: true, higher: true },
  { key: "mean_episode_steps", label: "Mean steps", higher: false },
  { key: "mean_inference_ms", label: "Inference", unit: "ms", higher: false },
  { key: "token_accuracy", label: "Token accuracy", fraction: true, higher: true },
  { key: "gripper_accuracy", label: "Gripper accuracy", fraction: true, higher: true },
  { key: "valid_action_fraction", label: "Valid actions", fraction: true, higher: true },
  { key: "translation_rmse", label: "Translation RMSE", higher: false },
  { key: "rotation_rmse", label: "Rotation RMSE", higher: false },
];
export const specOf = (key: MetricKey) => metricSpecs.find((m) => m.key === key)!;

/** The score a suite is judged by: native success in simulation, token accuracy offline. */
export function headlineKey(kind: string | undefined, metric?: MetricKey): MetricKey {
  if (metric) return metric;
  return kind === "offline" ? "token_accuracy" : "success_rate";
}

export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function formatMetric(v: number | null | undefined, spec: MetricSpec, digits = 1) {
  if (!isNum(v)) return "—";
  if (spec.fraction) return (v * 100).toFixed(digits) + "%";
  if (spec.unit === "ms") return Math.round(v) + " ms";
  if (spec.key === "mean_episode_steps") return Math.round(v).toString();
  return v.toFixed(3);
}
/** Difference against a reference, as text with a direction glyph so colour is never the only cue. */
export function formatDelta(v: number | null | undefined, ref: number | null | undefined, spec: MetricSpec) {
  if (!isNum(v) || !isNum(ref) || v === ref) return null;
  const d = v - ref;
  const size = spec.fraction ? (Math.abs(d) * 100).toFixed(1) : spec.unit === "ms" || spec.key === "mean_episode_steps" ? Math.round(Math.abs(d)).toString() : Math.abs(d).toFixed(3);
  return { text: (d > 0 ? "▲" : "▼") + size, better: d > 0 === spec.higher };
}

/** Five-step success scale, 0–20–40–60–80–100%. */
export function scaleLevel(fraction: number) {
  return Math.min(5, Math.max(1, Math.floor(fraction * 5) + 1));
}

export const checkpointName = (run: VlaRun) => run.label + " · " + run.id.slice(-6);
export function jobName(job: Job, recipes: Recipe[]) {
  return (recipes.find((r) => r.id === job.recipe)?.label || job.recipe) + " · " + job.id.slice(-6);
}

/** Saved VLA checkpoints, newest first. */
export function vlaCheckpoints(index: Pick<VlaIndex, "runs" | "suites"> | null, includeTrashed = false) {
  const history = includeTrashed
    ? new Set(index?.runs.filter(r => r.kind === "benchmark" && r.state === "completed").map(r => r.parent_id))
    : new Set<string>();
  return (index?.runs ?? [])
    .filter((r) => r.kind !== "benchmark" && (r.kind !== "foundation" || suitesForRun(index?.suites ?? [], r).length > 0 || history.has(r.id)) && (r.has_checkpoint || (r.checkpoint_card?.trashed && history.has(r.id))))
    .sort((a, b) => b.created_at - a.created_at);
}
/** Series colours follow creation order, so a checkpoint keeps its colour as new ones arrive. */
export function seriesColor(id: string, all: { id: string; created_at: number }[], offset = 0) {
  const order = [...all].sort((a, b) => a.created_at - b.created_at).findIndex((r) => r.id === id);
  return order < 0 ? "var(--series-base)" : "var(--series-" + (((order + offset) % 6) + 1) + ")";
}

export function useVlaIndex() {
  return usePoll<VlaIndex>(vlaPath, site.ui.library_poll_ms);
}
export function useCheckpointRegistry(revision = 0) {
  return usePoll<Pick<VlaIndex, "runs" | "suites">>(vlaPath + "?view=registry", site.ui.library_poll_ms, revision);
}
export function useJobs() {
  return usePoll<{ operator: boolean; recipes: Recipe[]; jobs: Job[] }>(jobsPath, site.ui.library_poll_ms);
}
export function useVersions() {
  return usePoll<{ versions: Dataset[] }>(versionsPath, site.ui.catalog_poll_ms);
}

const active = (r: VlaRun) => r.state === "running" || r.state === "starting";
// Registry updates can precede the report file. A previous report still describes
// measured values for this exact attempt, checkpoint, suite and artifact revision.
const reportIdentity = (r: VlaRun) => JSON.stringify([r.id, r.kind, r.created_at, r.parent_id, r.suite, r.checkpoint_card?.revision ?? 0]);
const stamp = (r: VlaRun) => JSON.stringify([reportIdentity(r), r.state, r.updated_at]);

/** Full records become visible individually, so a slow run cannot hold back its neighbors. */
export function useRunDetails(runs: VlaRun[], interval = site.ui.tasks_poll_ms) {
  type RecordState = { stamp:string; detail?:VlaDetail; error?:string; retry?:boolean };
  const [records, setRecords] = useState<Record<string, RecordState>>({});
  const [tick, setTick] = useState(0);
  const consecutiveErrors = useRef(0);
  const signature = runs.map(stamp).join(",");
  const ids = runs.map(r => r.id).join(",");
  useEffect(() => {
    const refresh = () => setTick(n => n + 1);
    const remove = runs.map(r => watchCatalog(resource(vlaRunsPath, r.id), refresh, null));
    return () => remove.forEach(stop => stop());
  }, [ids]);
  useEffect(() => {
    const due = runs.filter(r => records[r.id]?.stamp !== stamp(r) || records[r.id]?.retry || active(r));
    if (!due.length) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(run: VlaRun) {
      const version = stamp(run);
      const prior = records[run.id]?.detail;
      const previous = prior && reportIdentity(prior) === reportIdentity(run) ? prior : undefined;
      let record: RecordState;
      try {
        const detail = recentCompletedReport(run) ?? await readSnapshot<VlaDetail>(resource(vlaRunsPath, run.id), controller.signal);
        if (reportIdentity(detail) !== reportIdentity(run)) throw new Error("Mismatched experiment report");
        if (previous && detail.updated_at < previous.updated_at) throw new TypeError("Waiting for the current experiment report.");
        record = {stamp:version, detail, retry: detail.updated_at < run.updated_at};
      } catch (error) {
        if (controller.signal.aborted) return false;
        record = temporaryReadFailure(error)
          ? {stamp:version, retry:true, detail:previous}
          : {stamp:version, error:error instanceof Error ? error.message : "Record unavailable"};
      }
      if (!controller.signal.aborted) setRecords(previous => {
        const saved = previous[run.id];
        if (saved?.stamp === record.stamp && saved.detail === record.detail && saved.error === record.error && saved.retry === record.retry)
          return previous;
        return {...previous, [run.id]:record};
      });
      return record.retry ? "retry" : active(run);
    }
    void Promise.all(due.map(load)).then(retry => {
      if (controller.signal.aborted) return;
      consecutiveErrors.current = retry.includes("retry") ? consecutiveErrors.current + 1 : 0;
      if (retry.some(Boolean)) timer = setTimeout(() => setTick(n => n + 1),
        consecutiveErrors.current ? retryDelay(consecutiveErrors.current) : interval);
    });
    return () => { controller.abort(); clearTimeout(timer); };
  }, [signature, tick, interval]);
  const details: Record<string, VlaDetail> = {};
  const errors: string[] = [];
  let unresolved = 0;
  let refreshing = false;
  for (const r of runs) {
    const rec = records[r.id];
    const current = rec?.stamp === stamp(r) ? rec : undefined;
    const previous = rec?.detail;
    const detail = current?.detail ?? (!current?.error ? recentCompletedReport(r)
      ?? (previous && reportIdentity(previous) === reportIdentity(r) ? previous : undefined) : undefined);
    if (detail) {
      details[r.id] = detail;
      if (detail.updated_at < r.updated_at || current?.retry) refreshing = true;
    } else if (!current?.error) unresolved++;
    if (current?.error) errors.push(checkpointName(r) + ": " + current.error);
  }
  return { details, unresolved, refreshing, pending: unresolved > 0, error: errors.join(" · ") };
}

/** The newest attempt per checkpoint and suite, including unfinished and unranked runs.
 * Stable sort preserves registry order when creation times tie. */
export function latestBenchmarks(runs: VlaRun[]) {
  const latest = new Map<string, VlaRun>();
  for (const r of runs.filter((r) => r.kind === "benchmark").sort((a, b) => b.created_at - a.created_at)) {
    const key = r.parent_id + "/" + r.suite;
    if (!latest.has(key)) latest.set(key, r);
  }
  return Array.from(latest.values());
}

/** Tasks across reports, in the order they first appear. */
export function taskColumns(results: Benchmark[]) {
  const seen = new Map<string, { id: string; label: string; description?: string }>();
  for (const b of results) for (const t of b.tasks) if (!seen.has(t.id)) seen.set(t.id, { id: t.id, label: t.label, description: t.description });
  return Array.from(seen.values());
}

// ---- links and URL state ---------------------------------------------------------------

export function pageHref(hash: string, params: Record<string, string> = {}) {
  const url = new URL(location.pathname, location.origin);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  url.hash = hash;
  return url.pathname + url.search + url.hash;
}
/** Manage runs, with a run selected. Its Run benchmark and Fine-tune forms start from that run. */
export const manageRunsHref = (job?: string) => pageHref("training", { view: "runs", job: job ?? "" });

export function readParam(name: string) {
  return new URLSearchParams(location.search).get(name) || "";
}
/** Keep page state worth linking in the query string. */
export function writeParams(params: Record<string, string>) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
    else url.searchParams.delete(k);
  }
  if (url.href !== location.href) history.replaceState(history.state, "", url);
}

export function downloadText(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function csvCell(v: string | number) {
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
