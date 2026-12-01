// Registered studies: choose a study, run its phases in order and read each saved report.
// Design: design/prototype/Studies.dc.html and StudyRun.dc.html.
import { useEffect, useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, EmptyState, Icon, StatusBadge } from "../../ui";
import { LoadingState, LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
import { timestamp } from "../api";
import { StudyRun } from "./StudyRun";
import {
  active,
  catalogPath,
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
  type Phase,
  type Run,
  type RunDetail,
  type Study,
  type StudyMachine,
} from "./api";
import "./studies.css";

const DISCARD = "Discard the parameters you entered for this run?";
const onStudies = (next: URL, current: URL) => next.pathname === current.pathname && next.hash === current.hash;
const short = (id: string) => id.slice(-8);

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
  machines,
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
}) {
  const parameters = phaseParameters(study, phase.id);
  const defaults = Object.fromEntries(parameters.map((p) => [p.name, String(p.default)]));
  const candidates = (needed: string) => runs.filter((r) => r.phase === needed && r.state === "completed");
  const [values, setValues] = useState<Record<string, string>>(defaults);
  const [parents, setParents] = useState<Record<string, string>>({});
  const [placement, setPlacement] = useState("local");
  const fit = (m: StudyMachine) => m.studies[study.id] ?? { available: false, auto: false, reason: "Reload the study catalog." };
  const anyFree = machines.some((m) => fit(m).auto);
  const memory = (m: StudyMachine) =>
    m.gpu_memory.map((g) => `GPU ${g.index ?? 0} ${g.used_gb} of ${g.total_gb} GB used`).join(" · ") || "No GPU";
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const parsed = parameters.map((p) => ({ spec: p, ...parseParameter(p, values[p.name] ?? "") }));
  // Until the operator picks one, a required phase uses its latest completed run.
  const chosen = Object.fromEntries(
    phase.requires.map((needed) => {
      const options = candidates(needed);
      const pick = options.some((r) => r.id === parents[needed]) ? parents[needed] : (options[0]?.id ?? "");
      return [needed, pick];
    }),
  );
  const missing = phase.requires.filter((needed) => !chosen[needed]);
  const dirty = parameters.some((p) => values[p.name] !== defaults[p.name]) || Object.keys(parents).length > 0 || placement !== "local";
  useEffect(() => {
    setDirty(dirty && !busy);
    return () => setDirty(false);
  }, [dirty, busy, setDirty]);
  useDraftNavigationGuard(dirty && !busy, DISCARD, onStudies);
  const invalid = parsed.some((p) => p.problem) || missing.length > 0;
  const title = (id: string) => study.phases.find((p) => p.id === id)?.title ?? id;
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || invalid || !writable) return;
    setBusy(true);
    setProblem("");
    try {
      const run = await launchRun(revision, {
        study_id: study.id,
        phase: phase.id,
        params: Object.fromEntries(parsed.map((p) => [p.spec.name, p.value!])),
        parents: chosen,
        placement,
      });
      launched(run);
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  }
  return (
    <form className="card study-launch" onSubmit={(e) => void submit(e)} aria-label={"Run " + phase.title}>
      <div className="study-row">
        <h3>Run phase · {phase.title}</h3>
      </div>
      <p className="label">Seeds are ordinary parameters. The platform adds no randomness of its own.</p>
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
      {machines.length > 0 && (
        <fieldset className="study-parents">
          <legend className="study-sec">Run on</legend>
          <div role="radiogroup" aria-label="Run on">
            {[{ id: "local", title: "Simulation Computer", note: study.needs_gpu ? "This host's GPU, one study at a time" : "This host, with the GPU hidden", ok: true },
              { id: "auto", title: "Any free machine", note: anyFree ? "The least busy registered machine that accepts studies" : "No registered machine can take it now", ok: anyFree },
              ...machines.map((m) => ({ id: m.id, title: m.name, ok: fit(m).available,
                note: fit(m).reason ?? [study.needs_gpu ? memory(m) : `${m.gpus} GPU${m.gpus === 1 ? "" : "s"}`,
                  `${m.active} of ${m.max_jobs} jobs`, `${Math.round(m.load)}% busy`,
                  m.availability === "manual" ? "only when chosen by name" : ""].filter(Boolean).join(" · ") }))].map((o) => (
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
        {parsed.map(({ spec, problem: issue }) => (
          <label className="study-param" key={spec.name}>
            <span className="study-param-head">
              <b className="mono">{spec.name}</b>
              <span className="label">
                {spec.type === "int" || spec.type === "float" ? spec.min + " – " + spec.max : spec.type === "choice" ? spec.choices!.join(" · ") : "text"}
                {spec.unit ? " · " + spec.unit : ""}
              </span>
              <span className="spacer" />
              <span className="label">default {String(spec.default)}</span>
            </span>
            {spec.type === "choice" ? (
              <Select aria-label={spec.name} value={values[spec.name]}
                onValueChange={(value) => setValues((current) => ({ ...current, [spec.name]: value }))}>
                {spec.choices!.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
              </Select>
            ) : (
              <input className="input mono" name={spec.name} aria-label={spec.name + (spec.unit ? " (" + spec.unit + ")" : "")}
                inputMode={spec.type === "string" ? "text" : "decimal"} value={values[spec.name] ?? ""} aria-invalid={!!issue}
                onChange={(e) => setValues((current) => ({ ...current, [spec.name]: e.target.value }))} />
            )}
            <span className="label">{spec.doc}</span>
            {issue && <span className="field-error">{issue}</span>}
          </label>
        ))}
      </div>
      {busyStudy && <Banner tone="warn">A run of this study is active in this workspace. Start this phase when it ends.</Banner>}
      {problem && <Banner tone="danger">{problem}</Banner>}
      <div className="study-actions end">
        <button className="btn" type="button" disabled={busy} onClick={() => { if (!dirty || window.confirm(DISCARD)) close(); }}>Close</button>
        <button className="btn primary" type="submit" disabled={busy || invalid || !writable}>
          <Icon name="play" size={15} />{busy ? "Submitting…" : "Start run"}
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
  const live = !!latest && active(latest);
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
            <span>{progress ? <>{progress.stage} · <b className="mono">{progress.done} / {progress.total}</b></> : latest.state === "queued" ? "Waiting for the supervisor" : "Running"}</span>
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

export default function StudiesPage() {
  const [refresh, bump] = useState(0);
  const [fast, setFast] = useState(false);
  const catalog = usePoll<Catalog & { limits?: { run_timeout_s?: number; max_active_runs_per_study?: number } }>(catalogPath, site.ui.catalog_poll_ms, refresh);
  const listing = usePoll<{ runs: Run[] }>(runsPath, fast ? site.ui.run_poll_ms : site.ui.library_poll_ms, refresh);
  const [studyParam, setStudyParam] = useState(readParam("study"));
  const [runParam, setRunParam] = useState(readParam("run"));
  const [form, setForm] = useState("");
  const [dirty, setDirty] = useState(false);
  const runs = listing.data?.runs;
  const busyRuns = !!runs?.some(active);
  useEffect(() => setFast(busyRuns), [busyRuns]);
  const studies = catalog.data?.studies ?? [];
  const linked = runs?.find((r) => r.id === runParam);
  // A link to a run opens its study. Otherwise the operator's choice, then the first study.
  const study =
    studies.find((s) => s.id === studyParam) ?? studies.find((s) => s.id === linked?.study_id) ?? studies[0] ?? null;
  const mine = (runs ?? []).filter((r) => r.study_id === study?.id);
  const activeRun = mine.find(active);
  const selected = runParam && (!linked || linked.study_id === study?.id) ? runParam : activeRun?.id ?? "";
  // A stale or failed catalog read cannot authorize a launch.
  const writable = !!catalog.data?.can_edit && !catalog.error && !catalog.delayed && !catalog.accessDenied;
  const ready = writable && !!catalog.data?.interpreter.available && !activeRun;
  useEffect(() => writeParams({ study: study?.id ?? "", run: runParam && selected === runParam ? runParam : "" }), [study?.id, runParam, selected]);
  function choose(next: string) {
    if (next === study?.id || (dirty && !window.confirm(DISCARD))) return;
    setStudyParam(next);
    setRunParam("");
    setForm("");
  }
  const phaseTitle = (id: string) => study?.phases.find((p) => p.id === id)?.title ?? id;
  const formPhase = study?.phases.find((p) => p.id === form);
  const blockedBy = (phase: Phase) => phase.requires.filter((needed) => !mine.some((r) => r.phase === needed && r.state === "completed"));
  const nextPhase = study?.phases.find((p) => !blockedBy(p).length && !mine.some((r) => r.phase === p.id && r.state === "completed"))
    ?? study?.phases.find((p) => !blockedBy(p).length);
  const openForm = (id: string) => { if (!dirty || window.confirm(DISCARD)) setForm(id); };
  const limits = catalog.data?.limits;
  return (
    <section className="page study-page">
      <header className="page-header study-head">
        <span className="study-mark" aria-hidden="true"><Icon name="flow" size={22} /></span>
        <div className="page-title"><h1>Studies</h1>
          <span className="label">Recipes run in ordered phases. Each run keeps its parameters, parents, code revision and file digests.</span></div>
        <span className="spacer" />
        {studies.length > 1 && study && (
          <Select aria-label="Study" value={study.id} onValueChange={choose}>
            {studies.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </Select>
        )}
        {catalog.data?.can_edit && nextPhase && (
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
      {catalog.data && studies.length === 0 && (
        <EmptyState icon="flow" title="No study is registered">
          A study is a Python recipe listed in the research configuration. Ask an administrator to register one.
        </EmptyState>
      )}
      {catalog.data && study && (
        <>
          <div className="card study-intro">
            <div className="study-intro-text">
              <div className="study-row wrap"><h2>{study.title}</h2>
                <span className="chip"><Icon name="chip" size={12} />{study.needs_gpu ? `GPU study${study.gpu_memory_gb ? ` · needs ${study.gpu_memory_gb} GB free` : ""}` : "CPU study · GPU hidden"}</span>
                <span className="chip">{limits?.max_active_runs_per_study ?? 1} active run per workspace</span></div>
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
          <ol className="study-pipeline" aria-label="Study phases">
            {study.phases.map((phase, index) => (
              <PhaseCard key={phase.id} phase={phase} index={index} latest={mine.find((r) => r.phase === phase.id)}
                blocked={blockedBy(phase)} phaseTitle={phaseTitle} canEdit={!!catalog.data!.can_edit} canStart={ready}
                formOpen={form === phase.id} open={setRunParam} start={() => openForm(phase.id)} />
            ))}
          </ol>
          <div className={"study-work" + (formPhase ? " with-form" : "")}>
            <div className="study-work-main">
              {selected ? (
                <StudyRun key={selected} id={selected} revision={catalog.data.revision} writable={writable} phaseTitle={phaseTitle}
                  needsGpu={study.needs_gpu} machineName={(id) => catalog.data?.machines?.find((m) => m.id === id)?.name ?? id} open={setRunParam} changed={() => bump((n) => n + 1)} />
              ) : !formPhase && (
                <div className="card study-rules">
                  {([["lock", "Required phases first", "A phase stays locked until each phase it requires has a completed run in this workspace."],
                    ["check", "Parents are rehashed", "Every pinned file of each parent is hashed again before a phase starts. A missing or changed file refuses the start."],
                    ["queue", "One active run per study", "Another run of this study waits until the active one ends. Other workspaces have their own allowance."],
                    ["user", "Editors start and cancel", "Viewers read runs, reports and files. Runs of another workspace are not listed."]] as const).map(([ic, t, d]) => (
                    <div key={t}><Icon name={ic} size={17} /><b>{t}</b><span className="label">{d}</span></div>))}
                </div>
              )}
            </div>
            {formPhase && (
              <LaunchForm key={study.id + ":" + formPhase.id} study={study} phase={formPhase} runs={mine} revision={catalog.data.revision}
                writable={ready} busyStudy={!!activeRun} machines={catalog.data.machines ?? []} setDirty={setDirty} close={() => setForm("")}
                launched={(run) => { setForm(""); setRunParam(run.id); bump((n) => n + 1); }} />
            )}
          </div>
          <div className="card study-runs">
            <header className="card-head">
              <h2>Runs in this workspace</h2>
              {runs && <span className="mono label">{mine.length}</span>}
            </header>
            {listing.data && (listing.error || listing.delayed) && (
              <Banner tone="warn">Showing the last verified run list. {listing.error}</Banner>
            )}
            <div className="table-scroll">
              <table className="data-table" aria-label="Study runs">
                <thead>
                  <tr><th>Run</th><th>Phase</th><th>State</th><th>Submitted</th><th>Run time</th><th>Operator</th><th>Parents</th><th>Outcome</th></tr>
                </thead>
                <tbody>
                  {!runs && !listing.error && <LoadingTableRow columns={8} label="Reading the runs…" />}
                  {!runs && listing.error && <tr><td colSpan={8}>{listing.error}</td></tr>}
                  {runs && mine.length === 0 && <tr><td colSpan={8}>No run of this study has been started in this workspace.</td></tr>}
                  {mine.map((run) => (
                    <tr key={run.id} aria-selected={run.id === selected} data-run={run.id}>
                      <td><button className="btn sm mono" onClick={() => setRunParam(run.id)}>{short(run.id)}</button></td>
                      <td>{phaseTitle(run.phase)}</td>
                      <td><StatusBadge status={run.state} /></td>
                      <td>{timestamp(run.created_at)}</td>
                      <td className="mono">{duration(run)}</td>
                      <td>{run.actor}</td>
                      <td className="label">{Object.keys(run.parents).map(phaseTitle).join(", ") || "—"}</td>
                      <td className="study-outcome">{active(run) ? "In progress" : run.reason ? (reasons[run.reason] ?? run.reason) : "—"}</td>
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
