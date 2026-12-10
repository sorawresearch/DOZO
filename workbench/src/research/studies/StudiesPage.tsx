// Registered studies: choose a study, run its phases in order and read each saved report.
// Design: design/prototype/Studies.dc.html and StudyRun.dc.html.
import { useEffect, useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, EmptyState, Icon, Segmented, StatusBadge } from "../../ui";
import { LoadingState, LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
import { timestamp } from "../api";
import { linesPath, type RsiLine } from "../rsi/api";
import { CompareRuns } from "./CompareRuns";
import { StudyRegistry } from "./StudyRegistry";
import { StudyRun } from "./StudyRun";
import { SweepPanel } from "./SweepPanel";
import {
  active,
  catalogPath,
  createSweep,
  pending,
  duration,
  launchRun,
  parseParameter,
  phaseParameters,
  readParam,
  reasons,
  runPath,
  runsPath,
  writeParams,
  type Catalog,
  type Parameter,
  type Phase,
  type Run,
  type RunDetail,
  type Study,
  type StudyMachine,
  type Sweep,
} from "./api";
import "./studies.css";

const DISCARD = "Discard the parameters you entered for this run?";
const onStudies = (next: URL, current: URL) => next.pathname === current.pathname && next.hash === current.hash;
const short = (id: string) => id.slice(-8);

type Mode = "one" | "sweep";

/** Promoted revisions of the workspace's readable RSI lines, each line's current revision first. */
function revisionOptions(lines: RsiLine[]) {
  return lines.filter((line) => !line.integrity_error).flatMap((line) => {
    const mine = line.revisions.filter((r) => !r.superseded)
      .sort((a, b) => Number(b.id === line.current) - Number(a.id === line.current));
    return mine.map((r) => ({
      id: r.id,
      label: `${line.title ?? line.id} · ${r.kind} g${r.generation} · ${r.id.slice(8, 20)}${r.id === line.current ? " (current)" : ""}`,
    }));
  });
}

/** Split a sweep field into values; each one is checked like a single field. */
function parseList(spec: Parameter, text: string) {
  const parts = text.split(",").map((t) => t.trim()).filter((t) => t !== "");
  if (!parts.length) return { values: [] as (number | string)[], problem: "Enter at least one value." };
  const values: (number | string)[] = [];
  for (const part of parts) {
    const one = parseParameter(spec, part);
    if (one.problem) return { values, problem: `${part}: ${one.problem}` };
    if (values.includes(one.value!)) return { values, problem: `${part} is listed twice.` };
    values.push(one.value!);
  }
  return { values, problem: undefined };
}

function LaunchForm({
  study,
  phase,
  runs,
  revision,
  writable,
  busyStudy,
  setDirty,
  close,
  launched,
  sweepStarted,
  machines,
  maxSweepRuns,
  initial,
}: {
  machines: StudyMachine[];
  study: Study;
  phase: Phase;
  runs: Run[];
  revision: string;
  writable: boolean;
  busyStudy: boolean;
  setDirty: (dirty: boolean) => void;
  close: () => void;
  launched: (run: Run) => void;
  sweepStarted: (sweep: Sweep) => void;
  maxSweepRuns: number;
  /** Parameter values of a run to repeat. */
  initial?: Record<string, string>;
}) {
  const parameters = phaseParameters(study, phase.id);
  const defaults = Object.fromEntries(parameters.map((p) => [p.name, String(p.default)]));
  const start = { ...defaults, ...Object.fromEntries(Object.entries(initial ?? {}).filter(([k]) => k in defaults)) };
  const candidates = (needed: string) => runs.filter((r) => r.phase === needed && r.state === "completed");
  const [values, setValues] = useState<Record<string, string>>(start);
  const [parents, setParents] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<Mode>("one");
  const [placement, setPlacement] = useState("local");
  // An RSI revision is a file on the research host, so such a study runs there.
  const rsiInput = parameters.some((p) => p.type === "rsi_revision");
  const rsiLines = usePoll<{ lines: RsiLine[] }>(rsiInput ? linesPath : null, site.ui.library_poll_ms);
  const rsiOptions = revisionOptions(rsiLines.data?.lines ?? []);
  const rsiNote = rsiLines.unavailable ? "RSI is not installed." : rsiLines.error ? "Revisions could not be read."
    : !rsiLines.data ? "Reading the RSI revisions…" : rsiOptions.length === 0 ? "No promoted revision in this workspace." : "";
  const rsiName = parameters.find((p) => p.type === "rsi_revision")?.name ?? "";
  const rsiShown = rsiOptions.some((o) => o.id === values[rsiName]) || !values[rsiName] ? rsiOptions
    : [...rsiOptions, { id: values[rsiName], label: values[rsiName].slice(8, 20) + " (not available)" }];
  const [queue, setQueue] = useState(false);
  const [parallel, setParallel] = useState("2");
  const [stopAfter, setStopAfter] = useState("0");
  const fit = (m: StudyMachine) => m.studies[study.id] ?? { available: false, auto: false, reason: "Reload the study catalog." };
  const anyFree = machines.some((m) => fit(m).auto);
  const memory = (m: StudyMachine) =>
    m.gpu_memory.map((g) => `GPU ${g.index ?? 0} ${g.used_gb} of ${g.total_gb} GB used`).join(" · ") || "No GPU";
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const sweep = mode === "sweep";
  const parsed = parameters.map((p) => ({ spec: p, ...parseParameter(p, values[p.name] ?? "") }));
  const lists = parameters.map((p) => ({ spec: p, ...parseList(p, values[p.name] ?? "") }));
  const varied = lists.filter((l) => l.values.length > 1);
  const count = lists.reduce((n, l) => n * Math.max(1, l.values.length), 1);
  const parallelN = Number(parallel), stopN = Number(stopAfter);
  const sweepProblem = !sweep ? "" : !varied.length ? "List two or more values for at least one parameter."
    : count > maxSweepRuns ? `A sweep starts at most ${maxSweepRuns} runs; this one would start ${count}.`
    : !Number.isInteger(parallelN) || parallelN < 1 || parallelN > 16 ? "Runs at once is 1 to 16."
    : !Number.isInteger(stopN) || stopN < 0 ? "Stop after 0 (never) or more failures." : "";
  // Until the operator picks one, a required phase uses its latest completed run.
  const chosen = Object.fromEntries(
    phase.requires.map((needed) => {
      const options = candidates(needed);
      const pick = options.some((r) => r.id === parents[needed]) ? parents[needed] : (options[0]?.id ?? "");
      return [needed, pick];
    }),
  );
  const missing = phase.requires.filter((needed) => !chosen[needed]);
  // A prefilled run is not a draft until the operator changes something.
  const dirty = parameters.some((p) => values[p.name] !== start[p.name]) || Object.keys(parents).length > 0 || placement !== "local" || sweep;
  useEffect(() => {
    setDirty(dirty && !busy);
    return () => setDirty(false);
  }, [dirty, busy, setDirty]);
  useDraftNavigationGuard(dirty && !busy, DISCARD, onStudies);
  const invalid = (sweep ? lists.some((l) => l.problem) || !!sweepProblem : parsed.some((p) => p.problem)) || missing.length > 0;
  const blockedByActive = !sweep && busyStudy && !queue;
  const title = (id: string) => study.phases.find((p) => p.id === id)?.title ?? id;
  function switchMode(next: Mode) {
    setMode(next);
    setPlacement(next === "sweep" && machines.length ? "spread" : "local");
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || invalid || !writable || blockedByActive) return;
    setBusy(true);
    setProblem("");
    try {
      if (sweep) {
        const vary = Object.fromEntries(varied.map((l) => [l.spec.name, l.values]));
        const fixed = Object.fromEntries(lists.filter((l) => l.values.length === 1).map((l) => [l.spec.name, l.values[0]]));
        sweepStarted(await createSweep(revision, { study_id: study.id, phase: phase.id, params: fixed, parents: chosen, placement, vary,
          max_parallel: parallelN, stop_after_failures: stopN }));
      } else {
        launched(await launchRun(revision, { study_id: study.id, phase: phase.id, params: Object.fromEntries(parsed.map((p) => [p.spec.name, p.value!])),
          parents: chosen, placement: rsiInput ? "local" : placement, queue }));
      }
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  }
  const placements = [
    ...(sweep && machines.length ? [{ id: "spread", title: "Spread over free machines", note: "Registered machines that can take a run, then this host. The rest wait in the queue.", ok: true }] : []),
    { id: "local", title: "Simulation Computer", note: study.needs_gpu ? "This host's GPU, one study at a time" : "This host, with the GPU hidden", ok: true },
    ...(!sweep ? [{ id: "auto", title: "Any free machine", note: anyFree ? "The least busy registered machine that accepts studies" : "No registered machine can take it now", ok: anyFree }] : []),
    ...machines.map((m) => ({ id: m.id, title: m.name, ok: fit(m).available,
      note: fit(m).reason ?? [study.needs_gpu ? memory(m) : `${m.gpus} GPU${m.gpus === 1 ? "" : "s"}`,
        `${m.active} of ${m.max_jobs} jobs`, `${Math.round(m.load)}% busy`,
        m.availability === "manual" ? "only when chosen by name" : ""].filter(Boolean).join(" · ") })),
  ];
  return (
    <form className="card study-launch" onSubmit={(e) => void submit(e)} aria-label={"Run " + phase.title}>
      <div className="study-row">
        <h3>Run phase · {phase.title}</h3>
        <span className="spacer" />
        <Segmented label="Run mode" value={mode} onChange={switchMode} options={[["one", "One run"], ["sweep", "Sweep"]] as const} disabled={rsiInput ? ["sweep"] : []} />
      </div>
      {rsiInput && <p className="label">A sweep cannot take an RSI revision. Launch each run on its own.</p>}
      <p className="label">{sweep
        ? "A sweep starts one run per combination of the listed values. Each run is ordinary: its own parameters, parents, machine and files."
        : "Seeds are ordinary parameters. The platform adds no randomness of its own."}</p>
      {phase.requires.map((needed) => {
        const options = candidates(needed);
        return (
          <fieldset className="study-parents" key={needed}>
            <legend className="study-sec">Build on {title(needed)}</legend>
            {options.length === 0 ? (
              <span className="field-error">Complete a {title(needed)} run in this workspace first.</span>
            ) : (
              <div role="radiogroup" aria-label={title(needed) + " run to build on"}>
                {options.map((r, index) => (
                  <label key={r.id} className="study-parent" data-on={chosen[needed] === r.id || undefined}>
                    <input type="radio" name={"parent-" + needed} value={r.id} checked={chosen[needed] === r.id}
                      onChange={() => setParents((current) => ({ ...current, [needed]: r.id }))} />
                    <span><span>{title(needed)} · <span className="mono">{short(r.id)}</span></span>
                      <span className="label">completed {timestamp(r.finished_at)}{index === 0 ? " · latest" : ""}</span></span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>
        );
      })}
      {rsiInput && <p className="label">RSI inputs run on the research host.</p>}
      {!rsiInput && (machines.length > 0 || sweep) && (
        <fieldset className="study-parents">
          <legend className="study-sec">Run on</legend>
          <div role="radiogroup" aria-label="Run on">
            {placements.map((o) => (
              <label key={o.id} className="study-parent" data-on={placement === o.id || undefined} aria-disabled={!o.ok || undefined}>
                <input type="radio" name="placement" value={o.id} checked={placement === o.id} disabled={!o.ok}
                  onChange={() => setPlacement(o.id)} />
                <span><span>{o.title}</span><span className="label">{o.note}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {parameters.length === 0 && <p className="label">This phase takes no parameters.</p>}
      <div className="study-params">
        {parameters.map((spec, index) => {
          const issue = sweep ? lists[index].problem : parsed[index].problem;
          const listed = lists[index].values.length;
          return (
            <label className="study-param" key={spec.name}>
              <span className="study-param-head">
                <b className="mono">{spec.name}</b>
                <span className="label">
                  {spec.type === "int" || spec.type === "float" ? spec.min + " – " + spec.max : spec.type === "rsi_revision" ? "RSI revision" : spec.type === "choice" ? spec.choices!.join(" · ") : "text"}
                  {spec.unit ? " · " + spec.unit : ""}
                </span>
                <span className="spacer" />
                <span className="label">{sweep ? (listed > 1 ? `${listed} values` : "fixed") : `default ${String(spec.default)}`}</span>
              </span>
              {spec.type === "rsi_revision" && !sweep ? (
                <Select aria-label={spec.name} value={values[spec.name]} disabled={!!rsiNote}
                  onValueChange={(value) => setValues((current) => ({ ...current, [spec.name]: value }))}>
                  <option value="">{rsiNote || "Choose a revision"}</option>
                  {rsiShown.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </Select>
              ) : spec.type === "choice" && !sweep ? (
                <Select aria-label={spec.name} value={values[spec.name]}
                  onValueChange={(value) => setValues((current) => ({ ...current, [spec.name]: value }))}>
                  {spec.choices!.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
                </Select>
              ) : (
                <input className="input mono" name={spec.name} aria-label={spec.name + (spec.unit ? " (" + spec.unit + ")" : "")}
                  inputMode={spec.type === "string" || sweep ? "text" : "decimal"} value={values[spec.name] ?? ""} aria-invalid={!!issue}
                  placeholder={sweep ? "Values separated by commas" : undefined}
                  onChange={(e) => setValues((current) => ({ ...current, [spec.name]: e.target.value }))} />
              )}
              <span className="label">{spec.doc}</span>
              {issue && <span className="field-error">{issue}</span>}
            </label>
          );
        })}
      </div>
      {sweep && <>
        <div className="study-two">
          <label className="field"><span>Runs at once, at most</span>
            <input className="input mono" inputMode="numeric" aria-label="Runs at once" value={parallel} onChange={(e) => setParallel(e.target.value)} /></label>
          <label className="field"><span>Stop the sweep after failures</span>
            <input className="input mono" inputMode="numeric" aria-label="Stop after failures" value={stopAfter} onChange={(e) => setStopAfter(e.target.value)} />
            <span className="label">0 never stops early</span></label>
        </div>
        {sweepProblem ? <span className="field-error">{sweepProblem}</span>
          : <Banner tone="info"><b>{count} runs</b> · {varied.map((l) => `${l.values.length} × ${l.spec.name}`).join(" · ")}</Banner>}
      </>}
      {!sweep && busyStudy && (
        <label className="study-queue">
          <input type="checkbox" checked={queue} onChange={(e) => setQueue(e.target.checked)} />
          <span><b>Queue this run</b><span className="label">A run of this study is active in this workspace. Start this one when it ends.</span></span>
        </label>
      )}
      {problem && <Banner tone="danger">{problem}</Banner>}
      <div className="study-actions end">
        <button className="btn" type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm(DISCARD)) close(); }}>Close</button>
        <button className="btn primary" type="submit" disabled={busy || invalid || !writable || blockedByActive}>
          <Icon name="play" size={15} />{busy ? "Submitting…" : sweep ? `Start ${count} runs` : queue && busyStudy ? "Queue run" : "Start run"}
        </button>
      </div>
    </form>
  );
}

/** A phase card reads its latest run's detail for the headline or live progress. */
function PhaseCard({ phase, index, latest, blocked, phaseTitle, canEdit, canStart, formOpen, open, start }: {
  phase: Phase; index: number; latest?: Run; blocked: string[]; phaseTitle: (id: string) => string;
  canEdit: boolean; canStart: boolean; formOpen: boolean; open: (id: string) => void; start: () => void;
}) {
  const live = !!latest && pending(latest);
  const detail = usePoll<RunDetail>(latest ? runPath(latest.id) : null, live ? site.ui.run_poll_ms : site.ui.library_poll_ms).data;
  const shown = detail && latest && detail.id === latest.id ? detail : null;
  const state = latest?.state;
  const progress = shown?.progress && shown.progress.total > 0 ? shown.progress : null;
  return (
    <li className={"card study-phase" + (live ? " live" : "")} data-phase={phase.id}>
      <div className="study-row">
        <span className={"study-step s-" + (state === "completed" ? "done" : live ? "live" : "todo")}>
          {state === "completed" ? <Icon name="check" size={13} stroke={2.6} /> : index + 1}</span>
        <h3>{phase.title}</h3>
        <span className="spacer" />
        {latest ? <StatusBadge status={latest.state} /> : blocked.length ? <StatusBadge status="readonly" label="Locked" /> : <span className="label">Not run</span>}
      </div>
      <p className="study-phase-desc">{phase.description}</p>
      <div className="study-latest">
        {latest ? <>
          <span className="mono label">{short(latest.id)} · {timestamp(latest.created_at)} · {duration(latest)}</span>
          {live ? <>
            <span>{progress ? <>{progress.stage} · <b className="mono">{progress.done} / {progress.total}</b></> : latest.state === "waiting" ? (latest.message ?? "Waiting to start") : latest.state === "queued" ? "Waiting for the supervisor" : "Running"}</span>
            {progress && <span className="study-meter"><i style={{ width: (100 * progress.done / progress.total) + "%" }} /></span>}
          </> : shown?.report ? <span className="study-latest-head">{shown.report.headline}</span>
            : <span className="label">{latest.reason ? (reasons[latest.reason] ?? latest.reason) : "—"}</span>}
        </> : <span className="label">No run yet in this workspace.</span>}
        {blocked.length > 0 && <span className="study-lock"><Icon name="lock" size={13} />Needs {blocked.map(phaseTitle).join(", ")}</span>}
      </div>
      <div className="study-actions">
        {latest && <button className="btn sm" onClick={() => open(latest.id)}>{live ? "Follow run" : "Open latest run"}</button>}
        {canEdit && (
          <button className="btn sm primary" disabled={!canStart || blocked.length > 0 || formOpen}
            title={blocked.length > 0 ? "Complete " + blocked.map(phaseTitle).join(", ") + " first." : !canStart ? "A run of this study is active in the workspace." : undefined}
            onClick={start}>Run phase</button>
        )}
      </div>
    </li>
  );
}

type View = "phases" | "registry";

export default function StudiesPage() {
  const [refresh, bump] = useState(0);
  const [fast, setFast] = useState(false);
  const catalog = usePoll<Catalog & { limits?: { run_timeout_s?: number; max_active_runs_per_study?: number; max_sweep_runs?: number } }>(catalogPath, site.ui.catalog_poll_ms, refresh);
  const listing = usePoll<{ runs: Run[] }>(runsPath, fast ? site.ui.run_poll_ms : site.ui.library_poll_ms, refresh);
  const [studyParam, setStudyParam] = useState(readParam("study"));
  const [runParam, setRunParam] = useState(readParam("run"));
  const [view, setView] = useState<View>(readParam("view") === "registry" ? "registry" : "phases");
  const [form, setForm] = useState("");
  const [initial, setInitial] = useState<Record<string, string> | undefined>();
  const [picked, setPicked] = useState<string[]>([]);
  const [comparing, setComparing] = useState<string[] | null>(null);
  const [dirty, setDirty] = useState(false);
  const runs = listing.data?.runs;
  const busyRuns = !!runs?.some(pending);
  useEffect(() => setFast(busyRuns), [busyRuns]);
  const studies = catalog.data?.studies ?? [];
  const linked = runs?.find((r) => r.id === runParam);
  // A linked run whose study this installation does not list, such as an RSI generation run after RSI was
  // switched off, stays readable: it opens on its own, read-only.
  const unlisted = !!catalog.data && !!linked && !studies.some((s) => s.id === linked.study_id);
  // A link to a run opens its study. Otherwise the operator's choice, then the first study.
  const study =
    studies.find((s) => s.id === studyParam) ?? studies.find((s) => s.id === linked?.study_id) ?? studies[0] ?? null;
  const mine = (runs ?? []).filter((r) => r.study_id === study?.id);
  // A sweep has its own allowance; the study's limit counts the runs started one at a time.
  const activeRun = mine.find((r) => active(r) && !r.sweep);
  const selected = runParam && (!linked || linked.study_id === study?.id || unlisted) ? runParam : activeRun?.id ?? "";
  const orphan = unlisted && selected === runParam;
  // A stale or failed catalog read cannot authorize a launch.
  const writable = !!catalog.data?.can_edit && !catalog.error && !catalog.delayed && !catalog.accessDenied;
  const ready = writable && !!catalog.data?.interpreter.available;
  useEffect(() => writeParams({ study: orphan ? "" : study?.id ?? "", run: runParam && selected === runParam ? runParam : "", view: view === "registry" ? view : "" }),
    [study?.id, runParam, selected, view, orphan]);
  function choose(next: string) {
    if ((next === study?.id && !orphan) || (dirty && !window.confirm(DISCARD))) return;
    setStudyParam(next);
    setRunParam("");
    setForm("");
    setPicked([]);
    setComparing(null);
  }
  function switchView(next: View) {
    if (next === view || (dirty && !window.confirm(DISCARD))) return;
    setForm("");
    setView(next);
  }
  const phaseTitle = (id: string) => study?.phases.find((p) => p.id === id)?.title ?? id;
  const machineName = (id: string) => catalog.data?.machines?.find((m) => m.id === id)?.name ?? id;
  const formPhase = study?.phases.find((p) => p.id === form);
  const blockedBy = (phase: Phase) => phase.requires.filter((needed) => !mine.some((r) => r.phase === needed && r.state === "completed"));
  // A study an RSI line starts is read here and never launched here.
  const managed = !!study?.managed_by;
  const nextPhase = managed ? undefined : study?.phases.find((p) => !blockedBy(p).length && !mine.some((r) => r.phase === p.id && r.state === "completed"))
    ?? study?.phases.find((p) => !blockedBy(p).length);
  const openForm = (id: string, values?: Record<string, string>) => {
    if (dirty && !window.confirm(DISCARD)) return;
    setInitial(values);
    setForm(id);
  };
  const rerun = (run: RunDetail) => openForm(run.phase, Object.fromEntries(Object.entries(run.params).map(([k, v]) => [k, String(v)])));
  const togglePick = (id: string) => setPicked((current) => current.includes(id) ? current.filter((x) => x !== id) : [...current, id].slice(-6));
  const limits = catalog.data?.limits;
  return (
    <section className="page study-page">
      <header className="page-header study-head">
        <span className="study-mark" aria-hidden="true"><Icon name="flow" size={22} /></span>
        <div className="page-title"><h1>Studies</h1>
          <span className="label">Recipes run in ordered phases. Each run keeps its parameters, parents, code revision and file digests.</span></div>
        <span className="spacer" />
        <Segmented label="Studies view" value={view} onChange={switchView} options={[["phases", "Phases"], ["registry", "Registry"]] as const} />
        {view === "phases" && studies.length > 1 && study && (
          <Select aria-label="Study" value={study.id} onValueChange={choose}>
            {studies.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </Select>
        )}
        {view === "phases" && catalog.data?.can_edit && nextPhase && (
          <button type="button" className="btn primary" disabled={!ready || !!form} onClick={() => openForm(nextPhase.id)}>
            <Icon name="play" size={15} />Run {nextPhase.title}</button>
        )}
      </header>
      {catalog.accessDenied && <Banner tone="warn">Select a workspace you can read to open its studies.</Banner>}
      {!catalog.accessDenied && (catalog.error || catalog.delayed) && (
        <Banner tone="warn">
          {catalog.data ? "Showing the last verified study catalog. Runs cannot be started until it is read again." : catalog.error}
        </Banner>
      )}
      {!catalog.data && !catalog.error && <LoadingState label="Opening the study catalog…" />}
      {catalog.data && view === "registry" && (
        <StudyRegistry catalog={catalog.data} writable={writable} refresh={refresh} changed={() => bump((n) => n + 1)}
          openStudy={(id) => { setStudyParam(id); setRunParam(""); setView("phases"); }} />
      )}
      {catalog.data && view === "phases" && studies.length === 0 && (
        <EmptyState icon="flow" title="No study is registered">
          A study is a Python recipe run in phases. {catalog.data.can_edit
            ? <button className="btn sm primary" onClick={() => setView("registry")}>Register a study</button>
            : "Ask an editor of this workspace to register one."}
        </EmptyState>
      )}
      {catalog.data && view === "phases" && study && (
        <>
          <div className="card study-intro">
            <div className="study-intro-text">
              <div className="study-row wrap"><h2>{study.title}</h2>
                <span className="chip"><Icon name="chip" size={12} />{study.needs_gpu ? `GPU study${study.gpu_memory_gb ? ` · needs ${study.gpu_memory_gb} GB free` : ""}` : "CPU study · GPU hidden"}</span>
                <span className="chip">{study.source === "workspace" ? `Workspace study · r${study.revision}` : "Release study"}</span>
                <span className="chip">{limits?.max_active_runs_per_study ?? 1} active run per workspace · sweeps queue</span></div>
              <p>{study.description}</p>
              {!catalog.data.can_edit && <Banner tone="info">You can read this workspace. Starting or cancelling a run needs editor access.</Banner>}
              {catalog.data.can_edit && !catalog.data.interpreter.available && (
                <Banner tone="warn">The study interpreter is not installed on this host: {catalog.data.interpreter.path}</Banner>
              )}
            </div>
            <dl className="study-meta">
              <div><dt>Module</dt><dd className="mono">{study.module}</dd></div>
              <div><dt>Registry</dt><dd className="mono">{catalog.data.revision.slice(0, 12)}</dd></div>
              {limits?.run_timeout_s && <div><dt>Run limit</dt><dd className="mono">{limits.run_timeout_s >= 3600 ? Math.round(limits.run_timeout_s / 3600) + " h" : Math.max(1, Math.round(limits.run_timeout_s / 60)) + " min"}</dd></div>}
              <div><dt>Interpreter</dt><dd className="mono">{catalog.data.interpreter.path.split("/").slice(-3).join("/")}</dd></div>
            </dl>
          </div>
          {managed && <Banner tone="info">Started by RSI lines. <a href="#rsi">Open RSI</a></Banner>}
          {!managed && <ol className="study-pipeline" aria-label="Study phases">
            {study.phases.map((phase, index) => (
              <PhaseCard key={phase.id} phase={phase} index={index} latest={mine.find((r) => r.phase === phase.id)}
                blocked={blockedBy(phase)} phaseTitle={phaseTitle} canEdit={!!catalog.data!.can_edit} canStart={ready}
                formOpen={form === phase.id} open={(id) => { setComparing(null); setRunParam(id); }} start={() => openForm(phase.id)} />
            ))}
          </ol>}
          {!managed && <SweepPanel studyId={study.id} refresh={refresh} revision={catalog.data.revision} writable={writable} phaseTitle={phaseTitle}
            machineName={machineName} open={(id) => { setComparing(null); setRunParam(id); }} changed={() => bump((n) => n + 1)} />}
          <div className={"study-work" + (formPhase ? " with-form" : "")}>
            <div className="study-work-main">
              {comparing ? (
                <CompareRuns ids={comparing} phaseTitle={phaseTitle} machineName={machineName} close={() => setComparing(null)} rerun={rerun} />
              ) : orphan ? (
                <>
                  <Banner tone="info">This run belongs to the study {linked!.study_id}, which this installation does not list. It stays readable here.</Banner>
                  <StudyRun key={selected} id={selected} revision={catalog.data.revision} writable={false} phaseTitle={(id) => id}
                    needsGpu={false} machineName={machineName} open={setRunParam} changed={() => bump((n) => n + 1)} />
                </>
              ) : selected ? (
                <StudyRun key={selected} id={selected} revision={catalog.data.revision} writable={writable} phaseTitle={phaseTitle}
                  needsGpu={study.needs_gpu} machineName={machineName} open={setRunParam} changed={() => bump((n) => n + 1)} />
              ) : !formPhase && (
                <div className="card study-rules">
                  {([["lock", "Required phases first", "A phase stays locked until each phase it requires has a completed run in this workspace."],
                    ["check", "Parents are rehashed", "Every pinned file of each parent is hashed again before a phase starts. A missing or changed file refuses the start."],
                    ["queue", "Runs wait their turn", "One run per study at a time; queue another behind it, or start a sweep with its own limit of runs at once."],
                    ["user", "Editors start and cancel", "Viewers read runs, reports and files. Runs of another workspace are not listed."]] as const).map(([ic, t, d]) => (
                    <div key={t}><Icon name={ic} size={17} /><b>{t}</b><span className="label">{d}</span></div>))}
                </div>
              )}
            </div>
            {formPhase && (
              <LaunchForm key={study.id + ":" + formPhase.id + ":" + JSON.stringify(initial ?? {})} study={study} phase={formPhase} runs={mine}
                revision={catalog.data.revision} writable={ready} busyStudy={!!activeRun} machines={catalog.data.machines ?? []}
                maxSweepRuns={limits?.max_sweep_runs ?? 64} initial={initial} setDirty={setDirty} close={() => setForm("")}
                launched={(run) => { setForm(""); setComparing(null); setRunParam(run.id); bump((n) => n + 1); }}
                sweepStarted={() => { setForm(""); bump((n) => n + 1); }} />
            )}
          </div>
          <div className="card study-runs">
            <header className="card-head">
              <h2>Runs in this workspace</h2>
              {runs && <span className="mono label">{mine.length}</span>}
              <span className="spacer" />
              {picked.length > 0 && <span className="label">{picked.length} selected</span>}
              <button className="btn sm" disabled={picked.length < 2} onClick={() => { setForm(""); setComparing([...picked]); }}>
                <Icon name="compare" size={14} />Compare{picked.length >= 2 ? " " + picked.length : ""}</button>
              {picked.length > 0 && <button className="btn sm" onClick={() => setPicked([])}>Clear</button>}
            </header>
            {listing.data && (listing.error || listing.delayed) && (
              <Banner tone="warn">Showing the last verified run list. {listing.error}</Banner>
            )}
            <div className="table-scroll">
              <table className="data-table" aria-label="Study runs">
                <thead>
                  <tr><th aria-label="Compare" /><th>Run</th><th>Phase</th><th>State</th><th>Submitted</th><th>Run time</th><th>Operator</th><th>Parents</th><th>Tags</th><th>Outcome</th></tr>
                </thead>
                <tbody>
                  {!runs && !listing.error && <LoadingTableRow columns={10} label="Reading the runs…" />}
                  {!runs && listing.error && <tr><td colSpan={10}>{listing.error}</td></tr>}
                  {runs && mine.length === 0 && <tr><td colSpan={10}>No run of this study has been started in this workspace.</td></tr>}
                  {mine.map((run) => (
                    <tr key={run.id} aria-selected={run.id === selected} data-run={run.id}>
                      <td><input type="checkbox" aria-label={"Compare " + short(run.id)} checked={picked.includes(run.id)} onChange={() => togglePick(run.id)} /></td>
                      <td><button className="btn sm mono" onClick={() => { setComparing(null); setRunParam(run.id); }}>{short(run.id)}</button>
                        {run.owner?.kind === "rsi" && <span className="chip">RSI</span>}</td>
                      <td>{phaseTitle(run.phase)}{run.sweep && <span className="label"> · sweep #{run.position}</span>}</td>
                      <td><StatusBadge status={run.state} /></td>
                      <td>{timestamp(run.created_at)}</td>
                      <td className="mono">{duration(run)}</td>
                      <td>{run.actor}</td>
                      <td className="label">{Object.keys(run.parents).map(phaseTitle).join(", ") || "—"}</td>
                      <td>{(run.tags ?? []).map((t) => <span key={t} className="chip">{t}</span>)}</td>
                      <td className="study-outcome">{run.state === "waiting" ? (run.message ?? "Waiting") : active(run) ? "In progress" : run.reason ? (reasons[run.reason] ?? run.reason) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
