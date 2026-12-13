import { useMemo } from "react";
import { usePoll } from "../data";
import { latestBenchmarks, useRunDetails } from "./eval/evalData";
import { jobsPath, resource, type Job, type Metrics, type Recipe } from "./api";
import type { MetricRun } from "./trainingMetricSeries";
import {
  isVla,
  vlaRunsPath,
  type Benchmark,
  type MetricDefinition,
  type VlaDetail,
  type VlaIndex,
  type VlaRun,
} from "./vlaApi";

export type ReaderRun = Job | VlaRun;
export type BenchmarkEntry = {
  run: VlaRun;
  result: Benchmark;
  /** Files published by the benchmark run, e.g. trial replays. */
  links?: Record<string, string>;
};

// Older aggregate reports carry the suite ID on the benchmark run only.
export function benchmarkSuiteId({ result, run }: BenchmarkEntry) {
  return result.suite || run.suite;
}

export function benchmarkSuiteLabel(entry: BenchmarkEntry, suites: VlaIndex["suites"]) {
  const id = benchmarkSuiteId(entry);
  return suites.find(s => s.id === id)?.label || entry.result.label || id || entry.run.label || entry.run.id;
}

const cpuMetrics: MetricDefinition[] = [
  {
    key: "train_loss",
    label: "Training loss",
    group: "Optimization",
    featured: true,
    description:
      "Mean squared error on the normalized training targets for this epoch.",
  },
  {
    key: "validation_loss",
    label: "Validation loss",
    group: "Validation",
    featured: true,
    description:
      "Mean squared error on validation targets using the epoch's model.",
  },
  {
    key: "train_persistence_loss",
    label: "Training persistence loss",
    group: "Baseline",
    description:
      "Training error when the current state predicts the next state.",
  },
  {
    key: "validation_persistence_loss",
    label: "Validation persistence loss",
    group: "Baseline",
    description:
      "Validation error when the current state predicts the next state.",
  },
].map((metric) => ({ ...metric, unit: "normalized MSE" }));

export function runLabel(run: ReaderRun, recipes: Recipe[]) {
  return isVla(run)
    ? run.label
    : recipes.find((recipe) => recipe.id === run.recipe)?.label || run.recipe;
}
export function uniqueLabel(run: ReaderRun, recipes: Recipe[]) {
  return runLabel(run, recipes) + " · " + run.id.slice(-6);
}

export function useMetricRun(
  run: ReaderRun | undefined,
  recipes: Recipe[],
  defaults: MetricDefinition[],
  interval: number,
) {
  const url = run
    ? resource(isVla(run) ? vlaRunsPath : jobsPath, run.id)
    : null;
  const { data, error } = usePoll<VlaDetail | (Job & { history: Metrics[] })>(
    url,
    interval,
    0,
    !!run && ["queued", "starting", "running"].includes(run.state),
  );
  const label = run ? uniqueLabel(run, recipes) : "";
  const series = useMemo<MetricRun | null>(() => {
    if (!data || data.id !== run?.id) return null;
    if ("kind" in data)
      return {
        id: data.id,
        label,
        axis: "step",
        metrics: data.metrics ?? defaults,
        history: data.history,
      };
    return {
      id: data.id,
      label,
      axis: "epoch",
      metrics: data.compute_device === "CUDA" ? [...cpuMetrics, {
        key: "cuda_peak_allocated_bytes", label: "Peak CUDA allocation", group: "Resources", unit: "bytes",
        description: "Peak CUDA tensor memory allocated by the numerical optimizer process."
      }] : cpuMetrics,
      history: data.history.map((row) => ({
        step: row.epoch,
        cuda_peak_allocated_bytes: row.cuda_peak_allocated_bytes ?? null,
        train_loss: row.train_loss,
        validation_loss: row.validation_loss,
        train_persistence_loss: row.train_persistence_loss ?? null,
        validation_persistence_loss: row.validation_persistence_loss ?? null,
      })),
    };
  }, [data, run?.id, label, defaults]);
  const detail = data && data.id === run?.id ? data : null;
  return { series, detail, error: run ? error : "" };
}

export function useBenchmarkReports(
  runs: VlaRun[],
  parents: string[],
  enabled: boolean,
  interval: number,
) {
  // The latest attempt per checkpoint and suite, the same record Compare and Checkpoints show.
  // Creation order means a delayed final update from an older attempt cannot replace a newer one.
  const current = enabled ? latestBenchmarks(runs.filter((r) => parents.includes(r.parent_id || ""))) : [];
  const {details, unresolved, refreshing, error} = useRunDetails(current, interval);
  const reports: BenchmarkEntry[] = [];
  const unscored: VlaRun[] = [];
  for (const run of current) {
    const detail = details[run.id];
    if (!detail) continue;
    if (detail.benchmark) reports.push({run: detail, result: detail.benchmark, links: detail.artifact_links});
    else unscored.push(detail);
  }
  return {attempts: current, resolvedCount: current.length - unresolved, reports, pending: unresolved > 0, refreshing, unscored, error};
}
