// Saved workspace tasks on the Simulation page. A workspace template is either a scene composition from the Scene
// editor (`inputs` and an optional position `goal`) or a built-in example choice (`example`). Templates are
// versioned per workspace under `/api/scenes/templates` (web/scene_api.py): the list maps each name to its latest
// revision, and `/api/scenes/templates/<revision>` reads one. Simulation.tsx renders `WorkspaceTemplates` above
// the example form and `SaveExample` below it, and launches examples through `launchExample`.
import { useLayoutEffect, useRef, useState } from "react";
import { navigateInApp } from "../appNavigation";
import { usePoll } from "../data";
import { recordHref } from "../research/api";
import { site } from "../site";
import { Banner, PanelPending } from "../ui";
import { Select } from "../ui/Select";
import { sceneApi, sceneRequest, studioHref, type Catalog, type SceneRun, type TaskTemplate } from "../studio/sceneApi";

/**
 * A built-in example as the Simulation form selects it: simulator preset, task, method and model IDs from the
 * simulation catalog. `model` is null when the method needs none or none is chosen yet. `seed` is an
 * unsigned 32-bit integer for MuJoCo; absent means the site default.
 */
export type ExampleChoice = {preset:string; task:string; method:string; model:string | null; seed?:number};
/** The saved example template being edited: its name and the revision that a save must name to replace it. */
type ExampleDraft = {name:string; revision:string};
/**
 * Start a simulation run with `POST /api/launch`.
 * @param catalog The simulation catalog revision the operator reviewed, sent as `X-Dozo-Sim-Config`; a stale
 *   revision is refused by the server.
 * @param body The launch request, for example `{template_revision}` or the example form's choice.
 * @returns The accepted run's ID. Throws the server's error text (or "Launch failed") on a refusal, and a
 *   timeout error after `site.ui.action_timeout_ms`.
 */
export async function launchExample(catalog: string, body: object) {
  const response = await fetch("/api/launch", {method:"POST", headers:{"Content-Type":"application/json",
    "X-Workcell-Action":"launch","X-Dozo-Sim-Config":catalog}, body:JSON.stringify(body),
    signal:AbortSignal.timeout(site.ui.action_timeout_ms)});
  const job = await response.json();
  if (!response.ok) throw Error(job.error || "Launch failed");
  return job as {id:string};
}

/**
 * The "Workspace tasks" panel: pick a saved template, then open or run it. A composition runs as a Scene editor
 * run and opens there; an example launches as a simulation run and opens its Run history record. Template
 * details are read only once one is selected.
 * @param props.operator Whether the caller may launch (workspace editor and a current launch catalog).
 * @param props.catalogRevision The simulation catalog revision; required to run or save an example.
 * @param props.refresh A counter the parent bumps after a save so the template list is read again.
 * @param props.editExample Loads a saved example into the parent's example form for review and saving.
 * @param props.exampleLaunchIssue The first reason an example of a preset cannot start now, or "".
 */
export function WorkspaceTemplates({operator, catalogRevision, refresh, editExample, exampleLaunchIssue}: {
  exampleLaunchIssue:(preset:string)=>string;
  operator:boolean; catalogRevision?:string; refresh:number; editExample:(choice:ExampleChoice, draft:ExampleDraft)=>void;
}) {
  const [attempt, retry] = useState(0);
  const catalog = usePoll<{templates: Record<string, string>}>(sceneApi + "/templates", site.ui.catalog_poll_ms, refresh + attempt);
  const [selected, select] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const rows = Object.entries(catalog.data?.templates ?? {});
  const revision = rows.find(([name]) => name === selected)?.[1];
  const detail = usePoll<TaskTemplate | {example:ExampleChoice}>(revision ? sceneApi + "/templates/" + revision : null, site.ui.catalog_poll_ms, attempt);
  const scene = detail.data && "inputs" in detail.data ? detail.data : null;
  const example = detail.data && "example" in detail.data ? detail.data.example : null;
  const editUrl = new URL(studioHref(scene?.inputs.scene_id));
  editUrl.searchParams.set("templateRevision", revision ?? "");
  editUrl.searchParams.set("templateName", selected);
  // Running from a stale or failed read could start a template that changed; the last value stays visible but Run waits.
  const stale = !!(catalog.error || catalog.delayed || detail.error || detail.delayed);
  const unavailable = site.research_components?.studio === false && (example?.preset === "mujoco" || scene?.inputs.engine === "mujoco");
  const issue = example ? exampleLaunchIssue(example.preset) : "";
  const blocked = busy || !operator || stale || unavailable || !!issue;
  const launch = useRef<AbortController | null>(null);
  // Choosing another template, a session or workspace change, or unmounting abandons a launch in preparation.
  useLayoutEffect(() => {
    const cancel = () => launch.current?.abort();
    window.addEventListener("dozo:session-changed", cancel);
    return () => {
      window.removeEventListener("dozo:session-changed", cancel);
      cancel();
    };
    // A status poll that fails for a moment does not cancel a launch: the server may already have accepted it.
  }, [selected]);
  // One launch at a time. Results are applied only while the same page is open (`current`), so a late reply
  // cannot navigate away from where the operator went meanwhile.
  async function run() {
    if (launch.current || blocked || !revision || (!scene && !(example && catalogRevision && example.model))) return;
    const ctrl = new AbortController(), from = location.href;
    const current = () => !ctrl.signal.aborted && location.href === from;
    launch.current = ctrl;
    wait(true);
    fail("");
    try {
      if (example && catalogRevision) {
        const job = await launchExample(catalogRevision, {template_revision:revision});
        if (current()) await navigateInApp(recordHref("simulation", {run:job.id}));
        return;
      }
      // Cancel abandoned preparation. An already submitted run still needs its acknowledgement.
      const settings = await sceneRequest<Catalog>(sceneApi + "/catalog", undefined, undefined, ctrl.signal);
      if (!current()) return;
      if (!settings.operator) throw Error("A workspace editor or administrator can start this task.");
      const job = await sceneRequest<SceneRun>(sceneApi + "/runs", settings.revision, {template_revision: revision});
      if (!current()) return;
      // Guard against a template revision that resolved to another scene than the one shown.
      if (job.scene_id !== scene?.inputs.scene_id) throw Error("The submitted run belongs to another scene.");
      await navigateInApp(studioHref(job.scene_id, job.id));
    } catch (e) {
      if (current()) fail(String(e));
    } finally {
      launch.current = null;
      wait(false);
    }
  }
  return <section aria-label="Workspace tasks">
    <h2 className="h2">Workspace tasks</h2>
    <a className="btn" href={studioHref()}>Compose a task in the scene editor</a>
    {!catalog.data && <PanelPending label="Loading saved tasks…" error={catalog.error} retry={() => retry(n => n + 1)} />}
    {(!catalog.data || rows.length > 0) && <label className="field"><span>Saved task template</span>
      <Select className="input" aria-label="Saved task template" value={selected} disabled={!catalog.data || busy}
        onValueChange={name => { select(name); fail(""); }}>
        <option value="">Choose a template</option>
        {rows.map(([name]) => <option key={name}>{name}</option>)}
      </Select></label>}
    {revision && !detail.data && <PanelPending label="Loading task details…" error={detail.error} retry={() => retry(n => n + 1)} />}
    {revision && scene && <>
      <p>{scene.inputs.engine} · {scene.inputs.mode}
        {scene.inputs.adapter_pair && <> · Controller {scene.inputs.adapter_pair.controller.id} v{scene.inputs.adapter_pair.controller.version}
          {" · "}Scorer {scene.inputs.adapter_pair.scorer.id} v{scene.inputs.adapter_pair.scorer.version}</>}
        {scene.goal && <> · {scene.goal.object}, {scene.goal.axis.toUpperCase()} between {scene.goal.min_m} and {scene.goal.max_m} m</>}</p>
      <a className="btn" href={editUrl.href}>Open saved composition</a>
      <button className="btn" disabled={blocked} onClick={run}>Run saved task</button></>}
    {revision && example && <>
      <p>{example.task} · {example.method} · {example.model ?? "Model required"}</p>
      <button className="btn" onClick={() => editExample(example,{name:selected,revision})}>Open saved example</button>
      <button className="btn" disabled={blocked || !catalogRevision || !example.model} onClick={run}>Run saved example</button>
    </>}
    {unavailable && <Banner tone="warn">This task requires MuJoCo, which is disabled on this Simulation Computer.</Banner>}
    {issue && !unavailable && !stale && <Banner tone="warn">{issue}</Banner>}
    {busy && <p role="status">Submitting saved task…</p>}
    {error && <Banner tone="danger" role="alert">{error}</Banner>}
    {stale && catalog.data && (!revision || detail.data) && <Banner tone="warn"
      action={<button type="button" className="btn sm" onClick={() => retry(n => n + 1)}>Retry</button>}>
      Showing the last saved task information. {catalog.error || detail.error}
    </Banner>}
  </section>;
}

/**
 * Save the example form's current choice as a named workspace template. Saving under the name being edited
 * replaces it only if it still has `draft.revision` (a concurrent change conflicts); a new name creates a
 * template. The server also checks `catalogRevision` against the current simulation catalog.
 * @param props.choice The example form's current preset, task, method and model.
 * @param props.catalogRevision The simulation catalog revision the form was built from; saving waits for it.
 * @param props.draft The template opened for editing, if any; its name prefills the field.
 * @param props.saved Called after a successful save so the template list is read again.
 */
export function SaveExample({choice, catalogRevision, draft, saved}: {
  choice:ExampleChoice; catalogRevision?:string; draft?:ExampleDraft; saved:()=>void;
}) {
  const [name, setName] = useState(draft?.name ?? ""), [seed,setSeed] = useState(String(choice.seed ?? ""));
  const [base,setBase] = useState(draft), [message,notify] = useState(""), [busy,wait] = useState(false);
  const seedField = useRef<HTMLInputElement>(null);
  const invalidSeed = choice.preset === "mujoco" && seed !== "" &&
    (!Number.isInteger(Number(seed)) || Number(seed) < 0 || Number(seed) > 4294967295);
  // Saves with the Scene editor settings revision read just before, so the write is checked against current settings.
  async function persist() {
    if (!catalogRevision) return;
    if (invalidSeed) { seedField.current?.focus(); return; }
    wait(true); notify("");
    try {
      const scene = await sceneRequest<Catalog>(sceneApi + "/catalog");
      const title = name.trim();
      const record = await sceneRequest<{revision:string}>(sceneApi + "/templates", scene.revision, {
        name:title, expected:base?.name === title ? base.revision : null, catalog_revision:catalogRevision,
        example:{preset:choice.preset, task:choice.task, method:choice.method, model:choice.model,
          ...(choice.preset === "mujoco" && seed !== "" && {seed:Number(seed)})},
      });
      setBase({name:title,revision:record.revision}); notify("Example template saved."); saved();
    } catch(e) {notify(String(e));} finally {wait(false);}
  }
  return <div className="example-template">
    <label className="field"><span>Example template name</span>
      <input className="input" maxLength={80} value={name} disabled={busy} onChange={e=>{ setName(e.target.value); notify(""); }}/>
    </label>
    {choice.preset === "mujoco" && <label className="field"><span>Template seed</span>
      <input className="input" type="number" min={0} max={4294967295} step={1} disabled={busy}
        ref={seedField} aria-invalid={invalidSeed} aria-describedby={invalidSeed ? "seed-error" : undefined}
        placeholder="Site default" value={seed} onChange={e=>{ setSeed(e.target.value); notify(""); }}/>
    </label>}
    {invalidSeed && <span className="field-error" id="seed-error">Enter a whole number from 0 to 4294967295 or leave the seed blank.</span>}
    <button className="btn" disabled={!catalogRevision || !name.trim() || busy} onClick={persist}>{busy ? "Saving…" : "Save example template"}</button>
    {message && <p role="status">{message}</p>}
  </div>;
}
