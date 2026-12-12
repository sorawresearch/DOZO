import type { MetricDefinition, Step } from "./vlaApi";

export type MetricRun = {
  id: string;
  label: string;
  history: Step[];
  metrics: MetricDefinition[];
  axis?: "epoch" | "step";
};
export type MetricChartOptions = {
  axis: "step" | "time";
  scale: "linear" | "log";
  smoothing: number;
};
export const defaultMetricOptions: MetricChartOptions = {
  axis: "step",
  scale: "linear",
  smoothing: 0,
};

export function chartUnit(metric: MetricDefinition) {
  return metric.unit === "fraction" ? "%" : metric.unit;
}
export function runLabel(run: MetricRun, i: number) {
  return (i === 0 ? "Primary · " : "Compare · ") + run.label;
}

type Point = { x: number; raw: number | null; shown: number | null };

function readPoints(
  run: MetricRun,
  metric: MetricDefinition,
  options: MetricChartOptions,
) {
  const points: Point[] = [];
  for (const row of run.history) {
    const x = options.axis === "time" ? row.elapsed_s : row.step;
    if (typeof x !== "number" || !Number.isFinite(x)) continue;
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

/** Run colours in selection order: primary, compare. */
export const seriesColors = ["--series-1", "--series-2"] as const;

/** A compact reading for chart headers and tiles. Fractions arrive as percent. */
export function valueLabel(value: number | null | undefined, unit = "") {
  if (value == null || !Number.isFinite(value)) return "—";
  if (unit === "%") return value.toFixed(1) + "%";
  const size = Math.abs(value);
  if (size !== 0 && (size < 0.001 || size >= 1e7)) return value.toExponential(2);
  return value.toLocaleString("en-US", {
    maximumFractionDigits: size >= 1000 ? 0 : size >= 100 ? 1 : size >= 1 ? 3 : 4,
  });
}

/** Seconds as h:mm:ss. */
export function clockLabel(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.floor(seconds));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map((n, i) => (i ? String(n).padStart(2, "0") : String(n)))
    .join(":");
}

/** UTC "YYYY-MM-DD HH:MM" from Unix seconds. */
export function utcLabel(seconds: number) {
  return new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ");
}
