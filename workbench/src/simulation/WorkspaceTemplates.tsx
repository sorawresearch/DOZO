import { useState } from "react";
import { usePoll } from "../data";
import { recordHref } from "../research/api";
import { site } from "../site";
import { Banner } from "../ui";
import { sceneApi, sceneRequest, studioHref, type Catalog, type SceneRun, type TaskTemplate } from "../studio/sceneApi";

export type ExampleChoice = {preset:string; task:string; method:string; model:string | null; seed?:number};
type ExampleDraft = {name:string; revision:string};
export async function launchExample(catalog: string, body: object) {
  const response = await fetch("/api/launch", {method:"POST", headers:{"Content-Type":"application/json",
    "X-Workcell-Action":"launch","X-Dozo-Sim-Config":catalog}, body:JSON.stringify(body),
    signal:AbortSignal.timeout(site.ui.action_timeout_ms)});
  const job = await response.json();
  if (!response.ok) throw Error(job.error || "Launch failed");
  return job as {id:string};
}

export function WorkspaceTemplates({operator, catalogRevision, refresh, editExample}: {
  operator:boolean; catalogRevision?:string; refresh:number; editExample:(choice:ExampleChoice, draft:ExampleDraft)=>void;
}) {
  const catalog = usePoll<{templates: Record<string, string>}>(sceneApi + "/templates", site.ui.catalog_poll_ms, refresh);
  const [selected, select] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const rows = Object.entries(catalog.data?.templates ?? {});
  const revision = rows.find(([name]) => name === selected)?.[1];
  const detail = usePoll<TaskTemplate | {example:ExampleChoice}>(revision ? sceneApi + "/templates/" + revision : null, site.ui.catalog_poll_ms);
  const scene = detail.data && "inputs" in detail.data ? detail.data : null;
  const example = detail.data && "example" in detail.data ? detail.data.example : null;
  const editUrl = new URL(studioHref(scene?.inputs.scene_id));
  editUrl.searchParams.set("templateRevision", revision ?? "");
  editUrl.searchParams.set("templateName", selected);
  async function run() {
    wait(true);
    fail("");
    try {
      if (example && catalogRevision) {
        const job = await launchExample(catalogRevision, {template_revision:revision});
        location.assign(recordHref("simulation", {run:job.id}));
        return;
      }
      const settings = await sceneRequest<Catalog>(sceneApi + "/catalog");
      const job = await sceneRequest<SceneRun>(sceneApi + "/runs", settings.revision, {template_revision: revision});
      location.assign(studioHref(job.scene_id, job.id));
    } catch (e) { fail(String(e)); } finally { wait(false); }
  }
  return <section aria-label="Workspace tasks">
    <h2 className="h2">Workspace tasks</h2>
    <a className="btn" href={studioHref()}>Compose a task in Scene Studio</a>
    {rows.length > 0 && <label className="field">Saved task template
      <select value={selected} onChange={e => select(e.target.value)}>
        <option value="">Choose a template</option>
        {rows.map(([name]) => <option key={name}>{name}</option>)}
      </select></label>}
    {revision && scene && !detail.error && <>
      <p>{scene.inputs.engine} · {scene.inputs.mode}
        {scene.inputs.adapter_pair && <> · Controller {scene.inputs.adapter_pair.controller.id} v{scene.inputs.adapter_pair.controller.version}
          {" · "}Scorer {scene.inputs.adapter_pair.scorer.id} v{scene.inputs.adapter_pair.scorer.version}</>}
        {scene.goal && <> · {scene.goal.object}, {scene.goal.axis.toUpperCase()} between {scene.goal.min_m} and {scene.goal.max_m} m</>}</p>
      <a className="btn" href={editUrl.href}>Open saved composition</a>
      <button className="btn" disabled={busy || !operator || !!catalog.error} onClick={run}>Run saved task</button></>}
    {revision && example && !detail.error && <>
      <p>{example.task} · {example.method} · {example.model ?? "Model required"}</p>
      <button className="btn" onClick={() => editExample(example,{name:selected,revision})}>Open saved example</button>
      <button className="btn" disabled={busy || !operator || !catalogRevision || !example.model} onClick={run}>Run saved example</button>
    </>}
    {(error || catalog.error || detail.error) && <Banner tone="warn">{error || catalog.error || detail.error}</Banner>}
  </section>;
}

export function SaveExample({choice, catalogRevision, draft, saved}: {
  choice:ExampleChoice; catalogRevision:string; draft?:ExampleDraft; saved:()=>void;
}) {
  const [name, setName] = useState(draft?.name ?? ""), [seed,setSeed] = useState(String(choice.seed ?? ""));
  const [base,setBase] = useState(draft), [message,notify] = useState(""), [busy,wait] = useState(false);
  async function persist() {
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
  return <div><label className="field">Example template name<input maxLength={80} value={name} onChange={e=>setName(e.target.value)}/></label>
    {choice.preset === "mujoco" && <label className="field">Template seed<input type="number" min={0} max={4294967295}
      placeholder="Site default" value={seed} onChange={e=>setSeed(e.target.value)}/></label>}
    <button className="btn" disabled={!name.trim() || busy} onClick={persist}>Save example template</button>
    {message && <p role="status">{message}</p>}
  </div>;
}
