// Shared reads, formatting and links for the Evaluation pages: Benchmarks, Checkpoints and Compare checkpoints.
// Training, Model arena and the Home widgets reuse pieces (series colors, headline metric, report reader).
// Server data: the VLA run registry (GET /api/training/vla, or its lighter ?view=registry form with only runs,
// suites and metrics), each run's full report (GET /api/training/vla/runs/{id}), the numerical training queue
// (GET /api/training/jobs) and dataset versions (GET /api/data/versions). Every read is scoped to the active
// workspace by the server. Read-only: every write (benchmark, fine-tune) goes through the shared launch form,
// opened from Manage runs or the Run benchmark dialog.
import { recentCompletedReport, suitesForRun } from "../vlaApi";
import { useEffect, useRef, useState } from "react";
import { site } from "../../site";
import { usePoll } from "../../data";
import { temporaryReadFailure, watchCatalog, retryDelay } from "../../catalogReads";
import { readSnapshot } from "../../responseCache";
import { displayMetric, jobsPath, resource, type Dataset, type Job, type Recipe, versionsPath } from "../api";
import { vlaPath, vlaRunsPath, type Benchmark, type BenchmarkTask, type VlaDetail, type VlaIndex, type VlaRun } from "../vlaApi";

/** The aggregate metrics a benchmark report records per task and per run; each value may be null or absent. */
export type BenchmarkMetrics = BenchmarkTask["metrics"];
/** The key of one benchmark metric, such as `success_rate` or `translation_rmse`. */
export type MetricKey = keyof BenchmarkMetrics;
/** How one benchmark metric is labeled, formatted and ranked. */
export type MetricSpec = {
  /** The metric field in a benchmark report. */
  key: MetricKey;
  /** The short operator-facing name, such as "Success". */
  label: string;
  /** Fractions in 0–1 are shown as percentages and shaded on the five-step success scale. */
  fraction?: boolean;
  /** The display unit for a non-fraction metric ("ms"); absent for counts and native controller units. */
  unit?: string;
  /** True when a larger value is better; decides the best cell, delta direction and lowest-scoring task. */
  higher: boolean;
};

/** Every benchmark metric the Evaluation pages know, in the order metric pickers list them. */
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
/** The spec for a metric key. Every `MetricKey` has an entry in `metricSpecs`, so the lookup cannot miss. */
export const specOf = (key: MetricKey) => metricSpecs.find((m) => m.key === key)!;

/**
 * The score a suite is judged by: success rate in closed-loop simulation, token accuracy for an offline suite.
 * @param kind The suite kind from the registry, such as "simulation" or "offline"; any kind other than "offline",
 *   or undefined, uses success rate.
 * @param metric The suite's declared `headline_metric`, which overrides the kind (for example `translation_rmse`).
 * @returns The metric key to rank and display as the suite's headline.
 */
export function headlineKey(kind: string | undefined, metric?: MetricKey): MetricKey {
  if (metric) return metric;
  return kind === "offline" ? "token_accuracy" : "success_rate";
}

/** A finite number. Missing, null and non-finite report values all fail, so they read as not measured. */
export const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * One metric value as display text.
 * @param v The raw report value; null, undefined and non-finite values read "—".
 * @param spec Decides the form: fractions become percentages with `digits` decimals, milliseconds and step
 *   counts are rounded, anything else keeps the shared precision of `displayMetric`.
 * @param digits Decimal places for a percentage (default 1).
 */
export function formatMetric(v: number | null | undefined, spec: MetricSpec, digits = 1) {
  if (!isNum(v)) return "—";
  if (spec.fraction) return (v * 100).toFixed(digits) + "%";
  if (spec.unit === "ms") return Math.round(v) + " ms";
  if (spec.key === "mean_episode_steps") return Math.round(v).toString();
  // The same digits as Checkpoints, Training and Model arena: 0.0625 stays 0.0625.
  return displayMetric(v);
}
/**
 * The difference of `v` against a reference, as text with a direction glyph so color is never the only cue.
 * Fractions are written in percentage points (one decimal), milliseconds and steps as whole numbers, anything
 * else with three decimals.
 * @returns null when either value is missing or they are equal; otherwise the glyph and size, and `better`,
 *   which is true when the change moves in the metric's preferred direction (`spec.higher`).
 */
export function formatDelta(v: number | null | undefined, ref: number | null | undefined, spec: MetricSpec) {
  if (!isNum(v) || !isNum(ref) || v === ref) return null;
  const d = v - ref;
  const size = spec.fraction ? (Math.abs(d) * 100).toFixed(1) : spec.unit === "ms" || spec.key === "mean_episode_steps" ? Math.round(Math.abs(d)).toString() : Math.abs(d).toFixed(3);
  return { text: (d > 0 ? "▲" : "▼") + size, better: d > 0 === spec.higher };
}

/**
 * The step of the five-step success scale (0–20–40–60–80–100%) for a fraction in 0–1, as 1–5.
 * The value is clamped, so 100% is step 5 and values outside 0–1 land on the end steps. The step names the
 * `lv-1` … `lv-5` classes in eval.css, which map to the `--scale-1` … `--scale-5` theme tokens.
 */
export function scaleLevel(fraction: number) {
  return Math.min(5, Math.max(1, Math.floor(fraction * 5) + 1));
}

/** A VLA checkpoint's display name: its run label and the last six characters of its run ID. */
export const checkpointName = (run: VlaRun) => run.label + " · " + run.id.slice(-6);
/** A numerical training run's display name: its recipe label (or recipe ID when the recipe is unknown) and short ID. */
export function jobName(job: Job, recipes: Recipe[]) {
  return (recipes.find((r) => r.id === job.recipe)?.label || job.recipe) + " · " + job.id.slice(-6);
}

/**
 * Saved VLA checkpoints from the run registry, newest first.
 * A run qualifies when it is a training run (not a benchmark), still has its weights (`has_checkpoint`, which the
 * server clears when the checkpoint is in Trash) and, for a foundation run, at least one benchmark suite fits it.
 * @param index The registry; null while it loads, which yields an empty list.
 * @param includeTrashed Also keep checkpoints that have a completed benchmark, even when they are in Trash or no
 *   suite fits them any more, so Benchmarks can still show their recorded results.
 */
export function vlaCheckpoints(index: Pick<VlaIndex, "runs" | "suites"> | null, includeTrashed = false) {
  // Checkpoints with at least one completed benchmark. Only consulted when trashed checkpoints are wanted.
  const history = includeTrashed
    ? new Set(index?.runs.filter(r => r.kind === "benchmark" && r.state === "completed").map(r => r.parent_id))
    : new Set<string>();
  return (index?.runs ?? [])
    .filter((r) => r.kind !== "benchmark" && (r.kind !== "foundation" || suitesForRun(index?.suites ?? [], r).length > 0 || history.has(r.id)) && (r.has_checkpoint || (r.checkpoint_card?.trashed && history.has(r.id))))
    .sort((a, b) => b.created_at - a.created_at);
}
/**
 * Data colors in selection order: Primary, Compare, then three more. These are the first five `--series-*` theme
 * tokens, whose order keeps adjacent series apart for common color-vision deficiencies and holds no status color.
 */
export const seriesTokens = ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5"] as const;
/**
 * The CSS color of the n-th compared item (0-based), the same in Training, Compare checkpoints and Model arena.
 * The palette repeats after five items.
 */
export const selectionColor = (n: number) => "var(" + seriesTokens[n % seriesTokens.length] + ")";
/**
 * A checkpoint's color in lists and lineage. Colors follow creation order (oldest first), so a checkpoint keeps
 * its color as new ones arrive. An ID missing from `all` gets the neutral `--series-base`.
 * @param id The checkpoint (run) ID.
 * @param all Every checkpoint the page knows, including trashed ones, so colors stay stable across filters.
 */
export function seriesColor(id: string, all: { id: string; created_at: number }[]) {
  const order = [...all].sort((a, b) => a.created_at - b.created_at).findIndex((r) => r.id === id);
  return order < 0 ? "var(--series-base)" : selectionColor(order);
}

/**
 * The score a saved evaluation is judged by, as recorded with the checkpoint: its own `headline_metric`, else
 * the default for its suite kind.
 * @returns The metric spec and the raw value (null or undefined when the evaluation did not record it).
 */
export function evaluationHeadline(e: { kind: string; headline_metric?: MetricKey; metrics: Record<string, number | null> }) {
  const spec = specOf(headlineKey(e.kind, e.headline_metric));
  return { spec, value: e.metrics[spec.key] };
}

/**
 * The full VLA overview (GET /api/training/vla): runs, suites, recipes, foundation models, execution devices and
 * runtime readiness. Polled at the site's library interval; the launch dialog needs the readiness fields.
 */
export function useVlaIndex() {
  return usePoll<VlaIndex>(vlaPath, site.ui.library_poll_ms);
}
/**
 * The lighter registry view (GET /api/training/vla?view=registry): runs and suites only, which is all the
 * Evaluation pages need (the server also sends metric definitions). Polled at the library interval.
 * @param revision Increment to force a fresh read, as the Retry control of a failed first read does.
 */
export function useCheckpointRegistry(revision = 0) {
  return usePoll<Pick<VlaIndex, "runs" | "suites">>(vlaPath + "?view=registry", site.ui.library_poll_ms, revision);
}
/** The numerical training queue (GET /api/training/jobs): its runs, recipes and whether the reader may edit. */
export function useJobs() {
  return usePoll<{ operator: boolean; recipes: Recipe[]; jobs: Job[] }>(jobsPath, site.ui.library_poll_ms);
}
/** Saved dataset versions (GET /api/data/versions), used to name the data a checkpoint trained on. */
export function useVersions() {
  return usePoll<{ versions: Dataset[] }>(versionsPath, site.ui.catalog_poll_ms);
}

/** A run whose report can still change, so its record is read again on every poll. */
const active = (r: VlaRun) => r.state === "running" || r.state === "starting";
// Registry updates can precede the report file. A previous report still describes
// measured values for this exact attempt, checkpoint, suite and artifact revision.
/** What a report describes: the attempt, its kind, checkpoint, suite and checkpoint card revision. */
const reportIdentity = (r: VlaRun) => JSON.stringify([r.id, r.kind, r.created_at, r.parent_id, r.suite, r.checkpoint_card?.revision ?? 0]);
/** The registry version of a run: its identity plus state and update time. A changed stamp makes the record due. */
const stamp = (r: VlaRun) => JSON.stringify([reportIdentity(r), r.state, r.updated_at]);

/**
 * The full report of each listed VLA run (GET /api/training/vla/runs/{id}), read individually so a slow run
 * cannot hold back its neighbors.
 *
 * A record is read again when the registry stamp of its run changes, while the run is starting or running, and
 * after a temporary failure (with backoff from `retryDelay`). A completed report the response cache already
 * holds for the same registry revision is used without a request. A previous report stays visible while a newer
 * one loads, but only when it describes the same attempt, checkpoint, suite and card revision; an older report
 * never replaces a newer one. Each run's detail URL is registered with the shared catalog-read watcher, so the
 * delayed-read banner's Retry re-reads it. A new registry signature, a retry tick or unmount aborts reads in flight.
 * @param runs The runs to read, in any order.
 * @param interval Milliseconds between reads of an active run (default: the site's task poll interval).
 * @returns `details` by run ID (possibly a previous report), `unresolved` and `pending` for runs with neither a
 *   report nor an error yet, `refreshing` when a shown report lags the registry, and `error` with one
 *   "checkpoint: message" entry per failed run joined by " · " (empty when none failed).
 */
export function useRunDetails(runs: VlaRun[], interval = site.ui.tasks_poll_ms) {
  /** The last read of one run: the registry stamp it answered, the report, a permanent error, or a retry flag. */
  type RecordState = { stamp:string; detail?:VlaDetail; error?:string; retry?:boolean };
  const [records, setRecords] = useState<Record<string, RecordState>>({});
  // Each increment re-runs the read effect: timers, and the catalog watcher's Retry.
  const [tick, setTick] = useState(0);
  // Rounds in a row that ended with a retry; drives the exponential backoff.
  const consecutiveErrors = useRef(0);
  const signature = runs.map(stamp).join(",");
  const ids = runs.map(r => r.id).join(",");
  useEffect(() => {
    const refresh = () => setTick(n => n + 1);
    const remove = runs.map(r => watchCatalog(resource(vlaRunsPath, r.id), refresh, null));
    return () => remove.forEach(stop => stop());
  }, [ids]);
  useEffect(() => {
    // Due: the registry stamp changed after the last read, the last read asked for a retry, or the run is active.
    const due = runs.filter(r => records[r.id]?.stamp !== stamp(r) || records[r.id]?.retry || active(r));
    if (!due.length) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    // Reads one run and stores the outcome. Resolves "retry" after a temporary failure or a lagging report,
    // true when the run is still active, false otherwise or when aborted.
    async function load(run: VlaRun) {
      const version = stamp(run);
      const prior = records[run.id]?.detail;
      const previous = prior && reportIdentity(prior) === reportIdentity(run) ? prior : undefined;
      let record: RecordState;
      try {
        const detail = recentCompletedReport(run) ?? await readSnapshot<VlaDetail>(resource(vlaRunsPath, run.id), controller.signal);
        // A report for another attempt or card revision is a permanent error for this stamp.
        if (reportIdentity(detail) !== reportIdentity(run)) throw new Error("Mismatched experiment report");
        // A TypeError counts as a temporary failure, so an out-of-order older response keeps the previous report
        // and schedules a retry instead of replacing newer values.
        if (previous && detail.updated_at < previous.updated_at) throw new TypeError("Waiting for the current experiment report.");
        record = {stamp:version, detail, retry: detail.updated_at < run.updated_at};
      } catch (error) {
        if (controller.signal.aborted) return false;
        record = temporaryReadFailure(error)
          ? {stamp:version, retry:true, detail:previous}
          : {stamp:version, error:error instanceof Error ? error.message : "Record unavailable"};
      }
      // Skip the state update when nothing changed, so an idle poll does not re-render the page.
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
  // Derive the result on every render, so a new registry stamp falls back to the cached or previous report at once
  // instead of waiting for the read effect.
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

/** The newest benchmark attempt per checkpoint and suite, including unfinished and unranked runs.
 * Stable sort preserves registry order when creation times tie.
 * @param runs Registry runs of any kind; only `kind === "benchmark"` runs are considered.
 * @returns At most one run per `parent_id` and `suite`, newest first. */
export function latestBenchmarks(runs: VlaRun[]) {
  const latest = new Map<string, VlaRun>();
  for (const r of runs.filter((r) => r.kind === "benchmark").sort((a, b) => b.created_at - a.created_at)) {
    const key = r.parent_id + "/" + r.suite;
    if (!latest.has(key)) latest.set(key, r);
  }
  return Array.from(latest.values());
}

/** Task columns across benchmark reports, deduplicated by task ID in the order they first appear. The first
 * report's label and description win. */
export function taskColumns(results: Benchmark[]) {
  const seen = new Map<string, { id: string; label: string; description?: string }>();
  for (const b of results) for (const t of b.tasks) if (!seen.has(t.id)) seen.set(t.id, { id: t.id, label: t.label, description: t.description });
  return Array.from(seen.values());
}

// ---- links and URL state ---------------------------------------------------------------

/**
 * An in-app link to a page: the current path, the given query parameters (empty values are left out) and `hash`
 * as the route. Other query parameters of the current URL are dropped.
 */
export function pageHref(hash: string, params: Record<string, string> = {}) {
  const url = new URL(location.pathname, location.origin);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  url.hash = hash;
  return url.pathname + url.search + url.hash;
}
/** Manage runs, with a run selected in the library (`job`). Its Run benchmark and Fine-tune forms start from that
 * run. Without an ID it opens Manage runs with nothing selected. */
export const manageRunsHref = (job?: string) => pageHref("training", { view: "runs", job: job ?? "" });
/** The detail page of one training or evaluation run (`run` opens the run on its own, without the library). */
export const runPageHref = (run: string) => pageHref("training", { view: "runs", run });
/** The detail page of one saved checkpoint, rendered by Checkpoints when the URL carries `checkpoint`. */
export const checkpointHref = (id: string) => pageHref("checkpoints", { checkpoint: id });
/** Compare checkpoints with these checkpoints selected, in this order (the first is Primary), and optionally a
 * suite. */
export const compareHref = (ids: string[], suite = "") => pageHref("compare", { runs: ids.join(","), suite });
/** Compare checkpoints holds up to three checkpoints; Checkpoints enables its Compare button for two or three. */
export const COMPARE_LIMIT = 3;

/** A query parameter of the current URL, or "" when absent. Read once; see `useSearchParam` to follow changes. */
export function readParam(name: string) {
  return new URLSearchParams(location.search).get(name) || "";
}
/** A query parameter that follows in-app navigation, Back and Forward (it re-reads on `popstate`). */
export function useSearchParam(name: string) {
  const [value, setValue] = useState(() => readParam(name));
  useEffect(() => {
    const sync = () => setValue(readParam(name));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [name]);
  return value;
}
/** Keep page state worth linking in the query string. Empty values remove their parameter. Uses
 * `replaceState`, so filter changes do not add history entries, and skips the write when the URL is unchanged. */
export function writeParams(params: Record<string, string>) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
    else url.searchParams.delete(k);
  }
  if (url.href !== location.href) history.replaceState(history.state, "", url);
}

/**
 * Save `text` as a file named `name` through a temporary object URL (default type CSV). The URL is revoked a
 * second later, after the browser has started the download.
 */
export function downloadText(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** One CSV field: quoted, with inner quotes doubled, when it contains a quote, comma or line break. */
export function csvCell(v: string | number) {
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}
