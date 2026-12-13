// Benchmarks: the task matrix of every saved policy checkpoint against the benchmark suites. Source:
// design/prototype/Benchmarks.dc.html. Reads the VLA run registry (GET /api/training/vla?view=registry) and the
// full report of the newest benchmark attempt per checkpoint and suite (GET /api/training/vla/runs/{id}), both
// scoped to the active workspace. The operator picks a suite (or All suites), a metric and a task, hides
// checkpoints, reads the summary cards, per-task metrics and per-trial outcomes, exports the matrix as CSV and
// follows Run benchmark to Model arena's lab tab (or Manage runs for All suites). Suite, metric, task and hidden
// checkpoints live in the query string.
import { routeHref } from "../../routes";
import { LoadingState } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { useEffect, useMemo, useState } from "react";
import { site } from "../../site";
import { Banner, Dialog, EmptyState, Icon, PageHeader, Segmented, Skeleton, PanelPending, useTimeFormat } from "../../ui";
import { useBenchmarkReports } from "../trainingReaderData";
import { suitesForRun, type Benchmark, type BenchmarkTask, type VlaRun } from "../vlaApi";
import { arenaHref } from "../arena/arenaModel";
import {
  checkpointName,
  csvCell,
  downloadText,
  formatMetric,
  headlineKey,
  isNum,
  manageRunsHref,
  metricSpecs,
  readParam,
  scaleLevel,
  seriesColor,
  specOf,
  taskColumns,
  useCheckpointRegistry,
  vlaCheckpoints,
  writeParams,
  type MetricKey,
  type MetricSpec,
} from "./evalData";
import "./eval.css";
import { plural } from "../../ui/plural";

/** One matrix row: a checkpoint, or the pretrained base that an offline report scored on the same frames. */
type Row = {
  /** The checkpoint ID, or "base" for the pretrained base row. */
  id: string;
  name: string;
  /** The second line under the name: when the checkpoint was saved, or what the base was scored on. */
  sub: string;
  color: string;
  /** The benchmark run behind the row; absent for the pretrained base. */
  run?: VlaRun;
  /** The report of that run; absent until it is read or when the run has not written one yet. */
  result?: Benchmark;
  base?: boolean;
};
/** A matrix column: a task of the selected suite, or a whole suite under All suites (then `headline` is set). */
type Column = { id: string; label: string; description?: string; headline?: MetricSpec };

/** The suite value that selects All suites. */
const ALL = "all";

/** The unit a metric is reported in for a suite, as the matrix caption and CSV header state it. RMSE is in meters
 * and radians on the scene held-out action suite and in native controller units elsewhere. */
function metricUnit(metric: MetricSpec, suite: string) {
  if (metric.fraction) return "fraction";
  if (metric.key === "translation_rmse" || metric.key === "rotation_rmse") {
    if (suite === "scene-heldout-actions") return metric.key === "translation_rmse" ? "m" : "rad";
    return "native controller units";
  }
  return metric.unit ?? "steps";
}

/** A CSV column name for a metric: its key and unit, such as "success_rate (fraction)". */
function csvMetric(metric: MetricSpec, suite: string) {
  return metric.key + " (" + metricUnit(metric, suite) + ")";
}

/**
 * The Benchmarks page. Reads only; Run benchmark links to the forms that submit.
 * Side effects: polls the registry at the library interval and each newest attempt's report while it runs, and
 * keeps suite, metric, task and hidden checkpoints in the URL with `replaceState`.
 */
export default function BenchmarksPage() {
  const time = useTimeFormat();
  // Incremented by the Retry of a failed first registry read.
  const [revision, setRevision] = useState(0);
  const { data: index, error } = useCheckpointRegistry(revision);
  // Include checkpoints in Trash that already have a completed benchmark, so their results stay in the matrix.
  const checkpoints = useMemo(() => vlaCheckpoints(index, true), [index]);
  const suites = index?.suites ?? [];
  const runs = index?.runs ?? [];
  const { reports, attempts, resolvedCount, pending, refreshing, error: reportError } = useBenchmarkReports(
    runs,
    checkpoints.map((c) => c.id),
    !!index,
    site.ui.library_poll_ms,
  );
  const [suiteParam, setSuite] = useState(readParam("suite"));
  const [metricParam, setMetric] = useState(readParam("metric"));
  const [task, setTask] = useState(readParam("task"));
  // Checkpoint IDs the operator hid with the Checkpoints filter.
  const [hidden, setHidden] = useState(() => new Set(readParam("hide").split(",").filter(Boolean)));
  const [filterOpen, setFilterOpen] = useState(false);

  // Until the reader picks a suite, open the first one that has results.
  const suite =
    suiteParam === ALL || suites.some((s) => s.id === suiteParam)
      ? suiteParam
      : (suites.find((s) => reports.some((r) => r.run.suite === s.id)) ?? suites[0])?.id ?? "";
  const suiteInfo = suites.find((s) => s.id === suite);
  const visible = checkpoints.filter((c) => !hidden.has(c.id));

  // Rows: the pretrained base when a report scores it, then each checkpoint with a run in this suite.
  const inSuite = reports.filter((r) => r.run.suite === suite && !hidden.has(r.run.parent_id || ""));
  const visibleAttempts = attempts.filter((r) => !hidden.has(r.parent_id || "") && (suite === ALL || r.suite === suite));
  // The newest attempt of a checkpoint on a suite, finished or not; `attempts` holds one per pair.
  const attemptFor = (id: string, suiteId: string) => visibleAttempts.find((r) => r.parent_id === id && r.suite === suiteId);
  const rows: Row[] = [];
  if (suite !== ALL) {
    // Offline reports also score the pretrained base on the checkpoint's own held-out frames. One such report
    // supplies the base row; the subtitle names the checkpoint whose frames it used.
    const withBase = inSuite.find((r) => r.result.tasks.some((t) => t.base_metrics));
    if (withBase)
      rows.push({
        id: "base",
        name: "Pretrained base",
        sub: "Scored on the same frames as " + withBase.run.parent_id!.slice(-6),
        color: "var(--series-base)",
        run: withBase.run,
        result: withBase.result,
        base: true,
      });
    // A checkpoint gets a row as soon as it has an attempt, before its report is read.
    for (const c of visible) {
      const entry = inSuite.find((r) => r.run.parent_id === c.id);
      const run = attemptFor(c.id, suite);
      if (run)
        rows.push({ id: c.id, name: checkpointName(c) + (c.checkpoint_card?.trashed ? " · Trash" : ""), sub: "Saved " + time(c.updated_at), color: seriesColor(c.id, checkpoints), run, result: entry?.result });
    }
  } else {
    for (const c of visible)
      if (visibleAttempts.some((r) => r.parent_id === c.id))
        rows.push({ id: c.id, name: checkpointName(c) + (c.checkpoint_card?.trashed ? " · Trash" : ""), sub: c.label, color: seriesColor(c.id, checkpoints) });
  }
  const notRun = visible.filter((c) => !rows.some((r) => r.id === c.id));
  // All suites: one column per suite showing its headline score. One suite: one column per task in its reports.
  const columns: Column[] =
    suite === ALL ? suites.map(s => ({ ...s, headline: specOf(headlineKey(s.kind, s.headline_metric)) })) : taskColumns(inSuite.map((r) => r.result));

  // Metrics this suite actually records.
  const available = metricSpecs.filter((m) =>
    inSuite.some(({result}) => isNum(result.metrics?.[m.key]) || result.tasks.some(t => isNum(t.metrics[m.key]) || isNum(t.base_metrics?.[m.key]))),
  );
  const headline = specOf(headlineKey(suiteInfo?.kind, suiteInfo?.headline_metric));
  // The requested metric if this suite records it, else the suite's headline, else any recorded metric. Before
  // any report arrives the headline is used even though nothing records it yet.
  const metric: MetricSpec =
    available.find((m) => m.key === metricParam) ??
    available.find((m) => m.key === headline.key) ??
    available[0] ??
    headline;
  // Only fractions are shaded, so the legend shows when at least one shaded column is on screen.
  const showScale = suite === ALL ? columns.some(c => c.headline?.fraction) : metric.fraction;
  // The task whose detail panel shows: the linked one, else the first. All suites has no task detail.
  const selectedTask = columns.find((c) => c.id === task) ?? (suite === ALL ? undefined : columns[0]);

  useEffect(() => {
    writeParams({
      suite: suiteParam,
      metric: metricParam,
      task: suite === ALL ? "" : task,
      hide: Array.from(hidden).join(","),
    });
  }, [suiteParam, metricParam, task, hidden, suite]);

  /**
   * The value and state of one matrix cell.
   * For a suite column (All suites) it is the suite's headline score from the checkpoint's newest report there.
   * For a task column it is the selected metric of that task, from the base metrics on the base row. A cell is
   * running while its attempt is starting or running and the task has not reached its planned episodes.
   */
  function cellValue(row: Row, col: Column): { value?: number; spec: MetricSpec; task?: BenchmarkTask; running: boolean; state?: string } {
    if (col.headline) {
      const entry = reports.find((r) => r.run.parent_id === row.id && r.run.suite === col.id);
      const spec = col.headline;
      const v = entry?.result.metrics?.[spec.key];
      const run = attemptFor(row.id, col.id);
      return { value: isNum(v) ? v : undefined, spec, running: !!run && isActive(run), state: run?.state };
    }
    const t = row.result?.tasks.find((x) => x.id === col.id);
    const v = row.base ? t?.base_metrics?.[metric.key] : t?.metrics[metric.key];
    const running = !row.base && !!row.run && isActive(row.run) && (!t || t.episodes < t.planned_episodes);
    return { value: isNum(v) ? v : undefined, spec: metric, task: t, running, state: row.run?.state };
  }
  /** The All tasks value: the report's overall metric (the base's on the base row), not an average of the cells. */
  function rowAggregate(row: Row) {
    const v = row.base ? row.result?.base_metrics?.[metric.key] : row.result?.metrics?.[metric.key];
    return isNum(v) ? v : undefined;
  }

  /**
   * Download the matrix as it is shown (visible rows, current suite and metric) as CSV. The first line is a "#"
   * comment naming the suite and metric with its unit. Under All suites each suite contributes its headline
   * score, run ID and state; under one suite each task contributes the selected metric. Missing values are empty.
   */
  function exportCsv() {
    const head = suite === ALL
      ? ["Checkpoint", "Checkpoint ID", ...columns.flatMap(c => [c.label + " · " + csvMetric(c.headline!, c.id), c.label + " run ID", c.label + " state"])]
      : ["Checkpoint", "Checkpoint ID", "Benchmark run ID", "Run state", ...columns.map(c => c.label), "All tasks"];
    const lines = rows.map(row => {
      const source = row.base ? row.run?.parent_id ?? "" : row.id;
      if (suite === ALL) return [row.name, source, ...columns.flatMap(c => {
        const run = attemptFor(source, c.id);
        return [cellValue(row, c).value ?? "", run?.id ?? "", run?.state ?? ""];
      })];
      return [row.name, source, row.run?.id ?? "", row.run?.state ?? "",
        ...columns.map(c => cellValue(row, c).value ?? ""), rowAggregate(row) ?? ""];
    });
    const note = suite === ALL ? "headline score per suite" : csvMetric(metric, suite);
    downloadText(
      "dozo-" + (suite || "benchmarks") + "-" + (suite === ALL ? "headline" : metric.key) + ".csv",
      ["# " + (suiteInfo?.label ?? "All suites") + " · " + note, head, ...lines].map((l) => (typeof l === "string" ? l : l.map(csvCell).join(","))).join("\n") + "\n",
    );
  }

  // A checkpoint can start a benchmark when its weights are stored outside Trash and the suite fits it.
  const compatible = (c: VlaRun) => c.has_checkpoint && (suite === ALL || suitesForRun(suites, c).some(s => s.id === suite));
  // The newest compatible visible checkpoint, preselected by the header's Run benchmark link (not ranked by score).
  const bestCheckpoint = visible.find(compatible);
  const launchableMissing = notRun.find(compatible);
  // One suite: Model arena's lab tab for that suite with the checkpoint chosen, where the operator reviews and
  // submits. All suites: Manage runs with the checkpoint selected, where the Run benchmark form picks a suite.
  const launchHref = (checkpoint: string) => suite === ALL ? manageRunsHref(checkpoint) : arenaHref("board", { tab: "lab:" + suite, checkpoint });
  return (
    <div className="page ev-page">
      <PageHeader title="Benchmarks">
        {(!index || checkpoints.length > 0) && <div className="ev-tools">
          <button className="btn" disabled={!index} onClick={() => setFilterOpen(true)}>
            <Icon name="filter" size={14} />
            {!index ? "Checkpoints" : visible.length === checkpoints.length ? checkpoints.length + " checkpoints" : visible.length + " of " + checkpoints.length + " checkpoints"}
          </button>
          <button className="btn" onClick={exportCsv} disabled={!rows.length}>
            <Icon name="download" size={14} />
            Export CSV
          </button>
          {/* While the registry loads, a disabled placeholder holds the place of the Run benchmark link. */}
          {!index && <button className="btn lg primary" disabled><Icon name="play" size={14} stroke={2} />Run benchmark</button>}
          {bestCheckpoint && <a className="btn lg primary" href={launchHref(bestCheckpoint.id)} title="Review the checkpoint and GPU before submitting">
            <Icon name="play" size={14} stroke={2} />
            Run benchmark
          </a>}
        </div>}
      </PageHeader>
      {checkpoints.length > 0 && suites.length > 0 && (
        <Segmented
          label="Suite"
          value={suite}
          onChange={(v) => {
            setSuite(v);
            setTask("");
            setMetric("");
          }}
          options={[...suites.map((s) => [s.id, s.label] as const), [ALL, "All suites"] as const]}
        />
      )}

      {error && index && <Banner tone="danger">Could not load the benchmark registry. {error}</Banner>}
      {refreshing && <span className="label" role="status">Showing the last measured reports while newer results load.</span>}
      {reportError && <Banner tone="warn">Some reports could not be read. {reportError}</Banner>}
      {index && !checkpoints.length ? (
        <div className="card">
          <EmptyState icon="gauge" title="No compatible policy checkpoint" action={
            <div className="empty-actions">
              <a className="btn" href={routeHref("metrics")}>Compare in Metrics</a>
              <a className="btn" href={routeHref("checkpoints")}>Test predictions in Checkpoints</a>
            </div>
          }>
            Benchmarks score policies. Fine-tune one in <a href={routeHref("foundation")}>Foundation models</a> or{" "}
            <a href={routeHref("trainingRuns")}>Manage runs</a>. For state-dynamics models, compare training curves or test predictions.
          </EmptyState>
        </div>
      ) : (
        <>
          {/* Placeholder cards until the registry and at least one report have arrived. */}
          {suite !== ALL && (!index || (pending && !rows.some((r) => r.result)) ? <LoadingCards /> : <SummaryCards rows={rows} columns={columns} spec={headline} />)}

          <section className="ev-card ev-matrix-panel" aria-labelledby="matrix-title">
            <div className="card-head">
              <h2 id="matrix-title">Task matrix</h2>
              {index && <span className="label">
                {suite === ALL ? "Headline score per suite" : suiteDescription(inSuite.map((r) => r.result), suiteInfo?.kind)}
                {suite !== ALL && !metric.fraction && " · " + metric.label + " (" + metricUnit(metric, suite) + ")"}
              </span>}
              <span className="spacer" />
              {index && showScale && <ScaleLegend />}
              {suite !== ALL && available.length > 1 && available.length <= 3 && (
                <Segmented label="Matrix metric" value={metric.key} onChange={(v: MetricKey) => setMetric(v)} options={available.map((m) => [m.key, m.label] as const)} />
              )}
              {suite !== ALL && available.length > 3 && (
                <Select aria-label="Matrix metric" value={metric.key} onValueChange={setMetric}>
                  {available.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </Select>
              )}
            </div>
            {pending && <div className="ev-pad"><LoadingState label="Reading evaluation reports…" completed={resolvedCount} total={attempts.length} /></div>}
            {index && !pending && !rows.length ? (
              <EmptyState icon="grid" title={suite === ALL ? "No benchmark results yet" : "No results in this suite"}>
                {suite === ALL ? "Run a benchmark on a saved checkpoint to fill the matrix." : "None of the selected checkpoints has been evaluated on " + (suiteInfo?.label ?? "this suite") + "."}
              </EmptyState>
            ) : (
              <div className="table-scroll">
                {/* Minimum width: the 236 px row header (its CSS width), about 104 px per column and the 100 px All tasks column. */}
                <table className="ev-matrix" style={{ minWidth: (236 + columns.length * 104 + (suite === ALL ? 0 : 100)) / 16 + "rem" }}>
                  {index && <caption className="visually-hidden">
                    {(suite === ALL ? "Headline score per suite" : metric.label + " per task") +
                      " for each checkpoint. Each cell states its value. " +
                      (showScale
                        ? "Only percentages are shaded, from darkest at 0% to brightest at 100% in five steps. "
                        : "This metric is not shaded. ") +
                      "Dashed cells are not evaluated or still running."}
                  </caption>}
                  <thead>
                    <tr>
                      <th scope="col" className="ev-rowhead">Checkpoint · policy</th>
                      {columns.map((c, i) => (
                        <th scope="col" key={c.id} title={c.description}>
                          {c.headline ? (
                            <span className="ev-colhead">{c.label}
                              <span>{c.headline.label} ({c.headline.fraction ? "%" : metricUnit(c.headline, c.id)})</span>
                            </span>
                          ) : (
                            <button className="ev-colhead" aria-pressed={c.id === selectedTask?.id} onClick={() => setTask(c.id)}>
                              <span className="mono label">T{i + 1}</span>
                              {c.label}
                            </button>
                          )}
                        </th>
                      ))}
                      {suite !== ALL && <th scope="col" className="num">All tasks</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {/* No columns exist before the registry loads: span the row header and, for one suite, All tasks. */}
                    {!index && <tr><td colSpan={suite === ALL ? 1 : 2} className="loading-table-cell">
                      <PanelPending label="Loading benchmark registry…" error={error && "Could not load the benchmark registry. " + error} retry={() => setRevision((n) => n + 1)} />
                    </td></tr>}
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <th scope="row" className="ev-rowhead">
                          <span className="dot" style={{ background: row.color }} />
                          <span className="ev-rowname">
                            <span className="ev-checkpoint-name" title={row.name}>{row.name}</span>
                            <span className="label">{row.sub}</span>
                            {row.run && !row.base && <a className="label" href={manageRunsHref(row.run.id)}>Benchmark · {row.run.state}</a>}
                          </span>
                        </th>
                        {columns.map((c) => {
                          const cell = cellValue(row, c);
                          return (
                            <td key={c.id}>
                              <MatrixCell
                                {...cell}
                                label={row.name + ", " + c.label}
                                selected={suite !== ALL && c.id === selectedTask?.id}
                                onSelect={() => (suite === ALL ? (setSuite(c.id), setTask("")) : setTask(c.id))}
                              />
                            </td>
                          );
                        })}
                        {suite !== ALL && <td className="num ev-avg"><Aggregate value={rowAggregate(row)} spec={metric} /></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {notRun.length > 0 && suite !== ALL && (
              <p className="label ev-pad ev-note">
                Not evaluated on this suite: {notRun.map(checkpointName).join(", ")}.{" "}
                {launchableMissing && <a href={launchHref(launchableMissing.id)}>
                  Run benchmark
                </a>}
              </p>
            )}
          </section>

          {suite !== ALL && selectedTask && rows.length > 0 && (
            <TaskDetail
              task={selectedTask}
              number={columns.indexOf(selectedTask) + 1}
              rows={rows}
              kind={suiteInfo?.kind}
            />
          )}
        </>
      )}

      <Dialog
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        title="Checkpoints"
        subtitle="Choose which checkpoints appear in the matrix"
        icon="filter"
        footer={
          <>
            <button className="btn" onClick={() => setHidden(new Set())}>
              Show all
            </button>
            <button className="btn primary" onClick={() => setFilterOpen(false)}>
              Done
            </button>
          </>
        }
      >
        <div className="ev-checklist">
          {checkpoints.map((c) => (
            <label key={c.id}>
              <input
                type="checkbox"
                checked={!hidden.has(c.id)}
                onChange={(e) => {
                  const next = new Set(hidden);
                  if (e.target.checked) next.delete(c.id);
                  else next.add(c.id);
                  setHidden(next);
                }}
              />
              <span className="dot" style={{ background: seriesColor(c.id, checkpoints) }} />
              <span className="mono">{checkpointName(c)}</span>
            </label>
          ))}
        </div>
      </Dialog>
    </div>
  );
}

/** A benchmark attempt that may still add scores. */
const isActive = (r: VlaRun) => r.state === "running" || r.state === "starting";

/**
 * The matrix subtitle: what the suite measures, then the planned episodes or initial states per cell and the
 * step limit when every report agrees on them.
 */
function suiteDescription(results: Benchmark[], kind?: string) {
  const parts = [kind === "offline" ? "Offline action prediction on held-out frames" : "Closed-loop task success"];
  const planned = new Set(results.flatMap((b) => b.tasks.map((t) => t.planned_episodes)));
  if (planned.size === 1) parts.push([...planned][0] + (kind === "offline" ? " episode per cell" : " initial state" + ([...planned][0] === 1 ? "" : "s") + " per cell"));
  const steps = new Set(results.map((b) => (b as Benchmark & { max_steps?: number }).max_steps).filter(isNum));
  if (steps.size === 1) parts.push([...steps][0] + " max steps");
  return parts.join(" · ");
}

/**
 * One matrix cell as a button that selects its task (or, under All suites, its suite).
 * Running cells show scored/planned episodes; unscored cells a dashed "—"; scored cells the value, shaded on the
 * success scale when it is a fraction. The accessible name and title spell out the value, counts and errors, so
 * the shading is never the only cue.
 */
function MatrixCell({
  value,
  spec,
  task,
  running,
  state,
  label,
  selected,
  onSelect,
}: {
  value?: number;
  spec: MetricSpec;
  task?: BenchmarkTask;
  running: boolean;
  state?: string;
  label: string;
  selected: boolean;
  onSelect: () => void;
}) {
  let text: string, cls: string, desc: string;
  if (running) {
    text = task ? task.episodes + "/" + task.planned_episodes : "…";
    cls = "running";
    desc = task ? "running, " + task.episodes + " of " + task.planned_episodes + " episodes scored" : "benchmark " + (state || "running") + ", awaiting score";
  } else if (value === undefined) {
    text = "—";
    cls = "none";
    desc = state ? "benchmark " + state + ", no score available" : "not evaluated";
  } else {
    text = formatMetric(value, spec);
    cls = spec.fraction ? "lv-" + scaleLevel(value) : "plain";
    desc = spec.label.toLowerCase() + " " + formatMetric(value, spec);
    if (task && spec.key === "success_rate" && isNum(task.successes)) desc += ", " + task.successes + " of " + task.episodes + " episodes";
    if (task?.errors) desc += ", " + task.errors + " errors";
  }
  return (
    <button className={"ev-cell mono " + cls} aria-pressed={selected} aria-label={label + ": " + desc} title={desc} onClick={onSelect}>
      {text}
    </button>
  );
}

/** The All tasks score, shaded on the same scale as the task cells. */
function Aggregate({ value, spec }: { value?: number; spec: MetricSpec }) {
  const cls = value === undefined ? "none" : spec.fraction ? "lv-" + scaleLevel(value) : "plain";
  return <span className={"ev-cell ev-total mono " + cls}>{formatMetric(value, spec)}</span>;
}

/** The five shades of the success scale between 0% and 100%. Decorative: the cells state their values. */
function ScaleLegend() {
  return (
    <div className="ev-scale" aria-hidden="true">
      <span className="label">0%</span>
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className={"ev-swatch lv-" + n} />
      ))}
      <span className="label">100%</span>
    </div>
  );
}

/**
 * The four cards above the matrix for one suite: the latest complete report's headline score, its paired change
 * from the pretrained base, its weakest task, and the episodes scored across the suite's newest attempts.
 * @param rows Matrix rows; the base row is left out of every card except as the paired reference.
 * @param columns The task columns, to state how many tasks the latest report scored.
 * @param spec The suite's headline metric.
 */
function SummaryCards({ rows, columns, spec }: { rows: Row[]; columns: Column[]; spec: MetricSpec }) {
  const scored = rows.filter((r) => !r.base);
  const agg = (r: Row) => {
    const v = r.base ? r.result?.base_metrics?.[spec.key] : r.result?.metrics?.[spec.key];
    return isNum(v) ? v : undefined;
  };
  // Offline suites evaluate each checkpoint on its own pinned frames. Use one complete
  // report for the headline, its paired base, and its lowest-scoring task. Older reports
  // record no status or planned count: a completed run with scored episodes is complete.
  const latest = scored.filter(row => row.run?.state === "completed" && (row.result?.status ?? "completed") === "completed" &&
    isNum(row.result?.episodes) && row.result.episodes > 0 &&
    (!isNum(row.result.planned_episodes) || row.result.episodes === row.result.planned_episodes) && agg(row) !== undefined)
    .sort((a, b) => b.run!.created_at - a.run!.created_at)[0];
  const taskCount = latest?.result?.tasks?.filter(t => t.episodes > 0).length ?? 0;
  const baseValue = latest?.result?.base_metrics?.[spec.key];
  const gain = latest && isNum(baseValue) ? agg(latest)! - baseValue : undefined;
  const lowest = latest?.result?.tasks.filter(t => isNum(t.metrics[spec.key]))
    .sort((a, b) => (spec.higher ? 1 : -1) * (a.metrics[spec.key]! - b.metrics[spec.key]!))[0];
  // Episode totals only count reports that state their episodes. The planned total needs every one of them to
  // state a plan; otherwise the card says the plan is unreported.
  const counts = scored.flatMap(({result}) => result && isNum(result.episodes)
    ? [{ episodes: result.episodes, planned: isNum(result.planned_episodes) ? result.planned_episodes : null }] : []);
  const episodes = counts.reduce((n, r) => n + r.episodes, 0);
  const planned = counts.every(r => r.planned !== null) ? counts.reduce((n, r) => n + r.planned!, 0) : null;
  const running = scored.some((r) => r.run && isActive(r.run));
  return (
    <section className="ev-stats" aria-label="Suite summary">
      <div className="ev-stat">
        <span className="label">Latest completed · {spec.label.toLowerCase()}</span>
        <span className="ev-stat-value">{formatMetric(latest && agg(latest), spec)}</span>
        <span className="ev-stat-sub">
          {latest ? (
            <>
              <span className="dot" style={{ background: latest.color }} />
              {latest.name} · {columns.length ? `${taskCount} of ${columns.length} tasks scored` : plural(latest.result!.episodes, "episode")}
            </>
          ) : "No complete report yet"}
        </span>
      </div>
      <div className="ev-stat">
        <span className="label">Paired change from base</span>
        {gain === undefined ? (
          <>
            <span className="ev-stat-value faint">—</span>
            <span className="ev-stat-sub">No paired base in the selected report</span>
          </>
        ) : (
          <>
            <span className={"ev-stat-value " + (gain >= 0 === spec.higher ? "delta-up" : "delta-down")}>
              {(gain >= 0 ? "▲" : "▼") + (spec.fraction ? Math.abs(gain * 100).toFixed(1) : Math.abs(gain).toFixed(3))}
            </span>
            <span className="ev-stat-sub">{spec.fraction ? "points" : spec.label}, on the same {plural(latest!.result!.samples, "frame")}</span>
          </>
        )}
      </div>
      <div className="ev-stat">
        <span className="label">{spec.higher ? "Lowest-scoring task" : "Highest-error task"} · latest report</span>
        {lowest ? (
          <>
            <span className="ev-stat-title">{lowest.label}</span>
            <span className="ev-stat-sub">
              {formatMetric(lowest.metrics[spec.key], spec, 0)}
              {spec.key === "success_rate" && isNum(lowest.successes) ? " · " + lowest.successes + " / " + lowest.episodes + " episodes" : ""}
            </span>
          </>
        ) : (
          <>
            <span className="ev-stat-value faint">—</span>
            <span className="ev-stat-sub">No scored task yet</span>
          </>
        )}
      </div>
      <div className="ev-stat">
        <span className="label">Episodes scored in this suite</span>
        <span className="ev-stat-value">{counts.length ? episodes.toLocaleString() : "—"}</span>
        <span className={"ev-stat-sub" + (running ? " accent" : "")}>
          {!counts.length ? "No episode counts yet" : planned === null ? "Planned count unreported"
            : planned > episodes ? (planned - episodes).toLocaleString() + " more planned" : "of " + planned.toLocaleString() + " planned"}
          {running && " · evaluating now"}
        </span>
      </div>
    </section>
  );
}

/** The metric rows of the task detail table, in display order. Rows no checkpoint recorded are left out. */
const taskMetricRows: { key: MetricKey; label: string }[] = [
  { key: "success_rate", label: "Task success" },
  { key: "mean_episode_steps", label: "Mean steps" },
  { key: "mean_inference_ms", label: "Mean inference" },
  { key: "token_accuracy", label: "Token accuracy" },
  { key: "valid_action_fraction", label: "Valid actions" },
  { key: "translation_rmse", label: "Translation RMSE" },
  { key: "rotation_rmse", label: "Rotation RMSE" },
  { key: "gripper_accuracy", label: "Gripper accuracy" },
];

/**
 * The detail panel of the selected task: every metric across the matrix rows, the episode, sample and error
 * counts, and a strip of trial outcomes per checkpoint by initial state.
 * @param task The selected task column.
 * @param number Its 1-based position, shown as "T<number>" as in the column header.
 * @param rows The matrix rows; rows without a result for this task are left out.
 * @param kind The suite kind; offline suites have no successful-episode row.
 */
function TaskDetail({ task, number, rows, kind }: { task: Column; number: number; rows: Row[]; kind?: string }) {
  const cols = rows
    .map((row) => ({ row, t: row.result?.tasks.find((x) => x.id === task.id) }))
    .filter((c) => c.t)
    .map((c) => ({ ...c, m: c.row.base ? c.t!.base_metrics : c.t!.metrics }));
  const metricRows = taskMetricRows.filter((m) => cols.some((c) => isNum(c.m?.[m.key])));
  const withTrials = cols.filter((c) => !c.row.base && c.t!.trials?.length);
  const states = Array.from(new Set(withTrials.flatMap((c) => c.t!.trials!.map((t) => t.initial_state)))).sort((a, b) => a - b);
  // Replays live on the benchmark run's record in Manage runs: link the first checkpoint that recorded trials, else
  // the first checkpoint row.
  const replayRun = withTrials[0]?.row.run ?? cols.find((c) => !c.row.base)?.row.run;
  return (
    <section className="card ev-card ev-detail" aria-labelledby="task-title">
      <div className="ev-detail-head">
        <span className="mono label">T{number}</span>
        <h2 id="task-title" className="h2">
          {task.label}
        </h2>
        <span className="spacer" />
        {replayRun && (
          <a href={manageRunsHref(replayRun.id)} className="ev-link">
            Open replays <Icon name="external" size={13} />
          </a>
        )}
      </div>
      {task.description && <p className="ev-desc">{task.description}</p>}
      {!cols.length ? (
        <p className="label">No checkpoint has a result for this task yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="data-table ev-metric-table">
            <caption className="visually-hidden">Metrics for {task.label} across checkpoints</caption>
            <thead>
              <tr>
                <th scope="col">Metric</th>
                {cols.map((c) => (
                  <th scope="col" className="num" key={c.row.id}>
                    <span className="dot" style={{ background: c.row.color, marginRight: 6 }} />
                    {c.row.base ? "Base" : c.row.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {kind !== "offline" && cols.some((c) => isNum(c.t!.successes)) && (
                <tr>
                  <td className="muted">Successful episodes</td>
                  {cols.map((c) => (
                    <td className="num" key={c.row.id}>
                      {isNum(c.t!.successes) && !c.row.base ? c.t!.successes + " / " + c.t!.episodes : "—"}
                    </td>
                  ))}
                </tr>
              )}
              {metricRows.map((m) => (
                <tr key={m.key}>
                  <td className="muted">{m.label}</td>
                  {cols.map((c) => (
                    <td className="num" key={c.row.id}>
                      {formatMetric(c.m?.[m.key], specOf(m.key))}
                    </td>
                  ))}
                </tr>
              ))}
              <tr>
                <td className="muted">Episodes · samples · errors</td>
                {cols.map((c) => (
                  <td className="num" key={c.row.id}>
                    {c.row.base ? "same frames" : c.t!.episodes + "/" + c.t!.planned_episodes + " · " + c.t!.samples + " · " + c.t!.errors}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {withTrials.length > 0 && (
        <div className="ev-trials">
          <span className="label">
            Trials by initial state · {states.length === 1 ? "state " + states[0] : states.length + " states, " + states[0] + " to " + states[states.length - 1]}
          </span>
          {withTrials.map((c) => {
            const trials = c.t!.trials!;
            const ok = trials.filter((t) => t.success).length;
            return (
              <div className="ev-trial-row" key={c.row.id}>
                <span className="mono ev-trial-name">{c.row.name}</span>
                <ol className="ev-trial-cells" aria-label={"Trials for " + c.row.name}>
                  {states.map((s) => {
                    const trial = trials.find((t) => t.initial_state === s);
                    const outcome = !trial ? "missing" : trial.status === "error" || trial.error ? "error" : trial.success ? "success" : "fail";
                    const text =
                      "Initial state " + s + " · " +
                      (outcome === "missing" ? "not run" : outcome === "error" ? "error" + (trial?.error ? ": " + trial.error : "") : (outcome === "success" ? "success" : "unsuccessful") + " · " + trial!.steps + " steps" + (trial!.termination ? " · " + trial!.termination : ""));
                    return (
                      <li key={s} className={"ev-trial " + outcome} title={text}>
                        <span className="visually-hidden">{text}</span>
                      </li>
                    );
                  })}
                </ol>
                <span className="mono ev-trial-sum">
                  {ok}/{trials.length}
                </span>
              </div>
            );
          })}
          <div className="ev-trial-legend label">
            <span>
              <i className="ev-trial success" />
              Success
            </span>
            <span>
              <i className="ev-trial fail" />
              Unsuccessful
            </span>
            <span>
              <i className="ev-trial error" />
              Error
            </span>
          </div>
        </div>
      )}
    </section>
  );
}

/** Placeholders with the summary cards' titles while the first report loads. */
function LoadingCards() {
  return (
    <div className="ev-stats" aria-busy="true">
      {["Latest completed", "Paired change from base", "Latest report", "Episodes scored in this suite"].map((title) => (
        <div className="ev-stat" key={title}>
          <span className="label">{title}</span>
          <Skeleton width="40%" height={28} />
        </div>
      ))}
    </div>
  );
}
