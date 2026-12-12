// Training overview: benchmarks, curves, feed and trials. Source: design/prototype/Training.dc.html.
import { useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { EmptyState, Icon, Skeleton } from "../ui";
import { routeHref } from "../routes";
import {
  MetricChartCard,
  MetricChartControls,
  useMetricChartOptions,
  type MetricRun,
} from "./TrainingMetricBrowser";
import { fractionLabel, numberLabel } from "./format";
import { TaskDialog, TrialList, baseScore, benchmarkScoreLabel, benchmarkScoreText, suiteScore } from "./VlaEvaluation";
import { clockLabel, utcLabel } from "./trainingMetricSeries";
import type { BenchmarkEntry, ReaderRun } from "./trainingReaderData";
import { isVla, type BenchmarkTask, type VlaIndex, type VlaRun } from "./vlaApi";
import "./training-overview.css";

type Suite = VlaIndex["suites"][number];
const short = (id: string) => id.slice(-6);
const running = (run?: { state: string }) =>
  !!run && (run.state === "running" || run.state === "starting");

type OverviewProps = {
  primary?: ReaderRun;
  compare?: ReaderRun;
  series: MetricRun[];
  benchmarks: BenchmarkEntry[];
  suites: Suite[];
  benchmarkRuns: VlaRun[];
  showBenchmarks?: boolean;
  loadingReports: boolean;
  unscored: VlaRun[];
  openRun: (id: string) => void;
  openChart: (key: string) => void;
  openMetrics: (group: string) => void;
};

/** Base, compare and primary on one 0–100% lane. */
function Lane({ base, compare, primary }: { base: number | null; compare: number | null; primary: number | null }) {
  const at = (v: number) => ({ left: Math.max(0, Math.min(100, v * 100)) + "%" });
  return (
    <span className="to-lane" aria-hidden="true">
      <i className="to-lane-mid" />
      {base != null && <i className="to-mark base" style={at(base)} />}
      {compare != null && <i className="to-mark compare" style={at(compare)} />}
      {primary != null && <i className="to-mark primary" style={at(primary)} />}
    </span>
  );
}

type SuiteData = {
  suite: Suite;
  offline: boolean;
  primary?: BenchmarkEntry;
  compare?: BenchmarkEntry;
};

function aggregate(data: SuiteData) {
  const { offline, primary, compare } = data;
  return {
    base: offline ? (baseScore(primary?.result) ?? baseScore(compare?.result)) : null,
    compare: suiteScore(compare?.result, offline),
    primary: suiteScore(primary?.result, offline),
  };
}

/** Headline per suite: the three scores on one lane. Selecting it opens the suite below. */
function SuiteCard({
  data,
  selected,
  onSelect,
  primaryRun,
  compareRun,
}: {
  data: SuiteData;
  selected: boolean;
  onSelect: () => void;
  primaryRun?: ReaderRun;
  compareRun?: ReaderRun;
}) {
  const { suite, offline } = data;
  if (suite.headline_metric === "translation_rmse") {
    return (
      <button type="button" className="tc-card to-suite-card" aria-pressed={selected} onClick={onSelect}>
        <span className="tc-path">{suite.label} / Translation RMSE</span>
        <span className="tc-caption">Held-out actions · native controller units · lower is better</span>
        {([["Primary", primaryRun, data.primary], ["Comparison", compareRun, data.compare]] as const).map(([label, run, entry]) =>
          run && <span key={label} className="tc-value">{label} · {entry ? benchmarkScoreText(entry.result) : "—"}</span>
        )}
      </button>
    );
  }
  const scores = aggregate(data);
  const delta = scores.primary != null && scores.base != null ? (scores.primary - scores.base) * 100 : null;
  return (
    <button type="button" className={"tc-card to-suite-card"} aria-pressed={selected} onClick={onSelect}>
      <span className="tc-head">
        <span className="tc-title">
          <span className="tc-path">
            <span className="tc-faint">{suite.label} / </span>
            {offline ? "token_accuracy" : "task_success"}
          </span>
          <span className="tc-caption">
            {offline ? "Held-out demonstrations · action-token accuracy" : "Closed-loop simulation · native task success"}
          </span>
        </span>
        <span className="tc-values">
          {primaryRun && (
            <span className="tc-value">
              <i className="dot" style={{ background: "var(--series-1)" }} />
              {fractionLabel(scores.primary)}
              {delta != null && delta !== 0 && (
                <span className="tc-faint">
                  {delta > 0 ? "▲" : "▼"}
                  {Math.abs(delta).toFixed(1)}
                </span>
              )}
            </span>
          )}
          {compareRun && (
            <span className="tc-value">
              <i className="dot" style={{ background: "var(--series-2)" }} />
              {fractionLabel(scores.compare)}
            </span>
          )}
        </span>
      </span>
      <span className="to-suite-lanes">
        {(
          [
            ["Base", scores.base, "base", offline],
            ["Compare", scores.compare, "compare", !!compareRun],
            ["Primary", scores.primary, "primary", !!primaryRun],
          ] as const
        )
          .filter(([, , , show]) => show)
          .map(([label, value, kind]) => (
            <span className="to-suite-lane" key={kind}>
              <span className="label">{label}</span>
              <span className="to-lane">
                <i className="to-lane-mid" />
                {value != null && <i className={"to-mark " + kind} style={{ left: value * 100 + "%" }} />}
              </span>
              <span className="mono">{fractionLabel(value)}</span>
            </span>
          ))}
        <span className="to-axis mono" aria-hidden="true">
          <span>0%</span>
          <span>50%</span>
          <span>100%</span>
        </span>
      </span>
    </button>
  );
}

function taskRows(data: SuiteData) {
  const order = new Map<string, string>();
  for (const t of data.suite.tasks ?? []) order.set(t.id, t.label);
  for (const entry of [data.primary, data.compare])
    for (const t of entry?.result.tasks ?? []) if (!order.has(t.id)) order.set(t.id, t.label || t.id);
  return Array.from(order, ([id, label]) => ({
    id,
    label,
    primary: data.primary?.result.tasks.find((t) => t.id === id),
    compare: data.compare?.result.tasks.find((t) => t.id === id),
  }));
}

function SuiteTable({
  data,
  primaryRun,
  compareRun,
  openTask,
  openRun,
}: {
  data: SuiteData;
  primaryRun?: ReaderRun;
  compareRun?: ReaderRun;
  openTask: (task: BenchmarkTask, entry: BenchmarkEntry) => void;
  openRun: (id: string) => void;
}) {
  const { offline, primary, compare } = data;
  if (data.suite.headline_metric === "translation_rmse") {
    const entries = [primary, compare].filter((entry): entry is BenchmarkEntry => !!entry);
    return (
      <table className="data-table" aria-label={data.suite.label + " tasks"}>
        <thead><tr><th>Run</th><th>Task</th><th>Frames</th><th>Translation RMSE</th><th>Rotation RMSE</th><th>Gripper agreement</th></tr></thead>
        <tbody>{entries.flatMap(entry => entry.result.tasks.map(task =>
          <tr key={entry.run.id + task.id}>
            <td><button type="button" className="text-btn" onClick={() => openRun(entry.run.id)}>{short(entry.run.id)}</button></td>
            <td><button type="button" className="text-btn" onClick={() => openTask(task, entry)}>{task.label || task.id}</button></td>
            <td>{task.samples}</td><td>{numberLabel(task.metrics.translation_rmse, 4)}</td>
            <td>{numberLabel(task.metrics.rotation_rmse, 4)}</td><td>{fractionLabel(task.metrics.gripper_accuracy)}</td>
          </tr>))}</tbody>
      </table>
    );
  }
  const rows = taskRows(data);
  const scores = aggregate(data);
  const live = primary?.result.active_episode;
  const primaryActive = running(primary?.run);
  const columns = [
    "28px",
    "minmax(200px, 1.5fr)",
    "minmax(160px, 1.2fr)",
    "64px",
    ...(compareRun ? ["72px"] : []),
    "88px",
    "84px",
    "84px",
  ].join(" ");
  const style = { "--to-cols": columns } as CSSProperties;
  const lead = primary ?? compare;
  const total = lead?.result;
  return (
    <div className="to-table" role="table" aria-label={data.suite.label + " tasks"} style={style}>
      <div className="to-row to-head" role="row">
        <span role="columnheader">#</span>
        <span role="columnheader">Task</span>
        <span role="columnheader" className="to-axis mono">
          <span>0%</span>
          <span>50%</span>
          <span>100%</span>
        </span>
        <span role="columnheader" className="num">
          <i className="dot" style={{ background: "var(--series-base)" }} />
          Base
        </span>
        {compareRun && (
          <span role="columnheader" className="num">
            <i className="dot" style={{ background: "var(--series-2)" }} />
            <span className="mono">{short(compareRun.id)}</span>
          </span>
        )}
        <span role="columnheader" className="num">
          <i className="dot" style={{ background: "var(--series-1)" }} />
          <span className="mono">{primaryRun ? short(primaryRun.id) : "Primary"}</span>
        </span>
        <span role="columnheader" className="num">
          {offline ? "Samples" : "Mean steps"}
        </span>
        <span role="columnheader" className="num">
          Inference
        </span>
      </div>
      {rows.map((row, i) => {
        const isLive = live?.task_id === row.id;
        const queued = primaryActive && !isLive && (!row.primary || row.primary.episodes === 0);
        const base = offline ? (baseScore(row.primary) ?? baseScore(row.compare)) : null;
        const p = suiteScore(row.primary, offline);
        const c = suiteScore(row.compare, offline);
        const lead = row.primary ?? row.compare;
        const entry = row.primary ? primary : compare;
        return (
          <div className={"to-row" + (isLive ? " live" : "")} role="row" key={row.id}>
            <span role="cell" className="mono to-faint">
              {i + 1}
            </span>
            <span role="rowheader" className="to-task">
              {lead && entry ? (
                <button type="button" onClick={() => openTask(lead, entry)}>
                  {row.label}
                </button>
              ) : (
                <span>{row.label}</span>
              )}
            </span>
            <span role="cell">
              <Lane base={base} compare={compareRun ? c : null} primary={p} />
            </span>
            <span role="cell" className="num mono to-muted" data-label="Base">
              {fractionLabel(base)}
            </span>
            {compareRun && (
              <span role="cell" className="num mono to-muted" data-label="Compare">
                {fractionLabel(c)}
              </span>
            )}
            <span
              role="cell"
              className={"num mono to-primary" + (isLive ? " t-accent" : queued ? " to-faint" : "")}
              data-label="Primary"
            >
              {isLive
                ? row.primary && row.primary.episodes > 0
                  ? `${numberLabel(row.primary.successes)} / ${row.primary.episodes} …`
                  : "Running"
                : queued
                  ? "Queued"
                  : fractionLabel(p)}
            </span>
            <span role="cell" className="num mono to-muted">
              {offline
                ? numberLabel(lead?.samples)
                : numberLabel(lead?.metrics.mean_episode_steps, 0)}
            </span>
            <span role="cell" className="num mono to-muted">
              {lead?.metrics.mean_inference_ms != null ? numberLabel(lead.metrics.mean_inference_ms, 0) + " ms" : "—"}
            </span>
          </div>
        );
      })}
      {total && (
        <div className="to-row to-total" role="row">
          <span role="cell" />
          <span role="rowheader">All tasks</span>
          <span role="cell" className="label to-summary">
            {[primary, compare]
              .filter((e): e is BenchmarkEntry => !!e)
              .map((e) => (
                <span key={e.run.id}>
                  {short(e.run.parent_id || e.run.id)}:{" "}
                  {offline
                    ? `${numberLabel(e.result.samples, 0)} held-out frames · ${numberLabel(e.result.episodes, 0)} / ${numberLabel(e.result.planned_episodes, 0)} episodes evaluated`
                    : `${numberLabel(e.result.successes, 0)} / ${numberLabel(e.result.episodes, 0)} scored episodes succeeded · ${numberLabel(e.result.planned_episodes, 0)} planned`}
                  {` · ${numberLabel(e.result.errors)} ${e.result.errors === 1 ? "error" : "errors"}`}
                </span>
              ))}
          </span>
          <span role="cell" className="num mono" data-label="Base">
            {fractionLabel(scores.base)}
          </span>
          {compareRun && (
            <span role="cell" className="num mono" data-label="Compare">
              {fractionLabel(scores.compare)}
            </span>
          )}
          <span role="cell" className="num mono to-primary" data-label="Primary">
            {fractionLabel(scores.primary)}
          </span>
          <span role="cell" className="num mono">
            {offline ? numberLabel(total.samples) : numberLabel(total.metrics?.mean_episode_steps, 0)}
          </span>
          <span role="cell" className="num mono">
            {total.metrics?.mean_inference_ms != null ? numberLabel(total.metrics.mean_inference_ms, 0) + " ms" : "—"}
          </span>
        </div>
      )}
      <div className="to-links">
        {[primary, compare]
          .filter((e): e is BenchmarkEntry => !!e)
          .map((e) => (
            <button key={e.run.id} type="button" className="text-btn" onClick={() => openRun(e.run.id)}>
              Report · {short(e.run.parent_id || e.run.id)}
              <Icon name="arrow-right" size={13} />
            </button>
          ))}
      </div>
    </div>
  );
}

type FeedLine = { at: number; time: string; text: ReactNode; tag?: string; strong?: boolean };
function feedLines(primary: ReaderRun, history: MetricRun["history"], children: VlaRun[], reports: BenchmarkEntry[], suites: Suite[]) {
  const lines: FeedLine[] = [];
  const hhmm = (s: number) => utcLabel(s).slice(11);
  const vla = isVla(primary);
  lines.push({
    at: primary.created_at,
    time: hhmm(primary.created_at),
    text: (vla ? primary.stage === "pretrain" ? "Pre-training started" : "Fine-tuning started" : "Numerical training submitted") + " · " + short(primary.id),
  });
  for (let i = Math.max(0, history.length - 8); i < history.length; i++) {
    const row = history[i];
    const prev = history[i - 1];
    const loss = row.train_loss;
    const change = loss != null && prev?.train_loss != null ? loss - prev.train_loss : null;
    lines.push({
      at: primary.created_at + (row.elapsed_s ?? i),
      time: row.elapsed_s != null ? "+" + clockLabel(row.elapsed_s) : "",
      text: [
        (vla ? "step " : "epoch ") + row.step,
        loss != null &&
          `train_loss ${numberLabel(loss)}${change != null && change !== 0 ? (change < 0 ? " ▼" : " ▲") + numberLabel(Math.abs(change)) : ""}`,
        row.validation_loss != null && "validation_loss " + numberLabel(row.validation_loss),
        row.token_accuracy != null && "token_accuracy " + numberLabel(row.token_accuracy),
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  if (primary.state === "completed" && "has_checkpoint" in primary && primary.has_checkpoint) {
    const last = history.at(-1);
    lines.push({
      at: primary.updated_at,
      time: hhmm(primary.updated_at),
      text: "Checkpoint saved" + (last ? (vla ? " · step " : " · epoch ") + last.step : ""),
      strong: true,
    });
  } else if (primary.state !== "running" && primary.state !== "starting" && primary.state !== "queued")
    lines.push({ at: primary.updated_at, time: hhmm(primary.updated_at), text: "Run " + primary.state });
  for (const child of children) {
    const label = suites.find((s) => s.id === child.suite)?.label ?? child.label;
    lines.push({ at: child.created_at, time: hhmm(child.created_at), text: "Evaluation started · " + label, tag: short(child.id) });
    const report = reports.find((r) => r.run.id === child.id)?.result;
    if (report?.active_episode)
      lines.push({
        at: Infinity,
        time: "now",
        text: `Evaluating ${report.active_episode.label} · initial state ${report.active_episode.initial_state} · step ${report.active_episode.step} / ${report.active_episode.max_steps}`,
        tag: short(child.id),
        strong: true,
      });
    if (!running(child))
      lines.push({
        at: child.updated_at,
        time: hhmm(child.updated_at),
        text:
          `${label} ${child.state}` +
          (report
            ? report.kind === "offline"
              ? ` · ${benchmarkScoreLabel(report)} ${benchmarkScoreText(report)}`
              : ` · ${numberLabel(report.successes)} / ${numberLabel(report.episodes)} succeeded`
            : ""),
        tag: short(child.id),
        strong: true,
      });
  }
  return lines.sort((a, b) => b.at - a.at).slice(0, 12);
}

export function TrainingOverview({
  primary,
  compare,
  series,
  benchmarks,
  suites,
  benchmarkRuns,
  showBenchmarks = true,
  loadingReports,
  unscored,
  openRun,
  openChart,
  openMetrics,
}: OverviewProps) {
  const [options, setOptions] = useMetricChartOptions();
  const [selectedSuite, selectSuite] = useState("");
  const [focusTask, setFocusTask] = useState("");
  const [dialog, setDialog] = useState<{ task: BenchmarkTask; entry: BenchmarkEntry; replay?: string } | null>(null);
  const forRun = (run: ReaderRun | undefined, suite: string) =>
    run ? benchmarks.find((b) => b.run.parent_id === run.id && b.result.suite === suite) : undefined;
  const data: SuiteData[] = suites.map((suite) => {
    const p = forRun(primary, suite.id),
      c = forRun(compare, suite.id);
    return { suite, primary: p, compare: c, offline: (p ?? c)?.result.kind === "offline" || suite.kind === "offline" };
  });
  const reported = data.filter((d) => d.primary || d.compare);
  const fallback =
    reported.find((d) => d.primary && !d.offline) ?? reported.find((d) => d.primary) ?? reported[0] ?? data[0];
  const active = data.find((d) => d.suite.id === selectedSuite) ?? fallback;
  const definitions = series[0]?.metrics ?? [];
  const groups = Array.from(new Set(definitions.map((metric) => metric.group)));

  // Trials follow the task being evaluated, else the chosen or first task with trials.
  const trialSource = active && !active.offline ? (active.primary ?? active.compare) : undefined;
  const trialTask =
    trialSource?.result.tasks.find((t) => t.id === focusTask) ??
    trialSource?.result.tasks.find((t) => t.id === trialSource.result.active_episode?.task_id) ??
    trialSource?.result.tasks.find((t) => t.trials?.length) ??
    trialSource?.result.tasks[0];
  const liveTrial =
    trialSource?.result.active_episode && trialSource.result.active_episode.task_id === trialTask?.id
      ? trialSource.result.active_episode
      : null;

  function tabKeys(event: KeyboardEvent<HTMLDivElement>) {
    const i = data.findIndex((d) => d === active);
    const next =
      event.key === "ArrowRight" ? i + 1 : event.key === "ArrowLeft" ? i - 1 : event.key === "Home" ? 0 : event.key === "End" ? data.length - 1 : null;
    if (next == null || !data.length) return;
    event.preventDefault();
    const target = data[(next + data.length) % data.length];
    selectSuite(target.suite.id);
    (event.currentTarget.querySelector(`[data-suite="${target.suite.id}"]`) as HTMLElement | null)?.focus();
  }

  const children = primary ? benchmarkRuns.filter((r) => r.parent_id === primary.id) : [];
  const feed = primary ? feedLines(primary, series[0]?.history ?? [], children, benchmarks, suites) : [];

  return (
    <div className="training-overview">
      {showBenchmarks && (
        <section aria-label="Robot benchmarks" className="to-section">
          <div className="to-section-head">
            <h2>Robot benchmarks</h2>
            <span className="label">Score of each selected checkpoint, then every task in the suite</span>
            <span className="spacer" />
            <a className="text-btn to-quiet" href={routeHref("benchmarks")}>
              Open task matrix
              <Icon name="arrow-right" size={14} />
            </a>
          </div>
          {reported.length > 0 && (
            <div className="to-suite-grid">
              {reported.map((d) => (
                <SuiteCard
                  key={d.suite.id}
                  data={d}
                  selected={d === active}
                  onSelect={() => selectSuite(d.suite.id)}
                  primaryRun={primary}
                  compareRun={compare}
                />
              ))}
            </div>
          )}
          {loadingReports && !reported.length && (
            <div className="to-suite-grid" aria-busy="true">
              <span className="label" role="status">
                Loading checkpoint evaluations
              </span>
              {[0, 1].map((i) => (
                <div className="tc-card" key={i}>
                  <Skeleton width="50%" />
                  <Skeleton height={60} />
                </div>
              ))}
            </div>
          )}
          {data.length > 0 && active && (
            <div className="card to-suite">
              <div className="to-suite-head">
                <div className="seg" role="tablist" aria-label="Benchmark suite" onKeyDown={tabKeys}>
                  {data.map((d) => (
                    <button
                      key={d.suite.id}
                      type="button"
                      role="tab"
                      data-suite={d.suite.id}
                      id={"suite-tab-" + d.suite.id}
                      aria-controls="suite-panel"
                      aria-selected={d === active}
                      tabIndex={d === active ? 0 : -1}
                      onClick={() => selectSuite(d.suite.id)}
                    >
                      {d.suite.label}
                    </button>
                  ))}
                </div>
                <span className="label">
                  {active.suite.headline_metric === "translation_rmse"
                    ? "Recorded actions · native controller units · lower RMSE is better"
                    : active.offline
                    ? "Held-out demonstrations · action-token accuracy against recorded controls"
                    : [
                        "Closed-loop task success",
                        (active.primary ?? active.compare)?.result.initial_states &&
                          `${(active.primary ?? active.compare)!.result.initial_states!.length} initial ${(active.primary ?? active.compare)!.result.initial_states!.length === 1 ? "state" : "states"} per task`,
                        (active.primary ?? active.compare)?.result.max_steps &&
                          `${(active.primary ?? active.compare)!.result.max_steps} max steps`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                </span>
                <span className="spacer" />
                {[active.primary, active.compare].map(
                  (e) =>
                    e?.result.active_episode && (
                      <span className="to-live" role="status" key={e.run.id}>
                        <Icon name="running" size={14} stroke={2} />
                        Evaluating {e.result.active_episode.label} · initial state{" "}
                        {e.result.active_episode.initial_state} · step {e.result.active_episode.step} /{" "}
                        {e.result.active_episode.max_steps}
                      </span>
                    ),
                )}
              </div>
              <div id="suite-panel" role="tabpanel" aria-labelledby={"suite-tab-" + active.suite.id}>
                {primary && !active.primary && active.compare && (
                  <p className="to-note">
                    No {active.suite.label} report for {short(primary.id)}.{" "}
                    <button type="button" className="text-btn" onClick={() => openRun(primary.id)}>
                      Open checkpoint
                    </button>
                  </p>
                )}
                {active.primary || active.compare ? (
                  <div className="table-scroll">
                    <SuiteTable
                      data={active}
                      primaryRun={primary}
                      compareRun={compare}
                      openRun={openRun}
                      openTask={(task, entry) => {
                        setFocusTask(task.id);
                        setDialog({ task, entry });
                      }}
                    />
                  </div>
                ) : loadingReports ? (
                  <div className="to-pad">
                    <Skeleton height={120} />
                  </div>
                ) : (
                  <EmptyState icon="gauge" title="No report for the selected checkpoints">
                    {active.suite.description} Run this suite on a checkpoint from Manage runs to score
                    its tasks.
                  </EmptyState>
                )}
              </div>
            </div>
          )}
          {unscored.map((run) => (
            <p key={run.id} className="to-note">
              {run.label} · {run.state} · No scores available.{" "}
              <button type="button" className="text-btn" onClick={() => openRun(run.id)}>
                Open record
              </button>
            </p>
          ))}
        </section>
      )}

      <section aria-label="Training curves" className="to-section">
        <div className="to-section-head">
          <h2>Training curves</h2>
          <span className="spacer" />
          {groups.length > 0 && <MetricChartControls series={series} options={options} onChange={setOptions} />}
        </div>
        {groups.length > 0 ? (
          groups.map((group) => {
            const members = definitions.filter((m) => m.group === group);
            return (
              <section className="to-group" key={group} aria-label={group}>
                <div className="to-group-head">
                  <h3>{group}</h3>
                  <span className="mono label">
                    {members.length} {members.length === 1 ? "metric" : "metrics"}
                  </span>
                  <span className="spacer" />
                  <button type="button" className="text-btn to-quiet" onClick={() => openMetrics(group)}>
                    Explore metrics
                    <Icon name="external" size={13} />
                  </button>
                </div>
                <div className="to-chart-grid">
                  {members.map((metric) => (
                    <MetricChartCard
                      key={metric.key}
                      metric={metric}
                      series={series}
                      options={options}
                      onOpen={() => openChart(metric.key)}
                    />
                  ))}
                </div>
              </section>
            );
          })
        ) : (
          <div className="card">
            <EmptyState icon="curve" title="No training curves yet" action={<a className="btn primary" href={routeHref("jobs")}>Open Manage runs</a>}>
              Curves appear when a run publishes its metric definitions and step log.
            </EmptyState>
          </div>
        )}
      </section>

      {primary && (
        <section className="to-pair" aria-label="Activity">
          <div className="card to-list" aria-label="Feed" role="region">
            <div className="to-list-head">
              <h2>Feed</h2>
              <span className="mono label">UTC · {short(primary.id)}</span>
              <span className="spacer" />
              <span className="mono label">last report {utcLabel(primary.updated_at).slice(11)}</span>
            </div>
            <ul>
              {feed.map((line, i) => (
                <li key={i} className={line.strong ? "strong" : undefined}>
                  <span className="mono label">{line.time}</span>
                  <span className="mono">{line.text}</span>
                  <span className="mono label">{line.tag}</span>
                </li>
              ))}
            </ul>
          </div>
          {showBenchmarks && <div className="card to-list" aria-label="Trials" role="region">
            {trialSource && trialTask ? (
              <>
                <div className="to-list-head">
                  <h2>{trialTask.label}</h2>
                  <span className="mono label">
                    {numberLabel(trialTask.successes)} / {trialTask.episodes} succeeded ·{" "}
                    {Math.max(0, trialTask.planned_episodes - trialTask.episodes)} remaining
                  </span>
                  <span className="spacer" />
                  <span className="mono label">{short(trialSource.run.parent_id || trialSource.run.id)}</span>
                </div>
                {trialTask.trials?.length || liveTrial ? (
                  <TrialList
                    trials={trialTask.trials ?? []}
                    links={trialSource.links}
                    running={liveTrial}
                    play={(url) => setDialog({ task: trialTask, entry: trialSource, replay: url })}
                  />
                ) : (
                  <p className="label">No trials recorded for this task yet.</p>
                )}
              </>
            ) : (
              <>
                <div className="to-list-head">
                  <h2>Trials</h2>
                </div>
                <p className="label">
                  {active?.offline
                    ? "Held-out suites score recorded frames; they have no closed-loop trials."
                    : "Closed-loop trials and replays appear when a simulation suite reports for this checkpoint."}
                </p>
              </>
            )}
          </div>}
        </section>
      )}
      <TaskDialog
        key={dialog ? dialog.entry.run.id + dialog.task.id + (dialog.replay ?? "") : "none"}
        task={dialog?.task ?? null}
        report={dialog?.entry.result}
        links={dialog?.entry.links}
        replay={dialog?.replay}
        source={dialog && `${dialog.entry.result.label} · checkpoint ${short(dialog.entry.run.parent_id || "")}`}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
