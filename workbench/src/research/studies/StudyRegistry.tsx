// Studies a workspace registers: list, edit as numbered revisions, check the recipe module, archive.
// Release studies are listed read-only. Design: design/prototype/StudyRegister.dc.html.
// The Registry tab of the Studies page. It polls GET /api/studies/registry (the workspace's records with their
// revision history, and the IDs of release studies) and takes the catalog and run list the page already polls.
// Editors register a study, save a new revision, check the recipe module on the Simulation Computer and
// archive or restore a record; each is a POST /api/studies/registry carrying the catalog revision, and a save also
// carries the record revision it was edited from, so the server refuses a save over a newer revision.
import { useEffect, useRef, useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, Icon, Time } from "../../ui";
import { LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { askToDiscard, reviewDrafts } from "../../navigationDecision";
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
import {
  archiveStudy,
  checkModule,
  orderedJson,
  readParam,
  registryPath,
  studyUrl,
  saveStudy,
  type Catalog,
  type ModuleCheck,
  type Parameter,
  type RegistryRecord,
  type Run,
  type Study,
} from "./api";

/** Discard prompt for an edited registration form. */
const DISCARD = "Discard the study you are editing?";
/** Parameter types the form offers, in menu order. `rsi_revision` is offered only when the RSI component is installed. */
const TYPES: Parameter["type"][] = ["int", "float", "string", "choice", "rsi_revision"];

/** A phase as typed: `requires` is a comma-separated list of earlier phase IDs. */
type PhaseDraft = { id: string; title: string; description: string; requires: string };
/**
 * A parameter as typed. Every value is the field's text; `choices` and `phases` are comma-separated lists, and
 * `min` and `max` apply to `int` and `float` only. toStudy converts and checks the numbers.
 */
type ParamDraft = { name: string; type: Parameter["type"]; default: string; min: string; max: string; choices: string;
  unit: string; doc: string; phases: string };
/** The whole registration form as text, so every keystroke survives until save. `gpu_memory_gb` is GB, optional. */
type Draft = { id: string; title: string; description: string; module: string; needs_gpu: boolean; gpu_memory_gb: string;
  phases: PhaseDraft[]; parameters: ParamDraft[] };

/** The non-empty, trimmed items of a comma-separated field. */
const list = (text: string) => text.split(",").map((t) => t.trim()).filter(Boolean);
const blankPhase = (): PhaseDraft => ({ id: "", title: "", description: "", requires: "" });
const blankParam = (): ParamDraft => ({ name: "", type: "int", default: "", min: "", max: "", choices: "", unit: "", doc: "", phases: "" });

/** The form's text for a saved study, or a blank form with one empty phase when `study` is absent. */
function toDraft(study?: Study): Draft {
  if (!study) return { id: "", title: "", description: "", module: "", needs_gpu: false, gpu_memory_gb: "",
    phases: [blankPhase()], parameters: [] };
  return {
    id: study.id, title: study.title, description: study.description, module: study.module, needs_gpu: study.needs_gpu,
    gpu_memory_gb: study.gpu_memory_gb != null ? String(study.gpu_memory_gb) : "",
    phases: study.phases.map((p) => ({ id: p.id, title: p.title, description: p.description, requires: p.requires.join(", ") })),
    parameters: study.parameters.map((p) => ({ name: p.name, type: p.type, default: String(p.default), min: p.min != null ? String(p.min) : "",
      max: p.max != null ? String(p.max) : "", choices: (p.choices ?? []).join(", "), unit: p.unit ?? "", doc: p.doc, phases: (p.phases ?? []).join(", ") })),
  };
}

/**
 * Check a comma-separated list of phase IDs against `allowed`. Returns "" when every ID is allowed and listed once,
 * otherwise the field error. `earlier` words the error for a Requires field, where only earlier phases count.
 */
function phaseReferences(text: string, allowed: Set<string>, earlier = false) {
  const ids = list(text);
  const unknown = ids.filter(id => !allowed.has(id));
  if (unknown.length) return (earlier ? "Not an earlier phase ID: " : "Unknown phase ID: ") + unknown.join(", ") + ".";
  return new Set(ids).size !== ids.length ? "List each phase only once." : "";
}

// Phase order is execution order. Recheck dependents after a phase is renamed or removed.
function phaseProblems(phases: PhaseDraft[]) {
  const earlier = new Set<string>();
  return phases.map(phase => {
    const id = phase.id.trim();
    const repeated = earlier.has(id);
    const requires = phaseReferences(phase.requires, earlier, true);
    earlier.add(id);
    return {
      id: repeated && id ? "Each phase needs a unique ID." : "",
      requires,
    };
  });
}

/**
 * The study a save sends. Trims every text field, converts numeric defaults and bounds, and drops empty units,
 * choices and phase scopes. Throws an Error with a field-specific message when a number does not parse; the editor
 * shows that message instead of sending the save.
 */
function toStudy(d: Draft): Study {
  const number = (text: string, what: string) => {
    const value = Number(text);
    if (text.trim() === "" || !Number.isFinite(value)) throw new Error(`${what} must be a number.`);
    return value;
  };
  const study: Study = {
    id: d.id.trim(), title: d.title.trim(), description: d.description.trim(), module: d.module.trim(), needs_gpu: d.needs_gpu,
    phases: d.phases.map((p) => ({ id: p.id.trim(), title: p.title.trim(), description: p.description.trim(), requires: list(p.requires) })),
    parameters: d.parameters.map((p) => {
      const numeric = p.type === "int" || p.type === "float";
      const row: Parameter = { name: p.name.trim(), type: p.type, doc: p.doc.trim(),
        default: numeric ? number(p.default, `The default of ${p.name || "a parameter"}`) : p.default };
      if (numeric) { row.min = number(p.min, `The minimum of ${p.name}`); row.max = number(p.max, `The maximum of ${p.name}`); }
      if (p.type === "choice") row.choices = list(p.choices);
      if (p.unit.trim()) row.unit = p.unit.trim();
      if (list(p.phases).length) row.phases = list(p.phases);
      return row;
    }),
  };
  if (d.needs_gpu && d.gpu_memory_gb.trim()) study.gpu_memory_gb = number(d.gpu_memory_gb, "GPU memory needed");
  return study;
}

// Compare the file with what the editor could actually save, ignoring JSON key order.
// This catches unsupported fields and e.g. a single choice containing a comma.
/**
 * Read a study JSON file: one study, or a registry document `{ schema_version: 1, studies: [...] }`. Studies a
 * component manages (`managed_by`) are skipped. Throws on a non-finite or unsafe integer, an unknown schema version,
 * a missing required field, a value the form cannot round-trip, or a repeated study ID.
 */
function studyDrafts(text: string) {
  const document = JSON.parse(text, (_, value) => {
    if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      throw new Error("Invalid number");
    }
    return value;
  });
  const entries: Study[] = "studies" in document ? document.studies : [document];
  if (!Array.isArray(entries) || ("schema_version" in document && document.schema_version !== 1)) throw new Error("Invalid registry");
  const drafts = entries.filter(entry => !("managed_by" in entry)).map(entry => {
    const draft = toDraft(entry);
    if (!draft.id || !draft.title || !draft.module || !draft.description || typeof draft.needs_gpu !== "boolean" ||
        !draft.phases.length || draft.phases.some(p => !p.id || !p.title || !p.description) ||
        draft.parameters.some(p => !TYPES.includes(p.type) || !p.name || !p.doc) ||
        orderedJson(entry) !== orderedJson(toStudy(draft))) throw new Error("Invalid study");
    return draft;
  });
  if (new Set(drafts.map(d => d.id)).size !== drafts.length) throw new Error("Duplicate study ID");
  return drafts;
}

// Mounted only on a pristine new form. Finishing a file read never writes to the editor.
/**
 * "Load study JSON": reads a local file (at most 4 MiB) in the browser and lists its studies; "Use draft" passes the
 * chosen one to `apply`, which fills the form. Nothing is uploaded until the operator saves.
 */
function StudyImport({ apply }: { apply: (draft: Draft) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [id, setId] = useState("");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const selected = drafts.find(d => d.id === id);
  async function read(file: File) {
    setReading(true);
    setDrafts([]);
    setId("");
    setError("");
    try {
      if (file.size > 4 * 1024 * 1024) {
        setError("Choose a study JSON file of at most 4 MiB.");
        return;
      }
      const options = studyDrafts(await file.text());
      setDrafts(options);
      if (!options.length) setError("This file has no workspace studies. Component-managed studies are excluded.");
    } catch {
      setError("Cannot load this study JSON. Check the fields and use only values the form can preserve.");
    } finally {
      setReading(false);
    }
  }
  return <>
    <div className="study-row wrap">
      <input ref={input} type="file" hidden accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void read(file);
      }} />
      <button className="btn sm" type="button" disabled={reading} onClick={() => input.current?.click()}>Load study JSON</button>
      <span className="label">Review a local definition before saving. The file stays in your browser.</span>
    </div>
    {error && <Banner tone="danger">{error}</Banner>}
    {drafts.length > 0 && <div className="study-row wrap">
      <Select aria-label="Study from file" value={id} onValueChange={setId}>
        <option value="" disabled>Choose a study</option>
        {drafts.map(d => <option key={d.id} value={d.id}>{d.title} ({d.id})</option>)}
      </Select>
      <button className="btn sm" type="button" disabled={!selected} onClick={() => selected && apply(selected)}>Use draft</button>
    </div>}
  </>;
}

/**
 * The registration form for a new study (`record` null) or the next revision of a workspace study.
 *
 * - `catalog`: supplies the revision every write sends and whether the RSI component is installed (a study that
 *   component manages is listed). Without it an `rsi_revision` parameter blocks the save with a warning.
 * - `writable`: the operator can edit and the catalog read is current; Check module and Save need it.
 * - `close()`: leaves the form, after a discard prompt when it was edited.
 * - `saved(id)`: called after a successful save, unless the form was unmounted while the save was in flight.
 *
 * Check module sends `{ action: "check", module }` and lists the server's import checks. Save sends the study with
 * the record revision it was loaded from (null for a new study). The form is inert while either request runs, and
 * the navigation guard is released only once the save succeeded.
 */
function Editor({ record, catalog, writable, close, saved }: {
  record: RegistryRecord | null; catalog: Catalog; writable: boolean; close: () => void; saved: (id: string) => void;
}) {
  const initial = toDraft(record?.entry);
  const [draft, setDraft] = useState<Draft>(initial);
  const [operation, setOperation] = useState<"check" | "save" | null>(null);
  const busy = operation !== null;
  const [problem, setProblem] = useState("");
  const [check, setCheck] = useState<ModuleCheck | null>(null);
  const issues = phaseProblems(draft.phases);
  const phaseIds = new Set(draft.phases.map(p => p.id.trim()));
  const scopes = draft.parameters.map(p => phaseReferences(p.phases, phaseIds));
  const rsiInstalled = catalog.studies.some(study => study.managed_by === "rsi");
  const missingRsi = !rsiInstalled && draft.parameters.some(p => p.type === "rsi_revision");
  const canSave = writable && !busy && !missingRsi && !issues.some(issue => issue.id || issue.requires) && !scopes.some(Boolean);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  // While saving, the guard holds navigation; `committed()` releases it once the server accepted the revision.
  const committed = useDraftNavigationGuard(dirty, DISCARD, undefined, operation === "save");
  const editor = useRef<HTMLFormElement>(null);
  useEffect(() => {
    editor.current?.focus({ preventScroll: true });
    editor.current?.scrollIntoView({ block: "start", inline: "nearest" });
  }, []);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setPhase = (i: number, patch: Partial<PhaseDraft>) => set({ phases: draft.phases.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const setParam = (i: number, patch: Partial<ParamDraft>) => set({ parameters: draft.parameters.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  async function run(kind: "check" | "save", action: () => Promise<void>) {
    setOperation(kind);
    setProblem("");
    // A local Error (from toStudy) carries its own message; a server refusal has a status and goes through errorText.
    try { await action(); } catch (e) { setProblem(e instanceof Error && !("status" in e) ? e.message : errorText(e)); } finally { setOperation(null); }
  }
  const verify = () => run("check", async () => setCheck(await checkModule(catalog.revision, draft.module.trim())));
  const save = () => run("save", async () => {
    const study = toStudy(draft);
    await saveStudy(catalog.revision, study, record?.revision ?? null);
    // The operator may have left the registry while the save was in flight; do not navigate them back.
    if (!editor.current?.isConnected) return;
    committed();
    saved(study.id);
  });
  return (
    <form ref={editor} tabIndex={-1} inert={busy} className="card study-editor" aria-label={record ? "Edit " + record.entry.title : "Register a study"} onSubmit={(e) => { e.preventDefault(); if (canSave && dirty) void save(); }}>
      <header className="study-row wrap">
        <div className="study-sweep-title"><h3>{record ? record.entry.title : "Register a study"}</h3>
          <span className="label">{record ? `Workspace study · revision ${record.revision} → ${record.revision + 1}` : "Workspace study · first revision"}</span></div>
      </header>
      {!record && !dirty && <StudyImport apply={value => {
        setDraft(value);
        setCheck(null);
        setProblem("");
        editor.current?.querySelector<HTMLInputElement>('input[aria-label="Study ID"]')?.focus();
      }} />}
      <p className="label">Install your Python package on the Simulation Computer before checking its module. Use the phase IDs and parameter names your recipe accepts.</p>
      <div className="study-two">
        <label className="field"><span>Study ID</span>
          <input className="input mono" required aria-label="Study ID" value={draft.id} disabled={!!record} placeholder="my-study" onChange={(e) => set({ id: e.target.value })} /></label>
        <label className="field"><span>Title</span>
          <input className="input" required aria-label="Title" value={draft.title} placeholder="Study name" onChange={(e) => set({ title: e.target.value })} /></label>
      </div>
      <label className="field"><span>Recipe module</span>
        <span className="study-row study-module"><input className="input mono" required aria-label="Recipe module" value={draft.module} placeholder="my_package.my_study"
          onChange={(e) => { set({ module: e.target.value }); setCheck(null); }} />
          <button type="button" className="btn" disabled={!writable || busy || !draft.module.trim()} onClick={() => void verify()}><Icon name="check" size={14} />{operation === "check" ? "Checking…" : "Check module"}</button></span></label>
      {check && (
        <ul className="study-checks" aria-label="Module checks">
          {check.checks.map((c) => (
            <li key={c.label}><Icon name={c.ok ? "ok" : "warn"} size={15} /><span><b>{c.label}</b>{c.detail && <span className="label mono">{c.detail}</span>}</span></li>
          ))}
          <li className="label">Interpreter {check.interpreter}</li>
        </ul>
      )}
      <label className="field"><span>Description</span>
        <textarea className="input" required aria-label="Description" rows={3} value={draft.description} placeholder="What question does this study address?" onChange={(e) => set({ description: e.target.value })} /></label>
      <div className="study-two">
        <label className="study-queue"><input type="checkbox" checked={draft.needs_gpu} onChange={(e) => set({ needs_gpu: e.target.checked })} />
          <span><b>GPU study</b><span className="label">Otherwise the recipe runs with the GPU hidden.</span></span></label>
        {draft.needs_gpu && <label className="field"><span>GPU memory needed (GB, optional)</span>
          <input className="input mono" aria-label="GPU memory needed" inputMode="decimal" value={draft.gpu_memory_gb} onChange={(e) => set({ gpu_memory_gb: e.target.value })} /></label>}
      </div>
      <span className="study-sec">Phases · at least one required</span>
      <span className="label">Add phases in execution order. For a dependent phase, list the earlier phase IDs in Requires, separated by commas.</span>
      {draft.phases.map((p, i) => (
        <fieldset className="study-edit-group" key={i}>
          <legend>Phase {i + 1}</legend>
          <div className="study-edit-fields">
            <label className="field"><span>ID</span>
              <input className="input mono" aria-label={`Phase ${i + 1} ID`} required placeholder="e.g. evaluate" aria-invalid={!!issues[i].id} value={p.id} onChange={(e) => setPhase(i, { id: e.target.value })} />
              {issues[i].id && <span className="field-error">{issues[i].id}</span>}</label>
            <label className="field"><span>Title</span>
              <input className="input" aria-label={`Phase ${i + 1} title`} required placeholder="e.g. Evaluation" value={p.title} onChange={(e) => setPhase(i, { title: e.target.value })} /></label>
            <label className="field"><span>Requires</span>
              <input className="input mono" aria-label={`Phase ${i + 1} requires`} value={p.requires} aria-invalid={!!issues[i].requires} disabled={i === 0 && !p.requires}
                placeholder={i === 0 ? "None" : "Earlier phase IDs"} onChange={(e) => setPhase(i, { requires: e.target.value })} />
              {issues[i].requires && <span className="field-error">{issues[i].requires}</span>}</label>
          </div>
          <div className="study-row">
            <label className="field"><span>Description</span>
              <textarea className="input" rows={2} aria-label={`Phase ${i + 1} description`} required placeholder="What does this phase do?" value={p.description} onChange={(e) => setPhase(i, { description: e.target.value })} /></label>
            <button type="button" className="icon-btn" aria-label={`Remove phase ${i + 1}`} disabled={draft.phases.length === 1}
              onClick={() => set({ phases: draft.phases.filter((_, j) => j !== i) })}><Icon name="trash" size={14} /></button>
          </div>
        </fieldset>
      ))}
      <button type="button" className="btn sm" onClick={() => set({ phases: [...draft.phases, blankPhase()] })}><Icon name="plus" size={13} />Add phase</button>
      <span className="study-sec">Parameters · optional</span>
      {draft.parameters.map((p, i) => {
        const numeric = p.type === "int" || p.type === "float";
        const revision = p.type === "rsi_revision";
        return (
          <fieldset className="study-edit-group" key={i}>
            <legend>Parameter {i + 1}</legend>
            <div className="study-edit-fields">
              <label className="field"><span>Name</span>
                <input className="input mono" aria-label={`Parameter ${i + 1} name`} value={p.name} onChange={(e) => setParam(i, { name: e.target.value })} /></label>
              <div className="field"><span>Type</span>
                <Select className="input" aria-label={`Parameter ${i + 1} type`} value={p.type} onValueChange={(v) => setParam(i,
                  v === "rsi_revision" ? { type: v, default: "", unit: "" } : { type: v as Parameter["type"] })}>
                  {TYPES.filter(t => t !== "rsi_revision" || rsiInstalled || revision).map((t) => <option key={t} value={t}>{t}</option>)}</Select></div>
              <label className="field"><span>Default</span>
                <input className="input mono" aria-label={`Parameter ${i + 1} default`} disabled={revision} value={p.default} onChange={(e) => setParam(i, { default: e.target.value })} /></label>
              {numeric && <>
                <label className="field"><span>Min</span>
                  <input className="input mono" aria-label={`Parameter ${i + 1} minimum`} value={p.min} onChange={(e) => setParam(i, { min: e.target.value })} /></label>
                <label className="field"><span>Max</span>
                  <input className="input mono" aria-label={`Parameter ${i + 1} maximum`} value={p.max} onChange={(e) => setParam(i, { max: e.target.value })} /></label>
              </>}
              {p.type === "choice" && <label className="field study-edit-choices"><span>Choices</span>
                <input className="input mono" aria-label={`Parameter ${i + 1} choices`} value={p.choices} onChange={(e) => setParam(i, { choices: e.target.value })} /></label>}
              <label className="field"><span>Unit</span>
                <input className="input" aria-label={`Parameter ${i + 1} unit`} disabled={revision} value={p.unit} onChange={(e) => setParam(i, { unit: e.target.value })} /></label>
              <label className="field"><span>Phases</span>
                <input className="input mono" aria-label={`Parameter ${i + 1} phases`} aria-invalid={!!scopes[i]} value={p.phases} placeholder="All if blank"
                  onChange={(e) => setParam(i, { phases: e.target.value })} />
                {scopes[i] && <span className="field-error">{scopes[i]}</span>}</label>
            </div>
            <div className="study-row">
              <label className="field"><span>Description</span>
                <textarea className="input" rows={2} aria-label={`Parameter ${i + 1} description`} value={p.doc} onChange={(e) => setParam(i, { doc: e.target.value })} /></label>
              <button type="button" className="icon-btn" aria-label={`Remove parameter ${i + 1}`}
                onClick={() => set({ parameters: draft.parameters.filter((_, j) => j !== i) })}><Icon name="trash" size={14} /></button>
            </div>
          </fieldset>);
      })}
      <button type="button" className="btn sm" onClick={() => set({ parameters: [...draft.parameters, blankParam()] })}><Icon name="plus" size={13} />Add parameter</button>
      {missingRsi && <Banner tone="warn">This study requires the RSI component. Install it before saving or remove the revision parameter.</Banner>}
      <Banner tone="info">Saving creates revision {record ? record.revision + 1 : 1}. Every run pins the revision it used, so earlier runs keep theirs and stay reproducible.</Banner>
      {problem && <Banner tone="danger">{problem}</Banner>}
      <div className="study-actions end">
        <button type="button" className="btn" disabled={busy} onClick={async () => { if (!dirty || await askToDiscard(DISCARD)) close(); }}>Cancel</button>
        <button type="submit" className="btn primary" disabled={!canSave || !dirty}>{operation === "save" ? "Saving…" : `Save revision ${record ? record.revision + 1 : 1}`}</button>
      </div>
    </form>
  );
}

/**
 * The Registry tab: release studies (read-only) and the workspace's registered studies, with run counts, the editor
 * beside the table and the revision history of the record being edited.
 *
 * - `catalog`: null until GET /api/studies/catalog answers. The table and the workspace's own rows do not wait for it;
 *   the release rows come from it.
 * - `writable`: the operator can edit and the catalog read is current. Register, Edit, Archive and Restore need it.
 * - `refresh`: bumps re-read the registry; `changed()` asks the page to read the catalog and runs again after a write.
 * - `openStudy(id)`: opens a study's Phases view.
 *
 * The "Only studies with runs" filter is kept in the address (?hasRuns=1). The study row the operator scrolled to is
 * kept in history state, so Back from a study returns focus to its Open button.
 */
export function StudyRegistry({ catalog, runs, runsStale, writable, refresh, changed, openStudy, register = false }: {
  /**
   * The workspace's runs, undefined until GET /api/studies/runs answers: only the run counts and the "Only studies
   * with runs" filter wait for them. `runsStale` marks a list kept from the last successful read.
   */
  runs?: Run[]; runsStale: boolean;
  catalog: Catalog | null; writable: boolean; refresh: number; changed: () => void; openStudy: (id: string) => void;
  /** Open the registration form at once, when the reader came here to register a study. */
  register?: boolean;
}) {
  const registry = usePoll<{ workspace: RegistryRecord[]; release: string[] }>(registryPath, site.ui.library_poll_ms, refresh);
  const [editing, setEditing] = useState<RegistryRecord | "new" | null>(register ? "new" : null);
  const [problem, setProblem] = useState("");
  const [hasRuns, setHasRuns] = useState(() => readParam("hasRuns") === "1");
  // Back remounts the registry before the catalog and workspace rows may be ready.
  const [returnId, setReturnId] = useState<string>(() => history.state?.registryStudy ?? "");
  const returnButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (editing) return;
    // A reload can finish restoring the scroll position before the rows arrive.
    function rememberRow() {
      const row = window.scrollY > 0
        ? document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest<HTMLElement>("tr[data-study]")
        : null;
      const registryStudy = row?.dataset.study;
      if (registryStudy !== history.state?.registryStudy) history.replaceState({ ...history.state, registryStudy }, "");
    }
    document.addEventListener("scrollend", rememberRow);
    return () => document.removeEventListener("scrollend", rememberRow);
  }, [editing]);
  // Return focus to the remembered row's Open button once the rows it depends on are listed, then forget it. Only
  // move focus when the page heading still holds it, so a reader who already moved on keeps their place.
  useEffect(() => {
    if (!returnId || !catalog || (hasRuns && !runs)) return;
    const button = returnButton.current;
    if (!button && !registry.data && !registry.error) return;
    setReturnId("");
    if (!button || !document.activeElement?.matches(".study-head h1")) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "center", inline: "nearest" });
  }, [returnId, catalog, registry.data, registry.error, hasRuns, runs]);
  function openButton(id: string, title: string) {
    return <button ref={returnId === id ? returnButton : undefined} className="btn sm"
      aria-label={`Open ${title}`} onClick={() => openStudy(id)}>Open</button>;
  }
  function filterByRuns(checked: boolean) {
    setHasRuns(checked);
    setReturnId("");
    history.replaceState({ ...history.state, registryStudy: undefined }, "", studyUrl({ hasRuns: checked ? "1" : "" }));
  }
  const counts = new Map<string, number>();
  for (const { study_id } of runs ?? []) counts.set(study_id, (counts.get(study_id) ?? 0) + 1);
  const records = (registry.data?.workspace ?? []).filter(r => !hasRuns || counts.has(r.id));
  const release = catalog?.studies.filter(s => s.source !== "workspace" && (!hasRuns || counts.has(s.id))) ?? [];
  function runCount(id: string) {
    if (!runs) return null;
    const n = counts.get(id) ?? 0;
    return <span className="label"> · {n} {n === 1 ? "run" : "runs"}</span>;
  }
  // Losing edit access or the registry closes the editor.
  useEffect(() => { if (catalog?.can_edit === false || registry.unavailable) setEditing(null); }, [catalog?.can_edit, registry.unavailable]);
  // Switching records asks about the open draft first through the shared draft review.
  async function edit(record: RegistryRecord) {
    if (editing !== "new" && editing?.id === record.id) return;
    const review = editing && reviewDrafts();
    if (review && !await review) return;
    setEditing(record);
  }
  // Archive or restore, sending the record revision shown as `base_revision`, as a save does.
  async function toggle(record: RegistryRecord) {
    if (!catalog) return;
    setProblem("");
    try {
      await archiveStudy(catalog.revision, record.id, !record.archived, record.revision);
      changed();
    } catch (e) {
      setProblem(errorText(e));
    }
  }
  return (
    <div className={"study-work" + (editing ? " with-editor" : "")}>
      <section className="card study-runs" aria-label="Registered studies">
        <header className="card-head">
          <h2>Registered studies</h2>
          <span className="spacer" />
          {writable && !editing && <button className="btn sm primary" onClick={() => setEditing("new")}><Icon name="plus" size={14} />Register a study</button>}
        </header>
        <p className="label study-registry-note">Each run keeps the workspace study revision it used. Release studies are read-only.</p>
        <div className="study-registry-note">
          <label className="study-row"><input type="checkbox" checked={hasRuns} disabled={!hasRuns && !runs}
            onChange={e => filterByRuns(e.target.checked)} />Only studies with runs in this workspace</label>
          {runsStale && <span className="label">{runs ? "Showing the last verified run counts." : "Run counts unavailable."}</span>}
        </div>
        {problem && <Banner tone="danger">{problem}</Banner>}
        {registry.error && <Banner tone="warn">Showing the last verified registry. {registry.error}</Banner>}
        <div className="table-scroll">
          <table className="data-table study-registry" aria-label="Study registry">
            <thead><tr><th>Study</th><th>Source</th><th>Needs</th><th>Last saved</th><th /></tr></thead>
            <tbody>
              {(!registry.data || !catalog) && !registry.error && <LoadingTableRow columns={5} label="Reading the registry…" />}
              {release.map((s) => (
                <tr key={s.id} data-study={s.id}>
                  <td><b>{s.title}</b>{runCount(s.id)}<br /><span className="mono label">{s.module}</span></td>
                  <td><span className="chip"><Icon name="lock" size={12} />Release</span></td>
                  <td><span className="chip">{s.needs_gpu ? `GPU${s.gpu_memory_gb ? ` · ${s.gpu_memory_gb} GB` : ""}` : "CPU"}</span></td>
                  <td className="label study-no-save">—</td>
                  <td>{openButton(s.id, s.title)}</td>
                </tr>
              ))}
              {records.map((r) => (
                <tr key={r.id} data-study={r.id} data-archived={r.archived || undefined}>
                  <td><b>{r.entry.title}</b>{runCount(r.id)}<br /><span className="mono label">{r.entry.module}</span></td>
                  <td><span className="chip tone-accent">Workspace · r{r.revision}</span>{r.archived && <span className="chip">Archived</span>}</td>
                  <td><span className="chip">{r.entry.needs_gpu ? `GPU${r.entry.gpu_memory_gb ? ` · ${r.entry.gpu_memory_gb} GB` : ""}` : "CPU"}</span></td>
                  <td className="label">{r.revisions.at(-1)!.author} · <Time at={r.revisions.at(-1)!.at} /></td>
                  <td><div className="study-cmp-actions">
                    {!r.archived && openButton(r.id, r.entry.title)}
                    {writable && !r.archived && <button className="btn sm" onClick={() => void edit(r)}>Edit</button>}
                    {writable && <button className="btn sm" onClick={() => void toggle(r)}>{r.archived ? "Restore" : "Archive"}</button>}
                  </div></td>
                </tr>
              ))}
              {registry.data && catalog && !release.length && !records.length && <tr><td colSpan={5}>
                {hasRuns && !runs
                  ? runsStale ? "Clear the filter to show all studies while run counts are unavailable." : "Checking workspace runs…"
                  : hasRuns ? "No listed study has a run in this workspace." : "No study is currently registered."}
              </td></tr>}
            </tbody>
          </table>
        </div>
        {catalog?.can_edit && !registry.unavailable && editing && editing !== "new" && (
          <details className="study-block"><summary>Revisions of {editing.entry.title}</summary>
            <ul className="study-files">{[...editing.revisions].reverse().map((v) => (
              <li key={v.n}><span className="mono">r{v.n}</span><span className="label">{v.author} · <Time at={v.at} /></span></li>))}</ul>
          </details>
        )}
      </section>
      {editing && catalog?.can_edit && !registry.unavailable && (
        <Editor key={editing === "new" ? "new" : editing.id + editing.revision} record={editing === "new" ? null : editing} catalog={catalog} writable={writable}
          close={() => setEditing(null)} saved={(id) => { setEditing(null); changed(); openStudy(id); }} />
      )}
    </div>
  );
}
