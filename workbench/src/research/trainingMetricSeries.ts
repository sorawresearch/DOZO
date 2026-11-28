import type uPlot from "uplot";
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
  // Align on coordinates recorded by the trainer, preserving repeated timestamps.
  // uPlot treats undefined as an alignment slot and null as a break in a run.
  const counts = new Map<number, number>();
  for (const { points } of entries) {
    let previousX: number | undefined,
      count = 0;
    for (const { x } of points) {
      count = x === previousX ? count + 1 : 1;
      counts.set(x, Math.max(count, counts.get(x) ?? 0));
      previousX = x;
    }
  }
  const coordinates = [...counts.keys()].sort((a, b) => a - b);
  const xValues: number[] = [];
  const offsets = new Map<number, number>();
  for (const x of coordinates) {
    offsets.set(x, xValues.length);
    for (let i = 0; i < counts.get(x)!; i++) xValues.push(x);
  }
  const data: uPlot.AlignedData = [xValues];
  const raw: uPlot.AlignedData = [xValues];
  let hasData = false,
    nonpositive = 0;
  for (const { points } of entries) {
    const shown = new Array<number | null | undefined>(xValues.length);
    const measured = new Array<number | null | undefined>(xValues.length);
    let previousX: number | undefined,
      slot = 0;
    for (const point of points) {
      slot = point.x === previousX ? slot + 1 : offsets.get(point.x)!;
      shown[slot] = point.shown;
      measured[slot] = point.raw;
      hasData ||= point.shown !== null;
      if (point.raw !== null && point.raw <= 0) nonpositive++;
      previousX = point.x;
    }
    data.push(shown);
    raw.push(measured);
  }
  return {
    entries,
    labels: entries.map((entry) => entry.label),
    data,
    raw,
    hasData,
    nonpositive,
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
