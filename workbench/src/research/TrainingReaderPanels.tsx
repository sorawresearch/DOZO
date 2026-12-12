import { Select } from "../ui/Select";
// Training header, notices, run cards and About. Source: design/prototype/Training.dc.html.
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Icon, StatusBadge } from "../ui";
import { displayMetric, type Dataset, type Job, type Metrics, type Recipe } from "./api";
import { isVla, stageLabels, type VlaDetail, type VlaIndex } from "./vlaApi";
import { clockLabel, utcLabel, type MetricRun } from "./trainingMetricSeries";
import { runLabel, uniqueLabel, type BenchmarkEntry, type ReaderRun } from "./trainingReaderData";
import { numberLabel, fractionLabel } from "./format";
import { baseScore, benchmarkScoreLabel, benchmarkScoreText, suiteScore } from "./VlaEvaluation";

export const views = [
  ["overview", "Overview"],
  ["metrics", "Metrics"],
  ["runs", "Manage runs"],
  ["foundation", "Foundation models"],
  ["about", "About"],
] as const;

/** Page title for the view the sidebar selected, a link to About, and the tools of the current view. */
export function TrainingHeader({
  current,
  href,
  open,
  children,
}: {
  current: string;
  href: (view: (typeof views)[number][0]) => string;
  open: (view: (typeof views)[number][0]) => void;
  children?: ReactNode;
}) {
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open("about");
  }
  const title = current === "about" ? "About training" : views.find(([key]) => key === current)?.[1] ?? "Overview";
  return (
    <header className="page-header tr-header">
      <div className="page-title">
        <span className="label">Training</span>
        <h1>{title}</h1>
      </div>
      {current !== "about" && (
        <a className="btn ghost sm" href={href("about")} target="_top" onClick={follow}>
          <Icon name="info" size={14} />
          About training
        </a>
      )}
      <span className="spacer" />
      {children}
    </header>
  );
}

export function UtcClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{new Date(now).toISOString().slice(11, 19)}</>;
}

export function Counters({ items }: { items: [string, ReactNode, boolean?][] }) {
  return (
    <dl className="tr-counters" aria-label="Training registry totals">
      {items.map(([label, value, accent]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className={"mono" + (accent ? " t-accent" : "")}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function noticeKind(run: ReaderRun) {
  const state = run.state === "starting" ? "starting" : run.state;
  if (!isVla(run)) return "Numerical training " + state;
  if (run.kind === "foundation") return (run.stage ? stageLabels[run.stage] : "Foundation training") + " " + state;
  return (run.kind === "benchmark" ? "Evaluation " : "Fine-tuning ") + state;
}

export function Notices({
  runs,
  recipes,
  suites,
  openRun,
}: {
  runs: ReaderRun[];
  recipes: Recipe[];
  suites: VlaIndex["suites"];
  openRun: (id: string) => void;
}) {
  const [all, setAll] = useState(false);
  const latest = [...runs].sort((a, b) => b.updated_at - a.updated_at);
  const shown = all ? latest : latest.slice(0, 5);
  return (
    <section className="card tr-notices" aria-label="Notices">
      <header>
        <h2>Notices</h2>
        <span className="mono label">UTC</span>
        <span className="spacer" />
        {latest.length > 1 && (
          <button
            type="button"
            className={"text-btn tr-more" + (latest.length > 5 ? "" : " phone")}
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : "Show all " + latest.length}
          </button>
        )}
      </header>
      {latest.length === 0 && <p className="label">No recorded activity yet.</p>}
      <ul data-all={all || undefined}>
        {shown.map((run) => {
          const suite = isVla(run) && run.kind === "benchmark" ? suites.find((s) => s.id === run.suite) : undefined;
          return (
            <li key={run.id}>
              <button type="button" onClick={() => openRun(run.id)}>
                <time className="mono" dateTime={new Date(run.updated_at * 1000).toISOString()}>
                  {utcLabel(run.updated_at)}
                </time>
                <span className="tr-notice-text">
                  {suite
                    ? `${suite.label} for checkpoint ${(run as { parent_id?: string | null }).parent_id?.slice(-6) ?? "—"}`
                    : runLabel(run, recipes) + " · " + run.id.slice(-6)}
                  {" · "}
                  {run.state}
                  {"error" in run && run.error ? <span className="t-danger"> · {run.error}</span> : null}
                </span>
                <span className="label">{noticeKind(run)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A run selector that reads as the run's name. */
export function RunPicker({
  label,
  options,
  selected,
  recipes,
  allowNone,
  onChange,
}: {
  label: string;
  options: ReaderRun[];
  selected?: ReaderRun;
  recipes: Recipe[];
  allowNone?: boolean;
  onChange: (id: string) => void;
}) {
  return (
    <span className="tr-picker">
      <Select aria-label={label} value={selected?.id || ""} onValueChange={onChange}>
        {(allowNone || !selected) && (
          <option value="" disabled={!allowNone}>
            {allowNone ? "No comparison" : "Choose a run"}
          </option>
        )}
        {options.map((r) => (
          <option value={r.id} key={r.id}>
            {uniqueLabel(r, recipes)}
          </option>
        ))}
      </Select>
    </span>
  );
}

type Tile = { label: string; value: ReactNode; delta?: number | null; deltaText?: string; unit?: string };

function vlaTiles(detail: VlaDetail | null, last: MetricRun["history"][number] | undefined, reports: BenchmarkEntry[], suites: VlaIndex["suites"]): Tile[] {
  const tiles: Tile[] = [];
  for (const { run, result } of reports) {
    const offline = result.kind === "offline";
    const score = suiteScore(result, offline);
    const base = offline ? baseScore(result) : null;
    const label = suites.find((s) => s.id === result.suite)?.label || result.label || result.suite;
    tiles.push({
      label: `${label} · ${benchmarkScoreLabel(result)}`,
      value: benchmarkScoreText(result),
      delta: score != null && base != null ? (score - base) * 100 : null,
      unit:
        run.state === "running" || run.state === "starting"
          ? result.planned_episodes == null ? "Evaluating" : `${numberLabel(result.episodes)} / ${result.planned_episodes} episodes`
          : result.headline_metric === "translation_rmse"
            ? "native units · lower is better"
            : base != null
            ? "vs base"
            : undefined,
    });
  }
  const evaluation = detail?.report?.evaluation;
  const adapted = evaluation?.adapted?.token_accuracy,
    base = evaluation?.base?.token_accuracy;
  if (evaluation) tiles.push({
    label: "Held-out token accuracy",
    value: fractionLabel(adapted),
    delta: adapted != null && base != null ? (adapted - base) * 100 : null,
    unit: adapted != null && base != null ? "vs base" : undefined,
  });
  tiles.push({
    label: "Train loss" + (last ? " · step " + numberLabel(last.step) : ""),
    value: numberLabel(last?.train_loss),
  });
  tiles.push({
    label: "Training samples",
    value: numberLabel(detail?.report?.training_samples),
    unit:
      detail?.report?.validation_samples != null
        ? `+ ${numberLabel(detail.report.validation_samples)} held out`
        : undefined,
  });
  tiles.push({
    label: "Peak GPU memory",
    value: last?.peak_vram_gib != null ? numberLabel(last.peak_vram_gib, 1) : "—",
    unit: last?.peak_vram_gib != null ? "GiB" : undefined,
  });
  tiles.push({
    label: "Throughput",
    value: last?.samples_per_second != null ? numberLabel(last.samples_per_second, 2) : "—",
    unit: last?.samples_per_second != null ? "samples/s" : undefined,
  });
  return tiles;
}

function jobTiles(job: Job, metrics: Metrics | null): Tile[] {
  const m = metrics ?? job.metrics;
  const reduction =
    m?.validation_loss != null && m.validation_persistence_loss
      ? (1 - m.validation_loss / m.validation_persistence_loss) * 100
      : null;
  return [
    { label: "Train loss · epoch " + (m?.epoch ?? job.epoch), value: displayMetric(m?.train_loss) },
    {
      label: "Validation loss",
      value: displayMetric(m?.validation_loss),
      delta: reduction,
      deltaText: reduction != null ? (reduction >= 0 ? "▼" : "▲") + Math.abs(reduction).toFixed(1) + "%" : undefined,
      unit: reduction != null ? "vs persistence" : undefined,
    },
    { label: "Persistence baseline", value: displayMetric(m?.validation_persistence_loss) },
    { label: "Training samples", value: numberLabel(m?.train_samples) },
    { label: "Validation samples", value: numberLabel(m?.validation_samples) },
    { label: "Learning rate", value: String(job.learning_rate) },
  ];
}

/** One selected run: identity, progress and its headline measurements. */
export function RunCard({
  role,
  color,
  options,
  selected,
  series,
  detail,
  recipes,
  versions,
  reports,
  suites,
  allowNone,
  choose,
  inspect,
}: {
  role: "Primary" | "Compare";
  color: string;
  options: ReaderRun[];
  selected?: ReaderRun;
  series: MetricRun | null;
  detail: unknown;
  recipes: Recipe[];
  versions?: Dataset[];
  reports: BenchmarkEntry[];
  suites: VlaIndex["suites"];
  allowNone?: boolean;
  choose: (id: string) => void;
  inspect: (id: string) => void;
}) {
  const last = series?.history.at(-1);
  const vla = selected && isVla(selected);
  const vlaDetail = vla && detail && (detail as VlaDetail).id === selected.id ? (detail as VlaDetail) : null;
  const jobDetail = !vla && detail && (detail as Job).id === selected?.id ? (detail as Job & { history: Metrics[] }) : null;
  const total = vlaDetail?.report?.steps;
  const active = selected && ["starting", "queued", "running"].includes(selected.state);
  const tiles = !selected
    ? []
    : vla
      ? vlaTiles(vlaDetail, last, reports, suites)
      : jobTiles(selected as Job, jobDetail?.history.at(-1) ?? null);
  const version = !vla && selected ? versions?.find((v) => v.id === (selected as Job).version_id) : undefined;
  const dataset = vla
    ? vlaDetail?.report?.dataset_sha256
      ? "dataset " + vlaDetail.report.dataset_sha256.slice(0, 8)
      : selected.dataset_id ?? "Recipe data"
    : selected
      ? version
        ? version.name + " · v" + version.version
        : (selected as Job).version_id
      : "";
  const parent = vla
    ? vlaDetail?.report?.model
      ? vlaDetail.report.model.split("/").pop() + " · base"
      : selected.kind === "foundation" ? "Recipe initialization" : "Base weights"
    : selected && (selected as Job).parent_job_id
      ? "from " + (selected as Job).parent_job_id!.slice(-6)
      : "From scratch";
  return (
    <section className="card tr-run" aria-label={role + " run"}>
      <div className="tr-run-head">
        <span className="cap tr-role">{role}</span>
        <i className="tr-run-dot" style={{ background: `var(${color})` }} aria-hidden="true" />
        <RunPicker
          label={role === "Primary" ? "Primary run" : "Compare run"}
          options={options}
          selected={selected}
          recipes={recipes}
          allowNone={allowNone}
          onChange={choose}
        />
        {selected && (
          <>
            <StatusBadge status={selected.state} />
            <span className="mono tr-step">
              {vla ? "step " + (last ? numberLabel(last.step) : "—") : "epoch " + (selected as Job).epoch}
              <span className="tr-faint">
                {vla ? (total ? " / " + numberLabel(total) : "") : " / " + (selected as Job).epochs}
              </span>
            </span>
            <span className="tr-time">
              <span className="mono">
                {vla
                  ? clockLabel(last?.elapsed_s)
                  : clockLabel(selected.updated_at - selected.created_at)}
              </span>
              <span className="mono label">
                {active ? "started " + utcLabel(selected.created_at) : "updated " + utcLabel(selected.updated_at)} UTC
              </span>
            </span>
            <span className="spacer" />
            <span className="tr-chip" title="Training data">
              <Icon name="data" size={14} />
              {dataset}
            </span>
            <span className="tr-chip" title="Initialization">
              <Icon name="checkpoint" size={14} />
              {parent}
            </span>
            <button
              type="button"
              className="text-btn tr-details"
              onClick={() => inspect(selected.id)}
              aria-label={"Run details · " + uniqueLabel(selected, recipes)}
            >
              Run details
              <Icon name="external" size={14} />
            </button>
          </>
        )}
      </div>
      {selected && (
        <div className="tr-tiles">
          {tiles.map((t) => (
            <div key={t.label}>
              <span className="label" title={t.label}>
                {t.label}
              </span>
              <span className="stat-value">
                {t.value}
                {t.delta != null && (
                  <span className={"tr-delta " + (t.delta > 0 ? "delta-up" : t.delta < 0 ? "delta-down" : "tr-faint")}>
                    {t.deltaText ?? (t.delta > 0 ? "▲" : t.delta < 0 ? "▼" : "±") + Math.abs(t.delta).toFixed(1)}
                  </span>
                )}
                {t.unit && <span className="tr-unit">{t.unit}</span>}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function AboutTraining() {
  return (
    <article className="card tr-about">
      <header>
        <h2>About training</h2>
        <p>How to read the measurements in DOZO.</p>
      </header>
      <section>
        <h3>Training curves</h3>
        <p>
          Each point is a value logged by the trainer. OpenVLA logs optimizer steps. Numerical
          models log epochs. Select a second run with the same recipe to overlay their histories.
          Hover over a plot or open a metric to inspect individual measurements; click a reading
          in a chart header to hide or restore that trace.
        </p>
      </section>
      <section>
        <h3>Robot benchmarks</h3>
        <p>
          Closed-loop evaluations run the saved policy in a simulator and check each instruction’s
          native success condition. Each task reports successes, scored episodes and the planned
          count. Open a task for its trials, termination and recorded replays.
        </p>
        <p>
          Offline evaluations compare predicted actions with held-out demonstrations. Token
          accuracy, gripper agreement and action error describe those predictions, for the base
          weights and the fine-tuned checkpoint. Physical task completion requires its own trial.
        </p>
      </section>
      <section>
        <h3>Records and checkpoints</h3>
        <p>
          The Simulation Computer stores the training history, model checkpoint and benchmark
          records. Run details links an evaluation to its parent checkpoint, settings and
          available downloads. A dash means the trainer or evaluator has not recorded that value.
        </p>
      </section>
      <footer className="label">
        Dashboard layout reference{" "}
        <a href="https://mimo.xiaomi.com/rl/" target="_blank" rel="noreferrer">
          Xiaomi MiMo RL <Icon name="external" size={12} />
        </a>
      </footer>
    </article>
  );
}
