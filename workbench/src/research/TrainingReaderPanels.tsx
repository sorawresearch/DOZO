import { Select } from "../ui/Select";
// Training header, notices, run cards and About. Source: design/prototype/Training.dc.html.
// Presentational pieces of the Training page (TrainingWorkspace). They render what TrainingWorkspace already
// polled: the registries `/api/training/vla?view=registry` and `/api/training/jobs?view=registry`, each selected
// run's detail through useMetricRun, benchmark reports through useBenchmarkReports and dataset versions from
// `/api/data/versions`. Nothing here sends a request. The operator opens About, a notice's run in Manage runs,
// chooses the Primary and Compare runs, and opens Run details.
import { useState, type MouseEvent, type ReactNode } from "react";
import { Icon, StatusBadge, Time } from "../ui";
import { displayMetric, type Dataset, type Job, type Metrics, type Recipe } from "./api";
import { isVla, stageLabels, type VlaDetail, type VlaIndex } from "./vlaApi";
import { clockLabel, type MetricRun } from "./trainingMetricSeries";
import { benchmarkSuiteId, benchmarkSuiteLabel, runLabel, uniqueLabel, type BenchmarkEntry, type ReaderRun } from "./trainingReaderData";
import { numberLabel, fractionLabel } from "./format";
import { baseScore, benchmarkScoreLabel, benchmarkScoreText, suiteScore } from "./VlaEvaluation";

/** The Training page's views as [route view, title]. "overview" is the Training reader itself. */
export const views = [
  ["overview", "Training"],
  ["runs", "Manage runs"],
  ["foundation", "Foundation models"],
  ["about", "About"],
] as const;

/**
 * Page title for the view the sidebar selected, a link to About, and the tools of the current view.
 *
 * - `current`: the route view; "about" titles the page "About training" and hides the About link.
 * - `href`: the deep link of a view, so the About link works in a new tab.
 * - `open`: in-document navigation to a view.
 * - `children`: the view's tools, after a spacer on the right.
 */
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
    // A modified or non-primary click keeps the browser's own behavior (new tab or window); a plain click navigates in place.
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open("about");
  }
  const title = current === "about" ? "About training" : views.find(([key]) => key === current)?.[1] ?? "Training";
  return (
    <header className="page-header tr-header">
      <div className="page-title">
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

/**
 * Registry totals beside the title: each item is [label, value, accent]. The value is "—" until the registries
 * it counts have loaded; `accent` colors it (the Active count when something is running). On a phone the first
 * two counters are hidden (training-reader.css).
 */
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

/** The kind-and-state phrase of a notice, e.g. "Fine-tuning running" or "Numerical training failed". */
function noticeKind(run: ReaderRun) {
  const state = run.state === "starting" ? "starting" : run.state;
  if (!isVla(run)) return "Numerical training " + state;
  if (run.kind === "foundation") return (run.stage ? stageLabels[run.stage] : "Foundation training") + " " + state;
  return (run.kind === "benchmark" ? "Evaluation " : "Fine-tuning ") + state;
}

/**
 * The most recently updated runs of both registries, newest first: five at most until "Show all". Each row opens
 * the run in Manage runs. A benchmark row names its suite and the parent checkpoint; any other row its unique
 * run label. A recorded error follows the state in the danger color.
 *
 * - `runs`: every GPU run and numerical job from the registries.
 * - `recipes`: numerical recipes, for job labels.
 * - `suites`: benchmark suites, for benchmark labels.
 * - `openRun`: opens a run ID in Manage runs.
 */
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
      {/* A phone shows only the first notice until "Show all"; data-all lifts that limit in training-reader.css. */}
      <ul data-all={all || undefined}>
        {shown.map((run) => {
          const suite = isVla(run) && run.kind === "benchmark" ? suites.find((s) => s.id === run.suite) : undefined;
          return (
            <li key={run.id}>
              <button type="button" onClick={() => openRun(run.id)}>
                <Time className="mono" at={run.updated_at} />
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

/**
 * A run selector that reads as the run's name.
 *
 * - `label`: the accessible name ("Primary run" or "Compare run").
 * - `options`: the runs to choose from, labeled with uniqueLabel so two runs of one recipe stay apart.
 * - `selected`: the current run; when absent a disabled "Choose a run" placeholder holds the value.
 * - `allowNone`: offer "No comparison" (value ""), for the Compare card.
 * - `onChange`: receives the chosen run ID, or "" for no comparison.
 */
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

/** One measurement on a run card. `key` names it across the Primary and Compare cards. */
export type Tile = {
  /** Stable name shared by both cards; alignTiles matches on it. */
  key: string;
  /** Visible label, which may add context such as the step of the reading. */
  label: string;
  /** Tooltip with the full name, for labels clamped to two lines. */
  title?: string;
  value: ReactNode;
  /** The run has no value for it. */
  missing?: boolean;
  /** What a card without the measurement shows. */
  absent?: string;
  /** Change in percentage points (or percent for numerical runs) against the reference; its sign picks ▲ or ▼. */
  delta?: number | null;
  /** Replaces the default delta text, e.g. "▼12.0%" for a loss reduction. */
  deltaText?: string;
  /** Small text after the value: a unit, a reference such as "vs base", or benchmark progress. */
  unit?: string;
};

/**
 * Tiles of a GPU run: one per latest benchmark report (score and, for offline suites, the change against the base
 * weights; while running, the episode progress), held-out token accuracy when the run evaluated it, train loss,
 * training samples from the run report, then peak GPU memory and throughput from the logged history.
 */
function vlaTiles(detail: VlaDetail | null, history: MetricRun["history"], reports: BenchmarkEntry[], suites: VlaIndex["suites"]): Tile[] {
  const tiles: Tile[] = [];
  // Each measurement's latest recorded value: the last step may log only some of them.
  const latest = (key: "train_loss" | "peak_vram_gib" | "samples_per_second") => [...history].reverse().find((h) => h[key] != null);
  const loss = latest("train_loss");
  for (const entry of reports) {
    const { run, result } = entry;
    const offline = result.kind === "offline";
    const score = suiteScore(result, offline);
    const base = offline ? baseScore(result) : null;
    // Suite and score name together, so the same suite lines up across the Primary and Compare cards.
    const key = `${benchmarkSuiteLabel(entry, suites)} · ${benchmarkScoreLabel(result)}`;
    tiles.push({
      key: benchmarkSuiteId(entry) + ":" + benchmarkScoreLabel(result),
      label: key,
      title: `${key} · Latest attempt ${run.id.slice(-6)}`,
      value: benchmarkScoreText(result),
      absent: "Not run",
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
    key: "Held-out token accuracy",
    label: "Held-out token accuracy",
    value: fractionLabel(adapted),
    missing: adapted == null,
    delta: adapted != null && base != null ? (adapted - base) * 100 : null,
    unit: adapted != null && base != null ? "vs base" : undefined,
  });
  tiles.push({
    key: "Train loss",
    label: "Train loss" + (loss ? " · step " + numberLabel(loss.step) : ""),
    value: numberLabel(loss?.train_loss),
    missing: !loss,
  });
  tiles.push({
    key: "Training samples",
    label: "Training samples",
    value: numberLabel(detail?.report?.training_samples),
    missing: detail?.report?.training_samples == null,
    unit:
      detail?.report?.validation_samples != null
        ? `+ ${numberLabel(detail.report.validation_samples)} held out`
        : undefined,
  });
  tiles.push({
    key: "Peak GPU memory",
    label: "Peak GPU memory",
    value: numberLabel(latest("peak_vram_gib")?.peak_vram_gib, 1),
    missing: !latest("peak_vram_gib"),
    unit: "GiB",
  });
  tiles.push({
    key: "Throughput",
    label: "Throughput",
    value: numberLabel(latest("samples_per_second")?.samples_per_second, 2),
    missing: !latest("samples_per_second"),
    unit: "samples/s",
  });
  return tiles;
}

/**
 * Tiles of a numerical job from its latest epoch metrics (the polled history's last row, else the registry's
 * `job.metrics`). The validation loss carries the reduction against the persistence baseline in percent.
 */
function jobTiles(job: Job, metrics: Metrics | null): Tile[] {
  const m = metrics ?? job.metrics;
  const reduction =
    m?.validation_loss != null && m.validation_persistence_loss
      ? (1 - m.validation_loss / m.validation_persistence_loss) * 100
      : null;
  return [
    { key: "Train loss", label: "Train loss · epoch " + (m?.epoch ?? job.epoch), value: displayMetric(m?.train_loss), missing: m?.train_loss == null },
    {
      key: "Validation loss",
      label: "Validation loss",
      value: displayMetric(m?.validation_loss),
      missing: m?.validation_loss == null,
      delta: reduction,
      deltaText: reduction != null ? (reduction >= 0 ? "▼" : "▲") + Math.abs(reduction).toFixed(1) + "%" : undefined,
      unit: reduction != null ? "vs persistence" : undefined,
    },
    { key: "Persistence baseline", label: "Persistence baseline", value: displayMetric(m?.validation_persistence_loss),
      missing: m?.validation_persistence_loss == null },
    { key: "Training samples", label: "Training samples", value: numberLabel(m?.train_samples), missing: m?.train_samples == null },
    { key: "Validation samples", label: "Validation samples", value: numberLabel(m?.validation_samples), missing: m?.validation_samples == null },
    { key: "Learning rate", label: "Learning rate", value: String(job.learning_rate) },
  ];
}

/**
 * The measurements of one selected run, before alignment with the other card. `detail` is the polled run detail;
 * it is ignored unless its ID matches `selected`, so a response for the previous selection never fills this card.
 */
export function runTiles(selected: ReaderRun | undefined, detail: unknown, series: MetricRun | null,
  reports: BenchmarkEntry[], suites: VlaIndex["suites"]): Tile[] {
  if (!selected) return [];
  if (isVla(selected))
    return vlaTiles(detail && (detail as VlaDetail).id === selected.id ? detail as VlaDetail : null, series?.history ?? [], reports, suites);
  const job = detail && (detail as Job).id === selected.id ? detail as Job & { history: Metrics[] } : null;
  return jobTiles(selected as Job, job?.history.at(-1) ?? null);
}

/** The same measurements, in the same order, on every card: each one at least one run recorded. */
export function alignTiles(cards: Tile[][]): Tile[][] {
  const keys: string[] = [];
  // Keys in first-seen order over the cards, keeping only those with a value on at least one card.
  for (const tiles of cards) for (const t of tiles) if (!t.missing && !keys.includes(t.key)) keys.push(t.key);
  return cards.map((tiles) => keys.map((key) => {
    const own = tiles.find((t) => t.key === key && !t.missing);
    if (own) return own;
    // The card without a value shows the placeholder its own tile declares ("Not run"), else "Not recorded".
    const other = cards.flat().find((t) => t.key === key)!;
    return { key, label: key, value: other.absent ?? "Not recorded", missing: true };
  }));
}

/**
 * One selected run: identity, progress and its headline measurements.
 *
 * - `role`: "Primary" or "Compare"; names the card and its picker.
 * - `color`: the run's series token (`--series-1` Primary, `--series-2` Compare), matching its chart traces.
 * - `options`, `selected`, `allowNone`, `choose`: the run picker (see RunPicker).
 * - `series`, `detail`: the polled history and detail; ignored when they belong to another run.
 * - `recipes`, `versions`: names for numerical recipes and dataset versions.
 * - `inspect`: opens the run in Manage runs ("Run details").
 *
 * GPU runs show the last logged step, out of the report's step total when it has one, and the elapsed trainer
 * time; numerical jobs show epoch of epochs and the time between creation and the last update.
 */
export function RunCard({
  role,
  color,
  options,
  selected,
  series,
  detail,
  recipes,
  versions,
  tiles,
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
  /** From alignTiles, so both cards show the same columns. */
  tiles: Tile[];
  allowNone?: boolean;
  choose: (id: string) => void;
  inspect: (id: string) => void;
}) {
  const last = series?.history.at(-1);
  const vla = selected && isVla(selected);
  const vlaDetail = vla && detail && (detail as VlaDetail).id === selected.id ? (detail as VlaDetail) : null;
  const total = vlaDetail?.report?.steps;
  const active = selected && ["starting", "queued", "running"].includes(selected.state);
  // GPU runs report elapsed trainer seconds per step; a numerical job only has its record times.
  const elapsed = vla ? last?.elapsed_s : selected ? selected.updated_at - selected.created_at : undefined;
  const version = !vla && selected ? versions?.find((v) => v.id === (selected as Job).version_id) : undefined;
  const dataset = vla
    ? vlaDetail?.report?.dataset_sha256
      ? "dataset " + vlaDetail.report.dataset_sha256.slice(0, 8)
      : selected.dataset_id ?? "Dataset not recorded"
    : selected
      ? version
        ? version.name + " · v" + version.version
        : (selected as Job).version_id
      : "";
  const parent = vla
    ? vlaDetail?.report?.model
      ? vlaDetail.report.model.split("/").pop() + " · base"
      : "Published " + (selected.model_id ?? selected.policy_id ?? "base") + " weights"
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
            {(!vla || last) && (
              <span className="mono tr-step">
                {vla ? "step " + numberLabel(last!.step) : "epoch " + (selected as Job).epoch}
                <span className="tr-faint">
                  {vla ? (total ? " / " + numberLabel(total) : "") : " / " + (selected as Job).epochs}
                </span>
              </span>
            )}
            <span className="tr-time">
              {elapsed != null && <span className="mono">{clockLabel(elapsed)}</span>}
              <span className="mono label">
                {active ? <>started <Time at={selected.created_at} /></> : <>updated <Time at={selected.updated_at} /></>}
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
              <Icon name="arrow-right" size={14} />
            </button>
          </>
        )}
      </div>
      {selected && (
        <div className="tr-tiles">
          {tiles.map((t) => (
            <div key={t.key}>
              <span className="label" title={t.title ?? t.label}>
                {t.label}
              </span>
              <span className={"stat-value" + (t.missing ? " tr-faint" : "")}>
                {t.value}
                {t.delta != null && (
                  <span className={"tr-delta " + (t.delta > 0 ? "delta-up" : t.delta < 0 ? "delta-down" : "tr-faint")}>
                    {t.deltaText ?? (t.delta > 0 ? "▲" : t.delta < 0 ? "▼" : "±") + Math.abs(t.delta).toFixed(1)}
                  </span>
                )}
                {t.unit && !t.missing && <span className="tr-unit">{t.unit}</span>}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** The About training view: how to read curves, benchmarks and records. Static copy, no requests. */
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
