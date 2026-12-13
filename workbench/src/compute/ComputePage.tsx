// Compute: every machine that runs DOZO work, what each job holds now, the queue, and adding machines.
// Design: design/prototype/ComputeMachines, ComputeQueue, ComputeMachine, ComputeAdd and ComputeUsage boards.
// Reads /api/compute/state (machines and jobs as two polls), per-machine history and GPU-hours usage through
// computeApi.ts; platform administrators also add, edit, pause and remove machines and save the placement rules.
// Mounted by main.tsx for the "compute" route. The view and the open machine live in the address
// (`?view=queue|usage|rules`, `?machine=<id>`), so links and Back work.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { navigateInApp } from "../appNavigation";
import { recordHref } from "../research/api";
import { siteLabels, workcellConfigured } from "../site";
import { Banner, PanelPending, Dialog, EmptyState, Icon, Segmented, StatusBadge, Time, isoAt, useTimeFormat, useToast } from "../ui";
import { ChartInspector } from "../ui/ChartInspector";
import { Select } from "../ui/Select";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { sparkPath } from "../start/spark";
import { DeviceBadge, useComputeMachines } from "../hardware/labStatus";
import { acceptLabel, machineState, cpuText, duration, GB, gb, inNightWindow, kindLabel, manage, pct, saveSettings, useCompute, useHistory, useRecent, usagePath, useUsage,
  type ComputeState, type Gpu, type Job, type Machine, type NightWindow, type Point, type Rules, type Usage } from "./computeApi";
import "./compute.css";
import { plural } from "../ui/plural";

/** A tab of the page; "machines" is the default and has no `view` parameter. */
type View = "machines" | "queue" | "usage" | "rules";
const VIEWS: View[] = ["machines", "queue", "usage", "rules"];
const params = () => new URLSearchParams(location.search);
/** The page's own address with exactly the given parameters, for in-app links between views and machines. */
const href = (p: Record<string, string>) => { const q = new URLSearchParams(p).toString(); return location.pathname + (q ? "?" + q : "") + "#compute"; };

/** Re-render on Back and Forward, since the view is read from the address on each render. */
function useLocation() {
  const [, set] = useState(location.href);
  useEffect(() => { const f = () => set(location.href); addEventListener("popstate", f); return () => removeEventListener("popstate", f); }, []);
}

// A gateway can answer requests before its sampler has published the first reading.
const awaitingReport = (m: Machine) => m.status === "offline" && m.last_seen == null;
// The same names and colors as Hardware → Status and the Hardware status popover.
const stateBadge = (m: Machine) => <DeviceBadge state={machineState(m)} />;

/** "Last report 2 min ago" against the gateway's `now`, with the full time in the title; nothing before the first report. */
function LastReport({ seen, now }: { seen: number | null; now: number }) {
  const time = useTimeFormat();
  if (seen == null) return null;
  return <time className="label cp-report" dateTime={isoAt(seen)} title={time.full(seen)}>Last report {time.ago(seen, now)}</time>;
}

/**
 * The Compute page: Machines, Queue, Usage and Placement rules tabs, or one machine's detail when `?machine=` is set.
 *
 * Each panel keeps the last reading through a failed poll under a warning, and shows its own pending state with
 * Retry before its first answer. A draft of the placement rules survives polls (reconciled against the saved
 * state), is guarded against navigation, and is dropped when the operator leaves the Placement rules tab.
 */
export default function ComputePage() {
  useLocation();
  const time = useTimeFormat();
  const [revision, setRevision] = useState(0);
  const machinesRead = useComputeMachines(revision);
  const read = useCompute(revision, machinesRead);
  const [adding, setAdding] = useState(false);
  const [days, setDays] = useState<"7" | "14" | "30">("14");
  const [draft, setDraft] = useState<RulesDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const p = params();
  const view: View = VIEWS.find(v => v === p.get("view")) ?? "machines";
  const machineId = p.get("machine");
  const data = read.data;
  // `revision` was bumped (a save or Retry) and the machines re-read has not answered yet; rule edits wait for it.
  const refreshing = read.readRevision !== revision;
  const editing = view === "rules" && !machineId && !!data?.can_manage;
  useEffect(() => {
    if (!saving && !refreshing && data) setDraft(current => current && reconcileRules(data, current));
  }, [data, saving, refreshing]);
  const conflict = draft && data && !saving ? rulesConflict(data, draft) : "";
  // Moving within the Placement rules tab keeps the draft; any other destination asks first.
  useDraftNavigationGuard(!!draft && editing, "Discard the unsaved placement rules?",
    next => next.hash === "#compute" && next.searchParams.get("view") === "rules" && !next.searchParams.has("machine"));
  useEffect(() => { if (!editing) { setDraft(null); setSaving(false); } }, [editing]);
  const retry = () => setRevision(r => r + 1);
  const pending = (label: string, error = read.error) => <PanelPending label={label} error={error} retry={retry} />;
  const machine = machineId ? data?.machines.find(m => m.id === machineId) : undefined;
  const running = read.jobs.data?.jobs.filter(j => j.state === "running" || j.state === "starting") ?? [];
  const waiting = read.jobs.data?.jobs.filter(j => j.state === "queued") ?? [];
  return (
    <div className="page cp-page">
      <header className="page-header cp-head">
        {machineId && <a className="icon-btn bordered btn" href={href({})} aria-label="Back to machines"><Icon name="left" /></a>}
        <div className="page-title"><h1>{machine ? machine.name : "Compute"}</h1>
          <span className="label">{machine ? `${kindLabel[machine.kind]}${machine.hardware.hostname ? " · " + machine.hardware.hostname : ""}` : "Every machine that runs DOZO work, what each job is using now, and what waits for a GPU."}</span></div>
        {view === "usage" && !machineId && <>
          <Segmented label="Window" value={days} onChange={setDays} options={[["7", "7 days"], ["14", "14 days"], ["30", "30 days"]] as const} />
          <a className="btn" href={usagePath(+days, true)} download><Icon name="download" size={15} />Export CSV</a></>}
        {editing && <RulesActions draft={draft} busy={saving} setBusy={setSaving} blocked={!!conflict || !!read.error || refreshing}
          onFinish={remaining => { setDraft(remaining); setRevision(r => r + 1); }} />}
        {data?.can_manage && !machineId && (view === "machines" || view === "queue") && <div className="page-tools">
          <HoldButton on={data.hold.on} onChanged={() => setRevision(r => r + 1)} />
          <button type="button" className="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={16} />Add a machine</button>
        </div>}
      </header>
      {read.error && data && <Banner tone="warn">Showing the last reading. {read.error}</Banner>}
      {read.jobs.data?.study_jobs_unavailable && <Banner tone="warn" action={<button type="button" className="btn sm" onClick={retry}>Retry</button>}>
        Study jobs are unavailable. Counts and timelines cover the other queues only.
      </Banner>}
      {read.jobs.error && (read.jobs.data || machineId || view !== "queue") && (
        <Banner tone={read.jobs.data ? "warn" : "danger"} action={<button type="button" className="btn sm" onClick={retry}>Retry</button>}>
          {read.jobs.data ? "Showing the last queue reading." : "Jobs unavailable."} {read.jobs.error}
        </Banner>)}
      {data?.hold.on && <Banner tone="warn">New jobs are held on every registered machine{data.hold.by ? ` (held by ${data.hold.by}${data.hold.at ? " " + time.ago(data.hold.at, data.now) : ""})` : ""}. Running jobs continue. Studies can still run on {siteLabels.research}.</Banner>}
      {!machineId && <nav className="line-tabs" aria-label="Compute">
        <a href={href({})} role="tab" aria-selected={view === "machines"} aria-current={view === "machines" ? "page" : undefined}>Machines <span className="mono label">{data ? data.machines.length : "—"}</span></a>
        <a href={href({ view: "queue" })} role="tab" aria-selected={view === "queue"} aria-current={view === "queue" ? "page" : undefined}>Queue <span className="mono label">{read.jobs.data ? `${running.length} running · ${waiting.length} waiting` : "—"}</span></a>
        <a href={href({ view: "usage" })} role="tab" aria-selected={view === "usage"} aria-current={view === "usage" ? "page" : undefined}>Usage <span className="mono label">{days} d</span></a>
        <a href={href({ view: "rules" })} role="tab" aria-selected={view === "rules"} aria-current={view === "rules" ? "page" : undefined}>Placement rules</a>
        <span className="spacer" />
        <a href={recordHref("training", { view: "runs", catalog: "recipes" })}>Check recipe readiness <Icon name="arrow-right" size={14} /></a>
      </nav>}
      {editing && conflict && <Banner tone="warn">{conflict} Your draft is still shown. Discard it to load the latest rules.</Banner>}
      {machineId && data && !machine && <Banner tone="warn">This machine is no longer registered. <a href={href({})}>Show all machines</a></Banner>}
      {machineId ? machine ? <MachineDetail key={machine.id} machine={machine} refreshing={refreshing} data={data!} onChanged={() => setRevision(r => r + 1)} /> : !data && <MachinePending pending={pending("Reading the machine…")} />
        : view === "queue" ? <QueueView read={read} pending={pending} /> : view === "usage" ? <UsageView days={+days} />
        : view === "rules" ? <RulesView data={data} draft={editing ? draft : null} setDraft={setDraft} busy={saving || refreshing} pending={pending} /> : <MachinesView data={data} pending={pending} />}
      {adding && data?.can_manage && <AddMachine data={data} onClose={() => { setAdding(false); setRevision(r => r + 1); }} />}
    </div>
  );
}

/**
 * Whether a GPU is busy and what to call its use: the DOZO job or process names holding it, "Active" for measured
 * use without a visible process, "Memory in use", "Idle", or "Usage unknown" when the driver gave no reading.
 */
function gpuActivity(m: Machine, g: Gpu, jobs: Job[]) {
  const procs = g.index == null ? [] : m.sample?.processes.filter(p => p.gpu_index === g.index) ?? [];
  if (procs.length) {
    const job = procs.map(p => p.job && jobs.find(j => j.id === p.job)).find(Boolean) as Job | undefined;
    const names = procs.map(p => p.label || p.name).filter(Boolean).join(", ");
    return { busy: true, label: job?.title || names || `${procs.length} process${procs.length === 1 ? "" : "es"}` };
  }
  // An agent can measure GPU use without seeing the process. Shared memory includes CPU allocations.
  if ((g.util ?? 0) > 0) return { busy: true, label: "Active" };
  if (!g.shared_memory && (g.memory_used ?? 0) > 0) return { busy: false, label: "Memory in use" };
  return { busy: false, label: g.util === 0 ? "Idle" : "Usage unknown" };
}

/** A thin bar of `used` out of `total`, in a tone class such as accent or neutral. */
function Meter({ used, total, tone = "accent" }: { used: number | null; total: number | null; tone?: string }) {
  return <span className={"cp-meter tone-" + tone}><i style={{ width: pct(used, total) + "%" }} /></span>;
}

/** One GPU: name, what holds it, memory, utilization, temperature and power. `compact` is the machine card's form. */
function GpuRow({ m, g, jobs, compact = false }: { m: Machine; g: Gpu; jobs: Job[]; compact?: boolean }) {
  const { busy, label } = gpuActivity(m, g, jobs);
  const name = m.hardware.gpus?.find(x => x.index === g.index)?.name ?? (g.shared_memory ? "Integrated GPU" : "GPU");
  return (
    <div className={"cp-gpu" + (compact ? " compact" : "")}>
      <div className="cp-gpu-name">{!compact && <b>{m.name}</b>}<span className={compact ? "" : "label"}>{compact ? <b>GPU {g.index ?? 0}</b> : `${name} · GPU ${g.index ?? 0}`}</span>{compact && <span className="label">{name}</span>}</div>
      <div className="cp-gpu-use">
        <span className={"chip" + (busy ? " busy" : "")} title={label}>{busy && <Icon name="running" size={12} />}{label}</span>
        <Meter used={g.memory_used} total={g.memory_total} tone={busy ? "accent" : "neutral"} />
        <span className="mono label">{gb(g.memory_used)} / {gb(g.memory_total, 0)} GiB{g.shared_memory ? " · shared with the CPU" : ""}</span>
      </div>
      <div className="cp-num"><span className="mono">{g.util ?? "—"}%</span><span className="label">util</span></div>
      <div className="cp-num"><span className="mono">{g.temperature != null ? Math.round(g.temperature) + "°C" : "—"}</span><span className="label">{g.power != null ? Math.round(g.power) + " W" : "—"}</span></div>
    </div>
  );
}

/** Builds a panel's pending body: the loading label, or the read error with Retry. */
type Pending = (label: string, error?: string) => ReactNode;

/**
 * The Machines tab: five summary tiles, a comparison of every GPU when there are several machines, and a card per
 * machine. The GPU tiles count machines that are answering (paused ones included), and shared (integrated) GPU
 * memory is left out of the memory total.
 */
function MachinesView({ data, pending }: { data: ComputeState | null; pending: Pending }) {
  if (!data) return (
    <>
      <section className="cp-stats">{["GPUs busy", "GPU memory", "Running", "Waiting", "Machines"].map(k => <Stat key={k} k={k} v="—" d="reading" />)}</section>
      <div className="cp-sec-head"><b>Machines</b></div>
      <section className="cp-grid" aria-label="Registered machines"><div className="card cp-machine">{pending("Reading machines…")}</div></section>
    </>
  );
  const online = data.machines.filter(m => m.status !== "offline");
  const gpus = online.flatMap(m => (m.sample?.gpus ?? []).map(g => ({ m, g })));
  const busy = gpus.filter(({ m, g }) => gpuActivity(m, g, data.jobs).busy).length;
  const used = gpus.reduce((a, { g }) => a + (g.shared_memory ? 0 : g.memory_used ?? 0), 0);
  const total = gpus.reduce((a, { g }) => a + (g.shared_memory ? 0 : g.memory_total ?? 0), 0);
  const running = data.jobs.filter(j => j.state === "running" || j.state === "starting");
  const waiting = data.jobs.filter(j => j.state === "queued");
  const jobsStatus = data.jobs_pending ? (data.jobs_error ? "Jobs unavailable" : "Reading jobs…")
    : data.study_jobs_unavailable ? "Excludes study jobs" : null;
  const offline = data.machines.find(m => m.status === "offline" && !awaitingReport(m));
  const waitingForReport = data.machines.some(awaitingReport);
  const noReadings = waitingForReport && !online.length;
  const reporting = offline ? offline.name + " is not answering" : waitingForReport ? "Awaiting first report" : "All reporting";
  return (
    <>
      <section className="cp-stats">
        <Stat k="GPUs busy" v={!gpus.length ? "—" : `${busy} / ${gpus.length}`} d={noReadings ? "Reading GPUs…" : gpus.length ? "Utilization or active process" : "No GPU reported"} tone={busy && busy === gpus.length ? "warn" : undefined} />
        <Stat k="GPU memory" v={total ? gb(used) : "—"} u={total ? `of ${gb(total, 0)} GiB` : undefined} d="Dedicated memory in use" />
        <Stat k="Running" v={data.jobs_pending ? "—" : String(running.length)} u="jobs" d={jobsStatus ?? (running.slice(0, 2).map(j => j.kind).join(" · ") || "nothing running")} tone="accent" />
        <Stat k="Waiting" v={data.jobs_pending ? "—" : String(waiting.length)} u="jobs" d={jobsStatus ?? (waiting[0] ? `next: ${waiting[0].title}` : "the queue is empty")} />
        <Stat k="Machines" v={noReadings ? "—" : String(online.length)} u={`online of ${data.machines.length}`} d={reporting} tone={offline ? "danger" : waitingForReport ? undefined : "success"} />
      </section>
      {data.machines.length > 1 && gpus.length > 0 && <details className="card cp-now">
        <summary>Compare GPUs <span className="label">({gpus.length})</span></summary>
        <section aria-label="Every GPU, now">
          {gpus.map(({ m, g }) => <GpuRow key={m.id + ":" + g.index} m={m} g={g} jobs={data.jobs} />)}
        </section>
      </details>}
      <div className="cp-sec-head"><b>Machines</b><span className="mono label">{data.machines.length} registered</span></div>
      <section className="cp-grid" aria-label="Registered machines">
        {data.machines.map(m => <MachineCard key={m.id} m={m} jobs={data.jobs} now={data.now} />)}
      </section>
    </>
  );
}

/** A summary tile: `k` the name, `v` the value in mono, `u` its unit, `d` a line of detail, `tone` an optional color class. */
function Stat({ k, v, u, d, tone }: { k: string; v: string; u?: string; d: string; tone?: string }) {
  return <div className="card cp-stat"><span className="label">{k}</span><span className={"cp-stat-v" + (tone ? " tone-" + tone : "")}><span className="mono">{v}</span>{u && <span>{u}</span>}</span><span className="label">{d}</span></div>;
}

/** CPU, memory and first disk from the latest sample. */
function Facts({ m }: { m: Machine }) {
  const s = m.sample, disk = s?.disks[0];
  return (
    <div className="cp-facts">
      <Fact k="CPU" v={s?.cpu_percent != null ? `${cpuText(s.cpu_percent)}%${m.hardware.cpu_count ? ` of ${m.hardware.cpu_count}` : ""}` : "Not reported"} p={s?.cpu_percent ?? 0} />
      <Fact k="Memory" v={s?.memory_total ? `${gb(s.memory_used, 0)} / ${gb(s.memory_total, 0)} GiB` : "Not reported"} p={pct(s?.memory_used, s?.memory_total)} />
      <Fact k={`Disk ${disk?.path ?? ""}`} v={disk?.total && disk.used != null ? `${Math.round(pct(disk.used, disk.total))}% of ${gb(disk.total, 0)} GiB` : "Not reported"} p={pct(disk?.used, disk?.total)} />
    </div>
  );
}

/** A machine in the grid, linking to its detail: state, hardware tags, GPUs, CPU, memory and disk, and accepted work. */
function MachineCard({ m, jobs, now }: { m: Machine; jobs: Job[]; now: number }) {
  const s = m.sample;
  const tags = [m.hardware.gpus?.length ? `${m.hardware.gpus.length} × ${m.hardware.gpus[0].name}` : null, m.hardware.os, m.hardware.driver && `Driver ${m.hardware.driver}`, m.hardware.cuda && `CUDA ${m.hardware.cuda}`].filter(Boolean);
  return (
    <a className={"card cp-machine" + (m.status === "offline" && !awaitingReport(m) ? " offline" : "")} href={href({ machine: m.id })}>
      <div className="cp-machine-head"><span className="cp-mark sm"><Icon name="chip" size={18} /></span>
        <div><div className="cp-row"><b>{m.name}</b>{stateBadge(m)}<LastReport seen={m.last_seen} now={now} /></div>
          <span className="label">{kindLabel[m.kind]}{m.builtin ? " · runs this gateway" : ""}{m.hardware.hostname ? " · " + m.hardware.hostname : ""}</span></div>
        <Icon name="right" size={16} className="cp-detail-link" /></div>
      {tags.length > 0 && <div className="cp-tags">{tags.map(t => <span key={t} className="fmt">{t}</span>)}</div>}
      {m.status === "offline" ? !awaitingReport(m) && <Banner tone="danger">New jobs skip this machine until it answers.</Banner>
        : (s?.gpus ?? []).map(g => <GpuRow key={g.index} m={m} g={g} jobs={jobs} compact />)}
      <Facts m={m} />
      <div className="cp-accepts"><span className="label">For</span>{m.rules.accepts.map(a => <span key={a} className="chip">{acceptLabel[a] ?? a}</span>)}</div>
    </a>
  );
}

/** One labeled reading with a bar at `p` percent. */
function Fact({ k, v, p }: { k: string; v: string; p: number }) {
  return <div className="cp-fact"><span className="label">{k}</span><span className={v === "Not reported" ? "label" : "mono"}>{v}</span><span className="cp-meter thin"><i style={{ width: p + "%" }} /></span></div>;
}

// --- Queue ---------------------------------------------------------------------------------------------
/** Hours shown by the queue timeline. */
const SPAN_H = 12;
/** A reading with its unit at up to two decimals, or "—" when missing. */
const reading = (v: number | null, unit: string) => v == null ? "—" : Number(v.toFixed(2)) + " " + unit;

/**
 * One machine's row of the queue timeline: the mean GPU utilization of each minute as a shaded area and a block for
 * each job from its start, or its creation while waiting, to its end or now. The inspector steps through every
 * minute of the window, with no reading for a minute without a report, and lists the jobs present in it.
 */
function Lane({ m, jobs, now }: { m: Machine; jobs: Job[]; now: number }) {
  const time = useTimeFormat();
  const points = useHistory(m.id);
  const from = now - SPAN_H * 3600;
  const x = (t: number) => Math.max(0, Math.min(100, ((t - from) / (SPAN_H * 3600)) * 100));
  const util = (p: Point) => { const g = Object.values(p.gpus).map(v => v.util).filter((v): v is number => v != null); return g.length ? g.reduce((a, b) => a + b, 0) / g.length : null; };
  // The gateway folds history into epoch minutes. Keep empty minutes inspectable between reports.
  const measured = new Map((points ?? []).filter(p => p.t >= from).map(p => [p.t, util(p)]));
  const minutes = Array.from({ length: SPAN_H * 60 }, (_, i) => (Math.floor(from / 60) + i + 1) * 60);
  const segments: [string, string][][] = [[]];
  for (const t of minutes) {
    const v = measured.get(t), segment = segments.at(-1)!;
    if (v != null) segment.push([x(t).toFixed(2), (40 - v * 0.36).toFixed(2)]);
    else if (segment.length) segments.push([]);
  }
  const path = segments.filter(s => s.length > 1).map(s =>
    `M${s.join(" L")} L${s.at(-1)![0]} 40 L${s[0][0]} 40 Z`).join(" ");
  const mine = jobs.filter(j => j.machine === m.id && (j.started_at || j.created_at));
  const describe = (t: number) => {
    const jobsHere = mine.filter(j => (j.started_at ?? j.created_at!) < t + 60 && (j.finished_at ?? now) >= t);
    return [time(t), "Mean GPU utilization " + reading(measured.get(t) ?? null, "%"), ...jobsHere.map(j => j.title)].join("\n");
  };
  return (
    <div className="cp-lane">
      <div className="cp-lane-name"><b>{m.name}</b><span className="label">{(m.sample?.gpus.length ?? 0) || "no"} GPU{m.sample?.gpus.length === 1 ? "" : "s"}</span></div>
      <ChartInspector className="cp-lane-track" label={m.name + " jobs and GPU utilization, last 12 hours"}
        items={minutes} identify={t => t} position={t => x(t) / 100} describe={describe}>
        {path && <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><path d={path} /></svg>}
        {mine.map(j => {
          const a = x(j.started_at ?? j.created_at ?? now), b = x(j.finished_at ?? now);
          return <span key={(j.id ?? j.title) + a} className={"cp-block k-" + j.kind.toLowerCase() + (j.state === "queued" ? " waiting" : "")}
            style={{ left: a + "%", width: Math.max(1.5, b - a) + "%" }} title={j.title}>{j.title}</span>;
        })}
      </ChartInspector>
    </div>
  );
}

/** A job's identity in the list: its ID, or its row for a redacted job of another workspace, which has no ID. */
const jobKey = (job: Job, row: number) => job.id ?? "row-" + row;

/**
 * The Queue tab: the 12-hour timeline of every machine, the job list with a filter, the selected job's panel, and
 * the rules each queue follows. The selection follows the job's ID when a poll reorders the list, and falls back to
 * the first row when that job leaves the filtered rows. Running includes starting jobs, as the tab's count does.
 */
function QueueView({ read, pending }: { read: ReturnType<typeof useCompute>; pending: Pending }) {
  const { data: fleet, jobs: { data, error } } = read;
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "running" | "waiting">("all");
  const rows = (data?.jobs ?? []).filter(j => filter === "all"
    || (filter === "running" ? j.state === "running" || j.state === "starting" : j.state === "queued"));
  const job = rows.find((j, i) => jobKey(j, i) === selected) ?? rows[0];
  const ticks = Array.from({ length: 5 }, (_, i) => SPAN_H - i * 3);
  return (
    <>
      <section className="card cp-timeline" aria-label="Last 12 hours">
        <div className="cp-sec-head"><b>Last {SPAN_H} hours</b><span className="label">blocks are DOZO jobs · the shaded line is GPU utilization</span></div>
        <div className="cp-ticks"><span />{<div>{ticks.map(h => <span key={h} style={{ left: ((SPAN_H - h) / SPAN_H) * 100 + "%" }}>{h ? `−${h} h` : "now"}</span>)}</div>}</div>
        {fleet ? fleet.machines.map(m => <Lane key={m.id} m={m} jobs={fleet.jobs} now={fleet.now} />) : pending("Reading machines…")}
      </section>
      <div className="cp-queue">
        <section className="card cp-jobs">
          <div className="cp-sec-head"><b>Jobs</b><span className="mono label">{data && `${data.jobs.length} in the last day`}</span><span className="spacer" />
            <Segmented label="Show" value={filter} onChange={v => { setFilter(v); setSelected(null); }} options={[["all", "All"], ["running", "Running"], ["waiting", "Waiting"]] as const} /></div>
          {data && !rows.length ? <EmptyState icon="queue" title={data.study_jobs_unavailable ? "No jobs in the other queues" : "No jobs"}>Training runs, studies and simulations appear here while they run or wait, and for a day after they end.</EmptyState> : (
            <div role="table" aria-label="Jobs" className="cp-table">
              <div role="row" className="cp-tr head"><span role="columnheader">Job</span><span role="columnheader">Needs</span><span role="columnheader">Runs on</span><span role="columnheader">State</span><span role="columnheader">Time</span></div>
              {!data && <div role="row" className="cp-tr-pending"><span role="cell">{pending("Reading jobs…", error)}</span></div>}
              {data && rows.map((j, i) => (
                <button type="button" role="row" key={jobKey(j, i)} className={"cp-tr" + (j === job ? " sel" : "")} onClick={() => setSelected(jobKey(j, i))}>
                  <span role="cell" className="cp-job"><b>{j.title}</b><span className="cp-row"><span className={"chip k-" + j.kind.toLowerCase()}>{j.kind}</span><span className="label">{j.workspace === "other" ? "another workspace" : [j.workspace, j.owner].filter(Boolean).join(" · ")}</span></span></span>
                  <span role="cell" className="mono cp-small">{j.requests.gpus ? `${j.requests.gpus} GPU` : "CPU"}{j.requests.note && <span className="label">{j.requests.note}</span>}</span>
                  <span role="cell" className="cp-small">{(fleet?.machines.find(m => m.id === j.machine)?.name ?? j.machine) || "Not placed yet"}{j.gpu_index != null && <span className="label">GPU {j.gpu_index}</span>}</span>
                  <span role="cell" className="cp-small"><StatusBadge status={j.state === "starting" ? "running" : j.state} />{j.position ? <span className="label">{j.position === 1 ? "next" : `#${j.position} in line`}</span> : j.progress?.total ? <span className="mono label">{j.progress.done} / {j.progress.total}</span> : null}</span>
                  <span role="cell" className="mono label cp-small">{j.started_at ? duration((j.finished_at ?? data.now) - j.started_at) : j.created_at ? "waiting " + duration(data.now - j.created_at) : "—"}</span>
                </button>))}
            </div>)}
        </section>
        {job && data && <JobPanel job={job} now={data.now} machine={fleet?.machines.find(m => m.id === job.machine)} />}
      </div>
      <section className="card cp-rules">
        {[["filter", "One queue per kind of work", "Training, studies, VLA runs and simulations keep their own queues and rules. This page shows them together with the machine each one holds."],
          ["lock", "Simulations hold the GPU alone", `An Isaac Sim preview or a sealed trial waits for a free GPU on ${siteLabels.research} and takes an exclusive lease.`],
          ["flask", "Studies keep their own allowance", "One active run per study and workspace. A CPU study runs with the GPU hidden, beside GPU work."],
          ["chip", "Registered machines take study runs", "DOZO places study phases on a registered machine that has room under its rules. Other jobs you start there yourself appear as processes."]].map(([ic, t, d]) =>
          <div key={t}><Icon name={ic as "lock"} size={18} /><b>{t}</b><span className="label">{d}</span></div>)}
      </section>
    </>
  );
}

/**
 * The selected job: kind, state, owner, progress, what it needs and holds, and a link to its own page, where it is
 * canceled or retried. GPU memory held sums the processes attributed to the job on its machine.
 */
function JobPanel({ job, now, machine: m }: { job: Job; now: number; machine?: Machine }) {
  const procs = m?.sample?.processes.filter(p => job.id && p.job === job.id) ?? [];
  const progress = job.progress?.total ? (job.progress.done ?? 0) / job.progress.total * 100 : null;
  return (
    <aside className="card cp-panel" aria-label="Selected job">
      <div className="cp-row"><span className={"chip k-" + job.kind.toLowerCase()}>{job.kind}</span><StatusBadge status={job.state === "starting" ? "running" : job.state} /></div>
      <b className="cp-panel-title">{job.title}</b>
      <span className="label">{job.workspace === "other" ? "Another workspace" : [job.workspace, job.owner].filter(Boolean).join(" · ") || "Lab queue"}{job.created_at ? <> · queued <Time at={job.created_at} now={now} ago /></> : ""}</span>
      {progress != null && <div className="cp-progress"><div className="cp-row"><span className="label">{job.progress?.stage ?? "Progress"}</span><span className="mono">{job.progress?.done} / {job.progress?.total}</span></div><span className="cp-meter"><i style={{ width: progress + "%" }} /></span></div>}
      <dl className="cp-dl">
        <div><dt>Needs</dt><dd>{job.requests.gpus ? `${job.requests.gpus} GPU` : "CPU only"}{job.requests.note ? ` · ${job.requests.note}` : ""}</dd></div>
        <div><dt>Runs on</dt><dd>{(m?.name ?? job.machine) || "Not placed yet"}{job.gpu_index != null ? ` · GPU ${job.gpu_index}` : ""}</dd></div>
        <div><dt>GPU memory held</dt><dd className="mono">{procs.length ? gb(procs.reduce((a, p) => a + (p.memory_used ?? 0), 0)) + " GiB" : "—"}</dd></div>
        <div><dt>Started</dt><dd>{job.started_at ? <Time at={job.started_at} now={now} ago /> : "not yet"}</dd></div>
      </dl>
      {procs.length > 0 && <div className="cp-procs">{procs.map(p => <span key={p.pid} className="mono label">PID {p.pid} · GPU {p.gpu_index} · {gb(p.memory_used)} GiB</span>)}</div>}
      {job.href && <a className="btn sm" href={job.href}>Open {job.kind === "Study" ? "study run" : job.kind === "Simulation" ? "run history" : "training run"} <Icon name="right" size={13} /></a>}
      <span className="label">Cancel or retry from the job's own page, where its rules apply.</span>
    </aside>
  );
}

// --- Machine detail ------------------------------------------------------------------------------------
/** The latest reading of one series above a chart: `label` names the GPU when there are several, `series` picks its color. */
type ChartValue = { label: string; text: string; series: number };
/**
 * A history with the latest reading of each series in its color, and its 0 to max scale. `pick` returns one value
 * per series for a point (null for a missing reading, which breaks the line); `unit` is shown beside the title;
 * `empty` is the text while fewer than two points exist. Points sit at their time across the span, so uneven
 * reports keep their spacing. Series take the classes s0, s1 and s2 in turn. The inspector reads every series at
 * one point.
 */
function Chart({ title, unit, points, pick, values, empty, max = 100 }: { title: string; unit: string; points: Point[]; pick: (p: Point) => (number | null)[]; values: ChartValue[]; empty: string; max?: number }) {
  const time = useTimeFormat();
  const rows = points.map(pick);
  const series = (rows[0] ?? []).map((_, i) => rows.map(r => r[i]));
  const n = points.length;
  const span = n > 1 ? points[n - 1].t - points[0].t : 0;
  const position = (p: Point, i: number) => span ? (p.t - points[0].t) / span : i / (n - 1);
  const describe = (p: Point, i: number) => [time(p.t), ...rows[i].map((v, k) =>
    [values[k]?.label, title, reading(v, unit.startsWith("%") ? "%" : unit)].filter(Boolean).join(" "))].join("\n");
  return (
    <div className="cp-chart" data-chart-frame><div className="cp-row"><b>{title}</b><span className="spacer" /><span className="label">{unit}</span></div>
      {values.length > 0 && <div className="cp-chart-values mono">{values.map(v =>
        <span key={v.label || v.series} className={"s" + (v.series % 6)}>{v.label && <span className="label">{v.label} </span>}{v.text}</span>)}</div>}
      <div className="cp-chart-plot"><span className="cp-scale mono label" aria-hidden="true"><span>{max}</span><span>0</span></span>
        {n < 2 || !series.length ? <p className="label cp-chart-empty">{n < 2 ? empty : "No GPU readings"}</p> :
        <ChartInspector items={points} identify={p => p.t} label={title} position={position} describe={describe}>
          <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
            {series.map((vals, i) => <path key={i} className={"s" + (i % 6)}
              d={sparkPath(vals.map((v, k) => ({ x: position(points[k], k), v })), max)} />)}
          </svg>
        </ChartInspector>}</div>
      <div className="cp-row mono label"><span>{n > 1 ? "−" + duration(points[n - 1].t - points[0].t) : ""}</span><span className="spacer" /><span>now</span></div></div>
  );
}

/** Hold or release new jobs on every registered machine. Running jobs continue either way. */
function HoldButton({ on, onChanged }: { on: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const flip = async () => {
    setBusy(true);
    try { await manage({ action: "hold", hold: !on }); toast({ tone: "success", title: on ? "Registered machines take new jobs again." : "New jobs are held on every registered machine." }); onChanged(); }
    catch (e) { toast({ tone: "danger", title: e instanceof Error ? e.message : "The change was not saved." }); }
    finally { setBusy(false); }
  };
  return <button type="button" className="btn" disabled={busy} onClick={() => void flip()}><Icon name={on ? "play" : "pause"} size={15} />{on ? "Release new jobs" : "Hold new jobs"}</button>;
}

/** Checks an operator can act on: agent version, Python, disk headroom and reporting. */
function health(m: Machine, data: ComputeState): [string, boolean, string][] {
  const disk = m.sample?.disks[0];
  const free = disk?.total ? (disk.total - (disk.used ?? 0)) / disk.total : null;
  // Agents from 0.2 on run placed study phases; earlier ones only report.
  const version = (m.hardware.agent ?? "0.0").split(".").map(Number);
  const runsStudies = version[0] > 0 || version[1] >= 2;
  return [
    ["Reporting", m.status !== "offline", m.status === "offline" ? "Waiting for a report." : `Every ${data.config.heartbeat_s} s.`],
    ["Agent", m.builtin || runsStudies, m.builtin ? "Built into the gateway." : runsStudies ? `Version ${m.hardware.agent}; runs placed study phases.` : `Version ${m.hardware.agent ?? "unknown"} only reports. Download the agent again to run studies.`],
    ["Python", !!m.hardware.python || m.builtin, m.hardware.python ? `Python ${m.hardware.python}. Recipes also need their packages, such as NumPy.` : m.builtin ? "The gateway's interpreter." : "Not reported by this agent version."],
    ["Disk", free == null || free >= 0.1, free == null ? "Not reported." : `${Math.round(free * 100)}% of ${gb(disk!.total, 0)} GiB free on ${disk!.path}${free < 0.1 ? ". Studies copy their files here; free some space." : "."}`],
  ];
}

/**
 * One machine's page: live or last-day charts of GPU utilization, GPU memory, temperature and CPU; GPU processes;
 * hardware; health checks; its rules; and registration. An administrator can rename, pause and remove a machine
 * other than the gateway's own; removal takes a second click and returns to the machine list.
 */
function MachineDetail({ machine: m, data, refreshing, onChanged }: { machine: Machine; data: ComputeState; refreshing: boolean; onChanged: () => void }) {
  const [span, setSpan] = useState<"live" | "day">("live");
  const recent = useRecent(span === "live" ? m.id : null, data.config.heartbeat_s);
  const day = useHistory(span === "day" ? m.id : null);
  const points = (span === "live" ? recent : day) ?? [];
  const empty = span === "live" ? `Each report is drawn as it arrives, every ${data.config.heartbeat_s} s.` : "History starts when the gateway starts and fills one point per minute.";
  // An idle many-core host sits near 0 %; the CPU scale grows from 5 % to 100 % with the highest reading shown.
  const cpuMax = [5, 10, 25, 50].find(c => points.every(p => (p.cpu ?? 0) <= c)) ?? 100;
  const { ask, prompt } = useWorkbenchPrompt();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const gpuKeys = useMemo(() => (m.sample?.gpus ?? []).map(g => String(g.index ?? 0)), [m.sample?.gpus]);
  const capacities = m.sample?.gpus.map(g => g.memory_total) ?? [];
  // With equal GPUs the memory chart can name one capacity; otherwise each line is a percent of its own GPU.
  const commonMem = capacities.every(n => n === capacities[0]) ? capacities[0] : null;
  // The heading reads the live sample; with several GPUs each value names its GPU.
  const gpuValues = (text: (g: Gpu) => string): ChartValue[] => (m.sample?.gpus ?? []).map((g, i) =>
    ({ label: (m.sample?.gpus.length ?? 0) > 1 ? `GPU ${g.index ?? i}` : "", text: text(g), series: i }));
  const act = async (body: Record<string, unknown>, done: string) => {
    setBusy(true);
    try { await manage(body); toast({ tone: "success", title: done }); onChanged(); if (body.action === "remove") await navigateInApp(href({})); }
    catch (e) { toast({ tone: "danger", title: e instanceof Error ? e.message : "The change was not saved." }); }
    finally { setBusy(false); setConfirm(false); }
  };
  const rename = async () => {
    const name = await ask({ title: `Rename ${m.name}`, action: "Rename", label: "Name", initialName: m.name, limit: 48, description: `The machine ID ${m.id} stays the same.` });
    if (name && name !== m.name) await act({ action: "update", id: m.id, revision: m.revision, name }, `Renamed to ${name}.`);
  };
  const jobsHere = data.jobs.filter(j => j.machine === m.id && (j.state === "running" || j.state === "starting"));
  return (
    <div className="cp-detail">
      <div className="cp-row cp-machine-actions">{stateBadge(m)}<LastReport seen={m.last_seen} now={data.now} /><span className="spacer" />
        {data.can_manage && !m.builtin && <>
          <button type="button" className="btn" disabled={busy} onClick={() => void rename()}><Icon name="edit" size={15} />Rename</button>
          <button type="button" className="btn" disabled={busy} onClick={() => act({ action: "pause", id: m.id, revision: m.revision, paused: !m.paused }, m.paused ? "The machine takes new jobs again." : "The machine takes no new jobs.")}>
            <Icon name={m.paused ? "play" : "pause"} size={15} />{m.paused ? "Take new jobs" : "Stop taking new jobs"}</button>
          {confirm ? <button type="button" className="btn danger" disabled={busy} onClick={() => act({ action: "remove", id: m.id, confirmation: m.id }, "Machine removed. Its key no longer works.")}>Confirm removal</button>
            : <button type="button" className="btn danger-outline" disabled={busy} onClick={() => setConfirm(true)}>Remove</button>}</>}
      </div>
      <div className="cp-detail-grid">
        <div className="cp-col">
          <section className="card cp-charts" aria-label="Readings">
            <div className="cp-row cp-wide"><b>{span === "live" ? "Every report, last 5 min" : "One point per minute, last day"}</b><span className="spacer" />
              <Segmented label="Chart window" value={span} onChange={setSpan} options={[["live", "Live"], ["day", "Last day"]] as const} /></div>
            <div className="cp-wide"><Facts m={m} /></div>
            <Chart title="GPU utilization" unit="% per GPU" points={points} empty={empty} pick={p => gpuKeys.map(k => p.gpus[k]?.util ?? null)}
              values={gpuValues(g => g.util == null ? "—" : `${Math.round(g.util)} %`)} />
            <Chart title="GPU memory" unit={commonMem ? `% of ${gb(commonMem, 0)} GiB` : "% per GPU"} points={points} empty={empty} pick={p => gpuKeys.map((k, i) => {
              const totalMem = capacities[i];
              const memory = p.gpus[k]?.mem;
              return memory == null || !totalMem ? null : memory / totalMem * 100;
            })}
              values={gpuValues(g => `${gb(g.memory_used)} of ${gb(g.memory_total)} GiB`)} />
            <Chart title="Temperature" unit="°C" points={points} empty={empty} pick={p => gpuKeys.map(k => p.gpus[k]?.temp ?? null)} max={100}
              values={gpuValues(g => g.temperature == null ? "—" : `${Math.round(g.temperature)} °C`)} />
            <Chart title="CPU" unit="%" points={points} empty={empty} pick={p => [p.cpu]} max={cpuMax}
              values={m.sample?.cpu_percent == null ? [] : [{ label: "", text: `${cpuText(m.sample.cpu_percent)} %`, series: 0 }]} />
          </section>
          <section className="card cp-procs-card"><div className="cp-sec-head"><b>Processes on the GPUs</b><span className="label">reported every {data.config.heartbeat_s} s · names only, never command lines</span></div>
            {!m.sample?.processes.length ? <p className="label">No GPU process was reported.</p> : m.sample.processes.map(p => {
              const job = p.job ? data.jobs.find(j => j.id === p.job) : undefined;
              return <div key={p.pid} className="cp-proc"><span className="mono">{p.pid}</span><span>GPU {p.gpu_index ?? "—"}</span><span>{job ? <a href={job.href ?? "#"}>{job.title}</a> : p.label || p.name}</span><span className="mono">{gb(p.memory_used)} GiB</span></div>;
            })}
            {jobsHere.length > 0 && <span className="label">DOZO jobs here: {jobsHere.map(j => j.title).join(" · ")}</span>}
          </section>
        </div>
        <div className="cp-col">
          <section className="card cp-side"><b>Hardware</b>
            <dl className="cp-dl">{([["Host", m.hardware.hostname], ["System", m.hardware.os], ["CPU", m.hardware.cpu_model && `${m.hardware.cpu_model}${m.hardware.cpu_count ? ` · ${plural(m.hardware.cpu_count, "thread")}` : ""}`],
              ["Memory", m.hardware.memory_total && gb(m.hardware.memory_total, 0) + " GiB"], ["GPUs", m.hardware.gpus?.map(g => g.name).join(", ") || (m.hardware.jetson ? "Jetson integrated GPU" : null)],
              ["Driver · CUDA", [m.hardware.driver, m.hardware.cuda].filter(Boolean).join(" · ")],
              ["Network", m.hardware.interfaces?.map(i => [i.name, ...i.ips, i.mac].filter(Boolean).join(" · ")).join("\n")],
              ["Agent", m.builtin ? "built into the gateway" : m.hardware.agent]] as [string, string | null | undefined][])
              .map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || "—"}</dd></div>)}</dl></section>
          <section className="card cp-side"><b>Health</b>
            <ul className="cp-health">{health(m, data).map(([k, ok, note]) => (
              <li key={k}><Icon name={ok ? "check" : "warn"} size={14} className={ok ? "ok" : "warn"} /><span><b>{k}</b><span className="label">{note}</span></span></li>))}</ul>
            {m.status === "offline" && !m.builtin && <>
              <span className="label">The agent keeps its key, so starting it again reconnects the machine:</span>
              <code className="cp-code mono">python3 dozo-agent.py --server {location.origin}</code>
              <div className="cp-row"><button type="button" className="btn sm" onClick={() => void navigator.clipboard?.writeText(`python3 dozo-agent.py --server ${location.origin}`)}><Icon name="copy" size={14} />Copy</button></div></>}
          </section>
          <RulesCard m={m} data={data} refreshing={refreshing} onChanged={onChanged} />
          {!m.builtin && <section className="card cp-side"><b>Registration</b><dl className="cp-dl">
            <div><dt>Machine ID</dt><dd className="mono">{m.id}</dd></div>
            {m.created_by && <div><dt>Added by</dt><dd>{m.created_by}</dd></div>}
            {m.created_at && <div><dt>Added</dt><dd><Time at={m.created_at} /></dd></div>}</dl>
            <span className="label">Removing the machine deletes its key, so its agent can no longer report.</span></section>}
        </div>
      </div>
      {prompt}
    </div>
  );
}

/** One machine's page before the state read answers: the same cards, each waiting in its own body. */
function MachinePending({ pending }: { pending: ReactNode }) {
  return (
    <div className="cp-detail">
      <div className="cp-detail-grid">
        <div className="cp-col">
          <section className="card cp-charts" aria-label="Readings"><div className="cp-wide"><b>Readings</b>{pending}</div></section>
          <section className="card cp-procs-card"><div className="cp-sec-head"><b>Processes on the GPUs</b></div>{pending}</section>
        </div>
        <div className="cp-col">
          <section className="card cp-side"><b>Hardware</b>{pending}</section>
          <section className="card cp-side"><b>Health</b>{pending}</section>
        </div>
      </div>
    </div>
  );
}

/** DOZO places only the scheduled kinds; the others record what the machine is for. */
function scheduledNote(data: ComputeState, accepts: string[]) {
  if (!data.config.scheduled.length) return "Automatic placement is off. Start work manually.";
  const scheduled = data.config.scheduled.map(a => acceptLabel[a] ?? a).join(", ");
  return accepts.some(a => data.config.scheduled.includes(a))
    ? `DOZO can schedule ${scheduled} here within this machine’s limits. Start other work manually.`
    : `Select ${scheduled} to allow automatic placement here. Start other work manually.`;
}

/**
 * What one machine is for, on its detail page. An administrator toggles the accepted work as a draft guarded
 * against navigation; a draft whose machine changed on the server must be discarded before saving.
 */
function RulesCard({ m, data, refreshing, onChanged }: { m: Machine; data: ComputeState; refreshing: boolean; onChanged: () => void }) {
  const [draft, setDraft] = useState<MachineEdit | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const editable = data.can_manage && !m.builtin;
  const r = editable && draft ? draft.rules : m.rules;
  const conflict = !!draft && !busy && draft.base.revision !== m.revision;
  useDraftNavigationGuard(editable && !!draft, "Discard the unsaved machine rules?");
  useEffect(() => { if (!editable) setDraft(null); }, [editable]);
  const save = async () => {
    if (!draft || !editable || busy || conflict) return;
    setBusy(true);
    try {
      await saveMachine(draft);
      toast({ tone: "success", title: "Rules saved." });
      setDraft(null);
    } catch (e) { toast({ tone: "danger", title: e instanceof Error ? e.message : "The rules were not saved." }); }
    finally { setBusy(false); onChanged(); }
  };
  return (
    <section className="card cp-side"><b>What this machine is for</b>
      <div className="cp-chips">{data.config.accepts.map(a => {
        const on = r.accepts.includes(a);
        return editable ? <button key={a} type="button" disabled={busy || refreshing} className="chip" aria-pressed={on} onClick={() =>
          setDraft(editMachine(m, draft, { accepts: on ? r.accepts.filter(x => x !== a) : [...r.accepts, a] }))}>{on && <Icon name="check" size={12} />}{acceptLabel[a] ?? a}{data.config.scheduled.includes(a) && <span className="cp-placed">placed</span>}</button>
          : on ? <span key={a} className="chip">{acceptLabel[a] ?? a}{data.config.scheduled.includes(a) && <span className="cp-placed">placed</span>}</span> : null;
      })}</div>
      <dl className="cp-dl">
        <div><dt>Workspaces</dt><dd>{r.workspaces === "all" ? "All workspaces" : r.workspaces.join(", ")}</dd></div>
        <div><dt>Jobs at once</dt><dd>{r.max_jobs}</dd></div>
        <div><dt>Keep free per GPU</dt><dd>{r.keep_free_gb} GiB</dd></div>
        <div><dt>Available</dt><dd>{{ always: "Always",
          nights: `Nights${data.config.night_window.weekends ? " and weekends" : ""} (${String(data.config.night_window.start_hour).padStart(2, "0")}:00–${String(data.config.night_window.end_hour).padStart(2, "0")}:00)`,
          manual: "Only when chosen by name" }[r.availability]}</dd></div></dl>
      {r.note && <span className="label">{r.note}</span>}
      <span className="label">{scheduledNote(data, r.accepts)}</span>
      {editable && conflict && <Banner tone="warn">This machine changed. Discard the draft to load the latest rules.</Banner>}
      {editable && draft && <div className="cp-row"><span className="spacer" />
        <button type="button" className="btn sm" disabled={busy} onClick={() => setDraft(null)}>Discard</button>
        <button type="button" className="btn sm primary" disabled={busy || conflict || refreshing} onClick={() => void save()}>Save rules</button></div>}
    </section>
  );
}

// --- Usage ---------------------------------------------------------------------------------------------
const wsLabel = (w: string) => w || "No workspace";
// Each workspace takes the next data series color in the fixed order (repeating after six); work without a
// workspace takes the neutral base color.
const wsColor = (u: Usage, w: string) => w ? `var(--series-${(u.workspaces.filter(Boolean).indexOf(w) % 6) + 1})` : "var(--series-base)";
/** Hours with one decimal below 100 and none above. */
const hours = (h: number) => h >= 100 ? h.toFixed(0) : h.toFixed(1);
/** The top of a four-step axis: a step of 1, 2, 2.5 or 5 times a power of ten. */
const niceMax = (v: number) => { const raw = Math.max(v, 1) / 4, p = 10 ** Math.floor(Math.log10(raw)); return ([1, 2, 2.5, 5, 10].find(m => m * p >= raw) ?? 10) * p * 4; };
/** A `YYYY-MM-DD` day at local midnight, for its day of the month and weekday. */
const dayOf = (date: string) => new Date(date + "T00:00");

/**
 * GPU-hours per day as bars stacked by workspace, with weekend days shaded and the totals of the first and last
 * day written on top. Coordinates are view box units; a long window labels every other day.
 */
function UsageChart({ u }: { u: Usage }) {
  // View box size and the left, right, top and bottom margins around the plot.
  const W = 680, H = 210, L = 36, R = 6, T = 14, B = 32;
  const totals = u.days.map(d => Object.values(d.hours).reduce((a, b) => a + b, 0));
  const max = niceMax(Math.max(...totals, 0));
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const bw = (W - L - R) / u.days.length;
  const describe = (d: Usage["days"][number], i: number) => [
    d.date + " · " + reading(totals[i], "GPU-hours"),
    ...u.workspaces.filter(ws => d.hours[ws]).map(ws => wsLabel(ws) + " " + reading(d.hours[ws], "h")),
  ].join("\n");
  return (
    <ChartInspector items={u.days} label={`GPU-hours allocated per day by workspace, ${plural(u.window_days, "day")}`} identify={d => d.date}
      position={(_, i) => (L + (i + 0.5) * bw) / W} describe={describe}>
    <svg className="cp-usage-chart" viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      {[0, .25, .5, .75, 1].map(f => <g key={f}><line x1={L} x2={W - R} y1={y(f * max)} y2={y(f * max)} /><text x={L - 8} y={y(f * max) + 4} textAnchor="end">{+(f * max).toFixed(2)}</text></g>)}
      {u.days.map((d, i) => {
        const x = L + i * bw, w = bw * 0.64, day = dayOf(d.date);
        let acc = 0;
        return <g key={d.date}>
          {d.weekend && <rect className="weekend" x={x} y={T} width={bw} height={H - T - B} />}
          {u.workspaces.map(ws => {
            const v = d.hours[ws] ?? 0;
            if (!v) return null;
            const top = y(acc + v), bottom = y(acc);
            acc += v;
            return <rect key={ws} x={x + bw * 0.18} y={top} width={w} height={Math.max(0, bottom - top - 1)} rx={2} style={{ fill: wsColor(u, ws) }} />;
          })}
          {(i === 0 || i === u.days.length - 1) && totals[i] > 0 && <text className="total" x={x + bw / 2} y={y(totals[i]) - 5} textAnchor="middle">{Math.round(totals[i])}</text>}
          {(u.days.length <= 14 || (u.days.length - 1 - i) % 2 === 0) && <>
            <text x={x + bw / 2} y={H - B + 14} textAnchor="middle">{day.getDate()}</text>
            <text x={x + bw / 2} y={H - B + 26} textAnchor="middle" className="wd">{"MTWTFSS"[(day.getDay() + 6) % 7]}</text></>}
        </g>;
      })}
    </svg>
    </ChartInspector>
  );
}

/**
 * The Usage tab for the last `days` days: GPU-hours allocated per day by workspace, four tiles, and a table by
 * workspace and machine. A member sees only the active workspace; a platform administrator sees every workspace.
 */
function UsageView({ days }: { days: number }) {
  const [revision, refresh] = useState(0);
  const read = useUsage(days, revision);
  const u = read.data;
  const pending = <PanelPending label="Reading GPU-hours…" error={read.error} retry={() => refresh(n => n + 1)} />;
  const time = useTimeFormat();
  const busiest = u?.machines[0];
  const scope = u ? (u.all_workspaces ? "every workspace · you are a platform administrator" : "your workspace only") : "";
  return (
    <>
      {u && read.error && <Banner tone="warn">Showing the last reading. {read.error}</Banner>}
      <div className="cp-usage">
        <section className="card cp-usage-days" aria-label="GPU-hours allocated per day by workspace">
          <div className="cp-sec-head"><b>GPU-hours allocated per day by workspace</b><span className="spacer" />
            {u && <span className="label">{time(u.from, "date")} – {time(u.until, "date")} · today until {time(u.until, "time")}</span>}</div>
          {!u ? pending
            : !u.total_hours ? <EmptyState icon="bars" title={`No GPU time in the last ${plural(days, "day")}`}>Training, study and simulation runs that hold a GPU are counted from their start to their end.</EmptyState>
            : <><p className="label">Allocation: the time runs held a GPU slot, from start to end. Measured GPU use is on the right and on each machine.</p>
              <UsageChart u={u} />
              <div className="cp-legend">{u.workspaces.map(w => <span key={w}><i style={{ background: wsColor(u, w) }} />{wsLabel(w)}</span>)}<span><i className="weekend" />weekend</span></div></>}
        </section>
        <div className="cp-usage-tiles">
          <Stat k={`GPU-hours allocated · ${days} days`} v={u ? hours(u.total_hours) : "—"} u="h" d={u ? `${hours(u.total_hours / days)} h a day across ${u.machines.length} machine${u.machines.length === 1 ? "" : "s"}` : ""} />
          <Stat k="Measured GPU use while held" v={u?.busy_percent != null ? Math.round(u.busy_percent) + "%" : "—"} d={!u ? "" : u.sampled_hours ? `mean GPU use over ${hours(u.sampled_hours)} sampled h` : u.legacy_unverified_jobs ? "legacy intervals without verified samples" : "no telemetry while a run held a GPU"} />
          <Stat k="Held but idle" v={u ? hours(u.idle_hours) : "—"} u="h" d="runs holding a GPU below 5% use" />
          <Stat k="Busiest machine" v={busiest?.name ?? "—"} d={!u ? "" : busiest && u.total_hours ? `${hours(busiest.hours)} h · ${Math.round(busiest.hours / u.total_hours * 100)}% of all` : "no GPU time yet"} />
        </div>
      </div>
      <section className="card cp-usage-table" aria-label="By workspace and machine">
        <div className="cp-sec-head"><b>By workspace and machine</b><span className="spacer" /><span className="label">GPU-hours allocated{scope && " · " + scope}</span></div>
        {(!u || u.total_hours > 0) && <div className="table-scroll"><table className="data-table">
          <thead><tr><th>Workspace</th>{u?.machines.map(m => <th key={m.id} className="num">{m.name}</th>)}<th className="num">GPU-hours</th></tr></thead>
          <tbody>
            {!u && <tr><td className="loading-table-cell" colSpan={2}>{pending}</td></tr>}
            {u?.workspaces.map(w => {
              const row = u.cells.filter(c => c.workspace === w);
              return <tr key={w}><td><span className="cp-row"><i className="cp-swatch" style={{ background: wsColor(u, w) }} />{wsLabel(w)}</span></td>
                {u.machines.map(m => { const h = row.find(c => c.machine === m.id)?.hours; return <td key={m.id} className="num mono">{h ? hours(h) : <span className="label">—</span>}</td>; })}
                <td className="num mono"><b>{hours(row.reduce((a, c) => a + c.hours, 0))}</b></td></tr>;
            })}
            {u && u.workspaces.length > 1 && <tr className="cp-total"><td><b>All workspaces</b></td>{u.machines.map(m => <td key={m.id} className="num mono"><b>{hours(m.hours)}</b></td>)}
              <td className="num mono"><b className="tone-accent">{hours(u.total_hours)}</b></td></tr>}
          </tbody></table></div>}
        <span className="label">{u ? `Usage is kept for ${plural(u.retention_days, "day")}. A run counts from its start to its end on the GPU it holds; utilization comes from its machine's per-minute telemetry while the gateway runs.` : ""}</span>
      </section>
    </>
  );
}

// --- Placement rules -----------------------------------------------------------------------------------
/** The per-machine rules the Placement rules table edits. */
type MachineRule = Pick<Rules, "keep_free_gb" | "availability">;
/** A draft of the night window and scheduled kinds with the settings they were edited from. */
type GlobalRules = { base: ComputeState["config"]; night: NightWindow; scheduled: string[] };
/** A draft of one machine's rules with the machine as it was when the draft started. */
type MachineEdit = { base: Pick<Machine, "id" | "name" | "rules" | "revision">; rules: Rules };
/**
 * Unsaved placement rules: global settings and machines with edits. Every part keeps its base revision, so a
 * change on the server shows as a conflict instead of being overwritten. `focus` is the machine last edited.
 */
type RulesDraft = { settings?: GlobalRules; machines: Record<string, MachineEdit>; focus?: string };
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const hh = (h: number) => String(h).padStart(2, "0") + ":00";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Apply `update` to a machine's draft, starting one if needed; null when the result equals the saved rules. */
function editMachine(m: Machine, draft: MachineEdit | null, update: Partial<Rules>) {
  const base = draft?.base ?? {id:m.id, name:m.name, revision:m.revision, rules:m.rules};
  const rules = {...(draft?.rules ?? base.rules), ...update};
  return same(rules, base.rules) ? null : {base, rules};
}
/** Save a machine's rules against the revision its draft started from. */
function saveMachine({base, rules}: MachineEdit) {
  return manage({ action: "update", id: base.id, revision: base.revision, rules });
}
/** The draft, or null when it holds no edits. */
function pendingRules(draft: RulesDraft) {
  return draft.settings || Object.keys(draft.machines).length ? draft : null;
}
// A committed save can lose its response. Keep only edits the refreshed state did not confirm.
function reconcileRules(data: ComputeState, draft: RulesDraft) {
  const { settings, machines } = draft;
  const saved = settings && data.config.revision !== settings.base.revision &&
    same(settings.night, data.config.night_window) && same([...settings.scheduled].sort(), [...data.config.scheduled].sort());
  const pending = Object.entries(machines).filter(([id, edit]) => {
    const current = data.machines.find(m => m.id === id);
    return !current || current.revision === edit.base.revision || !same(current.rules, edit.rules);
  });
  if (!saved && pending.length === Object.keys(machines).length) return draft;
  return pendingRules({ ...draft, settings: saved ? undefined : settings, machines: Object.fromEntries(pending) });
}

/** Why the draft cannot be saved over the current state, or "" when every part still has its base revision. */
function rulesConflict(data: ComputeState, draft: RulesDraft) {
  if (draft.settings && draft.settings.base.revision !== data.config.revision) return "The global placement rules changed.";
  for (const {base} of Object.values(draft.machines)) {
    const current = data.machines.find(m => m.id === base.id);
    if (!current) return base.name + " is no longer registered.";
    if (current.revision !== base.revision) return "The rules for " + base.name + " changed.";
  }
  return "";
}

/** The largest GPU run a machine can take now: the freest GPU's memory after the per-GPU reserve. */
function largestRun(m: Machine, keepGb: number) {
  const gpus = m.status === "offline" ? [] : m.sample?.gpus ?? [];
  const best = gpus.map(g => ({ g, free: (g.memory_total ?? 0) - (g.memory_used ?? 0) - keepGb * GB })).sort((a, b) => b.free - a.free)[0];
  return best ? { ...best, free: Math.max(0, best.free) } : null;
}

/**
 * Discard and Save in the page header of the Placement rules tab. Save writes the global settings, then each
 * machine in turn; a failure stops there, names what was already saved, and hands back only the unsaved parts.
 */
function RulesActions({ draft, busy, setBusy, blocked, onFinish }: {
  draft: RulesDraft | null; busy: boolean; setBusy: (saving: boolean) => void; blocked: boolean;
  onFinish: (remaining: RulesDraft | null) => void;
}) {
  const toast = useToast();
  // A save that outlives the page must not touch its state or toast.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const save = async () => {
    if (!draft || busy || blocked) return;
    setBusy(true);
    const remaining = { ...draft, machines: { ...draft.machines } };
    const committed: string[] = [];
    try {
      const { settings } = draft;
      if (settings) {
        await saveSettings({ revision: settings.base.revision, night_window: settings.night, scheduled: settings.scheduled });
        delete remaining.settings;
        committed.push("global placement rules");
      }
      const edited = Object.values(draft.machines);
      for (const machine of edited) {
        if (!active.current) return;
        await saveMachine(machine);
        delete remaining.machines[machine.base.id];
        committed.push(machine.base.name);
      }
      if (!active.current) return;
      const one = edited.length === 1 ? edited[0] : null;
      toast({ tone: "success", title: one ? `Rules saved. ${one.base.name} keeps ${one.rules.keep_free_gb} GiB free per GPU.` : "Rules saved." });
    } catch (e) {
      if (!active.current) return;
      const message = e instanceof Error ? e.message : "The rules were not saved.";
      toast({ tone: "danger", title: committed.length ? `Saved ${committed.join(", ")}. ${message}` : message });
    } finally {
      if (active.current) {
        onFinish(pendingRules(remaining));
        setBusy(false);
      }
    }
  };
  return <>
    <button type="button" className="btn ghost" disabled={!draft || busy} onClick={() => onFinish(null)}>Discard</button>
    <button type="button" className="btn primary" disabled={!draft || busy || blocked} onClick={() => void save()}><Icon name="upload" size={15} />{busy ? "Saving…" : "Save rules"}</button>
  </>;
}

/** Seven rows of 24 hourly cells: inside the night window or not, with the gateway's current hour marked. */
function WeekGrid({ night, clock }: { night: NightWindow; clock: ComputeState["clock"] }) {
  const slots = Array.from({ length: 24 }, (_, h) => h);
  return (
    <div className="cp-week" role="group" aria-label="Hours in the night window, Monday to Sunday">
      {WEEKDAYS.map((name, d) => <div key={name} className="cp-week-row"><span className="label">{name}</span>
        <ChartInspector items={slots} className="cp-week-slots" label={name + " night window"}
          describe={h => `${name} ${hh(h)} gateway time · ${inNightWindow(night, d, h) ? "Inside" : "Outside"} night window`}>
          {slots.map(h => <i key={h} className={(inNightWindow(night, d, h) ? "on" : "") + (d === clock.weekday && h === clock.hour ? " now" : "")} />)}
        </ChartInspector>
      </div>)}
      <div className="cp-week-row hours"><span />{Array.from({ length: 24 }, (_, h) => <span key={h} className="mono label">{h % 4 === 0 ? String(h).padStart(2, "0") : ""}</span>)}</div>
    </div>
  );
}

const ruleColumns = <thead><tr><th>Machine</th><th>Accepts</th><th>Workspaces</th><th className="num">Jobs at once</th><th>Keep free per GPU</th><th>Availability</th><th className="num">Largest run now</th></tr></thead>;

/**
 * The Placement rules tab: the night window and the kinds DOZO schedules, the reporting settings from the project
 * profile, and a table of what each machine is for. An administrator edits the window, the scheduled kinds and
 * each registered machine's reserve and availability; the gateway's own machine is set by the deployment.
 * The table also shows the largest GPU run each machine can take now.
 */
function RulesView({ data, draft, setDraft, busy, pending }: { data: ComputeState | null; draft: RulesDraft | null; setDraft: (d: RulesDraft | null) => void; busy: boolean; pending: Pending }) {
  if (!data) return (
    <>
      <div className="cp-rules-top">
        <section className="card cp-night" aria-label="Night window"><div className="cp-sec-head"><b>Night window</b></div>{pending("Reading placement rules…")}</section>
        <section className="card cp-side cp-reporting" aria-label="Reporting"><div className="cp-sec-head"><b>Reporting</b></div>{pending("Reading placement rules…")}</section>
      </div>
      <section className="card cp-rules-table" aria-label="What each machine is for">
        <div className="cp-sec-head"><b>What each machine is for</b><span className="label">Study placement applies every rule</span></div>
        <div className="table-scroll"><table className="data-table">{ruleColumns}
          <tbody><tr><td colSpan={7}>{pending("Reading machines…")}</td></tr></tbody></table></div>
      </section>
    </>
  );
  const edit = data.can_manage;
  // Each resource starts its own draft at the first edit. Untouched resources keep following polls.
  const base = draft?.settings?.base ?? data.config;
  const night = draft?.settings?.night ?? base.night_window;
  const scheduled = draft?.settings?.scheduled ?? base.scheduled;
  function set(next: Partial<Pick<GlobalRules, "night" | "scheduled">>) {
    const values = {base, night, scheduled, ...next};
    const unchanged = same(values.night, base.night_window) && same([...values.scheduled].sort(), [...base.scheduled].sort());
    setDraft(pendingRules({machines:{}, ...draft, settings:unchanged ? undefined : values}));
  }
  const rule = (m: Machine) => draft?.machines[m.id]?.rules ?? m.rules;
  function setRule(m: Machine, update: Partial<MachineRule>) {
    const machines = {...draft?.machines};
    const next = editMachine(m, machines[m.id], update);
    if (next) machines[m.id] = next;
    else delete machines[m.id];
    setDraft(pendingRules({...draft, machines, focus:m.id}));
  }
  const inside = inNightWindow(night, data.clock.weekday, data.clock.hour);
  const c = data.config;
  // The machine whose fit is explained under the table: the last edited, else the first registered machine with a
  // GPU reading, else any machine with one.
  const focus = data.machines.find(m => m.id === draft?.focus) ?? data.machines.find(m => !m.builtin && largestRun(m, 0)) ?? data.machines.find(m => largestRun(m, 0));
  const fit = focus ? largestRun(focus, rule(focus).keep_free_gb) : null;
  const availability = (m: Machine) => ({ always: "Always", nights: "Nights and weekends", manual: "Only when chosen by name" })[rule(m).availability];
  return (
    <>
      <div className="cp-rules-top">
        <section className="card cp-night" aria-label="Night window">
          <div className="cp-sec-head"><b>Night window</b><span className="spacer" /><span className="label">project profile{edit ? " · saved changes are kept as an operator override" : ""}</span></div>
          <div className="cp-row cp-night-fields">
            {edit ? <>
              <label className="field"><span>Starts</span><Select disabled={busy} aria-label="Starts" value={night.start_hour} onValueChange={v => set({ night: { ...night, start_hour: +v } })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hh(h)}</option>)}</Select></label>
              <label className="field"><span>Ends</span><Select disabled={busy} aria-label="Ends" value={night.end_hour} onValueChange={v => set({ night: { ...night, end_hour: +v } })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hh(h)}</option>)}</Select></label>
              <div className="field"><span>Weekends</span><Segmented disabled={busy ? ["all", "nights"] : []} label="Weekends" value={night.weekends ? "all" : "nights"} onChange={v => set({ night: { ...night, weekends: v === "all" } })}
                options={[["all", "All day"], ["nights", "Nights only"]] as const} /></div></>
              : [["Starts", hh(night.start_hour)], ["Ends", hh(night.end_hour)], ["Weekends", night.weekends ? "all day" : "nights only"]].map(([k, v]) =>
                <span key={k}><span className="label">{k}</span> <b className="mono">{v}</b></span>)}
            <span className="spacer" />
            <span className={"chip" + (inside ? " ok" : "")}><Icon name="clock" size={11} />now {WEEKDAYS[data.clock.weekday]} {String(data.clock.hour).padStart(2, "0")}:{String(data.clock.minute).padStart(2, "0")} · {inside ? "inside" : "outside"}</span>
          </div>
          {night.start_hour === night.end_hour && <Banner tone="warn">The window needs different start and end hours.</Banner>}
          <WeekGrid night={night} clock={data.clock} />
          <span className="label">Machines marked <b>Nights and weekends</b> take new runs only inside the window, in gateway time. Running work is not stopped when it closes.</span>
          <div className="cp-row cp-scheduled"><span className="label">Scheduled by DOZO</span>
            {c.accepts.map(a => {
              const on = scheduled.includes(a), placeable = c.placed.includes(a);
              return edit && placeable ? <button key={a} type="button" disabled={busy} className="chip" aria-pressed={on} onClick={() => set({ scheduled: on ? scheduled.filter(x => x !== a) : [...scheduled, a] })}>
                {on && <Icon name="check" size={12} />}{acceptLabel[a] ?? a}</button>
                : <span key={a} className={"chip" + (on ? " ok" : "")} title={placeable ? undefined : "Started by hand; DOZO does not place this kind yet."}>{acceptLabel[a] ?? a}{on ? " · placed" : placeable ? "" : " · by hand"}</span>;
            })}</div>
        </section>
        <section className="card cp-side cp-reporting" aria-label="Reporting"><div className="cp-sec-head"><b>Reporting</b><span className="spacer" /><span className="label">project profile</span></div>
          <dl className="cp-dl">{([["Report interval", `${c.heartbeat_s} s`], ["Not answering after", `${c.offline_after_s} s`], ["Join code lifetime", `${Math.round(c.join_code_ttl_s / 60)} min`],
            ["History", `${Math.round(c.history_minutes / 60)} h · 1 point per minute`], ["Placed run may go silent", `${c.job_silence_s} s`],
            ["Largest upload", `${gb(c.max_upload_bytes, 0)} GiB`], ["Machine limit", String(c.max_machines)], ["Usage kept", plural(c.usage_retention_days, "day")]] as [string, string][])
            .map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="mono">{v}</dd></div>)}</dl></section>
      </div>
      <section className="card cp-rules-table" aria-label="What each machine is for">
        <div className="cp-sec-head"><b>What each machine is for</b><span className="label">Study placement applies every rule</span><span className="spacer" />
          <span className="chip">{data.machines.length} machine{data.machines.length === 1 ? "" : "s"}</span></div>
        <div className="table-scroll"><table className="data-table">
          {ruleColumns}
          <tbody>{data.machines.map(m => {
            const r = rule(m), can = edit && !m.builtin, run = largestRun(m, r.keep_free_gb);
            return <tr key={m.id} aria-selected={m.id === focus?.id}>
              <td><b>{m.name}</b></td>
              <td><div className="cp-chips">{m.rules.accepts.map(a => <span key={a} className={"chip" + (scheduled.includes(a) ? " is-scheduled" : "")}>{acceptLabel[a] ?? a}</span>)}</div></td>
              <td>{m.rules.workspaces === "all" ? "All" : m.rules.workspaces.join(", ")}</td>
              <td className="num mono">{m.rules.max_jobs}</td>
              <td>{can ? <span className="cp-row"><input disabled={busy} className="input mono cp-keep" type="number" min={0} max={1024} step={0.5} aria-label={`Keep free per GPU on ${m.name}, GiB`}
                value={r.keep_free_gb} onChange={e => setRule(m, { keep_free_gb: Math.max(0, +e.target.value || 0) })} /><span className="label">GiB</span></span>
                : <span className="mono">{r.keep_free_gb} GiB</span>}</td>
              <td>{m.builtin ? <span className="cp-row"><Icon name="lock" size={13} />Always · set by deployment</span>
                : can ? <Select disabled={busy} aria-label={`Availability of ${m.name}`} value={r.availability} onValueChange={v => setRule(m, { availability: v as Rules["availability"] })}>
                  <option value="always">Always</option><option value="nights">Nights and weekends</option><option value="manual">Only when chosen by name</option></Select>
                : <span className="cp-row">{availability(m)}{m.paused && <StatusBadge status="warning" label="Not taking new jobs" />}</span>}</td>
              <td className="num mono">{run ? `${gb(run.free)} GiB` : <span className="label">—</span>}</td>
            </tr>;
          })}</tbody></table></div>
        {focus && fit && <div className="cp-row cp-fit"><Icon name="memory" size={15} />
          <span>{focus.name} can take a GPU run of up to <b className="mono">{gb(fit.free)} GiB</b> now</span>
          <span className="mono label">{gb(fit.g.memory_total)} total − {gb(fit.g.memory_used)} in use − {rule(focus).keep_free_gb} kept free</span></div>}
        {!edit && <span className="label cp-fit">Platform administrators change these rules.</span>}
      </section>
    </>
  );
}

// --- Add a machine -------------------------------------------------------------------------------------
/**
 * The Add a machine dialog. The operator names the machine and picks its work; Create join command asks the
 * gateway for a one-time code and shows the command to run on the new machine, with a countdown to the code's
 * expiry. The dialog then watches the machine list and reports when a new machine with this name and kind reports.
 */
function AddMachine({ data, onClose }: { data: ComputeState; onClose: () => void }) {
  const [typedName, setName] = useState<string | null>(null);
  const [label, setLabel] = useState<Machine["kind"] | null>(null);
  const [work, setWork] = useState<string[] | null>(null);
  const { kinds } = data.config;
  const accepts = work ?? data.config.accepts.filter(a => a === "training" || a === "batch");
  const edgeOnly = accepts.length === 1 && accepts[0] === "edge";
  const kind = label ?? (edgeOnly && kinds.includes("edge") ? "edge" : kinds.includes("server") ? "server" : kinds[0]);
  // With edge inference chosen alone and no edge machine registered yet, the name defaults to the Onboard Computer's
  // site label, cut to 48 characters.
  const [workcellName] = useState(() => workcellConfigured && !data.machines.some(m => m.kind === "edge")
    ? Array.from(siteLabels.workcell).slice(0, 48).join("") : "");
  const name = typedName ?? (edgeOnly ? workcellName : "");
  const toggleWork = (a: string) => {
    // A first choice of edge inference replaces the training defaults, never an operator's explicit selections.
    if (!work && a === "edge") setWork(["edge"]);
    else setWork(accepts.includes(a) ? accepts.filter(x => x !== a) : [...accepts, a]);
  };
  const [maxJobs, setMaxJobs] = useState(1);
  const [keep, setKeep] = useState(2);
  const [join, setJoin] = useState<{ code: string; expires: number; known: Set<string> } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Re-render each second for the expiry countdown.
  const [, tick] = useState(0);
  useEffect(() => { if (!join) return; const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, [join]);
  // The join response lists existing IDs. A later report identifies a new machine, not which code it used.
  const reporting = join ? data.machines.find(m => !m.builtin && !join.known.has(m.id) && m.name === name.trim() && m.kind === kind && m.sample) : undefined;
  const create = async () => {
    if (busy || !name.trim() || !kind) return;
    setBusy(true); setError("");
    try {
      const rules = { accepts, workspaces: "all", max_jobs: maxJobs, keep_free_gb: keep, availability: "always" };
      const r = await manage<{ code: string; expires: number; machines: Machine[] }>({ action: "create_join", name: name.trim(), kind, rules });
      setJoin({ code: r.code, expires: r.expires, known: new Set(r.machines.map(m => m.id)) });
    } catch (e) { setError(e instanceof Error ? e.message : "The join code was not created."); }
    finally { setBusy(false); }
  };
  const origin = location.origin;
  // A gateway with its own release CA is trusted after the operator compares the CA fingerprint.
  const command = !join ? "" : data.ca_fingerprint
    ? [`curl -fsSk ${origin}/api/compute/agent/ca.pem -o dozo-ca.pem`,
       "openssl x509 -in dozo-ca.pem -noout -fingerprint -sha256",
       `curl -fsSL --cacert dozo-ca.pem ${origin}/api/compute/agent.py -o dozo-agent.py`,
       `python3 dozo-agent.py --server ${origin} --ca dozo-ca.pem --join ${join.code}`].join("\n")
    : `curl -fsSL ${origin}/api/compute/agent.py -o dozo-agent.py && python3 dozo-agent.py --server ${origin} --join ${join.code}`;
  const left = join ? Math.max(0, Math.round(join.expires - Date.now() / 1000)) : 0;
  return (
    <Dialog open wide={!!join} onClose={onClose} icon="chip" title="Add a machine"
      footer={join ? <button type="button" className="btn primary" onClick={onClose}>{reporting ? "Done" : "Close"}</button> : <>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="submit" form="cp-register" className="btn primary" disabled={busy || !name.trim() || !kind}>{busy ? "Creating…" : "Create join command"}</button></>}>
      <form id="cp-register" className="cp-add-form" onSubmit={e => { e.preventDefault(); if (!join) void create(); }}>
        {error && <Banner tone="danger">{error}</Banner>}
        {!join ? <>
          <span className="label">You’ll get a one-time command to run on the new machine. It needs Python 3 and access to this gateway.</span>
          <label className="field"><span>Name</span><input className="input" disabled={busy} value={name} onChange={e => setName(e.target.value)} placeholder="Lab workstation" maxLength={48} /></label>
          <div className="field"><span>Work</span><div className="cp-chips" role="group" aria-label="Work">{data.config.accepts.map(a =>
            <button key={a} type="button" disabled={busy} className="chip" aria-pressed={accepts.includes(a)} onClick={() => toggleWork(a)}>
              {accepts.includes(a) && <Icon name="check" size={12} />}{acceptLabel[a] ?? a}</button>)}</div>
            <span className="label">{edgeOnly ? "The agent reports this machine for edge inference. DOZO will skip it when placing studies." : scheduledNote(data, accepts)}</span>
          </div>
          <details>
            <summary>Machine label and limits</summary>
            <div className="cp-limits">
              <div className="field"><span>Machine label</span>
                <Select className="input" aria-label="Machine label" value={kind} disabled={busy} onValueChange={v => setLabel(v as Machine["kind"])}>
                  {kinds.map(k => <option key={k} value={k}>{kindLabel[k] ?? k}</option>)}
                </Select>
                <span className="label">For display only. Work choices control placement.</span>
              </div>
              <label className="field"><span>Jobs at once</span><input className="input mono" disabled={busy} type="number" min={1} max={64} value={maxJobs} onChange={e => setMaxJobs(+e.target.value || 1)} /></label>
              <label className="field"><span>Keep free per GPU (GiB)</span><input className="input mono" disabled={busy} type="number" min={0} max={1024} step="any" value={keep} onChange={e => setKeep(+e.target.value || 0)} /></label>
            </div>
          </details>
        </> : <>
          <div className="cp-steps"><span className="chip ok"><Icon name="check" size={12} />Join command created</span><Icon name="right" size={14} />
            <span className={"chip" + (reporting ? " ok" : " busy")}>{reporting ? <><Icon name="check" size={12} />{reporting.name} is reporting</> : <><Icon name="running" size={12} />Waiting for the machine</>}</span></div>
          <span className="label">Run this on the new machine. It downloads the agent from this gateway and joins once. Keep the agent running, for example as a systemd service.</span>
          <code className="cp-code mono" style={{ whiteSpace: "pre-wrap" }}>{command}</code>
          {data.ca_fingerprint && <span className="label">This gateway uses its own certificate authority. The second command must print
            <span className="mono"> SHA256 Fingerprint={data.ca_fingerprint}</span>. Stop if it differs.</span>}
          <div className="cp-row"><button type="button" className="btn sm" onClick={() => void navigator.clipboard?.writeText(command)}><Icon name="copy" size={14} />Copy</button>
            <span className="label">{left ? `The join code works once and expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.` : "The join code expired. Close and create a new one."}</span></div>
          <span className="label">A machine that cannot reach this address, such as a cloud pod, can use an SSH tunnel from {siteLabels.research} and pass its local end as <span className="mono">--server</span>.</span>
          {reporting && <Banner tone="success">Check that the agent printed this machine ID. <a href={href({ machine: reporting.id })} className="mono">{reporting.id}</a></Banner>}
        </>}
      </form>
    </Dialog>
  );
}
