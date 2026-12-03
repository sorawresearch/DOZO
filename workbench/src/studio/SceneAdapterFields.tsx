import { routeHref } from "../routes";
import { Select } from "../ui/Select";
import { Banner } from "../ui";
import type { AdapterChoice, AdapterPair } from "./sceneApi";

export type AdapterForm = { controller: string; scorer: string; object: string; steps: string; passAt: string };

export function adapterForm(pair?: AdapterPair): AdapterForm {
  return { controller: pair?.controller.digest ?? "", scorer: pair?.scorer.digest ?? "", object: pair?.object_id ?? "",
    steps: String(pair?.steps ?? 24), passAt: String(pair?.pass_at ?? 0.5) };
}

export function adapterInputs(form: AdapterForm, choices: AdapterChoice[], boxes: string[]): AdapterPair | null {
  const controller = choices.find(c => c.role === "controller" && c.digest === form.controller);
  const scorer = choices.find(c => c.role === "scorer" && c.digest === form.scorer);
  const steps = Number(form.steps), passAt = Number(form.passAt);
  if (!controller || !scorer || !Number.isInteger(steps) || steps < 1 || steps > 256 ||
      !form.passAt.trim() || !Number.isFinite(Math.fround(passAt))) return null;
  const usesObject = controller.observation === "object" || scorer.observation === "object";
  if (usesObject && !boxes.includes(form.object)) return null;
  const ref = ({id,version,digest}: AdapterChoice) => ({id,version,digest});
  return {controller: ref(controller), scorer: ref(scorer), steps, pass_at: passAt, ...(usesObject && {object_id: form.object})};
}

export function SceneAdapterFields({form, set, choices, boxes, error, loaded}: {
  form: AdapterForm; set: (v: AdapterForm) => void; choices: AdapterChoice[]; boxes: string[]; error: string; loaded: boolean;
}) {
  const usesObject = choices.some(c => c.digest === form[c.role] && c.observation === "object");
  return <>
    {(["controller", "scorer"] as const).map(role => <label key={role} className="field">
      <span>{role === "controller" ? "Controller" : "Terminal scorer"}</span>
      <Select aria-label={role === "controller" ? "Controller" : "Terminal scorer"} disabled={!loaded || !!error} value={form[role]}
        onValueChange={value => set({...form, [role]: value})}>
        <option value="">Select a version</option>
        {choices.filter(c => c.role === role).map(c => <option key={c.digest} value={c.digest}>{c.name} · {c.id} v{c.version}</option>)}
      </Select>
    </label>)}
    <a href={routeHref("integrations")}>Register a workspace adapter</a>
    {error ? <Banner tone="warn">{error}</Banner> : !loaded ? <p>Loading workspace adapters…</p> :
      (!choices.some(c => c.role === "controller") || !choices.some(c => c.role === "scorer")) &&
      <p>Register a compatible controller and terminal scorer in this workspace.</p>}
    {usesObject && <label className="field">Observed object
      <Select aria-label="Observed object" value={form.object} onValueChange={object => set({...form, object})}>
        <option value="">Select a dynamic box</option>{boxes.map(id => <option key={id}>{id}</option>)}
      </Select></label>}
    <label className="field">Control intervals<input type="number" min="1" max="256" step="1" value={form.steps}
      onChange={e => set({...form, steps: e.target.value})} /></label>
    <label className="field">Passing score (≥)<input type="number" step="any" value={form.passAt}
      onChange={e => set({...form, passAt: e.target.value})} /></label>
  </>;
}
