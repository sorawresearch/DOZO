// Registered studies: choose a study, run its phases in order and read each saved report.
import { useEffect, useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, EmptyState, PageHeader, StatusBadge } from "../../ui";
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
  runsPath,
  writeParams,
  type Catalog,
  type Phase,
  type Run,
  type Study,
} from "./api";
import "./studies.css";

const DISCARD = "Discard the parameters you entered for this run?";
const onStudies = (next: URL, current: URL) => next.pathname === current.pathname && next.hash === current.hash;

function LaunchForm({
  study,
  phase,
  runs,
  revision,
  writable,
  setDirty,
  close,
  launched,
}: {
  study: Study;
  phase: Phase;
  runs: Run[];
  revision: string;
  writable: boolean;
  setDirty: (dirty: boolean) => void;
  close: () => void;
  launched: (run: Run) => void;
}) {
  const parameters = phaseParameters(study, phase.id);
  const defaults = Object.fromEntries(parameters.map((p) => [p.name, String(p.default)]));
  const candidates = (needed: string) => runs.filter((r) => r.phase === needed && r.state === "completed");
  const [values, setValues] = useState<Record<string, string>>(defaults);
  const [parents, setParents] = useState<Record<string, string>>({});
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
  const dirty = parameters.some((p) => values[p.name] !== defaults[p.name]) || Object.keys(parents).length > 0;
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
      });
      launched(run);
    } catch (e) {
      setProblem(errorText(e));
      setBusy(false);
    }
  }
  return (
    <form className="card card-pad study-launch" onSubmit={(e) => void submit(e)} aria-label={"Run " + phase.title}>
      <h3>Run {phase.title}</h3>
      {phase.requires.map((needed) => {
        const options = candidates(needed);
        return (
          <label className="field" key={needed}>
            <span>{title(needed)} run to build on</span>
            {options.length === 0 ? (
              <span className="field-error">Complete a {title(needed)} run in this workspace first.</span>
            ) : (
              <Select
                aria-label={title(needed) + " run to build on"}
                value={chosen[needed]}
                onValueChange={(value) => setParents((current) => ({ ...current, [needed]: value }))}
              >
                {options.map((r) => (
                  <option key={r.id} value={r.id}>
                    {timestamp(r.finished_at) + " · " + r.id.slice(-8)}
                  </option>
                ))}
              </Select>
            )}
          </label>
        );
      })}
      {parameters.length === 0 && <p className="label">This phase takes no parameters.</p>}
      {parsed.map(({ spec, problem: issue }) => (
        <label className="field" key={spec.name}>
          <span>
            {spec.name}
            {spec.unit ? " (" + spec.unit + ")" : ""}
          </span>
          {spec.type === "choice" ? (
            <Select
              aria-label={spec.name}
              value={values[spec.name]}
              onValueChange={(value) => setValues((current) => ({ ...current, [spec.name]: value }))}
            >
              {spec.choices!.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </Select>
          ) : (
            <input
              className="input"
              name={spec.name}
              inputMode={spec.type === "string" ? "text" : "decimal"}
              value={values[spec.name] ?? ""}
              aria-invalid={!!issue}
              onChange={(e) => setValues((current) => ({ ...current, [spec.name]: e.target.value }))}
            />
          )}
          <span className="label">
            {spec.doc}
            {spec.type === "int" || spec.type === "float" ? " Range " + spec.min + " to " + spec.max + "." : ""} Default{" "}
            {String(spec.default)}.
          </span>
          {issue && <span className="field-error">{issue}</span>}
        </label>
      ))}
      {problem && <Banner tone="danger">{problem}</Banner>}
      <div className="study-actions">
        <button className="btn primary" type="submit" disabled={busy || invalid || !writable}>
          {busy ? "Submitting…" : "Start run"}
        </button>
        <button
          className="btn"
          type="button"
          disabled={busy}
          onClick={() => {
            if (!dirty || window.confirm(DISCARD)) close();
          }}
        >
          Close
        </button>
      </div>
    </form>
  );
}

export default function StudiesPage() {
  const [refresh, bump] = useState(0);
  const [fast, setFast] = useState(false);
  const catalog = usePoll<Catalog>(catalogPath, site.ui.catalog_poll_ms, refresh);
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
  const selected = runParam && (!linked || linked.study_id === study?.id) ? runParam : "";
  // A stale or failed catalog read cannot authorize a launch.
  const writable = !!catalog.data?.can_edit && !catalog.error && !catalog.delayed && !catalog.accessDenied;
  const ready = writable && !!catalog.data?.interpreter.available && !mine.some(active);
  useEffect(() => writeParams({ study: study?.id ?? "", run: selected }), [study?.id, selected]);
  function choose(next: string) {
    if (next === study?.id || (dirty && !window.confirm(DISCARD))) return;
    setStudyParam(next);
    setRunParam("");
    setForm("");
  }
  const phaseTitle = (id: string) => study?.phases.find((p) => p.id === id)?.title ?? id;
  const formPhase = study?.phases.find((p) => p.id === form);
  return (
    <section className="page study-page">
      <PageHeader title="Studies" eyebrow="Experiments">
        {studies.length > 1 && study && (
          <Select aria-label="Study" value={study.id} onValueChange={choose}>
            {studies.map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </Select>
        )}
      </PageHeader>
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
          <div className="card card-pad study-intro">
            <h2>{study.title}</h2>
            <p>{study.description}</p>
            <p className="label">
              {study.needs_gpu ? "Uses the research GPU." : "Runs on the CPU and leaves the research GPU free."} Module{" "}
              <code>{study.module}</code>.
            </p>
            {!catalog.data.can_edit && <Banner tone="info">You can read this workspace. Starting or cancelling a run needs editor access.</Banner>}
            {catalog.data.can_edit && !catalog.data.interpreter.available && (
              <Banner tone="warn">The study interpreter is not installed on this host: {catalog.data.interpreter.path}</Banner>
            )}
          </div>
          <ol className="study-pipeline" aria-label="Study phases">
            {study.phases.map((phase, index) => {
              const latest = mine.find((r) => r.phase === phase.id);
              const blocked = phase.requires.filter((needed) => !mine.some((r) => r.phase === needed && r.state === "completed"));
              return (
                <li className="card card-pad" key={phase.id} data-phase={phase.id}>
                  <div className="study-phase-head">
                    <span className="label">Phase {index + 1}</span>
                    {latest ? <StatusBadge status={latest.state} /> : <span className="label">Not run</span>}
                  </div>
                  <h3>{phase.title}</h3>
                  <p>{phase.description}</p>
                  {phase.requires.length > 0 && <p className="label">Requires {phase.requires.map(phaseTitle).join(", ")}.</p>}
                  <div className="study-actions">
                    {latest && (
                      <button className="btn sm" onClick={() => setRunParam(latest.id)}>
                        Open latest run
                      </button>
                    )}
                    {catalog.data!.can_edit && (
                      <button
                        className="btn sm primary"
                        disabled={!ready || blocked.length > 0 || form === phase.id}
                        title={
                          blocked.length > 0
                            ? "Complete " + blocked.map(phaseTitle).join(", ") + " first."
                            : mine.some(active)
                              ? "A run of this study is active in the workspace."
                              : undefined
                        }
                        onClick={() => {
                          if (!dirty || window.confirm(DISCARD)) setForm(phase.id);
                        }}
                      >
                        Run phase
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {formPhase && (
            <LaunchForm
              key={study.id + ":" + formPhase.id}
              study={study}
              phase={formPhase}
              runs={mine}
              revision={catalog.data.revision}
              writable={ready}
              setDirty={setDirty}
              close={() => setForm("")}
              launched={(run) => {
                setForm("");
                setRunParam(run.id);
                bump((n) => n + 1);
              }}
            />
          )}
          <div className="card">
            <header className="card-head">
              <h2>Runs</h2>
              {runs && <span className="label">{mine.length} in this workspace</span>}
            </header>
            {listing.data && (listing.error || listing.delayed) && (
              <Banner tone="warn">Showing the last verified run list. {listing.error}</Banner>
            )}
            <div className="table-scroll">
              <table className="data-table" aria-label="Study runs">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Phase</th>
                    <th>State</th>
                    <th>Submitted</th>
                    <th>Run time</th>
                    <th>Operator</th>
                  </tr>
                </thead>
                <tbody>
                  {!runs && !listing.error && <LoadingTableRow columns={6} label="Reading the runs…" />}
                  {!runs && listing.error && (
                    <tr>
                      <td colSpan={6}>{listing.error}</td>
                    </tr>
                  )}
                  {runs && mine.length === 0 && (
                    <tr>
                      <td colSpan={6}>No run of this study has been started in this workspace.</td>
                    </tr>
                  )}
                  {mine.map((run) => (
                    <tr key={run.id} aria-selected={run.id === selected} data-run={run.id}>
                      <td>
                        <button className="btn sm" onClick={() => setRunParam(run.id)}>
                          {run.id.slice(-8)}
                        </button>
                      </td>
                      <td>{phaseTitle(run.phase)}</td>
                      <td>
                        <StatusBadge status={run.state} />
                      </td>
                      <td>{timestamp(run.created_at)}</td>
                      <td>{duration(run)}</td>
                      <td>{run.actor}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          {selected && (
            <StudyRun
              key={selected}
              id={selected}
              revision={catalog.data.revision}
              writable={writable}
              phaseTitle={phaseTitle}
              open={setRunParam}
              changed={() => bump((n) => n + 1)}
            />
          )}
        </>
      )}
    </section>
  );
}
