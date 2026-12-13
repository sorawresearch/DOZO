// Home's widget catalog. Each Body draws what sits under its widget's header at size S, M or L from the shared Home
// reads; HomePage draws the region, the title, the header link and the edit toolbar around it. Bodies are components,
// so they may use hooks. The reads themselves live in reads.ts (runs, scene recordings, dataset versions, checkpoints,
// the Compute queues and machines, notifications); the GPU widget also reads one machine's per-minute history
// (/api/compute/machines/<id>/history). Every time is UNIX seconds drawn with the shared time format, so it follows
// Settings → Time zone.
import { lazy, Suspense, type JSX, type ReactNode } from "react";
import { useAuth, useWorkcellAccess } from "../auth";
import { gb, kindLabel, machineState, pct, useHistory, type Gpu, type Job, type Machine } from "../compute/computeApi";
import { DeviceBadge } from "../hardware/labStatus";
import { otherWorkspace, resourceHref, useOpenNotification } from "../notifications/api";
import type { Checkpoint } from "../research/eval/checkpointData";
import { recordHref } from "../research/api";
import { fractionLabel, humanize, numberLabel, outcomeTone } from "../research/format";
import { headlineKey, isNum } from "../research/eval/evalData";
import { routeHref } from "../routes";
import { openSettings } from "../settings/SettingsHost";
import { Icon, Skeleton, StatusBadge, Time, useTimeFormat } from "../ui";
import { ChartInspector } from "../ui/ChartInspector";
import { plural } from "../ui/plural";
import type { Size } from "./layout";
import { studioHref } from "../studio/sceneApi";
import { workspace } from "./loop";
import { failed, liveCheckpoints, loopInput, studioInstalled, type Read, type Reads, type RunRow } from "./reads";
import { evenly, sparkPath, type SparkPoint } from "./spark";

/** The key of a widget in `catalog` and in a saved Home layout. Keep IDs stable: saved layouts name them. */
export type WidgetId = "running" | "runs" | "activity" | "datasets" | "checkpoints" | "benchmarks" | "next" | "counts" | "gpu" | "machines";
/** `size` is the widget's size in the layout (a phone draws L as M); `reads` are the shared Home reads. */
type BodyProps = { size: Size; reads: Reads };
/**
 * One widget. `title` heads the widget and labels its region; `blurb` describes it in the Add widget list.
 * `href` is the page the header links to; widgets that span several pages carry their own links and have none.
 * `needs` names the reads the body uses: Home polls only the reads of the widgets on its layout.
 * `Body` draws the content under the header and must handle loading, failure and empty states itself.
 */
export type Widget = { title: string; blurb: string; href?: () => string; needs: (keyof Reads)[]; Body: (props: BodyProps) => JSX.Element };

/** Times on Home are UNIX seconds. Recency shows as "8 min ago" with the full time in its title. Pass `now`, the
 *  server's clock from the same read, where the read carries one, so a skewed browser clock does not shift it. */
const Since = ({ at, now }: { at: number; now?: number }) => <Time at={at} now={now} ago />;
// Opens one checkpoint on the Checkpoints page.
const checkpointHref = (id: string) => location.pathname + "?checkpoint=" + encodeURIComponent(id) + "#checkpoints";
const button = (label: string, href: string) => <a className="btn sm" href={href}>{label}</a>;
// Opens Settings → Components, where an administrator sees how to install a missing research component.
const componentsButton = (className = "btn sm") =>
  <button type="button" className={className} onClick={() => openSettings("components")}>Open Components</button>;

// --- Shared parts ----------------------------------------------------------------------------------------

// A skeleton with a hidden "Loading…" so a screen reader hears something while the read is pending.
const Loading = () => <div className="home-loading"><span className="visually-hidden">Loading…</span><Skeleton width="40%" height={24} /><Skeleton width="70%" /><Skeleton width="55%" /></div>;

/** The data of a read; a skeleton while it loads; "Could not be read." once it failed, never a zero. */
function Loaded<T>({ read, head, children }: { read: Read<T>; head?: string[]; children: (data: T) => ReactNode }) {
  return <div className="home-body">
    {read.data != null ? children(read.data) : failed(read) ? <p className="home-failed">Could not be read.</p>
      : head ? <Table head={head} rows={[]} pending /> : <Loading />}
  </div>;
}

/** One line and one action. */
function Empty({ text, children }: { text: string; children: ReactNode }) {
  return <div className="home-empty"><p>{text}</p>{children}</div>;
}

/** A large tabular value and a muted note; the widget's title is its label. */
function Tile({ value, note, title }: { value: ReactNode; note?: string; title?: string }) {
  return <div className="home-tile"><b className="num">{value}</b>{note && <span className="home-note" title={title ?? note}>{note}</span>}</div>;
}

type Row = { key: string; title: ReactNode; href?: string | null; meta?: ReactNode; chip?: ReactNode; bar?: number | null; strong?: boolean };
/** A short list: title, meta and chip on one line, an optional thin bar under them. `wide` sets two columns. */
function Rows({ rows, max = 4, wide = false }: { rows: Row[]; max?: number; wide?: boolean }) {
  // A single row lets the card size to its content: one grid row instead of two.
  return <ul className={"home-rows" + (wide ? " wide" : "")} data-short={rows.length <= 1 || undefined}>{rows.slice(0, max).map(row => <li key={row.key} data-strong={row.strong || undefined}>
    <span className="home-clip home-row-title">{row.href ? <a href={row.href}>{row.title}</a> : row.title}</span>
    {row.meta != null && <span className="home-clip label tabular">{row.meta}</span>}
    {row.chip}
    {row.bar != null && <span className="home-bar"><i style={{ width: row.bar + "%" }} /></span>}
  </li>)}</ul>;
}

/** An L table, cut to the five rows that fit two grid rows. `pending` adds a loading row under the header, so the
 *  columns show before the first read answers. */
function Table({ head, rows, pending }: { head: string[]; pending?: boolean; rows: [key: string, cells: ReactNode[]][] }) {
  return <table className="home-table">
    <thead><tr>{head.map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
    <tbody>{pending && <tr><td colSpan={head.length}><Loading /></td></tr>}{rows.slice(0, 5).map(([key, cells]) => <tr key={key}>{cells.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
  </table>;
}

/** Lines over [0, max] across the box, one per series, as the Compute queue draws utilization. Series `i` takes the
 *  CSS class `s<i>`, which start.css colors to match the `.home-key` legend swatch. The SVG is hidden from assistive technology: ChartInspector gives
 *  pointer and keyboard access to each reading of the first series, identified by `identify` (a stable sample key, so
 *  polling cannot move a pinned reading) and described by `describe`. Draws nothing when no series has a segment. */
function Spark({ series, max = 100, label, identify, describe }: {
  series: SparkPoint[][]; max?: number; label: string; identify: (i: number) => string | number; describe: (i: number) => string;
}) {
  const paths = series.map(s => sparkPath(s, max));
  if (!paths.some(Boolean)) return null;
  return <ChartInspector items={series[0]} label={label} position={p => p.x}
    identify={(_, i) => identify(i)} describe={(_, i) => describe(i)}>
    <svg className="home-spark" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
      {paths.map((d, i) => d && <path key={i} className={"s" + i} d={d} />)}
    </svg>
  </ChartInspector>;
}

// --- Running work ----------------------------------------------------------------------------------------

// Running work covers jobs that run or wait. Progress is a percentage when the job reports a total; the text gives
// the place in the queue for a queued job, else done / total.
const active = (j: Job) => j.state === "running" || j.state === "starting" || j.state === "queued";
const progress = (j: Job) => j.progress?.total ? pct(j.progress.done ?? 0, j.progress.total) : null;
const progressText = (j: Job) => j.position ? (j.position === 1 ? "next" : `#${j.position} in line`)
  : j.progress?.total ? `${j.progress.done ?? 0} / ${j.progress.total}` : "";

/** This workspace's running and queued jobs from the Compute queues, with the machine and GPU each one uses. */
function RunningWork({ size, reads }: BodyProps) {
  const { workspace: current } = useAuth();
  const head = ["Job", "Kind", "State", "Progress", "Machine", "Started"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.jobs}>{data => {
    const all = data.jobs.filter(active);
    // Compute redacts other workspaces' jobs for members; Home lists none of them and only counts them in S.
    const jobs = all.filter(j => j.workspace === current && j.title !== "Job in another workspace");
    const others = all.length - jobs.length;
    const machine = (j: Job) => reads.machines.data?.machines.find(m => m.id === j.machine)?.name ?? (j.machine || "Not placed yet");
    const warning = data.study_jobs_unavailable ? "Study jobs unavailable." : "";
    if (!jobs.length && warning) return <Empty text={warning}>{button("View queue", "?view=queue#compute")}</Empty>;
    if (!jobs.length && !(size === "S" && others)) return <Empty text="No jobs running or queued.">{button("Open Jobs", routeHref("jobs"))}</Empty>;
    if (size === "S") {
      const gpu = jobs.find(j => j.state !== "queued" && j.gpu_index != null);
      return <Tile value={jobs.length} note={[warning, gpu ? `GPU ${gpu.gpu_index} on ${machine(gpu)}` : jobs.length ? "No GPU in use" : "",
        others ? `${others} more in other workspaces` : ""].filter(Boolean).join(" · ")} />;
    }
    const notice = warning && <span className="home-failed" role="status">{warning}</span>;
    if (size === "M") return <>{notice}<Rows rows={jobs.map((j, i) => ({ key: (j.id ?? "") + i, title: j.title, href: j.href,
      meta: progressText(j), chip: <StatusBadge status={j.state} />, bar: progress(j) }))} /></>;
    return <>{notice}<Table head={head} rows={jobs.map((j, i) => [(j.id ?? "") + i, [
      j.href ? <a href={j.href}>{j.title}</a> : j.title, j.kind, <StatusBadge status={j.state} />,
      progress(j) != null ? <span className="home-cell-bar"><span className="home-bar"><i style={{ width: progress(j) + "%" }} /></span><span className="mono label">{progressText(j)}</span></span>
        : <span className="mono label">{progressText(j) || "—"}</span>,
      machine(j) + (j.gpu_index != null ? ` · GPU ${j.gpu_index}` : ""),
      j.started_at ? <Since at={j.started_at} now={data.now} /> : "not yet"]])} /></>;
  }}</Loaded>;
}

// --- Recent runs -----------------------------------------------------------------------------------------

// A run's own name, else its task, else its ID.
const runTitle = (r: RunRow) => r.name || (r.task ? humanize(r.task) : r.id);

/** The newest simulation runs from Run history; completed scene recordings are counted beside them. */
function RecentRuns({ size, reads }: BodyProps) {
  const time = useTimeFormat();
  if (!studioInstalled()) return <div className="home-body"><Empty text="Needs the MuJoCo Studio component.">{componentsButton()}</Empty></div>;
  const scenes = reads.sceneRuns.data?.runs.filter(r => r.state === "completed").length;
  const head = ["Run", "Simulator", "State", "Outcome", "Updated"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.runs}>{page => {
    const runs = page.records;
    if (!runs.length) {
      // Scene recordings count as runs for the loop, so "No runs yet." waits for them.
      if (scenes) return size === "S" ? <Tile value={scenes.toLocaleString()} note="Scene recordings · no simulation run yet" />
        : <p className="home-muted">{plural(scenes, "scene recording")} · no simulation run yet</p>;
      if (scenes === undefined) return failed(reads.sceneRuns) ? <p className="home-failed">Could not be read.</p> : <Loading />;
      return <Empty text="No simulation runs yet.">{button("Run a scene", studioHref())}</Empty>;
    }
    if (size === "S") {
      const recorded = scenes ? " · " + plural(scenes, "scene recording") : "";
      return <Tile value={page.counts.runs.toLocaleString()} note={"Latest " + time.ago(runs[0].updated_at) + recorded}
        title={"Latest " + time.full(runs[0].updated_at) + recorded} />;
    }
    if (size === "M") return <Rows rows={runs.map(r => ({ key: r.id, title: runTitle(r), href: recordHref("simulation", { run: r.id }), meta: <Since at={r.updated_at} />, chip: <StatusBadge status={r.state} /> }))} />;
    return <Table head={head} rows={runs.map(r => [r.id, [
      <a href={recordHref("simulation", { run: r.id })}>{runTitle(r)}</a>, r.simulator || "—", <StatusBadge status={r.state} />,
      r.outcome ? <span className="home-tone" data-tone={outcomeTone(r.outcome)}>{humanize(r.outcome)}</span> : "—",
      <Since at={r.updated_at} />]])} />;
  }}</Loaded>;
}

// --- Activity --------------------------------------------------------------------------------------------

/** The account's newest notifications. Unread items are bold and carry a hidden "Unread" for screen readers. */
function Activity({ size, reads }: BodyProps) {
  const { workspace } = useAuth();
  const open = useOpenNotification();
  const time = useTimeFormat();
  return <Loaded read={reads.notifications}>{list => {
    const items = list.items;
    if (!items.length) return <Empty text="No events yet.">{button("Open Notifications", routeHref("notifications"))}</Empty>;
    if (size === "S") return <Tile value={list.unread.all.toLocaleString()} note={"Unread · latest " + time.ago(items[0].at)}
      title={"Unread · latest " + time.full(items[0].at)} />;
    // Opening an event follows its link, switching to its workspace first; Home marks nothing read.
    return <Rows max={size === "L" ? 10 : 5} wide={size === "L"} rows={items.map(n => {
      const text = <><i className="dot home-tone" data-tone={n.tone} />{!n.read && <span className="visually-hidden">Unread</span>}{n.title}{size === "L" && n.detail && <span className="label"> {n.detail}</span>}</>;
      return {
        key: String(n.id), meta: <>{[otherWorkspace(n, workspace), n.available === false ? "Deleted" : ""].filter(Boolean).map(part => part + " · ").join("")}<Since at={n.at} /></>, strong: !n.read,
        title: n.available === false ? text : <a href={resourceHref(n)} onClick={e => { e.preventDefault(); void open(n); }}>{text}</a>,
      };
    })} />;
  }}</Loaded>;
}

// --- Datasets --------------------------------------------------------------------------------------------

/** The newest dataset versions with their runs, samples and train / validation split. */
function Datasets({ size, reads }: BodyProps) {
  const head = ["Name", "Version", "Runs", "Samples", "Train / validation", "Created"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.versions}>{({ versions }) => {
    const list = [...versions].sort((a, b) => b.created_at - a.created_at);
    if (!list.length) return <Empty text="No dataset yet.">{button("Build a dataset", routeHref("data"))}</Empty>;
    const href = (id: string) => recordHref("data", { version: id });
    if (size === "S") return <Tile value={list.length.toLocaleString()} note={`Newest ${list[0].name} v${list[0].version}`} />;
    if (size === "M") return <Rows rows={list.map(d => ({ key: d.id, title: d.name, href: href(d.id),
      meta: `${plural(d.run_count, "run")} · ${plural(d.sample_count, "sample")}`, chip: <span className="badge mono">v{d.version}</span> }))} />;
    return <Table head={head} rows={list.map(d => [d.id, [
      <a href={href(d.id)}>{d.name}</a>, "v" + d.version, d.run_count.toLocaleString(), d.sample_count.toLocaleString(),
      `${d.splits.train.toLocaleString()} / ${d.splits.validation.toLocaleString()}`, <Since at={d.created_at} />]])} />;
  }}</Loaded>;
}

// --- Checkpoints and benchmark results -------------------------------------------------------------------

type Benchmark = Checkpoint["benchmarks"][number];
type Result = { checkpoint: Checkpoint; result: Benchmark; score: number | null };
const metric = (b: Benchmark) => headlineKey(b.kind, b.headline_metric);
/** The headline value Home can show and rank, or null: a success rate needs at least one episode, and only success
 *  rate, token accuracy (fractions in [0, 1]) and translation RMSE (lower is better) are shown. */
function score(b: Benchmark) {
  const key = metric(b);
  if (key === "success_rate" && !(b.episodes && b.episodes > 0)) return null;
  if (key !== "success_rate" && key !== "token_accuracy" && key !== "translation_rmse") return null;
  const value = b.metrics[key];
  return isNum(value) ? value : null;
}
// The scene held-out action suite measures translation in meters; other suites report the controller's own units.
const rmseUnit = (b: Benchmark) => b.suite === "scene-heldout-actions" ? "m" : "native controller units";
function scoreText(b: Benchmark, value: number | null | undefined) {
  if (value == null) return "—";
  return metric(b) === "translation_rmse" ? `${numberLabel(value, 4)} ${rmseUnit(b)}` : fractionLabel(value);
}
const resultText = (b: Benchmark) => {
  const value = scoreText(b, score(b));
  return metric(b) === "translation_rmse" ? `RMSE ↓ ${value} · ${b.suite}` : `${b.suite} · ${value}`;
};
// The checkpoint's label, prefixed with the last six characters of its ID when the label is not the ID itself.
function checkpointLabel(c: Checkpoint) {
  return c.label === c.id ? c.label : c.id.slice(-6) + " · " + c.label;
}
const newestResult = (c: Checkpoint) => c.benchmarks.reduce<Benchmark | undefined>((n, b) => !n || b.saved_at > n.saved_at ? b : n, undefined);

/** The newest checkpoints outside Trash, each with its newest benchmark result. */
function Checkpoints({ size, reads }: BodyProps) {
  const head = ["Checkpoint", "Latest verified", "Score · suite", "Kind", "Dataset", "Saved"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.checkpoints}>{catalog => {
    const list = liveCheckpoints(catalog).sort((a, b) => b.saved_at - a.saved_at);
    if (!list.length) return <Empty text="No checkpoint yet.">{button("Manage runs", routeHref("trainingRuns"))}</Empty>;
    if (size === "S") return <Tile value={list.length.toLocaleString()} note={"Newest " + list[0].label} />;
    const label = (c: Checkpoint) => <span title={c.label + " · " + c.id}>{checkpointLabel(c)}</span>;
    const measured = (b: Benchmark) => metric(b) === "translation_rmse"
      ? resultText(b)
      : `${scoreText(b, score(b))} · ${b.suite}`;
    if (size === "M") return <>
      {list.some(c => c.benchmarks.length) && <span className="label">Latest evaluation with a verified checkpoint link</span>}
      <Rows rows={list.map(c => {
        const result = newestResult(c);
        return { key: c.id, title: label(c), href: checkpointHref(c.id), meta: <Since at={c.saved_at} />,
          chip: result && <span className="badge tabular home-clip" style={{ display: "block", maxWidth: "55%" }} title={resultText(result) + " · Evaluation " + result.id}>
            {result.id.slice(-6)} · {measured(result)}
          </span> };
      })} />
    </>;
    return <Table head={head} rows={list.map(c => {
      const result = newestResult(c);
      return [c.id, [<a href={checkpointHref(c.id)}>{label(c)}</a>, result ? <span title={result.id}>{result.id.slice(-6)}</span> : "—",
        result ? <span title={resultText(result)}>{measured(result)}</span> : "—", humanize(c.kind), c.dataset || "—", <Since at={c.saved_at} />]];
    })} />;
  }}</Loaded>;
}

/**
 * Benchmark results of the checkpoints outside Trash. The newest result picks the suite: S shows its score, M ranks
 * each checkpoint's best result in that suite, and L lists the newest results beside a best-so-far line over the
 * suite's results, oldest first. Results rank only against results of the same suite, evaluation protocol and
 * headline metric; a result without a protocol ID ran under unverified conditions and is shown without a ranking.
 */
function Benchmarks({ size, reads }: BodyProps) {
  const time = useTimeFormat();
  const head = ["Checkpoint", "Verified eval", "Score", "Suite", "Episodes", "Saved"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.checkpoints}>{catalog => {
    const list = liveCheckpoints(catalog);
    if (!list.length) return <Empty text="No policy checkpoint yet.">{button("Foundation models", routeHref("foundation"))}</Empty>;
    if (list.every(c => c.kind === "dynamics"))
      return <Empty text="State-dynamics models use Metrics.">{button("Compare in Metrics", routeHref("metrics"))}</Empty>;
    const results: Result[] = list.flatMap(checkpoint => checkpoint.benchmarks.map(result => ({ checkpoint, result, score: score(result) })))
      .sort((a, b) => b.result.saved_at - a.result.saved_at);
    if (!results.length && !list.some(c => c.kind !== "dynamics" && c.benchmark_suites?.length !== 0))
      return <Empty text="No compatible suite.">{button("View checkpoints", routeHref("checkpoints"))}</Empty>;
    if (!results.length) return <Empty text="No benchmark result yet.">{button(catalog.operator ? "Evaluate a checkpoint" : "Open Benchmarks", routeHref("benchmarks"))}</Empty>;
    const newest = results[0];
    const { suite, protocol_id } = newest.result;
    const key = metric(newest.result);
    const lower = key === "translation_rmse";
    const unit = rmseUnit(newest.result);
    const heading = lower ? `Translation RMSE ↓ · ${unit} · ${suite}` : `Best scores · ${suite}`;
    if (size === "S") return <Tile value={lower ? numberLabel(newest.score, 4) : fractionLabel(newest.score)}
      note={`${protocol_id ? "Latest verified" : "Unverified conditions"} · ${newest.result.id.slice(-6)} · ${lower ? "RMSE ↓ · " + unit + " · " : ""}${suite} · ${newest.checkpoint.label}`} />;
    if (!protocol_id && size === "M") return <Tile value={scoreText(newest.result, newest.score)}
      note={`${newest.checkpoint.label} · Evaluation conditions unverified. No ranking.`} />;
    const inSuite = results.filter(r => protocol_id && r.result.suite === suite && r.result.protocol_id === protocol_id &&
      metric(r.result) === key && r.score != null);
    // RMSE improves downward, the fractions upward.
    const better = lower ? Math.min : Math.max;
    if (size === "M") {
      // Each checkpoint's best result in the suite, then the checkpoints by that score.
      const best = new Map<string, Result>();
      for (const r of inSuite) {
        const previous = best.get(r.checkpoint.id)?.score;
        if (previous == null || better(previous, r.score!) !== previous) best.set(r.checkpoint.id, r);
      }
      const ranked = [...best.values()].sort((a, b) => lower ? a.score! - b.score! : b.score! - a.score!);
      return <>
        <span className="label home-clip" title={heading + " · Verified checkpoint links only"}>Verified checkpoint links · {heading}</span>
        {ranked.length ? <Rows rows={ranked.map(r => ({ key: r.checkpoint.id, title: <span title={r.checkpoint.id}>{checkpointLabel(r.checkpoint)}</span>, href: checkpointHref(r.checkpoint.id),
          meta: <span title={resultText(r.result) + " · Evaluation " + r.result.id}>{lower ? numberLabel(r.score, 4) : fractionLabel(r.score)} · Eval {r.result.id.slice(-6)}</span>, bar: lower ? null : r.score! * 100 }))} /> : <p className="label">No result in this suite has a score to rank.</p>}
      </>;
    }
    // The running best, oldest result first. A falling RMSE line is scaled to its first value.
    let top = lower ? Infinity : -Infinity;
    const ordered = [...inSuite].reverse();
    const bestSoFar = ordered.map(r => (top = better(top, r.score!)));
    const caption = lower ? `Best translation RMSE ↓ · ${scoreText(newest.result, bestSoFar.at(-1))} · ${suite}`
      : `Best in ${suite} so far · ${fractionLabel(bestSoFar.at(-1))}`;
    return <div className="home-split">
      <Table head={head} rows={results.map(r => [r.checkpoint.id + r.result.id, [
        <a href={checkpointHref(r.checkpoint.id)} title={r.checkpoint.label + " · " + r.checkpoint.id}>{checkpointLabel(r.checkpoint)}</a>,
        <span title={r.result.id}>{r.result.id.slice(-6)}</span>, <span title={resultText(r.result)}>{scoreText(r.result, r.score)}</span>, <span title={r.result.suite}>{r.result.suite}</span>,
        r.result.episodes ?? "—", <Since at={r.result.saved_at} />]])} />
      {protocol_id ? <figure className="home-figure">
        <figcaption className="label home-clip" title={caption}>{caption}</figcaption>
        <Spark series={[evenly(bestSoFar)]} max={lower ? bestSoFar[0] || 1 : 1} label={`Best score in ${suite} over time`}
          identify={i => ordered[i].result.id}
          describe={i => `After eval ${ordered[i].result.id.slice(-6)} · ${time(ordered[i].result.saved_at)}\nBest so far ${scoreText(newest.result, bestSoFar[i])}`} />
      </figure> : <p className="label">Evaluation conditions unverified. No ranking.</p>}
    </div>;
  }}</Loaded>;
}

// --- Next step and this workspace ------------------------------------------------------------------------

// The loop over the shared reads. An open installation, or an account the dataset list calls an operator, may start work.
function useLoop(reads: Reads) {
  const { status } = useAuth();
  const input = loopInput(reads, status === "open" || reads.versions.data?.operator === true);
  return { input, ...workspace(input) };
}

/** One suggested next step (loop.ts). L also lists the four stages with their counts. */
function NextStep({ size, reads }: BodyProps) {
  const { input, areas, next } = useLoop(reads);
  const why = next ? next.why : !input.studio ? "The loop starts in Simulation, which needs the MuJoCo Studio component."
    : areas.some(area => area.state === "checking") ? "Checking this workspace…" : "Part of this workspace could not be read, so there is no suggestion.";
  return <div className="home-body">
    {size === "L" && <ol className="home-stages">{areas.map(area => <li key={area.id} data-state={area.state}>
      <strong>{area.title}</strong><span className="label home-clip">{area.detail}</span></li>)}</ol>}
    {size === "M" && <p className="home-muted">This suggestion follows the runs, data and checkpoints in your workspace.</p>}
    {(size !== "S" || !next) && <p className="home-suggest">{why}</p>}
    {next && button(next.label, next.href)}
  </div>;
}

/** How many runs, dataset versions, checkpoints and evaluated checkpoints this workspace holds, one card per loop
 *  stage. S adds the runs, scene recordings, dataset versions and checkpoints into one number, which shows only when
 *  every one of them was read. */
function Counts({ size, reads }: BodyProps) {
  const { input, areas } = useLoop(reads);
  const simulated = typeof input.runs === "number" && typeof input.sceneRuns === "number" ? input.runs + input.sceneRuns : null;
  const values = { simulate: simulated, data: input.versions, train: input.checkpoints, evaluate: input.evaluated };
  if (size === "S") {
    const parts = [input.versions, input.checkpoints, ...(input.studio ? [input.runs, input.sceneRuns] : [])];
    const total: Read<number> = { data: parts.every(n => typeof n === "number") ? parts.reduce<number>((a, b) => a + b!, 0) : null,
      error: parts.includes(null) ? "Could not be read." : "" };
    return <Loaded read={total}>{n => <Tile value={n.toLocaleString()} note="Runs, datasets and checkpoints" />}</Loaded>;
  }
  return <div className="home-body"><ul className={"home-counts" + (size === "L" ? " wide" : "")}>
    {areas.map(area => {
      const value = values[area.id];
      // A count still loading, unreadable or not installed says so instead of showing a number.
      return <li key={area.id} className="home-area" data-state={area.state}>
        <a href={area.href}>{area.title}<Icon name="arrow-right" size={14} /></a>
        {typeof value === "number" && <b className="num">{value.toLocaleString()}</b>}
        {(size === "L" || typeof value !== "number") && <p>{area.detail}</p>}
      </li>;
    })}
  </ul></div>;
}

// --- GPU and machines ------------------------------------------------------------------------------------

// The GPU with the highest utilization; a GPU without a reading ranks last.
const busiest = (gpus: Gpu[]) => gpus.reduce<Gpu | undefined>((top, g) => !top || (g.util ?? -1) > (top.util ?? -1) ? g : top, undefined);
const gpuName = (g: Gpu, i: number) => "GPU " + (g.index ?? i);
const utilText = (g: Gpu) => g.util == null ? "—" : Math.round(g.util) + "%";
const memoryText = (g: Gpu) => `${gb(g.memory_used)} / ${gb(g.memory_total)} GiB`;
// The mean of the known values, or null when none is known.
const mean = (values: (number | null)[]) => {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
};
// The same rule as Compute and Hardware → Status.
const machineBadge = (m: Machine) => <DeviceBadge state={machineState(m)} />;

/** The GPUs of the built-in machine (else the first machine listed): utilization and memory now, and over the
 *  last hour at M and L. */
function GpuWidget({ size, reads }: BodyProps) {
  const machines = reads.machines.data?.machines ?? [];
  // The built-in machine is the gateway's own host, the Simulation Computer.
  const machine = machines.find(m => m.builtin) ?? machines[0];
  const points = useHistory(size !== "S" && machine ? machine.id : null);
  const time = useTimeFormat();
  return <Loaded read={reads.machines}>{data => {
    const gpus = machine?.sample?.gpus ?? [];
    if (!machine || !gpus.length) return <Empty text={machine ? "This machine reports no GPU." : "No machine reports to this gateway."}>{button("Open Compute", routeHref("compute"))}</Empty>;
    const captured = machine.sample?.time ?? machine.last_seen;
    const offline = machine.status === "offline" && <span className="label home-failed">Offline{captured != null &&
      <> · <Time at={captured} /></>}</span>;
    if (size === "S") {
      const g = busiest(gpus)!;
      return <>{offline}<Tile value={utilText(g)} note={`${gpuName(g, gpus.indexOf(g))} · ${memoryText(g)}`} /></>;
    }
    const total = gpus.reduce((a, g) => a + (g.memory_total ?? 0), 0);
    const hour = (points ?? []).filter(p => p.t >= data.now - 3600);
    // Points sit by time across the hour; a minute with no reading is a gap, not zero.
    const at = (p: { t: number }) => Math.min(1, Math.max(0, (p.t - (data.now - 3600)) / 3600));
    const util = hour.map(p => ({ x: at(p), v: mean(Object.values(p.gpus).map(v => v.util)) }));
    // Memory in use across all GPUs as a percentage of their total, only for minutes where every GPU reported it.
    const memory = hour.map(p => {
      const used = Object.values(p.gpus).map(v => v.mem);
      return { x: at(p), v: total && used.length && used.every(m => m != null) ? used.reduce((a, m) => a! + m!, 0)! / total * 100 : null };
    });
    const rows = <Rows max={size === "L" ? 4 : 2} rows={gpus.map((g, i) => ({ key: String(g.index ?? i), title: gpuName(g, i),
      meta: `${utilText(g)} · ${memoryText(g)}`, bar: g.util }))} />;
    const percent = (p: SparkPoint) => p.v == null ? "—" : Number(p.v.toFixed(2)) + "%";
    const describe = (i: number) => time(hour[i].t) + "\nGPU utilization " + percent(util[i])
      + (size === "L" ? "\nGPU memory " + percent(memory[i]) : "");
    if (size === "M") return <>{offline}{rows}<figure className="home-figure">
      <figcaption className="label">Utilization, last hour</figcaption><Spark series={[util]} label="GPU utilization, last hour"
        identify={i => hour[i].t} describe={describe} /></figure></>;
    return <>{offline}<div className="home-split">{rows}<figure className="home-figure">
      <figcaption className="label"><span className="home-key s0">Utilization</span> <span className="home-key s1">Memory</span> · % · last hour</figcaption>
      <Spark series={[util, memory]} label="GPU utilization and memory, last hour" identify={i => hour[i].t} describe={describe} /></figure></div></>;
  }}</Loaded>;
}

/** Every machine registered with this gateway, whether it answers, its busiest GPU and its running jobs. */
function Machines({ size, reads }: BodyProps) {
  const head = ["Machine", "Kind", "Status", "GPUs", "Jobs", "Last report"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.machines}>{data => {
    const list = data.machines;
    if (!list.length) return <Empty text="No machine is registered.">{button("Open Compute", routeHref("compute"))}</Empty>;
    if (size === "S") return <Tile value={list.filter(m => m.status === "online").length} note={`online of ${plural(list.length, "machine")}`} />;
    const gpu = (m: Machine) => {
      const gpus = m.sample?.gpus ?? [], g = busiest(gpus);
      return g ? `${gpuName(g, gpus.indexOf(g))} · ${utilText(g)}` : "No GPU";
    };
    if (size === "M") return <Rows rows={list.map(m => ({ key: m.id, title: m.name, meta: gpu(m), chip: machineBadge(m) }))} />;
    return <Table head={head} rows={list.map(m => [m.id, [
      m.name, kindLabel[m.kind], machineBadge(m), String(m.sample?.gpus.length ?? 0),
      reads.jobs.data && !reads.jobs.data.study_jobs_unavailable ? String(reads.jobs.data.jobs.filter(j => j.machine === m.id && (j.state === "running" || j.state === "starting")).length) : "—",
      m.last_seen ? <Since at={m.last_seen} now={data.now} /> : "never"]])} />;
  }}</Loaded>;
}

// --- Catalog ---------------------------------------------------------------------------------------------

// The reads the loop counts (loopInput in reads.ts).
const loop: (keyof Reads)[] = ["runs", "sceneRuns", "versions", "checkpoints"];

/** Every widget Home can show, by ID. The Add widget list offers the ones not on the layout, in this order. */
export const catalog: Record<WidgetId, Widget> = {
  running: { title: "Running work", blurb: "Jobs of this workspace that run or wait, with their progress and GPU.",
    href: () => location.pathname + "?view=queue#compute", needs: ["jobs", "machines"], Body: RunningWork },
  runs: { title: "Recent runs", blurb: "The newest simulation runs, their state and outcome.", href: () => routeHref("runs"), needs: ["runs", "sceneRuns"], Body: RecentRuns },
  activity: { title: "Notifications", blurb: "Your newest notifications: finished and failed runs, machines and reviews.",
    href: () => routeHref("notifications"), needs: ["notifications"], Body: Activity },
  datasets: { title: "Datasets", blurb: "The newest dataset versions with their runs and samples.", href: () => routeHref("data"), needs: ["versions"], Body: Datasets },
  checkpoints: { title: "Checkpoints", blurb: "The newest checkpoints, each with its newest benchmark result.",
    href: () => routeHref("checkpoints"), needs: ["checkpoints"], Body: Checkpoints },
  benchmarks: { title: "Benchmark results", blurb: "The newest results and the best checkpoints within one suite.",
    href: () => routeHref("benchmarks"), needs: ["checkpoints"], Body: Benchmarks },
  next: { title: "Next step", blurb: "A suggested next step from what this workspace already has.", needs: loop, Body: NextStep },
  counts: { title: "This workspace", blurb: "How many runs, datasets, checkpoints and results this workspace holds.", needs: loop, Body: Counts },
  gpu: { title: "GPU", blurb: "Utilization and memory of the Simulation Computer's GPUs.", href: () => routeHref("compute"), needs: ["machines"], Body: GpuWidget },
  machines: { title: "Machines", blurb: "Every machine that runs DOZO work and whether it answers.", href: () => routeHref("compute"), needs: ["machines", "jobs"], Body: Machines },
};
