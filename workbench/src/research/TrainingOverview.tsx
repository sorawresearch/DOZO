// Training overview: benchmarks, curves, feed and trials. Source: design/prototype/Training.dc.html.
//
// The body of Training → Overview (`?view=overview`) under the Primary and Compare run cards. It reads nothing
// itself: TrainingWorkspace passes the runs' metric histories (GET /api/training/jobs/<id> or
// GET /api/training/vla/runs/<id>), the latest benchmark report per checkpoint and suite (the benchmark runs'
// GET /api/training/vla/runs/<id>) and the suites of the GPU recipe catalog (GET /api/training/vla).
//
// The operator switches between benchmark suites, compares base, compare and primary scores per task, opens a
// task's trials and replays (TaskDialog), opens a benchmark report or checkpoint in Manage runs, and follows the
// activity feed of the primary run. All times follow Settings → Time zone.
import { useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { EmptyState, Icon, Skeleton, useTimeFormat, type TimeFormat } from "../ui";
import { routeHref } from "../routes";
import { type MetricRun } from "./TrainingMetricBrowser";
import { fractionLabel, numberLabel } from "./format";
import { TaskDialog, TrialList, baseScore, benchmarkScoreLabel, benchmarkScoreText, suiteScore } from "./VlaEvaluation";
import { clockLabel } from "./trainingMetricSeries";
import { benchmarkSuiteId, benchmarkSuiteLabel, type BenchmarkEntry, type ReaderRun } from "./trainingReaderData";
import { isVla, type BenchmarkTask, type VlaIndex, type VlaRun } from "./vlaApi";
import "./training-overview.css";

/** One benchmark suite as the VLA index lists it. */
type Suite = VlaIndex["suites"][number];
/** The last six characters of a run ID, the short form the overview prints. */
const short = (id: string) => id.slice(-6);
/** Whether a run still holds the GPU runner. */
const running = (run?: { state: string }) =>
  !!run && (run.state === "running" || run.state === "starting");

type OverviewProps = {
  /** The run drawn in `--series-1`; its benchmark reports, trials and feed fill the page. */
  primary?: ReaderRun;
  /** The optional comparison run drawn in `--series-2`. */
  compare?: ReaderRun;
  /** Metric histories, primary first; the feed reads `series[0]`. */
  series: MetricRun[];
  /** The latest benchmark report per checkpoint and suite for the primary and compare runs. */
  benchmarks: BenchmarkEntry[];
  /** Benchmark suites of the GPU recipe catalog, in catalog order; one tab each. */
  suites: Suite[];
  /** Every benchmark run in the catalog; those of the primary checkpoint enter the feed. */
  benchmarkRuns: VlaRun[];
  /** Show the Robot benchmarks section and the trials list; TrainingWorkspace sets it for GPU fine-tune runs. */
  showBenchmarks?: boolean;
  /** Benchmark reports are still being read; shows skeletons instead of an empty state. */
  loadingReports: boolean;
  /** Latest benchmark runs whose record carries no report yet, listed with a link to their record. */
  unscored: VlaRun[];
  /** Opens a run in Manage runs. */
  openRun: (id: string) => void;
  /** The training curves section, between the benchmarks and the activity feed. */
  curves: ReactNode;
};

/**
 * Base, compare and primary on one 0–100% lane. Each value is a fraction from 0 to 1, clamped to the lane; null
 * omits its mark. Hidden from assistive technology because the same values are printed in the row's cells.
 */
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

/** One benchmark suite with the latest report of each selected checkpoint. */
type SuiteData = {
  suite: Suite;
  /** Held-out demonstrations scored by action-token accuracy, rather than closed-loop task success. */
  offline: boolean;
  primary?: BenchmarkEntry;
  compare?: BenchmarkEntry;
};

/**
 * Suite-level scores as fractions from 0 to 1, or null when unmeasured. `base` is the published base model's
 * token accuracy, which only offline reports carry; the primary report's value is preferred, the compare one fills in.
 */
function aggregate(data: SuiteData) {
  const { offline, primary, compare } = data;
  return {
    base: offline ? (baseScore(primary?.result) ?? baseScore(compare?.result)) : null,
    compare: suiteScore(compare?.result, offline),
    primary: suiteScore(primary?.result, offline),
  };
}

/**
 * Headline per suite: the three scores on one lane. Selecting it opens the suite below.
 *
 * A suite whose headline metric is translation RMSE (lower is better, in the controller's native units) has no
 * 0–100% scale, so its card lists each run's RMSE instead of lanes. Otherwise the primary value carries its
 * change from the base model in percentage points.
 *
 * @param selected Whether this suite is the one shown in the table below (`aria-pressed`).
 * @param primaryRun The primary run; without it the primary value and lane are omitted.
 * @param compareRun The compare run; without it the compare value and lane are omitted.
 */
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
          run && <span key={label} className="tc-value">{label}{entry && ` · Eval ${short(entry.run.id)}`} · {entry ? benchmarkScoreText(entry.result) : "—"}</span>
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
              <span className="label">
                {label}
                {kind !== "base" && data[kind] && <span className="mono" title={data[kind].run.id}> {short(data[kind].run.id)}</span>}
              </span>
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

/**
 * The task rows of a suite: the suite's published task list first, in its order, then any task that only a
 * report contains, so a report from a different task list still shows every scored task.
 */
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

/**
 * The task table of the selected suite. A translation-RMSE suite gets a plain table with one row per run and
 * task. Every other suite gets an ARIA grid of task rows with a 0–100% lane, base, compare and primary scores,
 * mean steps (closed loop) or sample count (offline), mean inference time, an All tasks total and report links.
 *
 * While the primary benchmark is running, the task under evaluation is highlighted with its partial count and
 * tasks without episodes read "Queued".
 *
 * @param openTask Opens the task dialog for one task of one report.
 * @param openRun Opens a benchmark run in Manage runs.
 */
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
  // Grid columns shared by the header, task and total rows through `--to-cols`; the compare column exists only
  // with a compare run, so every row omits that cell in the same case.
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
        // The report whose task opens in the dialog and fills the samples and inference cells: primary first.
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
                    : e.result.successes != null
                      ? `${numberLabel(e.result.successes, 0)} / ${numberLabel(e.result.episodes, 0)} scored episodes succeeded` +
                        (e.result.planned_episodes != null ? ` · ${numberLabel(e.result.planned_episodes, 0)} planned` : "")
                      // Older reports record a success rate and an episode count without the success count.
                      : `Success rate over ${numberLabel(e.result.episodes, 0)} scored episodes`}
                  {e.result.errors != null && ` · ${numberLabel(e.result.errors)} ${e.result.errors === 1 ? "error" : "errors"}`}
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
              Report · {short(e.run.id)}{e.run.parent_id && ` · Checkpoint ${short(e.run.parent_id)}`}
              <Icon name="arrow-right" size={13} />
            </button>
          ))}
      </div>
    </div>
  );
}

/**
 * One line of the activity feed.
 * `at` is the sort key in seconds since the epoch; Infinity keeps a live episode on top.
 * `time` is the printed time: a time of day, "+h:mm:ss" elapsed since the run started for a metric row (empty when
 * unrecorded), or "now".
 * `tag` is the short ID of the benchmark run a line belongs to; `strong` emphasizes milestones.
 */
type FeedLine = { at: number; time: string; text: ReactNode; tag?: string; strong?: boolean };
/**
 * The feed header names the time zone, so each line shows only the time of day.
 *
 * Builds the 12 newest lines for the primary run: its submission, its last 8 metric rows with the change in
 * training loss, its checkpoint or final state, and for each of its benchmark runs the start, the live episode
 * and the final score.
 *
 * @param history The primary run's metric rows; `step` is the epoch of a numerical run.
 * @param children Benchmark runs whose parent is the primary checkpoint.
 * @param reports Latest benchmark reports, matched to `children` by run ID.
 * @param time The shared time formatter, bound to Settings → Time zone.
 */
function feedLines(primary: ReaderRun, history: MetricRun["history"], children: VlaRun[], reports: BenchmarkEntry[], suites: Suite[], time: TimeFormat) {
  const lines: FeedLine[] = [];
  const hhmm = (s: number) => time(s, "time", { zone: false });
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
      // Without a recorded elapsed time, the row index keeps the rows in order just after the submission.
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
  // A run still queued or running has no end line yet.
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

/**
 * The overview body: Robot benchmarks (suite cards, suite tabs and the task table), the training curves passed in
 * `curves`, then the activity feed and the trials of one task. See OverviewProps for the inputs. Local state only:
 * the chosen suite tab, the task whose trials are listed and the open task dialog; nothing is written.
 */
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
  curves,
}: OverviewProps) {
  const time = useTimeFormat();
  const [selectedSuite, selectSuite] = useState("");
  const [focusTask, setFocusTask] = useState("");
  // The task dialog; `replay` opens it on one trial's recorded video.
  const [dialog, setDialog] = useState<{ task: BenchmarkTask; entry: BenchmarkEntry; replay?: string } | null>(null);
  /** The report that scored `run`'s checkpoint on `suite`, if any. */
  const forRun = (run: ReaderRun | undefined, suite: string) =>
    run ? benchmarks.find((b) => b.run.parent_id === run.id && benchmarkSuiteId(b) === suite) : undefined;
  // A report's own kind decides offline scoring; the catalog's suite kind covers a suite without a report.
  const data: SuiteData[] = suites.map((suite) => {
    const p = forRun(primary, suite.id),
      c = forRun(compare, suite.id);
    return { suite, primary: p, compare: c, offline: (p ?? c)?.result.kind === "offline" || suite.kind === "offline" };
  });
  const reported = data.filter((d) => d.primary || d.compare);
  // Until a tab is chosen, open a closed-loop suite the primary run reported, then any primary report, then any
  // report, then the first suite.
  const fallback =
    reported.find((d) => d.primary && !d.offline) ?? reported.find((d) => d.primary) ?? reported[0] ?? data[0];
  const active = data.find((d) => d.suite.id === selectedSuite) ?? fallback;

  // Trials follow the task chosen in the table, else the task being evaluated, else the first task with trials,
  // else the first task. Offline suites score recorded frames and have no trials.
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

  /**
   * Keyboard navigation of the suite tabs (roving tab index): Left and Right move and wrap, Home and End jump to
   * the ends. The new tab is selected and focused; other keys pass through.
   */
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

  // Benchmark runs of the primary checkpoint, every attempt rather than only the latest, for the feed.
  const children = primary ? benchmarkRuns.filter((r) => r.parent_id === primary.id) : [];
  const feed = primary ? feedLines(primary, series[0]?.history ?? [], children, benchmarks, suites, time) : [];

  return (
    <div className="training-overview">
      {showBenchmarks && (
        <section aria-label="Robot benchmarks" className="to-section">
          <div className="to-section-head">
            <h2>Robot benchmarks</h2>
            <span className="label">Latest attempt for each selected checkpoint and suite</span>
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

      {curves}

      {/* Feed and trials. The feed header names the zone (UTC or Local time) because its lines print only the */}
      {/* time of day. The trials card lists one closed-loop task of the active suite (see trialTask). */}
      {primary && (
        <section className="to-pair" aria-label="Activity">
          <div className="card to-list" aria-label="Feed" role="region">
            <div className="to-list-head">
              <h2>Feed</h2>
              <span className="mono label">{time.utc ? "UTC" : "Local time"} · {short(primary.id)}</span>
              <span className="spacer" />
              <span className="mono label">last report {time(primary.updated_at, "time", { zone: false })}</span>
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
        source={dialog && `${benchmarkSuiteLabel(dialog.entry, suites)} · checkpoint ${short(dialog.entry.run.parent_id || "")}`}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
