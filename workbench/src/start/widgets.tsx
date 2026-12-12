// Home's widget catalog. Each Body draws what sits under its widget's header at size S, M or L from the shared Home
// reads; HomePage draws the region, the title, the header link and the edit toolbar around it. Bodies are components,
// so they may use hooks.
import type { JSX, ReactNode } from "react";
import { useAuth, useWorkcellAccess } from "../auth";
import { ago, gb, kindLabel, pct, useHistory, type Gpu, type Job, type Machine } from "../compute/computeApi";
import { resourceHref } from "../notifications/api";
import type { Checkpoint } from "../research/eval/checkpointData";
import { recordHref } from "../research/api";
import { fractionLabel, humanize, numberLabel, outcomeTone } from "../research/format";
import { headlineKey, isNum } from "../research/eval/evalData";
import { routeHref } from "../routes";
import { openSettings } from "../settings/SettingsHost";
import { site, workcellConfigured } from "../site";
import { Icon, Skeleton, StatusBadge, type IconName } from "../ui";
import type { Size } from "./layout";
import { demonstrationHref, studioHref } from "../studio/sceneApi";
import { workspace } from "./loop";
import { failed, liveCheckpoints, loopInput, studioInstalled, type Read, type Reads, type RunRow } from "./reads";
import { evenly, sparkPath, type SparkPoint } from "./spark";

export type WidgetId = "running" | "runs" | "activity" | "datasets" | "checkpoints" | "benchmarks" | "next" | "counts" | "start" | "tools" | "gpu" | "machines";
type BodyProps = { size: Size; reads: Reads };
/** `href` is the page the header links to; widgets that span several pages carry their own links and have none. */
export type Widget = { title: string; blurb: string; href?: () => string; needs: (keyof Reads)[]; Body: (props: BodyProps) => JSX.Element };

const plural = (n: number, one: string, many = one + "s") => n.toLocaleString() + " " + (n === 1 ? one : many);
/** Times on Home are UNIX seconds. */
const since = (seconds: number) => ago(Date.now() / 1000 - seconds);
const checkpointHref = (id: string) => location.pathname + "?checkpoint=" + encodeURIComponent(id) + "#checkpoints";
const button = (label: string, href: string) => <a className="btn sm" href={href}>{label}</a>;
const componentsButton = (className = "btn sm") =>
  <button type="button" className={className} onClick={() => openSettings("components")}>Not installed · Components</button>;

// --- Shared parts ----------------------------------------------------------------------------------------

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
function Tile({ value, note }: { value: ReactNode; note?: string }) {
  return <div className="home-tile"><b className="num">{value}</b>{note && <span className="home-note" title={note}>{note}</span>}</div>;
}

type Row = { key: string; title: ReactNode; href?: string | null; meta?: ReactNode; chip?: ReactNode; bar?: number | null; strong?: boolean };
/** A short list: title, meta and chip on one line, an optional thin bar under them. `wide` sets two columns. */
function Rows({ rows, max = 4, wide = false }: { rows: Row[]; max?: number; wide?: boolean }) {
  return <ul className={"home-rows" + (wide ? " wide" : "")}>{rows.slice(0, max).map(row => <li key={row.key} data-strong={row.strong || undefined}>
    <span className="home-clip home-row-title">{row.href ? <a href={row.href}>{row.title}</a> : row.title}</span>
    {row.meta != null && <span className="home-clip mono label">{row.meta}</span>}
    {row.chip}
    {row.bar != null && <span className="home-bar"><i style={{ width: row.bar + "%" }} /></span>}
  </li>)}</ul>;
}

/** An L table, cut to the rows that fit two grid rows. */
function Table({ head, rows, pending }: { head: string[]; pending?: boolean; rows: [key: string, cells: ReactNode[]][] }) {
  return <table className="home-table">
    <thead><tr>{head.map(h => <th key={h} scope="col">{h}</th>)}</tr></thead>
    <tbody>{pending && <tr><td colSpan={head.length}><Loading /></td></tr>}{rows.slice(0, 5).map(([key, cells]) => <tr key={key}>{cells.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
  </table>;
}

/** Lines over [0, max] across the box, one per series, as the Compute queue draws utilization. */
function Spark({ series, max = 100, label }: { series: SparkPoint[][]; max?: number; label: string }) {
  const paths = series.map(s => sparkPath(s, max));
  if (!paths.some(Boolean)) return null;
  return <svg className="home-spark" viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={label}>
    {paths.map((d, i) => d && <path key={i} className={"s" + i} d={d} />)}
  </svg>;
}

// --- Running work ----------------------------------------------------------------------------------------

const active = (j: Job) => j.state === "running" || j.state === "starting" || j.state === "queued";
const progress = (j: Job) => j.progress?.total ? pct(j.progress.done ?? 0, j.progress.total) : null;
const progressText = (j: Job) => j.position ? (j.position === 1 ? "next" : `#${j.position} in line`)
  : j.progress?.total ? `${j.progress.done ?? 0} / ${j.progress.total}` : "";

function RunningWork({ size, reads }: BodyProps) {
  const { workspace: current, status, access } = useAuth();
  const canRecord = studioInstalled() && (status === "open" || access?.workspace_edit);
  const head = ["Job", "Kind", "State", "Progress", "Machine", "Started"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.jobs}>{data => {
    const all = data.jobs.filter(active);
    // Compute redacts other workspaces' jobs for members; Home lists none of them and only counts them in S.
    const jobs = all.filter(j => j.workspace === current && j.title !== "Job in another workspace");
    const others = all.length - jobs.length;
    const machine = (j: Job) => reads.machines.data?.machines.find(m => m.id === j.machine)?.name ?? (j.machine || "Not placed yet");
    const warning = data.study_jobs_unavailable ? "Study jobs unavailable." : "";
    if (!jobs.length && warning) return <Empty text={warning}>{button("View queue", "?view=queue#compute")}</Empty>;
    if (!jobs.length && !(size === "S" && others)) return <Empty text="No jobs running or queued.">
      {canRecord ? button("Set up a demonstration", demonstrationHref()) : button("View runs", routeHref("jobs"))}
    </Empty>;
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
      j.started_at ? ago(data.now - j.started_at) : "not yet"]])} /></>;
  }}</Loaded>;
}

// --- Recent runs -----------------------------------------------------------------------------------------

const runTitle = (r: RunRow) => r.name || (r.task ? humanize(r.task) : r.id);

function RecentRuns({ size, reads }: BodyProps) {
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
      return <Empty text="No runs yet.">{button("Run a scene", studioHref())}</Empty>;
    }
    if (size === "S") {
      return <Tile value={page.counts.runs.toLocaleString()} note={["Latest " + since(runs[0].updated_at), scenes ? plural(scenes, "scene recording") : ""].filter(Boolean).join(" · ")} />;
    }
    if (size === "M") return <Rows rows={runs.map(r => ({ key: r.id, title: runTitle(r), href: recordHref("simulation", { run: r.id }), meta: since(r.updated_at), chip: <StatusBadge status={r.state} /> }))} />;
    return <Table head={head} rows={runs.map(r => [r.id, [
      <a href={recordHref("simulation", { run: r.id })}>{runTitle(r)}</a>, r.simulator || "—", <StatusBadge status={r.state} />,
      r.outcome ? <span className="home-tone" data-tone={outcomeTone(r.outcome)}>{humanize(r.outcome)}</span> : "—",
      since(r.updated_at)]])} />;
  }}</Loaded>;
}

// --- Activity --------------------------------------------------------------------------------------------

function Activity({ size, reads }: BodyProps) {
  return <Loaded read={reads.notifications}>{list => {
    const items = list.items;
    if (!items.length) return <Empty text="No events yet.">{button("Open Notifications", routeHref("notifications"))}</Empty>;
    if (size === "S") return <Tile value={list.unread.all.toLocaleString()} note={"Unread · latest " + since(items[0].at)} />;
    // Opening an event follows its link; Home marks nothing read.
    return <Rows max={size === "L" ? 10 : 5} wide={size === "L"} rows={items.map(n => ({
      key: String(n.id), href: resourceHref(n), meta: since(n.at), strong: !n.read,
      title: <><i className="dot home-tone" data-tone={n.tone} />{!n.read && <span className="visually-hidden">Unread</span>}{n.title}{size === "L" && n.detail && <span className="label"> {n.detail}</span>}</>,
    }))} />;
  }}</Loaded>;
}

// --- Datasets --------------------------------------------------------------------------------------------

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
      `${d.splits.train.toLocaleString()} / ${d.splits.validation.toLocaleString()}`, since(d.created_at)]])} />;
  }}</Loaded>;
}

// --- Checkpoints and benchmark results -------------------------------------------------------------------

type Benchmark = Checkpoint["benchmarks"][number];
type Result = { checkpoint: Checkpoint; result: Benchmark; score: number | null };
const metric = (b: Benchmark) => headlineKey(b.kind, b.headline_metric);
function score(b: Benchmark) {
  const key = metric(b);
  if (key === "success_rate" && !(b.episodes && b.episodes > 0)) return null;
  if (key !== "success_rate" && key !== "token_accuracy" && key !== "translation_rmse") return null;
  const value = b.metrics[key];
  return isNum(value) ? value : null;
}
const rmseUnit = (b: Benchmark) => b.suite === "scene-heldout-actions" ? "m" : "native controller units";
function scoreText(b: Benchmark, value: number | null | undefined) {
  if (value == null) return "—";
  return metric(b) === "translation_rmse" ? `${numberLabel(value, 4)} ${rmseUnit(b)}` : fractionLabel(value);
}
const resultText = (b: Benchmark) => {
  const value = scoreText(b, score(b));
  return metric(b) === "translation_rmse" ? `RMSE ↓ ${value} · ${b.suite}` : `${b.suite} · ${value}`;
};
const newestResult = (c: Checkpoint) => c.benchmarks.reduce<Benchmark | undefined>((n, b) => !n || b.saved_at > n.saved_at ? b : n, undefined);

function Checkpoints({ size, reads }: BodyProps) {
  const head = ["Label", "Kind", "Dataset", "Newest result", "Saved"];
  return <Loaded head={size === "L" ? head : undefined} read={reads.checkpoints}>{catalog => {
    const list = liveCheckpoints(catalog).sort((a, b) => b.saved_at - a.saved_at);
    if (!list.length) return <Empty text="No checkpoint yet.">{button("Manage runs", routeHref("jobs"))}</Empty>;
    if (size === "S") return <Tile value={list.length.toLocaleString()} note={"Newest " + list[0].label} />;
    if (size === "M") return <Rows rows={list.map(c => {
      const result = newestResult(c);
      return { key: c.id, title: c.label, href: checkpointHref(c.id), meta: since(c.saved_at), chip: result && <span className="badge mono home-clip" title={resultText(result)} style={{ maxWidth: "55%" }}>{resultText(result)}</span> };
    })} />;
    return <Table head={head} rows={list.map(c => {
      const result = newestResult(c);
      return [c.id, [<a href={checkpointHref(c.id)}>{c.label}</a>, humanize(c.kind), c.dataset || "—", result ? resultText(result) : "—", since(c.saved_at)]];
    })} />;
  }}</Loaded>;
}

function Benchmarks({ size, reads }: BodyProps) {
  const head = ["Checkpoint", "Suite", "Score", "Episodes", "Saved"];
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
    const heading = lower ? `Translation RMSE ↓ · ${unit} · ${suite}` : `Top checkpoints in ${suite}`;
    if (size === "S") return <Tile value={lower ? numberLabel(newest.score, 4) : fractionLabel(newest.score)}
      note={`${lower ? heading : suite} · ${newest.checkpoint.label}`} />;
    if (!protocol_id && size === "M") return <Tile value={scoreText(newest.result, newest.score)}
      note={`${newest.checkpoint.label} · Evaluation conditions unverified. No ranking.`} />;
    const inSuite = results.filter(r => protocol_id && r.result.suite === suite && r.result.protocol_id === protocol_id &&
      metric(r.result) === key && r.score != null);
    const better = lower ? Math.min : Math.max;
    if (size === "M") {
      const best = new Map<string, Result>();
      for (const r of inSuite) {
        const previous = best.get(r.checkpoint.id)?.score;
        if (previous == null || better(previous, r.score!) !== previous) best.set(r.checkpoint.id, r);
      }
      const ranked = [...best.values()].sort((a, b) => lower ? a.score! - b.score! : b.score! - a.score!);
      return <>
        <span className="label home-clip" title={heading}>{heading}</span>
        {ranked.length ? <Rows rows={ranked.map(r => ({ key: r.checkpoint.id, title: r.checkpoint.label, href: checkpointHref(r.checkpoint.id),
          meta: lower ? numberLabel(r.score, 4) : fractionLabel(r.score), bar: lower ? null : r.score! * 100 }))} /> : <p className="label">No result in this suite has a score to rank.</p>}
      </>;
    }
    let top = lower ? Infinity : -Infinity;
    const bestSoFar = [...inSuite].reverse().map(r => (top = better(top, r.score!)));
    const caption = lower ? `Best translation RMSE ↓ · ${scoreText(newest.result, bestSoFar.at(-1))} · ${suite}`
      : `Best in ${suite} so far · ${fractionLabel(bestSoFar.at(-1))}`;
    return <div className="home-split">
      <Table head={head} rows={results.map(r => [r.checkpoint.id + r.result.id, [
        <a href={checkpointHref(r.checkpoint.id)}>{r.checkpoint.label}</a>, r.result.suite, <span title={resultText(r.result)}>{scoreText(r.result, r.score)}</span>,
        r.result.episodes ?? "—", since(r.result.saved_at)]])} />
      {protocol_id ? <figure className="home-figure">
        <figcaption className="label home-clip" title={caption}>{caption}</figcaption>
        <Spark series={[evenly(bestSoFar)]} max={lower ? bestSoFar[0] || 1 : 1} label={`Best score in ${suite} over time`} />
      </figure> : <p className="label">Evaluation conditions unverified. No ranking.</p>}
    </div>;
  }}</Loaded>;
}

// --- Next step and this workspace ------------------------------------------------------------------------

function useLoop(reads: Reads) {
  const { status } = useAuth();
  const input = loopInput(reads, status === "open" || reads.versions.data?.operator === true);
  return { input, ...workspace(input) };
}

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

// --- Start from and closed-loop tools --------------------------------------------------------------------

type Link = [label: string, href: string];
type Way = { id: string; title: string; icon: IconName; detail: string; links: Link[]; spans?: string; installed?: boolean };

function useStarts(): Way[] {
  const studio = studioInstalled();
  const { status, access } = useAuth();
  const canRecord = status === "open" || access?.workspace_edit;
  const workcell = useWorkcellAccess() && workcellConfigured;
  const hub = location.pathname + "?tab=hub&import=dataset#integrations";
  return [
    { id: "finetune", title: "Fine-tune a model", icon: "layers", links: [["Import from Hugging Face", hub], ["Foundation models", routeHref("foundation")]],
      detail: "Train a published foundation model on a dataset from Hugging Face. Import the dataset, then register it for the model under Foundation models." },
    ...(studio ? [{ id: "scene", title: "Build a simulation scene", icon: "sim" as const, links: [
      ["Scene editor", studioHref()], ...(canRecord ? [["Set up a demonstration", demonstrationHref()]] : []),
      ["Run history", routeHref("runs")],
    ] as Link[],
      detail: "Save a scene with a robot. Use Preview to check the layout and Demonstrations to record training episodes." }] : []),
    ...(workcell ? [{ id: "workcell", title: "Start from the workcell", icon: "spatial" as const,
      links: [["Spatial", routeHref("spatial")], ...(studio ? [["World transfer", routeHref("transfer")]] : [])] as Link[],
      detail: "Watch the live cameras and arms, capture a layout and generate simulation worlds from it." }] : []),
  ];
}

function tools(): Way[] {
  const components = site.research_components;
  const tool = (id: string, title: string, icon: IconName, spans: string, installed: boolean, href: string, detail: string): Way =>
    ({ id, title, icon, spans, installed, detail, links: installed ? [["Open " + title, href]] : [] });
  return [
    tool("transfer", "World transfer", "world", "Capture → Deploy", studioInstalled(), routeHref("transfer"),
      "Capture a layout, generate worlds from it, train and evaluate, then hand over to the workcell."),
    tool("studies", "Studies", "flow", "Run experiments", true, routeHref("studies"),
      "Registered, versioned studies that run training and evaluation campaigns on the simulation GPU."),
    tool("rsi", "RSI", "improve", "Improve a plug-in", components?.rsi === true, routeHref("rsi"),
      "Lines that improve a plug-in generation by generation, each generation scored."),
  ];
}

const links = (way: Way) => <div className="home-card-links">
  {way.installed === false ? componentsButton() : way.links.map(([label, href]) => <a key={label} className="btn sm" href={href}>{label}</a>)}
</div>;

function StartFrom({ size }: BodyProps) {
  return <Ways size={size} ways={useStarts()} />;
}

/** S: one link per way; M: one row per way with its links; L: the cards. */
function Ways({ size, ways }: { size: Size; ways: Way[] }) {
  if (size === "S") return <div className="home-body"><ul className="home-links">{ways.map(way => <li key={way.id}>
    {way.links.length ? <a href={way.links[0][1]}>{way.title}</a> : <><span className="label">{way.title} · </span>{componentsButton("text-btn")}</>}</li>)}</ul></div>;
  if (size === "M") return <div className="home-body"><Rows rows={ways.map(way => ({ key: way.id, meta: way.spans,
    title: <><Icon name={way.icon} size={16} /><strong>{way.title}</strong></>, chip: links(way) }))} /></div>;
  return <div className="home-body"><ul className="home-cardgrid">{ways.map(way => <li key={way.id} className="home-card" data-installed={way.installed}>
    <div className="home-card-head"><Icon name={way.icon} size={18} /><strong>{way.title}</strong>{way.spans && <span className="mono label">{way.spans}</span>}</div>
    <p>{way.detail}</p>
    {links(way)}
  </li>)}</ul></div>;
}

// --- GPU and machines ------------------------------------------------------------------------------------

const busiest = (gpus: Gpu[]) => gpus.reduce<Gpu | undefined>((top, g) => !top || (g.util ?? -1) > (top.util ?? -1) ? g : top, undefined);
const gpuName = (g: Gpu, i: number) => "GPU " + (g.index ?? i);
const utilText = (g: Gpu) => g.util == null ? "—" : Math.round(g.util) + "%";
const memoryText = (g: Gpu) => `${gb(g.memory_used)} / ${gb(g.memory_total)} GiB`;
const mean = (values: (number | null)[]) => {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
};
const machineBadge = (m: Machine) => <StatusBadge status={m.status === "paused" ? "warning" : m.status} label={m.status === "paused" ? "Paused" : undefined} />;

function GpuWidget({ size, reads }: BodyProps) {
  const machines = reads.machines.data?.machines ?? [];
  // The built-in machine is the gateway's own host, the Simulation Computer.
  const machine = machines.find(m => m.builtin) ?? machines[0];
  const points = useHistory(size !== "S" && machine ? machine.id : null);
  return <Loaded read={reads.machines}>{data => {
    const gpus = machine?.sample?.gpus ?? [];
    if (!machine || !gpus.length) return <Empty text={machine ? "This machine reports no GPU." : "No machine reports to this gateway."}>{button("Open Compute", routeHref("compute"))}</Empty>;
    const captured = machine.sample?.time ?? machine.last_seen;
    const offline = machine.status === "offline" && <span className="label home-failed">Offline{captured != null &&
      <> · <time dateTime={new Date(captured * 1000).toISOString()}>{new Date(captured * 1000).toLocaleString()}</time></>}</span>;
    if (size === "S") {
      const g = busiest(gpus)!;
      return <>{offline}<Tile value={utilText(g)} note={`${gpuName(g, gpus.indexOf(g))} · ${memoryText(g)}`} /></>;
    }
    const total = gpus.reduce((a, g) => a + (g.memory_total ?? 0), 0);
    const hour = (points ?? []).filter(p => p.t >= data.now - 3600);
    // Points sit by time across the hour; a minute with no reading is a gap, not zero.
    const at = (p: { t: number }) => Math.min(1, Math.max(0, (p.t - (data.now - 3600)) / 3600));
    const util = hour.map(p => ({ x: at(p), v: mean(Object.values(p.gpus).map(v => v.util)) }));
    const memory = hour.map(p => {
      const used = Object.values(p.gpus).map(v => v.mem);
      return { x: at(p), v: total && used.length && used.every(m => m != null) ? used.reduce((a, m) => a! + m!, 0)! / total * 100 : null };
    });
    const rows = <Rows max={size === "L" ? 4 : 2} rows={gpus.map((g, i) => ({ key: String(g.index ?? i), title: gpuName(g, i),
      meta: `${utilText(g)} · ${memoryText(g)}`, bar: g.util }))} />;
    if (size === "M") return <>{offline}{rows}<figure className="home-figure">
      <figcaption className="label">Utilization, last hour</figcaption><Spark series={[util]} label="GPU utilization, last hour" /></figure></>;
    return <>{offline}<div className="home-split">{rows}<figure className="home-figure">
      <figcaption className="label"><span className="home-key s0">Utilization</span> <span className="home-key s1">Memory</span> · % · last hour</figcaption>
      <Spark series={[util, memory]} label="GPU utilization and memory, last hour" /></figure></div></>;
  }}</Loaded>;
}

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
      m.last_seen ? ago(data.now - m.last_seen) : "never"]])} />;
  }}</Loaded>;
}

// --- Catalog ---------------------------------------------------------------------------------------------

const loop: (keyof Reads)[] = ["runs", "sceneRuns", "versions", "checkpoints"];

export const catalog: Record<WidgetId, Widget> = {
  running: { title: "Running work", blurb: "Jobs of this workspace that run or wait, with their progress and GPU.",
    href: () => location.pathname + "?view=queue#compute", needs: ["jobs", "machines"], Body: RunningWork },
  runs: { title: "Recent runs", blurb: "The newest simulation runs, their state and outcome.", href: () => routeHref("runs"), needs: ["runs", "sceneRuns"], Body: RecentRuns },
  activity: { title: "Activity", blurb: "Your newest notifications: finished and failed runs, machines and reviews.",
    href: () => routeHref("notifications"), needs: ["notifications"], Body: Activity },
  datasets: { title: "Datasets", blurb: "The newest dataset versions with their runs and samples.", href: () => routeHref("data"), needs: ["versions"], Body: Datasets },
  checkpoints: { title: "Checkpoints", blurb: "The newest checkpoints, each with its newest benchmark result.",
    href: () => routeHref("checkpoints"), needs: ["checkpoints"], Body: Checkpoints },
  benchmarks: { title: "Benchmark results", blurb: "The newest results and the best checkpoints within one suite.",
    href: () => routeHref("benchmarks"), needs: ["checkpoints"], Body: Benchmarks },
  next: { title: "Next step", blurb: "A suggested next step from what this workspace already has.", needs: loop, Body: NextStep },
  counts: { title: "This workspace", blurb: "How many runs, datasets, checkpoints and results this workspace holds.", needs: loop, Body: Counts },
  start: { title: "Start from", blurb: "Ways in: fine-tune a model, build a scene or start from the workcell.", needs: [],
    Body: StartFrom },
  tools: { title: "Closed-loop tools", blurb: "World transfer, Studies and RSI, each running several stages as one experiment.", needs: [],
    Body: ({ size }) => <Ways size={size} ways={tools()} /> },
  gpu: { title: "GPU", blurb: "Utilization and memory of the Simulation Computer's GPUs.", href: () => routeHref("compute"), needs: ["machines"], Body: GpuWidget },
  machines: { title: "Machines", blurb: "Every machine that runs DOZO work and whether it answers.", href: () => routeHref("compute"), needs: ["machines", "jobs"], Body: Machines },
};
