// Compute: every machine that runs DOZO work, what each job holds now, the queue, and adding machines.
// Design: design/prototype/ComputeMachines, ComputeQueue, ComputeMachine, ComputeAdd and ComputeUsage boards.
import { useEffect, useMemo, useState } from "react";
import { Banner, Dialog, EmptyState, Icon, Segmented, StatusBadge, useToast } from "../ui";
import { LoadingState, PageLoading } from "../ui/LoadingState";
import { Select } from "../ui/Select";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { acceptLabel, ago, duration, GB, gb, inNightWindow, kindLabel, manage, pct, saveSettings, useCompute, useHistory, usagePath, useUsage,
  type ComputeState, type Gpu, type Job, type Machine, type NightWindow, type Point, type Rules, type Usage } from "./computeApi";
import "./compute.css";

type View = "machines" | "queue" | "usage" | "rules";
const VIEWS: View[] = ["machines", "queue", "usage", "rules"];
const params = () => new URLSearchParams(location.search);
const href = (p: Record<string, string>) => { const q = new URLSearchParams(p).toString(); return location.pathname + (q ? "?" + q : "") + "#compute"; };

function useLocation() {
  const [, set] = useState(location.href);
  useEffect(() => { const f = () => set(location.href); addEventListener("popstate", f); return () => removeEventListener("popstate", f); }, []);
}

const stateBadge = (m: Machine) => m.status === "online" ? <StatusBadge status="online" /> : m.status === "paused"
  ? <StatusBadge status="warning" label="Not taking new jobs" /> : <StatusBadge status="offline" label="Not answering" />;

export default function ComputePage() {
  useLocation();
  const [revision, setRevision] = useState(0);
  const read = useCompute(revision);
  const [adding, setAdding] = useState(false);
  const [days, setDays] = useState<"7" | "14" | "30">("14");
  const [draft, setDraft] = useState<RulesDraft | null>(null);
  const p = params();
  const view: View = VIEWS.find(v => v === p.get("view")) ?? "machines";
  const machineId = p.get("machine");
  const data = read.data;
  const dirty = !!data && !!draft && changed(data, draft);
  useDraftNavigationGuard(dirty, "Discard the unsaved placement rules?", next => new URLSearchParams(next.search).get("view") === "rules");
  if (!data) return read.error ? <div className="page"><header className="page-header"><h1>Compute</h1></header><Banner tone="danger">{read.error}</Banner></div>
    : <PageLoading title="Compute" />;
  const machine = machineId ? data.machines.find(m => m.id === machineId) : undefined;
  const running = data.jobs.filter(j => j.state === "running" || j.state === "starting");
  const waiting = data.jobs.filter(j => j.state === "queued");
  return (
    <div className="page cp-page">
      <header className="page-header cp-head">
        {machine && <a className="icon-btn bordered btn" href={href({})} aria-label="Back to machines"><Icon name="left" /></a>}
        <span className="cp-mark" aria-hidden="true"><Icon name="chip" size={22} /></span>
        <div className="page-title"><h1>{machine ? machine.name : "Compute"}</h1>
          <span className="label">{machine ? `${kindLabel[machine.kind]}${machine.hardware.hostname ? " · " + machine.hardware.hostname : ""}` : "Every machine that runs DOZO work, what each job is using now, and what waits for a GPU."}</span></div>
        <span className="spacer" />
        {view === "usage" && !machine && <>
          <Segmented label="Window" value={days} onChange={setDays} options={[["7", "7 days"], ["14", "14 days"], ["30", "30 days"]] as const} />
          <a className="btn" href={usagePath(+days, true)} download><Icon name="download" size={15} />Export CSV</a></>}
        {view === "rules" && !machine && data.can_manage && <RulesActions data={data} draft={draft} dirty={dirty}
          onDiscard={() => setDraft(null)} onSaved={() => { setDraft(null); setRevision(r => r + 1); }} onFailed={() => setRevision(r => r + 1)} />}
        {data.can_manage && !machine && (view === "machines" || view === "queue") && <HoldButton on={data.hold.on} onChanged={() => setRevision(r => r + 1)} />}
        {data.can_manage && !machine && (view === "machines" || view === "queue") && <button type="button" className="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={16} />Add a machine</button>}
      </header>
      {read.error && <Banner tone="warn">Showing the last reading. {read.error}</Banner>}
      {data.hold.on && <Banner tone="warn">New jobs are held on every registered machine{data.hold.by ? ` (held by ${data.hold.by} ${data.hold.at ? ago(data.now - data.hold.at) + " ago" : ""})` : ""}. Running jobs continue; studies can still run on the Simulation Computer.</Banner>}
      {!machine && <nav className="line-tabs" aria-label="Compute">
        <a href={href({})} role="tab" aria-selected={view === "machines"} aria-current={view === "machines" ? "page" : undefined}>Machines <span className="mono label">{data.machines.length}</span></a>
        <a href={href({ view: "queue" })} role="tab" aria-selected={view === "queue"} aria-current={view === "queue" ? "page" : undefined}>Queue <span className="mono label">{running.length} running · {waiting.length} waiting</span></a>
        <a href={href({ view: "usage" })} role="tab" aria-selected={view === "usage"} aria-current={view === "usage" ? "page" : undefined}>Usage <span className="mono label">{days} d</span></a>
        <a href={href({ view: "rules" })} role="tab" aria-selected={view === "rules"} aria-current={view === "rules" ? "page" : undefined}>Placement rules</a>
      </nav>}
      {machineId && !machine && <Banner tone="warn">This machine is no longer registered. <a href={href({})}>Show all machines</a></Banner>}
      {machine ? <MachineDetail machine={machine} data={data} onChanged={() => setRevision(r => r + 1)} />
        : view === "queue" ? <QueueView data={data} /> : view === "usage" ? <UsageView days={+days} />
        : view === "rules" ? <RulesView data={data} draft={draft} setDraft={setDraft} /> : <MachinesView data={data} onAdd={() => setAdding(true)} />}
      {adding && <AddMachine data={data} onClose={() => { setAdding(false); setRevision(r => r + 1); }} />}
    </div>
  );
}

function gpuHolder(m: Machine, g: Gpu, jobs: Job[]) {
  const procs = m.sample?.processes.filter(p => p.gpu_index === g.index) ?? [];
  if (!procs.length) return null;
  const job = procs.map(p => p.job && jobs.find(j => j.id === p.job)).find(Boolean) as Job | undefined;
  return job ? job.title : procs.map(p => p.label || p.name).filter(Boolean).join(", ") || `${procs.length} processes`;
}

function Meter({ used, total, tone = "accent" }: { used: number | null; total: number | null; tone?: string }) {
  return <span className={"cp-meter tone-" + tone}><i style={{ width: pct(used, total) + "%" }} /></span>;
}

function GpuRow({ m, g, jobs, compact = false }: { m: Machine; g: Gpu; jobs: Job[]; compact?: boolean }) {
  const holder = gpuHolder(m, g, jobs);
  const name = m.hardware.gpus?.find(x => x.index === g.index)?.name ?? (g.shared_memory ? "Integrated GPU" : "GPU");
  return (
    <div className={"cp-gpu" + (compact ? " compact" : "")}>
      <div className="cp-gpu-name">{!compact && <b>{m.name}</b>}<span className={compact ? "" : "label"}>{compact ? <b>GPU {g.index ?? 0}</b> : `${name} · GPU ${g.index ?? 0}`}</span>{compact && <span className="label">{name}</span>}</div>
      <div className="cp-gpu-use">
        <span className={"chip" + (holder ? " busy" : "")}>{holder ? <><Icon name="running" size={12} />{holder}</> : "Idle"}</span>
        <Meter used={g.memory_used} total={g.memory_total} tone={holder ? "accent" : "neutral"} />
        <span className="mono label">{gb(g.memory_used)} / {gb(g.memory_total, 0)} GB{g.shared_memory ? " · shared with the CPU" : ""}</span>
      </div>
      <div className="cp-num"><span className="mono">{g.util ?? "—"}%</span><span className="label">util</span></div>
      <div className="cp-num"><span className="mono">{g.temperature != null ? Math.round(g.temperature) + "°C" : "—"}</span><span className="label">{g.power != null ? Math.round(g.power) + " W" : "—"}</span></div>
    </div>
  );
}

function MachinesView({ data, onAdd }: { data: ComputeState; onAdd: () => void }) {
  const online = data.machines.filter(m => m.status !== "offline");
  const gpus = online.flatMap(m => (m.sample?.gpus ?? []).map(g => ({ m, g })));
  const busy = gpus.filter(({ m, g }) => (m.sample?.processes ?? []).some(p => p.gpu_index === g.index)).length;
  const used = gpus.reduce((a, { g }) => a + (g.shared_memory ? 0 : g.memory_used ?? 0), 0);
  const total = gpus.reduce((a, { g }) => a + (g.shared_memory ? 0 : g.memory_total ?? 0), 0);
  const running = data.jobs.filter(j => j.state === "running");
  const waiting = data.jobs.filter(j => j.state === "queued");
  const offline = data.machines.filter(m => m.status === "offline");
  const edge = data.machines.some(m => m.kind === "edge");
  return (
    <>
      <section className="cp-stats">
        <Stat k="GPUs busy" v={`${busy} / ${gpus.length}`} d={gpus.length ? (busy === gpus.length ? "Every GPU is running work" : `${gpus.length - busy} free`) : "No GPU reported"} tone={busy && busy === gpus.length ? "warn" : undefined} />
        <Stat k="GPU memory" v={gb(used)} u={`of ${gb(total, 0)} GB`} d="dedicated memory in use" />
        <Stat k="Running" v={String(running.length)} u="jobs" d={running.slice(0, 2).map(j => j.kind).join(" · ") || "nothing running"} tone="accent" />
        <Stat k="Waiting" v={String(waiting.length)} u="jobs" d={waiting[0] ? `next: ${waiting[0].title}` : "the queue is empty"} />
        <Stat k="Machines" v={String(data.machines.length - offline.length)} u={`online of ${data.machines.length}`} d={offline[0] ? `${offline[0].name} is not answering` : "every machine answers"} tone={offline.length ? "danger" : "success"} />
      </section>
      <section className="card cp-now" aria-label="Every GPU, now">
        <div className="cp-sec-head"><b>Every GPU, now</b><span className="label">memory held by each job · utilization · temperature and power</span></div>
        {gpus.length ? gpus.map(({ m, g }) => <GpuRow key={m.id + g.index} m={m} g={g} jobs={data.jobs} />)
          : <p className="label">No machine reports a GPU yet.</p>}
      </section>
      <div className="cp-sec-head"><b>Machines</b><span className="mono label">{data.machines.length} registered</span></div>
      <section className="cp-grid">
        {data.machines.map(m => <MachineCard key={m.id} m={m} jobs={data.jobs} now={data.now} />)}
        {!edge && <div className="card cp-hint"><Icon name="info" size={16} /><span>The Onboard Computer reports its GPU once the agent runs on it. Add it as an edge device; it is never given training work.</span></div>}
        {data.can_manage && <button type="button" className="card cp-add" onClick={onAdd}>
          <span className="cp-add-mark"><Icon name="plus" size={20} /></span>
          <span><b>Add a machine</b><span className="label">A GPU server or workstation, a cloud pod, or a Jetson. The agent reports GPUs, processes, memory and disk every few seconds.</span></span></button>}
      </section>
    </>
  );
}

function Stat({ k, v, u, d, tone }: { k: string; v: string; u?: string; d: string; tone?: string }) {
  return <div className="card cp-stat"><span className="label">{k}</span><span className={"cp-stat-v" + (tone ? " tone-" + tone : "")}><span className="mono">{v}</span>{u && <span>{u}</span>}</span><span className="label">{d}</span></div>;
}

function MachineCard({ m, jobs, now }: { m: Machine; jobs: Job[]; now: number }) {
  const s = m.sample;
  const disk = s?.disks[0];
  const tags = [m.hardware.gpus?.length ? `${m.hardware.gpus.length} × ${m.hardware.gpus[0].name}` : null, m.hardware.os, m.hardware.driver && `Driver ${m.hardware.driver}`, m.hardware.cuda && `CUDA ${m.hardware.cuda}`].filter(Boolean);
  return (
    <a className={"card cp-machine" + (m.status === "offline" ? " offline" : "")} href={href({ machine: m.id })}>
      <div className="cp-machine-head"><span className="cp-mark sm"><Icon name="chip" size={18} /></span>
        <div><div className="cp-row"><b>{m.name}</b>{stateBadge(m)}</div><span className="label">{kindLabel[m.kind]}{m.builtin ? " · runs this gateway" : ""}{m.hardware.hostname ? " · " + m.hardware.hostname : ""}</span></div></div>
      {tags.length > 0 && <div className="cp-tags">{tags.map(t => <span key={t} className="fmt">{t}</span>)}</div>}
      {m.status === "offline" ? <Banner tone="danger">{m.last_seen ? `Not answering since ${ago(now - m.last_seen)}.` : "Has not reported yet."} New jobs skip this machine until it answers.</Banner>
        : (s?.gpus ?? []).map(g => <GpuRow key={g.index} m={m} g={g} jobs={jobs} compact />)}
      <div className="cp-facts">
        <Fact k="CPU" v={s?.cpu_percent != null ? `${Math.round(s.cpu_percent)}%${m.hardware.cpu_count ? ` of ${m.hardware.cpu_count}` : ""}` : "—"} p={s?.cpu_percent ?? 0} />
        <Fact k="Memory" v={s?.memory_total ? `${gb(s.memory_used, 0)} / ${gb(s.memory_total, 0)} GB` : "—"} p={pct(s?.memory_used, s?.memory_total)} />
        <Fact k={`Disk ${disk?.path ?? ""}`} v={disk?.total ? `${Math.round(pct(disk.used, disk.total))}% of ${gb(disk.total, 0)} GB` : "—"} p={pct(disk?.used, disk?.total)} />
        <Fact k="Last report" v={m.last_seen ? ago(now - m.last_seen) : "never"} p={m.status === "online" ? 100 : 0} />
      </div>
      <div className="cp-accepts"><span className="label">For</span>{m.rules.accepts.map(a => <span key={a} className="chip">{acceptLabel[a] ?? a}</span>)}</div>
    </a>
  );
}

function Fact({ k, v, p }: { k: string; v: string; p: number }) {
  return <div className="cp-fact"><span className="label">{k}</span><span className="mono">{v}</span><span className="cp-meter thin"><i style={{ width: p + "%" }} /></span></div>;
}

// --- Queue ---------------------------------------------------------------------------------------------
const SPAN_H = 12;

function Lane({ m, jobs, now }: { m: Machine; jobs: Job[]; now: number }) {
  const points = useHistory(m.id);
  const from = now - SPAN_H * 3600;
  const x = (t: number) => Math.max(0, Math.min(100, ((t - from) / (SPAN_H * 3600)) * 100));
  const util = (p: Point) => { const g = Object.values(p.gpus).map(v => v.util).filter((v): v is number => v != null); return g.length ? g.reduce((a, b) => a + b, 0) / g.length : null; };
  const pts = (points ?? []).filter(p => p.t >= from).map(p => [x(p.t), util(p)] as const).filter(([, u]) => u != null) as [number, number][];
  const path = pts.length > 1 ? "M" + pts.map(([px, u]) => `${px.toFixed(2)} ${(40 - u * 0.36).toFixed(2)}`).join(" L") + ` L${pts[pts.length - 1][0]} 40 L${pts[0][0]} 40 Z` : "";
  const mine = jobs.filter(j => j.machine === m.id && (j.started_at || j.created_at));
  return (
    <div className="cp-lane">
      <div className="cp-lane-name"><b>{m.name}</b><span className="label">{(m.sample?.gpus.length ?? 0) || "no"} GPU{m.sample?.gpus.length === 1 ? "" : "s"}</span></div>
      <div className="cp-lane-track">
        {path && <svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><path d={path} /></svg>}
        {mine.map(j => {
          const a = x(j.started_at ?? j.created_at ?? now), b = x(j.finished_at ?? now);
          return <span key={(j.id ?? j.title) + a} className={"cp-block k-" + j.kind.toLowerCase() + (j.state === "queued" ? " waiting" : "")}
            style={{ left: a + "%", width: Math.max(1.5, b - a) + "%" }} title={j.title}>{j.title}</span>;
        })}
      </div>
    </div>
  );
}

function QueueView({ data }: { data: ComputeState }) {
  const [selected, setSelected] = useState<number>(0);
  const [filter, setFilter] = useState<"all" | "running" | "waiting">("all");
  const rows = data.jobs.filter(j => filter === "all" || (filter === "running" ? j.state === "running" : j.state === "queued"));
  const job = rows[selected] ?? rows[0];
  const ticks = Array.from({ length: 5 }, (_, i) => SPAN_H - i * 3);
  return (
    <>
      <section className="card cp-timeline" aria-label="Last 12 hours">
        <div className="cp-sec-head"><b>Last {SPAN_H} hours</b><span className="label">blocks are DOZO jobs · the shaded line is GPU utilization</span></div>
        <div className="cp-ticks"><span />{<div>{ticks.map(h => <span key={h} style={{ left: ((SPAN_H - h) / SPAN_H) * 100 + "%" }}>{h ? `−${h} h` : "now"}</span>)}</div>}</div>
        {data.machines.map(m => <Lane key={m.id} m={m} jobs={data.jobs} now={data.now} />)}
      </section>
      <div className="cp-queue">
        <section className="card cp-jobs">
          <div className="cp-sec-head"><b>Jobs</b><span className="mono label">{data.jobs.length} in the last day</span><span className="spacer" />
            <Segmented label="Show" value={filter} onChange={v => { setFilter(v); setSelected(0); }} options={[["all", "All"], ["running", "Running"], ["waiting", "Waiting"]] as const} /></div>
          {!rows.length ? <EmptyState icon="queue" title="No jobs">Training runs, studies and simulations appear here while they run or wait, and for a day after they end.</EmptyState> : (
            <div role="table" aria-label="Jobs" className="cp-table">
              <div role="row" className="cp-tr head"><span role="columnheader">Job</span><span role="columnheader">Needs</span><span role="columnheader">Runs on</span><span role="columnheader">State</span><span role="columnheader">Time</span></div>
              {rows.map((j, i) => (
                <button type="button" role="row" key={(j.id ?? "x") + i} className={"cp-tr" + (j === job ? " sel" : "")} onClick={() => setSelected(i)}>
                  <span role="cell" className="cp-job"><b>{j.title}</b><span className="cp-row"><span className={"chip k-" + j.kind.toLowerCase()}>{j.kind}</span><span className="label">{j.workspace === "other" ? "another workspace" : [j.workspace, j.owner].filter(Boolean).join(" · ")}</span></span></span>
                  <span role="cell" className="mono cp-small">{j.requests.gpus ? `${j.requests.gpus} GPU` : "CPU"}{j.requests.note && <span className="label">{j.requests.note}</span>}</span>
                  <span role="cell" className="cp-small">{(data.machines.find(m => m.id === j.machine)?.name ?? j.machine) || "Not placed yet"}{j.gpu_index != null && <span className="label">GPU {j.gpu_index}</span>}</span>
                  <span role="cell" className="cp-small"><StatusBadge status={j.state === "starting" ? "running" : j.state} />{j.position ? <span className="label">{j.position === 1 ? "next" : `#${j.position} in line`}</span> : j.progress?.total ? <span className="mono label">{j.progress.done} / {j.progress.total}</span> : null}</span>
                  <span role="cell" className="mono label cp-small">{j.started_at ? duration((j.finished_at ?? data.now) - j.started_at) : j.created_at ? "waiting " + duration(data.now - j.created_at) : "—"}</span>
                </button>))}
            </div>)}
        </section>
        {job && <JobPanel job={job} data={data} />}
      </div>
      <section className="card cp-rules">
        {[["filter", "One queue per kind of work", "Training, studies, VLA runs and simulations keep their own queues and rules. This page shows them together with the machine each one holds."],
          ["lock", "Simulations hold the GPU alone", "An Isaac Sim preview or a sealed trial takes an exclusive lease on the Simulation Computer's GPU and waits until it is free."],
          ["flow", "Studies keep their own allowance", "One active run per study and workspace. A CPU study runs with the GPU hidden, beside GPU work."],
          ["chip", "Registered machines take study runs", "DOZO places study phases on a registered machine that has room under its rules. Other jobs you start there yourself appear as processes."]].map(([ic, t, d]) =>
          <div key={t}><Icon name={ic as "lock"} size={18} /><b>{t}</b><span className="label">{d}</span></div>)}
      </section>
    </>
  );
}

function JobPanel({ job, data }: { job: Job; data: ComputeState }) {
  const m = data.machines.find(x => x.id === job.machine);
  const procs = m?.sample?.processes.filter(p => job.id && p.job === job.id) ?? [];
  const progress = job.progress?.total ? (job.progress.done ?? 0) / job.progress.total * 100 : null;
  return (
    <aside className="card cp-panel" aria-label="Selected job">
      <div className="cp-row"><span className={"chip k-" + job.kind.toLowerCase()}>{job.kind}</span><StatusBadge status={job.state === "starting" ? "running" : job.state} /></div>
      <b className="cp-panel-title">{job.title}</b>
      <span className="label">{job.workspace === "other" ? "Another workspace" : [job.workspace, job.owner].filter(Boolean).join(" · ") || "Lab queue"}{job.created_at ? ` · queued ${ago(data.now - job.created_at)}` : ""}</span>
      {progress != null && <div className="cp-progress"><div className="cp-row"><span className="label">{job.progress?.stage ?? "Progress"}</span><span className="mono">{job.progress?.done} / {job.progress?.total}</span></div><span className="cp-meter"><i style={{ width: progress + "%" }} /></span></div>}
      <dl className="cp-dl">
        <div><dt>Needs</dt><dd>{job.requests.gpus ? `${job.requests.gpus} GPU` : "CPU only"}{job.requests.note ? ` · ${job.requests.note}` : ""}</dd></div>
        <div><dt>Runs on</dt><dd>{(m?.name ?? job.machine) || "Not placed yet"}{job.gpu_index != null ? ` · GPU ${job.gpu_index}` : ""}</dd></div>
        <div><dt>GPU memory held</dt><dd className="mono">{procs.length ? gb(procs.reduce((a, p) => a + (p.memory_used ?? 0), 0)) + " GB" : "—"}</dd></div>
        <div><dt>Started</dt><dd>{job.started_at ? ago(data.now - job.started_at) : "not yet"}</dd></div>
      </dl>
      {procs.length > 0 && <div className="cp-procs">{procs.map(p => <span key={p.pid} className="mono label">PID {p.pid} · GPU {p.gpu_index} · {gb(p.memory_used)} GB</span>)}</div>}
      {job.href && <a className="btn sm" href={job.href}>Open {job.kind === "Study" ? "study run" : job.kind === "Simulation" ? "run history" : "training run"} <Icon name="right" size={13} /></a>}
      <span className="label">Cancel or retry from the job's own page, where its rules apply.</span>
    </aside>
  );
}

// --- Machine detail ------------------------------------------------------------------------------------
function Chart({ title, unit, points, pick, max = 100 }: { title: string; unit: string; points: Point[]; pick: (p: Point) => (number | null)[]; max?: number }) {
  const series = points.length ? pick(points[0]).map((_, i) => points.map(p => pick(p)[i])) : [];
  const n = points.length;
  return (
    <div className="cp-chart"><div className="cp-row"><b>{title}</b><span className="spacer" /><span className="label">{unit}</span></div>
      {n < 2 ? <p className="label cp-chart-empty">History starts when the gateway starts and fills one point per minute.</p> :
        <svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={title}>
          {series.map((vals, i) => <path key={i} className={"s" + (i % 3)} d={"M" + vals.map((v, k) => `${(k / (n - 1) * 100).toFixed(2)} ${(39 - Math.min(1, (v ?? 0) / max) * 37).toFixed(2)}`).join(" L")} />)}
        </svg>}
      <div className="cp-row mono label"><span>{n > 1 ? "−" + duration(points[n - 1].t - points[0].t) : ""}</span><span className="spacer" /><span>now</span></div></div>
  );
}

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
  const version = (m.hardware.agent ?? "0.0").split(".").map(Number);
  const runsStudies = version[0] > 0 || version[1] >= 2;
  return [
    ["Reporting", m.status !== "offline", m.status === "offline" ? `No report for ${m.last_seen ? ago(data.now - m.last_seen) : "ever"}.` : `Every ${data.config.heartbeat_s} s.`],
    ["Agent", m.builtin || runsStudies, m.builtin ? "Built into the gateway." : runsStudies ? `Version ${m.hardware.agent}; runs placed study phases.` : `Version ${m.hardware.agent ?? "unknown"} only reports. Download the agent again to run studies.`],
    ["Python", !!m.hardware.python || m.builtin, m.hardware.python ? `Python ${m.hardware.python}. Recipes also need their packages, such as NumPy.` : m.builtin ? "The gateway's interpreter." : "Not reported by this agent version."],
    ["Disk", free == null || free >= 0.1, free == null ? "Not reported." : `${Math.round(free * 100)}% of ${gb(disk!.total, 0)} GB free on ${disk!.path}${free < 0.1 ? ". Studies copy their files here; free some space." : "."}`],
  ];
}

function MachineDetail({ machine: m, data, onChanged }: { machine: Machine; data: ComputeState; onChanged: () => void }) {
  const points = useHistory(m.id) ?? [];
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const gpuKeys = useMemo(() => (m.sample?.gpus ?? []).map(g => String(g.index ?? 0)), [m.sample?.gpus]);
  const totalMem = m.sample?.gpus[0]?.memory_total ?? 1;
  const act = async (body: Record<string, unknown>, done: string) => {
    setBusy(true);
    try { await manage(body); toast({ tone: "success", title: done }); onChanged(); if (body.action === "remove") location.assign(href({})); }
    catch (e) { toast({ tone: "danger", title: e instanceof Error ? e.message : "The change was not saved." }); }
    finally { setBusy(false); setConfirm(false); }
  };
  const jobsHere = data.jobs.filter(j => j.machine === m.id && (j.state === "running" || j.state === "starting"));
  return (
    <div className="cp-detail">
      <div className="cp-row">{stateBadge(m)}<span className="label">{m.last_seen ? "last report " + ago(data.now - m.last_seen) : "no report yet"}</span><span className="spacer" />
        {data.can_manage && !m.builtin && <>
          <button type="button" className="btn" disabled={busy} onClick={() => act({ action: "pause", id: m.id, revision: m.revision, paused: !m.paused }, m.paused ? "The machine takes new jobs again." : "The machine takes no new jobs.")}>
            <Icon name={m.paused ? "play" : "pause"} size={15} />{m.paused ? "Take new jobs" : "Stop taking new jobs"}</button>
          {confirm ? <button type="button" className="btn danger" disabled={busy} onClick={() => act({ action: "remove", id: m.id, confirmation: m.id }, "Machine removed. Its key no longer works.")}>Confirm removal</button>
            : <button type="button" className="btn danger-outline" disabled={busy} onClick={() => setConfirm(true)}>Remove</button>}</>}
      </div>
      <div className="cp-detail-grid">
        <div className="cp-col">
          <section className="card cp-charts">
            <Chart title="GPU utilization" unit="% per GPU" points={points} pick={p => gpuKeys.map(k => p.gpus[k]?.util ?? null)} />
            <Chart title="GPU memory" unit={`% of ${gb(totalMem, 0)} GB`} points={points} pick={p => gpuKeys.map(k => (p.gpus[k]?.mem ?? 0) / totalMem * 100)} />
            <Chart title="Temperature" unit="°C" points={points} pick={p => gpuKeys.map(k => p.gpus[k]?.temp ?? null)} max={100} />
            <Chart title="CPU" unit="%" points={points} pick={p => [p.cpu]} />
          </section>
          <section className="card cp-procs-card"><div className="cp-sec-head"><b>Processes on the GPUs</b><span className="label">reported every {data.config.heartbeat_s} s · names only, never command lines</span></div>
            {!m.sample?.processes.length ? <p className="label">No process holds a GPU.</p> : m.sample.processes.map(p => {
              const job = p.job ? data.jobs.find(j => j.id === p.job) : undefined;
              return <div key={p.pid} className="cp-proc"><span className="mono">{p.pid}</span><span>GPU {p.gpu_index ?? "—"}</span><span>{job ? <a href={job.href ?? "#"}>{job.title}</a> : p.label || p.name}</span><span className="mono">{gb(p.memory_used)} GB</span></div>;
            })}
            {jobsHere.length > 0 && <span className="label">DOZO jobs here: {jobsHere.map(j => j.title).join(" · ")}</span>}
          </section>
        </div>
        <div className="cp-col">
          <section className="card cp-side"><b>Hardware</b>
            <dl className="cp-dl">{([["Host", m.hardware.hostname], ["System", m.hardware.os], ["CPU", m.hardware.cpu_model && `${m.hardware.cpu_model}${m.hardware.cpu_count ? ` · ${m.hardware.cpu_count} threads` : ""}`],
              ["Memory", m.hardware.memory_total && gb(m.hardware.memory_total, 0) + " GB"], ["GPUs", m.hardware.gpus?.map(g => g.name).join(", ") || (m.hardware.jetson ? "Jetson integrated GPU" : null)],
              ["Driver · CUDA", [m.hardware.driver, m.hardware.cuda].filter(Boolean).join(" · ")], ["Agent", m.builtin ? "built into the gateway" : m.hardware.agent]] as [string, string | null | undefined][])
              .map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || "—"}</dd></div>)}</dl></section>
          <section className="card cp-side"><b>Health</b>
            <ul className="cp-health">{health(m, data).map(([k, ok, note]) => (
              <li key={k}><Icon name={ok ? "check" : "warn"} size={14} className={ok ? "ok" : "warn"} /><span><b>{k}</b><span className="label">{note}</span></span></li>))}</ul>
            {m.status === "offline" && !m.builtin && <>
              <span className="label">The agent keeps its key, so starting it again reconnects the machine:</span>
              <code className="cp-code mono">python3 dozo-agent.py --server {location.origin}</code>
              <div className="cp-row"><button type="button" className="btn sm" onClick={() => void navigator.clipboard?.writeText(`python3 dozo-agent.py --server ${location.origin}`)}><Icon name="copy" size={14} />Copy</button></div></>}
          </section>
          <RulesCard m={m} data={data} onChanged={onChanged} />
          {!m.builtin && <section className="card cp-side"><b>Registration</b><dl className="cp-dl">
            <div><dt>Machine ID</dt><dd className="mono">{m.id}</dd></div>
            {m.created_by && <div><dt>Added by</dt><dd>{m.created_by}</dd></div>}
            {m.created_at && <div><dt>Added</dt><dd>{new Date(m.created_at * 1000).toLocaleString()}</dd></div>}</dl>
            <span className="label">Removing the machine deletes its key, so its agent can no longer report.</span></section>}
        </div>
      </div>
    </div>
  );
}

/** DOZO places only the scheduled kinds; the others record what the machine is for. */
function scheduledNote(data: ComputeState, accepts: string[]) {
  const placed = accepts.filter(a => data.config.scheduled.includes(a)).map(a => acceptLabel[a] ?? a);
  const listed = accepts.filter(a => !data.config.scheduled.includes(a)).map(a => acceptLabel[a] ?? a);
  return [placed.length ? `DOZO places ${placed.join(", ")} here, within the workspaces, jobs at once, availability and memory to keep free.`
    : `DOZO places only ${data.config.scheduled.map(a => acceptLabel[a] ?? a).join(", ")}; add it to schedule runs here.`,
    listed.length ? `${listed.join(", ")} ${listed.length === 1 ? "is" : "are"} recorded for planning; start that work yourself.` : ""].filter(Boolean).join(" ");
}

function RulesCard({ m, data, onChanged }: { m: Machine; data: ComputeState; onChanged: () => void }) {
  const [draft, setDraft] = useState<Rules | null>(null);
  const toast = useToast();
  const r = draft ?? m.rules;
  const editable = data.can_manage && !m.builtin;
  const save = async () => {
    try { await manage({ action: "update", id: m.id, revision: m.revision, rules: r }); toast({ tone: "success", title: "Rules saved." }); setDraft(null); onChanged(); }
    catch (e) { toast({ tone: "danger", title: e instanceof Error ? e.message : "The rules were not saved." }); }
  };
  return (
    <section className="card cp-side"><b>What this machine is for</b>
      <div className="cp-chips">{data.config.accepts.map(a => {
        const on = r.accepts.includes(a);
        return editable ? <button key={a} type="button" className="chip" aria-pressed={on} onClick={() => setDraft({ ...r, accepts: on ? r.accepts.filter(x => x !== a) : [...r.accepts, a] })}>{on && <Icon name="check" size={12} />}{acceptLabel[a] ?? a}{data.config.scheduled.includes(a) && <span className="cp-placed">placed</span>}</button>
          : on ? <span key={a} className="chip">{acceptLabel[a] ?? a}{data.config.scheduled.includes(a) && <span className="cp-placed">placed</span>}</span> : null;
      })}</div>
      <dl className="cp-dl">
        <div><dt>Workspaces</dt><dd>{r.workspaces === "all" ? "All workspaces" : r.workspaces.join(", ")}</dd></div>
        <div><dt>Jobs at once</dt><dd>{r.max_jobs}</dd></div>
        <div><dt>Keep free per GPU</dt><dd>{r.keep_free_gb} GB</dd></div>
        <div><dt>Available</dt><dd>{{ always: "Always",
          nights: `Nights${data.config.night_window.weekends ? " and weekends" : ""} (${String(data.config.night_window.start_hour).padStart(2, "0")}:00–${String(data.config.night_window.end_hour).padStart(2, "0")}:00)`,
          manual: "Only when chosen by name" }[r.availability]}</dd></div></dl>
      {r.note && <span className="label">{r.note}</span>}
      <span className="label">{scheduledNote(data, r.accepts)}</span>
      {draft && <div className="cp-row"><span className="spacer" /><button type="button" className="btn sm" onClick={() => setDraft(null)}>Discard</button><button type="button" className="btn sm primary" onClick={() => void save()}>Save rules</button></div>}
    </section>
  );
}

// --- Usage ---------------------------------------------------------------------------------------------
const wsLabel = (w: string) => w || "No workspace";
const wsColor = (u: Usage, w: string) => w ? `var(--series-${(u.workspaces.filter(Boolean).indexOf(w) % 6) + 1})` : "var(--series-base)";
const hours = (h: number) => h >= 100 ? h.toFixed(0) : h.toFixed(1);
/** The top of a four-step axis: a step of 1, 2, 2.5 or 5 times a power of ten. */
const niceMax = (v: number) => { const raw = Math.max(v, 1) / 4, p = 10 ** Math.floor(Math.log10(raw)); return ([1, 2, 2.5, 5, 10].find(m => m * p >= raw) ?? 10) * p * 4; };
const dayOf = (date: string) => new Date(date + "T00:00");

function UsageChart({ u }: { u: Usage }) {
  const W = 680, H = 210, L = 36, R = 6, T = 14, B = 32;
  const totals = u.days.map(d => Object.values(d.hours).reduce((a, b) => a + b, 0));
  const max = niceMax(Math.max(...totals, 0));
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const bw = (W - L - R) / u.days.length;
  const fmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  return (
    <svg className="cp-usage-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`GPU-hours per day by workspace, ${u.window_days} days`}>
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
            return <rect key={ws} x={x + bw * 0.18} y={top} width={w} height={Math.max(0, bottom - top - 1)} rx={2} style={{ fill: wsColor(u, ws) }}>
              <title>{`${fmt.format(day)} · ${wsLabel(ws)} · ${v.toFixed(1)} GPU-hours`}</title></rect>;
          })}
          {(i === 0 || i === u.days.length - 1) && totals[i] > 0 && <text className="total" x={x + bw / 2} y={y(totals[i]) - 5} textAnchor="middle">{Math.round(totals[i])}</text>}
          {(u.days.length <= 14 || (u.days.length - 1 - i) % 2 === 0) && <>
            <text x={x + bw / 2} y={H - B + 14} textAnchor="middle">{day.getDate()}</text>
            <text x={x + bw / 2} y={H - B + 26} textAnchor="middle" className="wd">{"MTWTFSS"[(day.getDay() + 6) % 7]}</text></>}
        </g>;
      })}
    </svg>
  );
}

function UsageView({ days }: { days: number }) {
  const read = useUsage(days);
  const u = read.data;
  const fmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const busiest = u?.machines[0];
  const scope = u ? (u.all_workspaces ? "every workspace · you are a platform administrator" : "your workspace only") : "";
  return (
    <>
      {read.error && <Banner tone={u ? "warn" : "danger"}>{u ? "Showing the last reading. " : ""}{read.error}</Banner>}
      <div className="cp-usage">
        <section className="card cp-usage-days" aria-label="GPU-hours per day by workspace">
          <div className="cp-sec-head"><b>GPU-hours per day by workspace</b><span className="spacer" />
            {u && <span className="label">{fmt.format(new Date(u.from * 1000))} – {fmt.format(new Date(u.until * 1000))} · today until {time.format(new Date(u.until * 1000))}</span>}</div>
          {!u ? <LoadingState label="Reading GPU-hours…" />
            : !u.total_hours ? <EmptyState icon="bars" title={`No GPU time in the last ${days} days`}>Training, study and simulation runs that hold a GPU are counted from their start to their end.</EmptyState>
            : <><UsageChart u={u} />
              <div className="cp-legend">{u.workspaces.map(w => <span key={w}><i style={{ background: wsColor(u, w) }} />{wsLabel(w)}</span>)}<span><i className="weekend" />weekend</span></div></>}
        </section>
        <div className="cp-usage-tiles">
          <Stat k={`GPU-hours · ${days} days`} v={u ? hours(u.total_hours) : "—"} u="h" d={u ? `${hours(u.total_hours / days)} h a day across ${u.machines.length} machine${u.machines.length === 1 ? "" : "s"}` : "reading"} />
          <Stat k="Utilization while held" v={u?.busy_percent != null ? Math.round(u.busy_percent) + "%" : "—"} d={u && u.sampled_hours ? `mean GPU use over ${hours(u.sampled_hours)} sampled h` : u?.legacy_unverified_jobs ? "legacy intervals without verified samples" : "no telemetry while a run held a GPU"} />
          <Stat k="Held but idle" v={u ? hours(u.idle_hours) : "—"} u="h" d="runs holding a GPU below 5% use" />
          <Stat k="Busiest machine" v={busiest?.name ?? "—"} d={busiest && u ? `${hours(busiest.hours)} h · ${Math.round(busiest.hours / u.total_hours * 100)}% of all` : "no GPU time yet"} />
        </div>
      </div>
      <section className="card cp-usage-table" aria-label="By workspace and machine">
        <div className="cp-sec-head"><b>By workspace and machine</b><span className="spacer" /><span className="label">GPU-hours · {scope}</span></div>
        {u && u.total_hours > 0 && <div className="table-scroll"><table className="data-table">
          <thead><tr><th>Workspace</th>{u.machines.map(m => <th key={m.id} className="num">{m.name}</th>)}<th className="num">GPU-hours</th></tr></thead>
          <tbody>
            {u.workspaces.map(w => {
              const row = u.cells.filter(c => c.workspace === w);
              return <tr key={w}><td><span className="cp-row"><i className="cp-swatch" style={{ background: wsColor(u, w) }} />{wsLabel(w)}</span></td>
                {u.machines.map(m => { const h = row.find(c => c.machine === m.id)?.hours; return <td key={m.id} className="num mono">{h ? hours(h) : <span className="label">—</span>}</td>; })}
                <td className="num mono"><b>{hours(row.reduce((a, c) => a + c.hours, 0))}</b></td></tr>;
            })}
            {u.workspaces.length > 1 && <tr className="cp-total"><td><b>All workspaces</b></td>{u.machines.map(m => <td key={m.id} className="num mono"><b>{hours(m.hours)}</b></td>)}
              <td className="num mono"><b className="tone-accent">{hours(u.total_hours)}</b></td></tr>}
          </tbody></table></div>}
        <span className="label">{u ? `Usage is kept for ${u.retention_days} days. A run counts from its start to its end on the GPU it holds; utilization comes from its machine's per-minute telemetry while the gateway runs.` : ""}</span>
      </section>
    </>
  );
}

// --- Placement rules -----------------------------------------------------------------------------------
type MachineRule = Pick<Rules, "keep_free_gb" | "availability">;
type RulesDraft = { night: NightWindow; scheduled: string[]; machines: Record<string, MachineRule>; focus?: string };
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const hh = (h: number) => String(h).padStart(2, "0") + ":00";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const settingsChanged = (data: ComputeState, d: RulesDraft) => !same(d.night, data.config.night_window) || !same([...d.scheduled].sort(), [...data.config.scheduled].sort());
const machineChanges = (data: ComputeState, d: RulesDraft) => data.machines.filter(m => !m.builtin && d.machines[m.id]
  && (d.machines[m.id].keep_free_gb !== m.rules.keep_free_gb || d.machines[m.id].availability !== m.rules.availability));
const changed = (data: ComputeState, d: RulesDraft) => settingsChanged(data, d) || machineChanges(data, d).length > 0;
const initial = (data: ComputeState): RulesDraft => ({ night: data.config.night_window, scheduled: data.config.scheduled, machines: {} });

/** The largest GPU run a machine can take now: the freest GPU's memory after the per-GPU reserve. */
function largestRun(m: Machine, keepGb: number) {
  const gpus = m.status === "offline" ? [] : m.sample?.gpus ?? [];
  const best = gpus.map(g => ({ g, free: (g.memory_total ?? 0) - (g.memory_used ?? 0) - keepGb * GB })).sort((a, b) => b.free - a.free)[0];
  return best ? { ...best, free: Math.max(0, best.free) } : null;
}

function RulesActions({ data, draft, dirty, onDiscard, onSaved, onFailed }: { data: ComputeState; draft: RulesDraft | null; dirty: boolean;
  onDiscard: () => void; onSaved: () => void; onFailed: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      if (settingsChanged(data, draft)) await saveSettings({ revision: data.config.revision, night_window: draft.night, scheduled: draft.scheduled });
      const edited = machineChanges(data, draft);
      for (const m of edited) await manage({ action: "update", id: m.id, revision: m.revision, rules: { ...m.rules, ...draft.machines[m.id] } });
      const one = edited.length === 1 ? edited[0] : null;
      toast({ tone: "success", title: one ? `Rules saved. ${one.name} keeps ${draft.machines[one.id].keep_free_gb} GB free per GPU.` : "Rules saved." });
      onSaved();
    } catch (e) { toast({ tone: "danger", title: e instanceof Error ? e.message : "The rules were not saved." }); onFailed(); }
    finally { setBusy(false); }
  };
  return <>
    <button type="button" className="btn ghost" disabled={!dirty || busy} onClick={onDiscard}>Discard</button>
    <button type="button" className="btn primary" disabled={!dirty || busy} onClick={() => void save()}><Icon name="upload" size={15} />{busy ? "Saving…" : "Save rules"}</button>
  </>;
}

function WeekGrid({ night, clock }: { night: NightWindow; clock: ComputeState["clock"] }) {
  return (
    <div className="cp-week" role="img" aria-label="Hours in the night window, Monday to Sunday">
      {WEEKDAYS.map((name, d) => <div key={name} className="cp-week-row"><span className="label">{name}</span>
        {Array.from({ length: 24 }, (_, h) => <i key={h} className={(inNightWindow(night, d, h) ? "on" : "") + (d === clock.weekday && h === clock.hour ? " now" : "")} />)}</div>)}
      <div className="cp-week-row hours"><span />{Array.from({ length: 24 }, (_, h) => <span key={h} className="mono label">{h % 4 === 0 ? String(h).padStart(2, "0") : ""}</span>)}</div>
    </div>
  );
}

function RulesView({ data, draft, setDraft }: { data: ComputeState; draft: RulesDraft | null; setDraft: (d: RulesDraft) => void }) {
  const edit = data.can_manage;
  const d = draft ?? initial(data);
  const night = d.night;
  const set = (next: Partial<RulesDraft>) => setDraft({ ...d, ...next });
  const rule = (m: Machine): MachineRule => d.machines[m.id] ?? { keep_free_gb: m.rules.keep_free_gb, availability: m.rules.availability };
  const setRule = (m: Machine, r: Partial<MachineRule>) => set({ machines: { ...d.machines, [m.id]: { ...rule(m), ...r } }, focus: m.id });
  const inside = inNightWindow(night, data.clock.weekday, data.clock.hour);
  const c = data.config;
  const focus = data.machines.find(m => m.id === d.focus) ?? data.machines.find(m => !m.builtin && largestRun(m, 0)) ?? data.machines.find(m => largestRun(m, 0));
  const fit = focus ? largestRun(focus, rule(focus).keep_free_gb) : null;
  const availability = (m: Machine) => ({ always: "Always", nights: "Nights and weekends", manual: "Only when chosen by name" })[rule(m).availability];
  return (
    <>
      <div className="cp-rules-top">
        <section className="card cp-night" aria-label="Night window">
          <div className="cp-sec-head"><b>Night window</b><span className="spacer" /><span className="label">project profile{edit ? " · saved changes are kept as an operator override" : ""}</span></div>
          <div className="cp-row cp-night-fields">
            {edit ? <>
              <label className="field"><span>Starts</span><Select aria-label="Starts" value={night.start_hour} onValueChange={v => set({ night: { ...night, start_hour: +v } })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hh(h)}</option>)}</Select></label>
              <label className="field"><span>Ends</span><Select aria-label="Ends" value={night.end_hour} onValueChange={v => set({ night: { ...night, end_hour: +v } })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hh(h)}</option>)}</Select></label>
              <div className="field"><span>Weekends</span><Segmented label="Weekends" value={night.weekends ? "all" : "nights"} onChange={v => set({ night: { ...night, weekends: v === "all" } })}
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
              const on = d.scheduled.includes(a), placeable = c.placed.includes(a);
              return edit && placeable ? <button key={a} type="button" className="chip" aria-pressed={on} onClick={() => set({ scheduled: on ? d.scheduled.filter(x => x !== a) : [...d.scheduled, a] })}>
                {on && <Icon name="check" size={12} />}{acceptLabel[a] ?? a}</button>
                : <span key={a} className={"chip" + (on ? " ok" : "")} title={placeable ? undefined : "Started by hand; DOZO does not place this kind yet."}>{acceptLabel[a] ?? a}{on ? " · placed" : placeable ? "" : " · by hand"}</span>;
            })}</div>
        </section>
        <section className="card cp-side cp-reporting" aria-label="Reporting"><div className="cp-sec-head"><b>Reporting</b><span className="spacer" /><span className="label">project profile</span></div>
          <dl className="cp-dl">{([["Report interval", `${c.heartbeat_s} s`], ["Not answering after", `${c.offline_after_s} s`], ["Join code lifetime", `${Math.round(c.join_code_ttl_s / 60)} min`],
            ["History", `${Math.round(c.history_minutes / 60)} h · 1 point per minute`], ["Placed run may go silent", `${c.job_silence_s} s`],
            ["Largest upload", `${gb(c.max_upload_bytes, 0)} GB`], ["Machine limit", String(c.max_machines)], ["Usage kept", `${c.usage_retention_days} days`]] as [string, string][])
            .map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="mono">{v}</dd></div>)}</dl></section>
      </div>
      <section className="card cp-rules-table" aria-label="What each machine is for">
        <div className="cp-sec-head"><b>What each machine is for</b><span className="label">Study placement applies every rule</span><span className="spacer" />
          <span className="chip">{data.machines.length} machine{data.machines.length === 1 ? "" : "s"}</span></div>
        <div className="table-scroll"><table className="data-table">
          <thead><tr><th>Machine</th><th>Accepts</th><th>Workspaces</th><th className="num">Jobs at once</th><th>Keep free per GPU</th><th>Availability</th><th className="num">Largest run now</th></tr></thead>
          <tbody>{data.machines.map(m => {
            const r = rule(m), can = edit && !m.builtin, run = largestRun(m, r.keep_free_gb);
            return <tr key={m.id} aria-selected={m.id === focus?.id}>
              <td><b>{m.name}</b></td>
              <td><div className="cp-chips">{m.rules.accepts.map(a => <span key={a} className={"chip" + (d.scheduled.includes(a) ? " k-study" : "")}>{acceptLabel[a] ?? a}</span>)}</div></td>
              <td>{m.rules.workspaces === "all" ? "All" : m.rules.workspaces.join(", ")}</td>
              <td className="num mono">{m.rules.max_jobs}</td>
              <td>{can ? <span className="cp-row"><input className="input mono cp-keep" type="number" min={0} max={1024} step={0.5} aria-label={`Keep free per GPU on ${m.name}, GB`}
                value={r.keep_free_gb} onChange={e => setRule(m, { keep_free_gb: Math.max(0, +e.target.value || 0) })} /><span className="label">GB</span></span>
                : <span className="mono">{r.keep_free_gb} GB</span>}</td>
              <td>{m.builtin ? <span className="cp-row"><Icon name="lock" size={13} />Always · set by deployment</span>
                : can ? <Select aria-label={`Availability of ${m.name}`} value={r.availability} onValueChange={v => setRule(m, { availability: v as Rules["availability"] })}>
                  <option value="always">Always</option><option value="nights">Nights and weekends</option><option value="manual">Only when chosen by name</option></Select>
                : <span className="cp-row">{availability(m)}{m.paused && <StatusBadge status="warning" label="Not taking new jobs" />}</span>}</td>
              <td className="num mono">{run ? `${gb(run.free)} GB` : <span className="label">—</span>}</td>
            </tr>;
          })}</tbody></table></div>
        {focus && fit && <div className="cp-row cp-fit"><Icon name="memory" size={15} />
          <span>{focus.name} can take a GPU run of up to <b className="mono">{gb(fit.free)} GB</b> now</span>
          <span className="mono label">{gb(fit.g.memory_total)} total − {gb(fit.g.memory_used)} in use − {rule(focus).keep_free_gb} kept free</span></div>}
        {!edit && <span className="label cp-fit">Platform administrators change these rules.</span>}
      </section>
    </>
  );
}

// --- Add a machine -------------------------------------------------------------------------------------
function AddMachine({ data, onClose }: { data: ComputeState; onClose: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Machine["kind"]>("server");
  const [accepts, setAccepts] = useState<string[]>(["training", "batch"]);
  const [maxJobs, setMaxJobs] = useState(1);
  const [keep, setKeep] = useState(2);
  const [join, setJoin] = useState<{ code: string; expires: number; known: Set<string> } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  useEffect(() => { if (!join) return; const t = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(t); }, [join]);
  const joined = join ? data.machines.find(m => !m.builtin && !join.known.has(m.id)) : undefined;
  const create = async () => {
    setBusy(true); setError("");
    try {
      const rules = { accepts: kind === "edge" ? ["edge"] : accepts, workspaces: "all", max_jobs: maxJobs, keep_free_gb: keep, availability: "always" };
      const r = await manage<{ code: string; expires: number }>({ action: "create_join", name: name.trim(), kind, rules });
      setJoin({ code: r.code, expires: r.expires, known: new Set(data.machines.map(m => m.id)) });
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
    <Dialog open wide onClose={onClose} icon="chip" title="Add a machine" subtitle="Nothing runs on the machine until its agent reports. The agent only reaches out to this gateway and never runs commands it receives."
      footer={join ? <button type="button" className="btn primary" onClick={onClose}>{joined ? "Done" : "Close"}</button> : <>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => void create()}>{busy ? "Creating…" : "Create join command"}</button></>}>
      <div className="cp-add-form">
        {error && <Banner tone="danger">{error}</Banner>}
        {!join ? <>
          <label className="field"><span>Name</span><input className="input" value={name} onChange={e => setName(e.target.value)} placeholder="RunPod pod" maxLength={48} /></label>
          <div className="field"><span>Kind</span><Segmented label="Kind" value={kind} onChange={setKind} options={[["server", "GPU server or workstation"], ["cloud", "Cloud GPU pod"], ["edge", "Jetson or edge device"]] as const} /></div>
          {kind !== "edge" && <div className="field"><span>For</span><div className="cp-chips">{data.config.accepts.filter(a => a !== "edge").map(a =>
            <button key={a} type="button" className="chip" aria-pressed={accepts.includes(a)} onClick={() => setAccepts(s => s.includes(a) ? s.filter(x => x !== a) : [...s, a])}>{accepts.includes(a) && <Icon name="check" size={12} />}{acceptLabel[a]}</button>)}</div></div>}
          {kind !== "edge" && <span className="label">{scheduledNote(data, accepts)}</span>}
          {kind === "edge" && <span className="label">Edge devices are shown for monitoring and edge inference. They are never given training work.</span>}
          <div className="cp-two"><label className="field"><span>Jobs at once</span><input className="input mono" type="number" min={1} max={64} value={maxJobs} onChange={e => setMaxJobs(+e.target.value || 1)} /></label>
            <label className="field"><span>Keep free per GPU (GB)</span><input className="input mono" type="number" min={0} max={1024} value={keep} onChange={e => setKeep(+e.target.value || 0)} /></label></div>
        </> : <>
          <div className="cp-steps"><span className="chip ok"><Icon name="check" size={12} />Join command created</span><Icon name="right" size={14} />
            <span className={"chip" + (joined ? " ok" : " busy")}>{joined ? <><Icon name="check" size={12} />{joined.name} joined</> : <><Icon name="running" size={12} />Waiting for the machine</>}</span></div>
          <span className="label">Run this on the new machine. It downloads the agent from this gateway and joins once. Keep the agent running, for example as a systemd service.</span>
          <code className="cp-code mono" style={{ whiteSpace: "pre-wrap" }}>{command}</code>
          {data.ca_fingerprint && <span className="label">This gateway uses its own certificate authority. The second command must print
            <span className="mono"> SHA256 Fingerprint={data.ca_fingerprint}</span>. Stop if it differs.</span>}
          <div className="cp-row"><button type="button" className="btn sm" onClick={() => void navigator.clipboard?.writeText(command)}><Icon name="copy" size={14} />Copy</button>
            <span className="label">{left ? `The join code works once and expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.` : "The join code expired. Close and create a new one."}</span></div>
          <span className="label">A machine that cannot reach this address, such as a cloud pod, can use an SSH tunnel from the Simulation Computer and pass its local end as <span className="mono">--server</span>.</span>
          {joined && <Banner tone="success">{joined.name} reports {joined.sample?.gpus.length ?? 0} GPU{joined.sample?.gpus.length === 1 ? "" : "s"}. <a href={href({ machine: joined.id })}>Open it</a></Banner>}
        </>}
      </div>
    </Dialog>
  );
}
