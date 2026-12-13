// Pure series preparation for the training charts: one run's logged history read against a metric definition,
// with EMA smoothing, log-scale filtering and the per-run series colors. No requests and no React state live here;
// TrainingMetricBrowser, TrainingOverview, TrainingReaderPanels, VlaInspector, LossPlot and SignalPlot share it.
import type { MetricDefinition, Step } from "./vlaApi";

/**
 * One run's metric history as the charts read it.
 *
 * - `id`: the run ID (`vla-…` for a GPU run from `/api/training/vla/runs/{id}`, a numerical job ID from
 *   `/api/training/jobs/{id}`); also the share-link `job`/`compare` parameter.
 * - `label`: the unique run label shown in legends (recipe or run label plus the last six ID characters).
 * - `history`: logged rows in server order; each row carries `step` and any measured keys (null when not logged).
 * - `metrics`: the definitions this run publishes. A comparison run only draws a metric it also defines with the same unit.
 * - `axis`: what `step` counts. GPU runs log optimizer steps; numerical jobs log epochs. Runs on different axes never overlay.
 */
export type MetricRun = {
  id: string;
  label: string;
  history: Step[];
  metrics: MetricDefinition[];
  axis?: "epoch" | "step";
};
/**
 * How every chart in a view is drawn; saved per browser by `useMetricChartOptions`.
 *
 * - `axis`: `step` plots against the logged step or epoch, `time` against `elapsed_s` (trainer wall-clock seconds from its start).
 * - `scale`: `log` hides nonpositive samples, which have no position on a logarithmic axis.
 * - `smoothing`: EMA weight of the previous smoothed value, 0 (raw samples) to 0.95.
 */
export type MetricChartOptions = {
  axis: "step" | "time";
  scale: "linear" | "log";
  smoothing: number;
};
/** Raw samples on a linear scale against the step axis: what a chart shows before the operator changes anything. */
export const defaultMetricOptions: MetricChartOptions = {
  axis: "step",
  scale: "linear",
  smoothing: 0,
};

/** The unit a chart labels: a `fraction` metric is drawn and read in percent, any other unit as published. */
export function chartUnit(metric: MetricDefinition) {
  return metric.unit === "fraction" ? "%" : metric.unit;
}
/** Legend label by selection position: index 0 is the Primary run, any later index the Compare run. */
export function runLabel(run: MetricRun, i: number) {
  return (i === 0 ? "Primary · " : "Compare · ") + run.label;
}

/** One logged row on the chart: `raw` is the measured value (percent for fractions), `shown` the smoothed value drawn. Either is null for a gap. */
type Point = { x: number; raw: number | null; shown: number | null };

/**
 * The points of one run for one metric, sorted by x. Rows without a finite x on the chosen axis are dropped;
 * a row without a finite value stays as a gap (`raw` null) so the line breaks there instead of bridging it.
 */
function readPoints(
  run: MetricRun,
  metric: MetricDefinition,
  options: MetricChartOptions,
) {
  const points: Point[] = [];
  for (const row of run.history) {
    const x = options.axis === "time" ? row.elapsed_s : row.step;
    if (typeof x !== "number" || !Number.isFinite(x)) continue;
    // Fractions are stored as 0–1 and charted as percent, matching chartUnit.
    const sample = row[metric.key];
    const raw =
      typeof sample === "number" && Number.isFinite(sample)
        ? metric.unit === "fraction"
          ? sample * 100
          : sample
        : null;
    points.push({ x, raw, shown: null });
  }
  points.sort((a, b) => a.x - b.x);
  // Apply the EMA only to consecutive observations from this run. An explicit
  // gap starts a new segment; samples from a second run never enter the filter.
  let previous: number | null = null;
  for (const point of points) {
    const value = point.raw;
    // On a log scale a nonpositive sample is a gap too; prepareMetricSeries counts these for the chart note.
    if (value === null || (options.scale === "log" && value <= 0)) {
      previous = null;
      continue;
    }
    previous =
      previous === null || options.smoothing === 0
        ? value
        : options.smoothing * previous + (1 - options.smoothing) * value;
    point.shown = previous;
  }
  return points;
}

/**
 * Chart entries for one metric across the selected runs, in selection order (Primary first).
 *
 * A run beyond the first is `compatible` only when it uses the Primary run's step axis and publishes the same
 * metric key with the same unit; an incompatible run keeps its legend entry with no points, and ChartNotes
 * explains why. Returns `entries` ({ run, label, compatible, points }), `hasData` (any smoothed point to draw)
 * and `nonpositive` (raw samples at or below zero, which a log scale omits).
 */
export function prepareMetricSeries(
  runs: MetricRun[],
  metric: MetricDefinition,
  options: MetricChartOptions,
) {
  const primaryAxis = runs[0]?.axis ?? "step";
  const entries = runs.map((run, i) => {
    const compatible =
      (run.axis ?? "step") === primaryAxis &&
      run.metrics.some(
        (def) => def.key === metric.key && def.unit === metric.unit,
      );
    const points = compatible ? readPoints(run, metric, options) : [];
    return { run, label: runLabel(run, i), compatible, points };
  });
  // Each trace retains its own recorded coordinates, including repeated timestamps.
  return {
    entries,
    hasData: entries.some(entry => entry.points.some(p => p.shown !== null)),
    nonpositive: entries.reduce((n, entry) => entry.points.reduce(
      (count, p) => count + (p.raw != null && p.raw <= 0 ? 1 : 0), n), 0),
  };
}

/** Data-series tokens in selection order: Primary takes `--series-1`, Compare `--series-2`, matching the run card dots. */
export const seriesColors = ["--series-1", "--series-2"] as const;
/** The CSS custom property that colors trace `i`: the trace's own token when set, else the selection-order token, else `--series-3`. */
export const traceColor = (trace: { color?: string }, i: number) => trace.color ?? seriesColors[i] ?? "--series-3";

/**
 * A compact reading for chart headers and tiles: "—" when missing, one decimal with "%" for percent, exponent
 * notation below 0.001 or from 10 million, otherwise fewer fraction digits as the magnitude grows.
 * Fractions arrive already converted to percent (unit "%").
 */
export function valueLabel(value: number | null | undefined, unit = "") {
  if (value == null || !Number.isFinite(value)) return "—";
  if (unit === "%") return value.toFixed(1) + "%";
  const size = Math.abs(value);
  if (size !== 0 && (size < 0.001 || size >= 1e7)) return value.toExponential(2);
  return value.toLocaleString("en-US", {
    maximumFractionDigits: size >= 1000 ? 0 : size >= 100 ? 1 : size >= 1 ? 3 : 4,
  });
}

/** A duration in seconds as h:mm:ss (hours unpadded), for elapsed and remaining trainer time; "—" when missing. Negative input reads 0:00:00. */
export function clockLabel(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.floor(seconds));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map((n, i) => (i ? String(n).padStart(2, "0") : String(n)))
    .join(":");
}
