import { VideoPlayer } from "../ui/VideoPlayer";
import { useState, type ReactNode } from "react";
import { Dialog, EmptyState, Icon, type IconName } from "../ui";
import { numberLabel, fractionLabel } from "./format";
import { TrainingPanel } from "./TrainingPanel";
import { RolloutCamera } from "./RolloutCamera";
import type { Benchmark, BenchmarkTask, VlaDetail, VlaRun } from "./vlaApi";

/** The headline score of a suite or task: task success, or token accuracy offline. */
export function suiteScore(
  row: Benchmark | BenchmarkTask | undefined,
  offline: boolean,
) {
  if (!row?.metrics) return null;
  const value = offline
    ? row.metrics.token_accuracy
    : (row.episodes ?? 0) > 0
      ? row.metrics.success_rate
      : null;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
export function benchmarkScoreLabel(report?: Benchmark | null) {
  return report?.headline_metric === "translation_rmse" ? "Translation RMSE" : report?.kind === "offline" ? "Token accuracy" : "Task success";
}
export function benchmarkScoreText(report?: Benchmark | null, row?: BenchmarkTask | null) {
  const result = row ?? report;
  if (report?.headline_metric === "translation_rmse") return numberLabel(result?.metrics?.translation_rmse, 4);
  return fractionLabel(suiteScore(result ?? undefined, report?.kind === "offline"));
}
export function baseScore(row: Benchmark | BenchmarkTask | undefined) {
  const value = row?.base_metrics?.token_accuracy;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const dimensions = [
  "Translation X",
  "Translation Y",
  "Translation Z",
  "Rotation X",
  "Rotation Y",
  "Rotation Z",
  "Gripper",
];

export function ActionEvaluationPanel({
  run,
  close,
}: {
  run: VlaDetail;
  close: () => void;
}) {
  const evaluation = run.report?.evaluation;
  const entries = [
    ["Base", evaluation?.base],
    [
      "Fine-tuned" + (run.report?.steps ? " · step " + numberLabel(run.report.steps) : ""),
      evaluation?.adapted,
    ],
  ] as const;
  const actionUnits = run.scene_input ? ["m", "m", "m", "rad", "rad", "rad", ""] : [];
  const axes = entries.some(([, result]) => result?.per_axis_mae?.length === 7);
  const largest = Math.max(
    1e-9,
    ...entries.flatMap(([, v]) =>
      (v?.per_axis_mae ?? []).filter((x): x is number => Number.isFinite(x)),
    ),
  );
  if (!evaluation?.base && !evaluation?.adapted)
    return (
      <TrainingPanel title="Action evaluation" close={close}>
        <p className="tl-empty">
          Held-out action predictions appear when the evaluation finishes.
        </p>
      </TrainingPanel>
    );
  return (
    <div className="tl-pair">
      <TrainingPanel
        title="Action evaluation"
        caption="Greedy predictions on held-out demonstrations"
        close={close}
      >
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Checkpoint</th>
                <th scope="col" className="num">Valid / samples</th>
                <th scope="col" className="num">Token acc.</th>
                <th scope="col" className="num">Norm. MAE</th>
                <th scope="col" className="num">Inference</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(([label, v], i) => (
                <tr key={label} className={i ? "tl-strong" : "tl-baseline"}>
                  <th scope="row">{label}</th>
                  <td className="num">
                    {numberLabel(v?.valid_samples)} / {numberLabel(v?.samples)}
                  </td>
                  <td className="num">{fractionLabel(v?.token_accuracy)}</td>
                  <td className="num">{numberLabel(v?.action_mae)}</td>
                  <td className="num">
                    {v?.inference_ms == null ? "—" : numberLabel(v.inference_ms, 0) + " ms"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </TrainingPanel>
      {axes && (
        <section className="card tl-panel" aria-label="Action error by dimension">
          <header className="tl-panel-head">
            <h2 className="h2">Action error by dimension</h2>
            <span className="label">MAE · lower is better</span>
          </header>
          <div className="tl-dims">
            <div className="tl-dims-key label">
              <span>
                <i className="dot" style={{ background: "var(--series-base)" }} /> Base
              </span>
              <span>
                <i className="dot" style={{ background: "var(--series-1)" }} /> Fine-tuned
              </span>
            </div>
            {dimensions.map((name, i) => {
              const [a, b] = entries.map(([, v]) => v?.per_axis_mae?.[i]);
              const width = (v: number | null | undefined) =>
                v == null || !Number.isFinite(v) ? "0%" : (v / largest) * 100 + "%";
              return (
                <div className="tl-dim" key={name}>
                  <span>{name}{actionUnits[i] && " (" + actionUnits[i] + ")"}</span>
                  <span className="tl-dim-bars" aria-hidden="true">
                    <i style={{ width: width(a), background: "var(--series-base)" }} />
                    <i style={{ width: width(b), background: "var(--series-1)" }} />
                  </span>
                  <span className="mono tl-faint" aria-label={"Base " + numberLabel(a)}>
                    {numberLabel(a)}
                  </span>
                  <span className="mono" aria-label={"Fine-tuned " + numberLabel(b)}>
                    {numberLabel(b)}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

const offlineMetrics = [
  ["token_accuracy", "Token accuracy", true],
  ["valid_action_fraction", "Valid actions", true],
  ["translation_rmse", "Translation RMSE", false],
  ["rotation_rmse", "Rotation RMSE", false],
  ["gripper_accuracy", "Gripper accuracy", true],
  ["mean_inference_ms", "Mean inference (ms)", false],
] as const;

type Trial = NonNullable<BenchmarkTask["trials"]>[number];
export function trialOutcome(trial: Trial): [string, IconName, string] {
  if (trial.status === "scored")
    return trial.success
      ? ["Success", "ok", "success"]
      : ["Unsuccessful", "fail", "danger"];
  return [
    trial.status ? trial.status[0].toUpperCase() + trial.status.slice(1) : "Error",
    "warn",
    "warn",
  ];
}

/** Closed-loop trials of one task with a replay button per recorded video. */
export function TrialList({
  trials,
  links,
  play,
  running,
}: {
  trials: Trial[];
  links?: Record<string, string>;
  play: (url: string, trial: Trial) => void;
  running?: { initial_state: number; step: number; max_steps: number } | null;
}) {
  return (
    <div className="table-scroll">
      <table className="data-table tl-trials">
        <thead>
          <tr>
            <th scope="col">Initial state</th>
            <th scope="col">Outcome</th>
            <th scope="col" className="num">Steps</th>
            <th scope="col" className="num">Replay</th>
          </tr>
        </thead>
        <tbody>
          {running && (
            <tr>
              <th scope="row" className="mono">{running.initial_state}</th>
              <td className="t-accent">
                <Icon name="running" size={14} stroke={1.9} /> Running · step {running.step}
              </td>
              <td className="num">
                {running.step} / {running.max_steps}
              </td>
              <td className="num">—</td>
            </tr>
          )}
          {[...trials].reverse().map((trial) => {
            const [text, icon, tone] = trialOutcome(trial);
            const url = trial.replay ? links?.[trial.replay] : undefined;
            return (
              <tr key={trial.initial_state + "/" + trial.steps + "/" + trial.status}>
                <th scope="row" className="mono">{trial.initial_state}</th>
                <td className={"t-" + tone} title={trial.error || trial.termination}>
                  <Icon name={icon} size={14} stroke={1.9} /> {text}
                  {trial.termination && (
                    <span className="label"> · {trial.termination}</span>
                  )}
                </td>
                <td className="num">{numberLabel(trial.steps)}</td>
                <td className="num">
                  {url ? (
                    <button
                      type="button"
                      className="btn icon-btn bordered tl-replay"
                      aria-label={"Replay initial state " + trial.initial_state}
                      title="Replay this trial"
                      onClick={() => play(url, trial)}
                    >
                      <Icon name="play" size={12} stroke={2} />
                    </button>
                  ) : (
                    <span className="label">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** One task of a suite: counts, trials and replays, or paired offline metrics. */
export function TaskDialog({
  task,
  report,
  links,
  source,
  replay: initialReplay = "",
  onClose,
}: {
  task: BenchmarkTask | null;
  report?: Benchmark | null;
  links?: Record<string, string>;
  source?: ReactNode;
  replay?: string;
  onClose: () => void;
}) {
  const [replay, play] = useState(initialReplay);
  const offline = report?.kind === "offline";
  const active =
    report?.active_episode && report.active_episode.task_id === task?.id
      ? report.active_episode
      : null;
  return (
    <Dialog
      open={!!task}
      onClose={onClose}
      title={task?.label || task?.id || "Task"}
      subtitle={source}
      icon="target"
      wide
    >
      {task && (
        <div className="tl-task">
          {task.description && <p>{task.description}</p>}
          {offline ? (
            <>
              <p>{task.base_metrics ? "Paired base and adapted predictions" : "Checkpoint predictions"} on {numberLabel(task.samples)} held-out samples.</p>
              {report?.description && <p>{report.description}</p>}
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">Metric</th>
                      {task.base_metrics && <th scope="col" className="num">Base</th>}
                      <th scope="col" className="num">Fine-tuned</th>
                    </tr>
                  </thead>
                  <tbody>
                    {offlineMetrics.filter(([key]) => task.metrics[key] != null || task.base_metrics?.[key] != null).map(([key, label, fraction]) => (
                      <tr key={key}>
                        <th scope="row">{label}{report?.suite === "scene-heldout-actions" && (key === "translation_rmse" ? " (m)" : key === "rotation_rmse" ? " (rad)" : "")}</th>
                        {task.base_metrics && <td className="num">
                          {(fraction ? fractionLabel : numberLabel)(task.base_metrics[key])}
                        </td>}
                        <td className="num">
                          {(fraction ? fractionLabel : numberLabel)(task.metrics[key])}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <>
              <div className="stat-grid">
                {(
                  [
                    ["Task success", fractionLabel(suiteScore(task, false))],
                    ["Succeeded", numberLabel(task.successes)],
                    ["Scored / planned", task.episodes + " / " + task.planned_episodes],
                    ["Errors", numberLabel(task.errors)],
                    ["Mean steps", numberLabel(task.metrics.mean_episode_steps, 1)],
                    [
                      "Mean inference",
                      task.metrics.mean_inference_ms == null
                        ? "—"
                        : numberLabel(task.metrics.mean_inference_ms, 0) + " ms",
                    ],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label}>
                    <span className="label">{label}</span>
                    <span className="stat-value">{value}</span>
                  </div>
                ))}
              </div>
              {task.trials?.length || active ? (
                <TrialList
                  trials={task.trials ?? []}
                  links={links}
                  running={active}
                  play={(url) => play(url)}
                />
              ) : (
                <p className="tl-empty">No trials recorded for this task.</p>
              )}
              {replay && (
                <VideoPlayer
                  className="tl-video"
                  key={replay}
                  src={replay}
                  autoPlay
                  muted
                  playsInline
                  aria-label={"Replay · " + task.label}
                />
              )}
            </>
          )}
          <dl className="tl-kv">
            <div>
              <dt>Task ID</dt>
              <dd className="mono">{task.id}</dd>
            </div>
            <div>
              <dt>Suite</dt>
              <dd className="mono">{report?.suite ?? "—"}</dd>
            </div>
          </dl>
        </div>
      )}
    </Dialog>
  );
}

export function TaskBenchmarkPanel({
  selected,
  benchmarkRun,
  linkedRun,
  suiteSelector,
  launch,
  select,
  close,
  loadError,
}: {
  selected: VlaDetail;
  benchmarkRun: VlaDetail | null;
  linkedRun?: VlaRun;
  suiteSelector?: ReactNode;
  launch?: () => void;
  select: (id: string) => void;
  close: () => void;
  loadError?: string;
}) {
  const [taskId, setTask] = useState("");
  const report = benchmarkRun?.benchmark;
  const task = report?.tasks.find((row) => row.id === taskId) ?? null;
  const offline = report?.kind === "offline";
  const running =
    linkedRun?.state === "running" || linkedRun?.state === "starting";
  return (
    <TrainingPanel
      title="Task benchmarks"
      close={close}
      tools={
        <>
          {suiteSelector}
          {launch && (
            <button className="btn" type="button" onClick={launch}>
              <Icon name="gauge" size={14} />
              Run benchmark
            </button>
          )}
        </>
      }
    >
      {report && (report.metrics || report.tasks.length > 0) ? (
        <div className="tl-bench">
          <div className="tl-bench-head">
            <div>
              <span className="label">
                {offline ? "Held-out demonstrations" : "Closed-loop simulation"}
              </span>
              <h3>{report.label || report.suite}</h3>
            </div>
            <span className="tl-score">
              <b className="stat-value">{benchmarkScoreText(report)}</b>
              <span className="label">{benchmarkScoreLabel(report)}</span>
            </span>
          </div>
          <div className="tl-evidence label">
            <span>
              <b className="mono">
                {numberLabel(report.episodes)} / {numberLabel(report.planned_episodes)}
              </b>{" "}
              {offline ? "episodes" : "episodes scored"}
            </span>
            <span>
              <b className="mono">{numberLabel(report.samples)}</b>{" "}
              {offline ? "samples" : "actions"}
            </span>
            <span>
              <b className="mono">{numberLabel(report.errors)}</b> errors
            </span>
            {linkedRun && linkedRun.id !== selected.id && (
              <button type="button" className="text-btn" onClick={() => select(linkedRun.id)}>
                Open run <Icon name="arrow-right" size={13} />
              </button>
            )}
          </div>
          {!offline && benchmarkRun && <RolloutCamera key={benchmarkRun.id} run={benchmarkRun} />}
          {running && report.active_episode && (
            <div className="tl-episode" role="status">
              <span className="t-accent">
                <Icon name="running" size={14} stroke={2} /> Evaluating{" "}
                <b>{report.active_episode.label}</b> · initial state{" "}
                {report.active_episode.initial_state}
              </span>
              <div
                className="progress"
                role="progressbar"
                aria-label="Current episode steps"
                aria-valuemin={0}
                aria-valuemax={report.active_episode.max_steps}
                aria-valuenow={report.active_episode.step}
              >
                <span
                  style={{
                    width:
                      (100 * report.active_episode.step) /
                        Math.max(1, report.active_episode.max_steps) +
                      "%",
                  }}
                />
              </div>
              <span className="mono label">
                step {report.active_episode.step} / {report.active_episode.max_steps} ·{" "}
                {numberLabel(report.active_episode.latest_inference_ms, 0)} ms
              </span>
            </div>
          )}
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Task</th>
                  <th scope="col" className="num">{benchmarkScoreLabel(report)}</th>
                  <th scope="col" className="num">{offline ? "Samples" : "Scored / planned"}</th>
                  <th scope="col" className="num">{offline ? "Gripper accuracy" : "Inference"}</th>
                </tr>
              </thead>
              <tbody>
                {report.tasks.map((row) => (
                  <tr key={row.id}>
                    <th scope="row">
                      <button type="button" className="tl-task-link" onClick={() => setTask(row.id)}>
                        {row.label || row.id}
                        <Icon name="right" size={13} />
                      </button>
                    </th>
                    <td className="num">{benchmarkScoreText(report, row)}</td>
                    <td className="num">
                      {offline ? numberLabel(row.samples) : row.episodes + " / " + row.planned_episodes}
                    </td>
                    <td className="num">
                      {offline
                        ? fractionLabel(row.metrics.gripper_accuracy)
                        : row.metrics.mean_inference_ms == null
                          ? "—"
                          : numberLabel(row.metrics.mean_inference_ms, 0) + " ms"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <EmptyState
          icon={running ? "running" : "gauge"}
          tone={running ? "accent" : "neutral"}
          title={
            loadError
              ? "Benchmark report unavailable"
              : running
                ? "Benchmark running"
                : linkedRun
                  ? "No task report recorded"
                  : "No results for this suite"
          }
        >
          {loadError ||
            (running
              ? "Results appear as tasks are evaluated."
              : linkedRun
                ? "The benchmark finished without a task report."
                : "Run this suite on the checkpoint to score its tasks.")}
        </EmptyState>
      )}
      <TaskDialog
        key={taskId}
        task={task}
        report={report}
        links={benchmarkRun?.artifact_links}
        source={benchmarkRun?.label}
        onClose={() => setTask("")}
      />
    </TrainingPanel>
  );
}
