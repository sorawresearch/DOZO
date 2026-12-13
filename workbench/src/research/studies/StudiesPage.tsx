// Registered studies: choose a study, run its phases in order and read each saved report.
// Design: design/prototype/Studies.dc.html and StudyRun.dc.html.
// The page polls GET /api/studies/catalog (studies, limits, machines, interpreter, editor flag and the revision
// every write sends) and GET /api/studies/runs (the workspace's runs, newest first, faster while one is pending).
// Two views under the header: Phases, where an editor launches a phase as one run or a sweep (LaunchForm) on the
// Simulation Computer or a registered machine, and reads a run (StudyRun), compares up to six runs (CompareRuns)
// and follows sweeps (SweepPanel); and Registry (StudyRegistry), where editors register workspace studies.
// The address carries ?study=, ?run=, ?compare= and ?view=, so a link or reload reopens the same panel.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorText } from "../../access/api";
import { navigateInApp } from "../../appNavigation";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, PanelPending, EmptyState, Icon, PageTabs, Segmented, StatusBadge, Time } from "../../ui";
import { LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { askToDiscard } from "../../navigationDecision";
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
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
  studyUrl,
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
import { plural } from "../../ui/plural";

/** Discard prompt for a launch form whose parameters, parents, placement or mode the operator changed. */
const DISCARD = "Discard the parameters you entered for this run?";
/** Discard prompt for an unsaved note or tag edit in the open run (StudyRun reports it through `setNoteDirty`). */
const DISCARD_NOTES = "Discard your unsaved run note and tags?";
/** The last eight characters of a run ID, its random part. */
const short = (id: string) => id.slice(-8);

/** Launch one run, or a sweep that starts one run per combination of the listed values. */
type Mode = "one" | "sweep";

/**
 * Options for an `rsi_revision` parameter: the revisions still on each readable RSI line (superseded ones are
 * dropped), each line's current revision first, labeled with the line, kind, generation and part of the ID.
 */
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

/**
 * Split a sweep field into values; each one is checked like a single field. Returns the values parsed so far and
 * the first problem (an empty list, an invalid value, or a value listed twice), or `problem: undefined`.
 */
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

/**
 * The form that starts one phase of a study, as a single run or as a sweep.
 *
 * - `study`, `phase`: the registered study and the phase to run. Its parameters come from `phaseParameters`, so a
 *   parameter limited to other phases is not shown.
 * - `runs`: this study's runs in the workspace. Completed runs of each required phase are the parent choices.
 * - `selected`: the run open beside the form; it is preselected as a parent when it qualifies.
 * - `initial`: a run of this phase to repeat. Its parameters and parents prefill the form, which is not a draft
 *   until the operator changes something.
 * - `revision`: the catalog revision every write sends (`X-Dozo-Study-Config`); the server refuses a launch made
 *   against an older registry.
 * - `writable`: the operator is an editor, the catalog read is current and the interpreter is installed.
 * - `busyStudy`: a run of this study started one at a time is active. A single run then needs "Queue this run".
 * - `machines`: registered machines, with whether each can take this study now and why not.
 * - `maxSweepRuns`: the server's limit of runs in one sweep (the catalog's `limits.max_sweep_runs`).
 * - `setDirty`: reports whether the form holds unsaved input, for the page's navigation guard.
 * - `close`, `launched`, `sweepStarted`: close the form; report the run (POST /api/studies/runs) or sweep
 *   (POST /api/studies/sweeps) the server created.
 *
 * Both writes go through `submitRun`, which reuses one request ID for an identical submission until the server
 * confirms a run or sweep ID, so a retried submit cannot start a second one. Validation errors sit under their
 * field and keep Start disabled; a refused write shows in a Banner and re-enables the form.
 */
function LaunchForm({
  study,
  phase,
  runs,
  selected,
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
  selected: string;
  revision: string;
  writable: boolean;
  busyStudy: boolean;
  setDirty: (dirty: boolean) => void;
  close: () => void;
  launched: (run: Run) => void;
  sweepStarted: (sweep: Sweep) => void;
  maxSweepRuns: number;
  initial?: Run;
}) {
  const parameters = phaseParameters(study, phase.id);
  const start = Object.fromEntries(parameters.map(p => [p.name, String(initial?.params[p.name] ?? p.default)]));
  const candidates = (needed: string) => runs.filter((r) => r.phase === needed && r.state === "completed");
  const [values, setValues] = useState<Record<string, string>>(start);
  // Pin the visible run or the sole eligible parent. Never guess between several experiments.
  const [initialParents] = useState<Record<string, string>>(() => Object.fromEntries(phase.requires.map((needed) => {
    if (initial) return [needed, initial.parents[needed]?.run_id ?? ""];
    const options = candidates(needed);
    return [needed, options.find((r) => r.id === selected)?.id ?? (options.length === 1 ? options[0].id : "")];
  })));
  const [chosen, setParents] = useState(initialParents);
  const [mode, setMode] = useState<Mode>("one");
  const [placement, setPlacement] = useState("local");
  // An RSI revision is a file on the Simulation Computer, so such a study runs there.
  const rsiInput = parameters.some((p) => p.type === "rsi_revision");
  const rsiLines = usePoll<{ lines: RsiLine[] }>(rsiInput ? linesPath : null, site.ui.library_poll_ms);
  const rsiOptions = revisionOptions(rsiLines.data?.lines ?? []);
  const rsiNote = rsiLines.unavailable ? "RSI is not installed." : rsiLines.error ? "Revisions could not be read."
    : !rsiLines.data ? "Reading the RSI revisions…" : rsiOptions.length === 0 ? "No promoted revision in this workspace." : "";
  const rsiShown = (value: string) => !value || rsiOptions.some(o => o.id === value) ? rsiOptions
    : [...rsiOptions, { id: value, label: value.slice(8, 20) + " (not available)" }];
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
  const missing = phase.requires.filter((needed) => !candidates(needed).some((r) => r.id === chosen[needed]));
  // A prefilled run is not a draft until the operator changes something.
  const dirty = parameters.some((p) => values[p.name] !== start[p.name])
    || phase.requires.some((id) => chosen[id] !== initialParents[id]) || placement !== "local" || sweep;
  useEffect(() => {
    setDirty(dirty && !busy);
    return () => setDirty(false);
  }, [dirty, busy, setDirty]);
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
  // Where the run goes. A sweep spreads over free machines by default; "Any free machine" is offered only for a
  // single run and is disabled when no registered machine can take this study now. A named machine is disabled with
  // the server's reason (its `studies[study.id].reason`) shown as the note.
  const placements = [
    ...(sweep && machines.length ? [{ id: "spread", title: "Spread over free machines", note: "Registered machines that can take a run, then the Simulation Computer. The rest wait in the queue.", ok: true }] : []),
    { id: "local", title: "Simulation Computer", note: study.needs_gpu ? "Its GPU, one study at a time" : "Its CPU, with the GPU hidden", ok: true },
    ...(!sweep ? [{ id: "auto", title: "Any free machine", note: anyFree ? "The least busy registered machine that accepts studies" : "No registered machine can take it now", ok: anyFree }] : []),
    ...machines.map((m) => ({ id: m.id, title: m.name, ok: fit(m).available,
      note: fit(m).reason ?? [study.needs_gpu ? memory(m) : `${m.gpus} GPU${m.gpus === 1 ? "" : "s"}`,
        `${m.active} of ${m.max_jobs} jobs`, `${Math.round(m.load)}% busy`,
        m.availability === "manual" ? "only when chosen by name" : ""].filter(Boolean).join(" · ") })),
  ];
  return (
    <form className="card study-launch" tabIndex={-1} onSubmit={(e) => void submit(e)} aria-label={"Run " + phase.title}>
      <div className="study-row wrap">
        <h3>Run phase · {phase.title}</h3>
        <span className="spacer" />
        <Segmented label="Run mode" value={mode} onChange={switchMode} options={[["one", "One run"], ["sweep", "Sweep"]] as const} disabled={rsiInput ? ["sweep"] : []} />
      </div>
      {rsiInput && <p className="label">A sweep cannot take an RSI revision. Launch each run on its own.</p>}
      <p className="label">{sweep
        ? "Separate values with commas in each field you want to vary. A sweep starts one run per combination."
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
                {missing.includes(needed) && <span className="field-error">{chosen[needed] ? "The selected run is unavailable. Choose another parent." : "Choose the run to build on."}</span>}
                {options.map((r, index) => (
                  <label key={r.id} className="study-parent" data-on={chosen[needed] === r.id || undefined}>
                    <input type="radio" name={"parent-" + needed} value={r.id} checked={chosen[needed] === r.id}
                      onChange={() => setParents((current) => ({ ...current, [needed]: r.id }))} />
                    <span><span>{title(needed)} · <span className="mono">{short(r.id)}</span></span>
                      <span className="study-parent-params mono">{Object.entries(r.params).map(([name, value]) => name + "=" + value).join(" · ")}</span>
                      <span className="label">completed <Time at={r.finished_at} />{index === 0 ? " · latest" : ""}</span></span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>
        );
      })}
      {rsiInput && <p className="label">RSI inputs run on the Simulation Computer.</p>}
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
                  {rsiShown(values[spec.name]).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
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
          : <Banner tone="info"><b>{plural(count, "run")}</b> · {varied.map((l) => `${l.values.length} × ${l.spec.name}`).join(" · ")}</Banner>}
      </>}
      {!sweep && busyStudy && (
        <label className="study-queue">
          <input type="checkbox" checked={queue} onChange={(e) => setQueue(e.target.checked)} />
          <span><b>Queue this run</b><span className="label">A run of this study is active in this workspace. Start this one when it ends.</span></span>
        </label>
      )}
      {problem && <Banner tone="danger">{problem}</Banner>}
      <div className="study-actions end">
        <button className="btn" type="button" disabled={busy} onClick={async () => { if (!dirty || await askToDiscard(DISCARD)) close(); }}>Close</button>
        <button className="btn primary" type="submit" disabled={busy || invalid || !writable || blockedByActive}>
          <Icon name="play" size={15} />{busy ? "Submitting…" : sweep ? count > 1 ? `Start ${count} runs` : "Start sweep" : queue && busyStudy ? "Queue run" : "Start run"}
        </button>
      </div>
    </form>
  );
}

/**
 * One step of the phase pipeline: its state, latest run and the Run phase action.
 *
 * - `latest`: the newest run of this phase in the workspace (the run list is newest first), or none.
 * - `blocked`: required phases without a completed run here. The card then reads Locked and Run phase is disabled
 *   with a title naming those phases.
 * - `canEdit`: the operator is an editor; viewers get no Run phase button.
 * - `startBlocked`: why the page cannot start a run (the page's `startReason`: editor access, a catalog read that is
 *   not current, or no interpreter), or null. Run phase is disabled with this reason as its title.
 * - `formOpen`: the launch form for this phase is already open.
 * - `open(id)`: opens a run in the work panel; `start()` opens the launch form for this phase.
 *
 * The card polls GET /api/studies/runs/{id} for its latest run, at the run cadence while it is waiting, queued or
 * running and at the library cadence otherwise, to show live progress or the report's headline.
 */
function PhaseCard({ phase, index, latest, blocked, phaseTitle, canEdit, startBlocked, formOpen, open, start }: {
  phase: Phase; index: number; latest?: Run; blocked: string[]; phaseTitle: (id: string) => string;
  canEdit: boolean; startBlocked: string | null; formOpen: boolean; open: (id: string) => void; start: () => void;
}) {
  const live = !!latest && pending(latest);
  const detail = usePoll<RunDetail>(latest ? runPath(latest.id) : null, live ? site.ui.run_poll_ms : site.ui.library_poll_ms).data;
  // A newer run replaces `latest` before its detail arrives; never show the previous run's report under it.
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
          <span className="mono label">Latest · {short(latest.id)} · <Time at={latest.created_at} /> · {duration(latest)}</span>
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
          <button className="btn sm primary" disabled={!!startBlocked || blocked.length > 0 || formOpen}
            title={blocked.length > 0 ? "Complete " + blocked.map(phaseTitle).join(", ") + " first."
              : startBlocked ?? (formOpen ? "The launch form for this phase is open." : undefined)}
            onClick={start}>Run phase</button>
        )}
      </div>
    </li>
  );
}

/** The page's two tabs: the phase pipeline with its runs, and the study registry. */
type View = "phases" | "registry";
/** Header of the workspace run table, shared by the pending frame and the loaded table so the columns never shift. */
const runColumns = <thead>
  <tr><th aria-label="Compare" /><th>Run</th><th>Phase</th><th>State</th><th>Submitted</th><th>Run time</th><th>Operator</th><th>Parents</th><th>Tags</th><th>Outcome</th></tr>
</thead>;

/** The most runs Compare runs overlays; picking another drops the oldest pick. */
const MAX_COMPARE = 6;

/**
 * The run IDs in the address's ?compare= list, or null unless it names 2 to MAX_COMPARE distinct runs. The page
 * still checks that every ID is a run of the open study in this workspace before reading any of them.
 */
function linkedComparison() {
  const ids = readParam("compare").split(",", MAX_COMPARE + 1);
  return ids.length >= 2 && ids.length <= MAX_COMPARE && new Set(ids).size === ids.length ? ids : null;
}

/**
 * The Studies page (#studies), with the flask icon of its route.
 *
 * Polls the catalog (GET /api/studies/catalog) and the workspace's runs (GET /api/studies/runs, at the run cadence
 * while any run is pending). The address's ?study=, ?run=, ?compare= and ?view= choose the open study, run,
 * comparison and tab; the page writes them back with history.replaceState so a reload reopens the same panel, and
 * changes of study or tab go through navigateInApp so the shared navigation guard can ask first. An unsaved launch
 * form or run note holds navigation behind a discard prompt. Writes are enabled only from a current catalog read
 * that says the operator can edit.
 */
export default function StudiesPage() {
  const [refresh, bump] = useState(0);
  const [fast, setFast] = useState(false);
  const catalog = usePoll<Catalog & { limits?: { run_timeout_s?: number; max_active_runs_per_study?: number; max_sweep_runs?: number } }>(catalogPath, site.ui.catalog_poll_ms, refresh);
  const listing = usePoll<{ runs: Run[] }>(runsPath, fast ? site.ui.run_poll_ms : site.ui.library_poll_ms, refresh);
  const [studyParam, setStudyParam] = useState(readParam("study"));
  const [runParam, setRunParam] = useState(readParam("run"));
  const [initialView] = useState(() => readParam("view"));
  const view: View = initialView === "registry" || initialView === "register" ? "registry" : "phases";
  // `formKey` remounts LaunchForm on each open, so reopening a phase starts from fresh defaults.
  const [launchForm, setForm] = useState<{ phase: string; initial?: Run; formKey: number }>({ phase: "", formKey: 0 });
  const { phase: form, initial, formKey } = launchForm;
  const closeForm = () => setForm({ phase: "", formKey: 0 });
  const [comparison, setComparing] = useState(linkedComparison);
  const [picked, setPicked] = useState<string[]>(comparison ?? []);
  const [dirty, setDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  // A launch can finish after the user switches runs, replaces the form or starts a note.
  const latest = useRef({ launchForm, runParam, comparison, noteDirty });
  useLayoutEffect(() => { latest.current = { launchForm, runParam, comparison, noteDirty }; });
  // After a launch: read again, close the form, and open the new run unless the operator has moved on to another
  // run, a comparison or a note. A sweep passes no run, so the page stays where it is.
  function launched(run?: Run) {
    bump((n) => n + 1);
    const current = latest.current;
    if (current.launchForm !== launchForm) return;
    closeForm();
    if (!run || current.noteDirty || current.runParam !== runParam || current.comparison !== comparison) return;
    setComparing(null);
    setRunParam(run.id);
  }
  const discardMessage = dirty && noteDirty ? "Discard the run parameters and unsaved note?" : noteDirty ? DISCARD_NOTES : DISCARD;
  useDraftNavigationGuard(dirty || noteDirty, discardMessage);
  const runs = listing.data?.runs;
  const busyRuns = !!runs?.some(pending);
  useEffect(() => setFast(busyRuns), [busyRuns]);
  const studies = catalog.data?.studies ?? [];
  const linked = runs?.find((r) => r.id === runParam);
  // Prefer the workspace's own recipes on first visit. Explicit links never fall back to a different recipe.
  const defaultStudy = studies.find(s => s.source === "workspace") ?? studies.find(s => !s.managed_by) ?? studies[0];
  const requested = studyParam || linked?.study_id;
  const mismatch = !!linked && linked.study_id !== requested;
  const study = mismatch ? null : requested ? studies.find((s) => s.id === requested)
    : runParam ? null : defaultStudy;
  const orphan = !!catalog.data && !!linked && !mismatch && !study;
  // The workspace run list outlives an archived registration or a removed release recipe.
  const showHistory = !!catalog.data && !catalog.accessDenied && !listing.accessDenied && (view === "registry" || !study);
  const listedIds = new Set(studies.map(s => s.id));
  const unlistedRuns = showHistory ? runs?.filter(r => !listedIds.has(r.study_id)) : undefined;
  const mine = (runs ?? []).filter((r) => r.study_id === study?.id);
  // A sweep has its own allowance; the study's limit counts the runs started one at a time.
  const activeRun = mine.find((r) => active(r) && !r.sweep);
  // Pin a live run through completion without scrolling to it on a background read.
  const [liveId, setLiveId] = useState("");
  const selected = runParam || liveId || activeRun?.id || "";
  useEffect(() => {
    if (!runParam && !liveId && activeRun && view === "phases") setLiveId(activeRun.id);
  }, [runParam, liveId, activeRun?.id, view]);
  // Only fetch comparison details for IDs listed together in this workspace and study.
  const comparing = view === "phases" && !orphan && comparison?.every((id) => mine.some((r) => r.id === id))
    ? comparison : null;
  const panel = useRef<HTMLDivElement>(null);
  // The shell remounts Studies on query navigation. Reset the page once per visit.
  const heading = useRef<HTMLHeadingElement>(null);
  const runHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    // Opening a blank editor is a one-time action. Back returns to the registry.
    if (initialView === "register") history.replaceState(history.state, "", studyUrl({ view: "registry" }));
  }, [initialView]);
  // A deep link can open an older result below the latest phase summaries and sweeps.
  // Follow the chosen panel once, without moving the reader on every poll.
  useEffect(() => {
    if (!formKey && !comparing && !runParam) return;
    const target = panel.current?.querySelector<HTMLElement>(formKey ? ".study-launch" : ".study-work-main");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "start", inline: "nearest" });
  }, [formKey, comparing, runParam, study?.id, orphan, view]);
  // A stale or failed catalog read cannot authorize a launch.
  const writable = !!catalog.data?.can_edit && !catalog.error && !catalog.delayed && !catalog.accessDenied;
  // Why no run can start now, first cause first; null when the catalog authorizes a launch. Run buttons use it as
  // their disabled title.
  const startReason = !catalog.data?.can_edit ? "Starting a run needs editor access in this workspace."
    : catalog.accessDenied ? "Select a workspace you can read to start a run."
    : !writable ? "The study catalog could not be read again. Starting a run waits until it is current."
    : !catalog.data.interpreter.available ? "The study interpreter is not installed on the Simulation Computer."
    : null;
  const ready = !startReason;
  useEffect(() => {
    if (view === "registry") return;
    // Preserve a direct link until we can resolve it against the workspace catalog.
    if (!study || ((runParam || comparison) && !runs)) return;
    if (!studyParam) setStudyParam(study.id);
    if (comparison && !comparing) {
      setComparing(null);
      setPicked([]);
    }
    const url = studyUrl({ study: study.id, run: selected, view: "", compare: comparing?.join(",") ?? "" });
    if (url.href !== location.href) history.replaceState(history.state, "", url);
  }, [study?.id, studyParam, selected, runParam, !!runs, view, comparison, comparing]);
  // Opening another run drops an unsaved note only after the operator agrees.
  async function openRun(id: string) {
    if (id !== selected && noteDirty && !await askToDiscard(DISCARD_NOTES)) return;
    setComparing(null);
    setRunParam(id);
  }
  // The registry remembers the chosen study in history state, so Back returns to the same record.
  function choose(next: string) {
    if (view === "phases" && next === study?.id) return;
    navigateInApp(studyUrl({ study: next, run: "", view: "", compare: "", hasRuns: "" }), () => {
      if (view === "registry") history.replaceState({ ...history.state, registryStudy: next }, "");
    });
  }
  function switchView(next: View, register = false) {
    if (next === view) return;
    navigateInApp(studyUrl({ study: study?.id ?? "", run: "", compare: "", hasRuns: "",
      view: register ? "register" : next === "registry" ? "registry" : "" }));
  }
  const phaseTitle = (id: string) => study?.phases.find((p) => p.id === id)?.title ?? id;
  const machineName = (id: string) => catalog.data?.machines?.find((m) => m.id === id)?.name ?? id;
  const formPhase = study?.phases.find((p) => p.id === form);
  const blockedBy = (phase: Phase) => phase.requires.filter((needed) => !mine.some((r) => r.phase === needed && r.state === "completed"));
  // A study an RSI line starts is read here and never launched here.
  const managed = !!study?.managed_by;
  const nextPhase = managed ? undefined : study?.phases.find((p) => !blockedBy(p).length && !mine.some((r) => r.phase === p.id && r.state === "completed"))
    ?? study?.phases.find((p) => !blockedBy(p).length);
  const openForm = async (id: string, source?: Run) => {
    if (dirty && !await askToDiscard(DISCARD)) return;
    // A column can repeat this phase or supply a parent to a different phase.
    if (source && source.phase !== id) {
      setRunParam(source.id);
      setComparing(null);
    }
    setForm({ phase: id, initial: source?.phase === id ? source : undefined, formKey: formKey + 1 });
  };
  // Keep at most MAX_COMPARE picks, dropping the oldest.
  const togglePick = (id: string) => setPicked((current) => current.includes(id) ? current.filter((x) => x !== id) : [...current, id].slice(-MAX_COMPARE));
  const limits = catalog.data?.limits;
  return (
    <section className="page study-page">
      <header className="page-header study-head">
        <div className="page-title"><h1 ref={heading} tabIndex={-1}>Studies</h1>
          <span className="label">Recipes run in ordered phases. Each run keeps its parameters, parents, code revision and file digests.</span></div>
        <span className="spacer" />
        {view === "phases" && studies.length > 1 && study && (
          <Select aria-label="Study" value={study.id} onValueChange={choose}>
            {studies.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
          </Select>
        )}
        {view === "phases" && catalog.data?.can_edit && nextPhase && (
          <button type="button" className="btn primary" disabled={!ready || !!form}
            title={startReason ?? (form ? "Close the open launch form first." : undefined)} onClick={() => openForm(nextPhase.id)}>
            <Icon name="play" size={15} />Run {nextPhase.title}</button>
        )}
      </header>
      <PageTabs label="Studies view" value={view} onChange={switchView} options={[["phases", "Phases"], ["registry", "Registry"]] as const} />
      {catalog.accessDenied && <Banner tone="warn">Select a workspace you can read to open its studies.</Banner>}
      {!catalog.accessDenied && catalog.data && (catalog.error || catalog.delayed) && (
        <Banner tone="warn">Showing the last verified study catalog. Changes are disabled until it is read again.</Banner>
      )}
      {!catalog.data && !catalog.accessDenied && view === "phases" && (
        // The catalog names the study. Its panel and the runs table keep their frame and wait in their own body.
        <>
          <div className="card study-intro">
            <PanelPending label="Opening the study catalog…" error={catalog.error} retry={() => bump((n) => n + 1)} />
          </div>
          <div className="card study-runs">
            <header className="card-head"><h2>Runs in this workspace</h2></header>
            <div className="table-scroll">
              <table className="data-table" aria-label="Study runs">
                {runColumns}
                <tbody><LoadingTableRow columns={10} label="Reading the runs…" /></tbody>
              </table>
            </div>
          </div>
        </>
      )}
      {!catalog.accessDenied && view === "registry" && (
        <StudyRegistry catalog={catalog.data} runs={runs} runsStale={!!listing.error || listing.delayed}
          writable={writable} refresh={refresh} changed={() => bump((n) => n + 1)}
          register={initialView === "register"} openStudy={choose} />
      )}
      {catalog.data && view === "phases" && !study && !orphan && (runParam || studyParam) && (
        runParam && !runs ? <PanelPending label="Opening the study run…" error={listing.error} retry={() => bump((n) => n + 1)} /> :
        <EmptyState icon="flask" title={studyParam ? "Study unavailable" : "Run unavailable"}
          action={<button className="btn" onClick={() => switchView("registry")}>Open registry</button>}>
          {mismatch ? "The linked run belongs to a different study." :
            studyParam ? <>The study <bdi>{studyParam}</bdi> is not listed in this workspace.</> : "This run is not listed in this workspace."}
        </EmptyState>
      )}
      {catalog.data && view === "phases" && orphan && (
        <div ref={panel} className="study-work">
          <div className="study-work-main" tabIndex={-1}>
            <Banner tone="info">This run belongs to the study {linked.study_id}, which this installation does not list. It stays readable here.</Banner>
            <StudyRun key={selected} id={selected} revision={catalog.data.revision} writable={false} phaseTitle={(id) => id}
              canCancel={writable} machineName={machineName} open={id => navigateInApp(studyUrl({ study: linked.study_id, run: id, compare: "" }))}
              refresh={refresh} setNoteDirty={setNoteDirty} changed={() => bump((n) => n + 1)} />
          </div>
        </div>
      )}
      {catalog.data && view === "phases" && !studyParam && !runParam && studies.length === 0 && (
        <EmptyState icon="flask" title="No study is registered"
          action={catalog.data.can_edit && <button className="btn primary" onClick={() => switchView("registry", true)}>Register a study</button>}>
          A study runs a Python recipe in one or more phases.{catalog.data.can_edit ? "" : " Ask an editor of this workspace to register one."}
        </EmptyState>
      )}
      {showHistory && !runs && !runParam && view === "phases" && (
        <PanelPending label="Reading workspace runs…" error={listing.error} retry={() => bump(n => n + 1)} />
      )}
      {unlistedRuns && unlistedRuns.length > 0 && (
        <section className="card study-runs">
          <header className="card-head"><h2>Runs from unlisted studies</h2></header>
          <p className="label study-registry-note">Open a run to read its report and files. These recipes are unavailable for new runs.</p>
          {(listing.error || listing.delayed) && <Banner tone="warn">Showing the last verified run list. {listing.error}</Banner>}
          <div className="table-scroll">
            <table className="data-table" aria-label="Runs from unlisted studies">
              <thead><tr><th>Run</th><th>Study</th><th>Phase</th><th>State</th><th>Created</th></tr></thead>
              <tbody>{unlistedRuns.map(r => (
                <tr key={r.id} data-run={r.id} aria-selected={r.id === runParam}>
                  <td><a className="btn sm mono" href={studyUrl({ study: r.study_id, run: r.id, view: "", compare: "", hasRuns: "" }).href}>
                    {short(r.id)}</a></td>
                  <td>{r.title || r.study_id}</td><td>{r.phase}</td>
                  <td><StatusBadge status={r.state} /></td><td><Time at={r.created_at} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </section>
      )}
      {catalog.data && view === "phases" && study && (
        <>
          <div className="card study-intro">
            <div className="study-intro-text">
              <div className="study-row wrap"><h2>{study.title}</h2>
                <span className="chip"><Icon name="chip" size={12} />{study.needs_gpu ? `GPU study${study.gpu_memory_gb ? ` · needs ${study.gpu_memory_gb} GB free` : ""}` : "CPU study · GPU hidden"}</span>
                <span className="chip">{study.source === "workspace" ? `Workspace study · r${study.revision}` : "Release study"}</span>
                <span className="chip">{plural(limits?.max_active_runs_per_study ?? 1, "active run")} per workspace · sweeps queue</span>
                {runs && <button className="btn sm" onClick={() => {
                  runHeading.current?.focus({ preventScroll: true });
                  runHeading.current?.scrollIntoView({ block: "center" });
                }}>{listing.error || listing.delayed ? "Last verified runs" : "Workspace runs"} · {mine.length}<Icon name="down" size={13} /></button>}
              </div>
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
          {managed && <Banner tone="info">
            <div>Started by RSI lines. <a href="#rsi">Open RSI</a></div>
            {studies.every((s) => s.managed_by) && (catalog.data.can_edit
              ? <div>To run your own recipe, <button className="btn sm" onClick={() => switchView("registry", true)}>Register a study</button></div>
              : <div>Ask a workspace editor to register a study in the Registry.</div>)}
          </Banner>}
          {!managed && <ol className="study-pipeline" aria-label="Study phases">
            {study.phases.map((phase, index) => (
              <PhaseCard key={phase.id} phase={phase} index={index} latest={mine.find((r) => r.phase === phase.id)}
                blocked={blockedBy(phase)} phaseTitle={phaseTitle} canEdit={!!catalog.data!.can_edit} startBlocked={startReason}
                formOpen={form === phase.id} open={openRun} start={() => openForm(phase.id)} />
            ))}
          </ol>}
          {!managed && <SweepPanel studyId={study.id} refresh={refresh} revision={catalog.data.revision} writable={writable} phaseTitle={phaseTitle}
            machineName={machineName} open={openRun} changed={() => bump((n) => n + 1)} />}
          <div ref={panel} className={"study-work" + (formPhase && (selected || comparing) ? " with-form" : "")}>
            <div className="study-work-main" tabIndex={-1}>
              {comparing ? (
                <CompareRuns key={comparing.join(",")} ids={comparing} open={openRun} phaseTitle={phaseTitle} machineName={machineName}
                  close={() => setComparing(null)} launch={ready && !managed ? openForm : undefined}
                  available={study.phases.filter(p => !blockedBy(p).length)} />
              ) : selected ? (
                <StudyRun key={selected} id={selected} revision={catalog.data.revision} writable={writable} phaseTitle={phaseTitle}
                  machineName={machineName} open={openRun} refresh={refresh} setNoteDirty={setNoteDirty} changed={() => bump((n) => n + 1)} />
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
              <LaunchForm key={formKey} study={study} phase={formPhase} runs={mine} selected={comparing ? "" : selected}
                revision={catalog.data.revision} writable={ready} busyStudy={!!activeRun} machines={catalog.data.machines ?? []}
                maxSweepRuns={limits?.max_sweep_runs ?? 64} initial={initial} setDirty={setDirty} close={closeForm}
                launched={launched} sweepStarted={() => launched()} />
            )}
          </div>
          <div className="card study-runs">
            <header className="card-head">
              <h2 ref={runHeading} tabIndex={-1}>Runs in this workspace</h2>
              {runs && <span className="mono label">{mine.length}</span>}
              <span className="spacer" />
              {picked.length > 0 && <span className="label">{picked.length} selected</span>}
              <button className="btn sm" disabled={picked.length < 2} onClick={async () => {
                if ((dirty || noteDirty) && !await askToDiscard(discardMessage)) return;
                closeForm();
                setComparing([...picked]);
              }}>
                <Icon name="compare" size={14} />Compare{picked.length >= 2 ? " " + picked.length : ""}</button>
              {picked.length > 0 && <button className="btn sm" onClick={() => setPicked([])}>Clear</button>}
            </header>
            {listing.data && (listing.error || listing.delayed) && (
              <Banner tone="warn">Showing the last verified run list. {listing.error}</Banner>
            )}
            {runs && !mine.length ? (
              <p className="study-runs-empty">No run of this study has been started in this workspace.</p>
            ) : <div className="table-scroll">
              <table className="data-table" aria-label="Study runs">
                {runColumns}
                <tbody>
                  {!runs && !listing.error && <LoadingTableRow columns={10} label="Reading the runs…" />}
                  {!runs && listing.error && <tr><td colSpan={10}>{listing.error}</td></tr>}
                  {mine.map((run) => (
                    <tr key={run.id} aria-selected={run.id === selected} data-run={run.id}>
                      <td><input type="checkbox" aria-label={"Compare " + short(run.id)} checked={picked.includes(run.id)} onChange={() => togglePick(run.id)} /></td>
                      <td><button className="btn sm mono" onClick={() => openRun(run.id)}>{short(run.id)}</button>
                        {run.owner?.kind === "rsi" && <span className="chip">RSI</span>}</td>
                      <td>{phaseTitle(run.phase)}{run.sweep && <span className="label"> · sweep #{run.position}</span>}</td>
                      <td><StatusBadge status={run.state} /></td>
                      <td><Time at={run.created_at} /></td>
                      <td className="mono">{duration(run)}</td>
                      <td>{run.actor}</td>
                      <td className="label">{Object.keys(run.parents).map(phaseTitle).join(", ") || "—"}</td>
                      <td>{(run.tags ?? []).map((t) => <span key={t} className="chip">{t}</span>)}</td>
                      <td className="study-outcome">{run.state === "waiting" ? (run.message ?? "Waiting") : active(run) ? "In progress" : run.reason ? (reasons[run.reason] ?? run.reason) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>}
          </div>
        </>
      )}
    </section>
  );
}
