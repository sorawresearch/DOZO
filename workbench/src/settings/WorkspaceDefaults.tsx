import { useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner } from "../ui";

const path = "/api/research/workspace-defaults";
const labels = {default_epochs:"Epochs", default_learning_rate:"Learning rate", finetune_learning_rate:"Fine-tune learning rate", default_recipe:"Recipe ID"};
type Key = keyof typeof labels;
type Values = Partial<Record<Key, number | string>>;
type Snapshot = {revision:string; workspace_revision:string | null; overrides:Values; site_defaults:Values; operator:boolean};

export function WorkspaceDefaults() {
  const [attempt, refresh] = useState(0);
  const {data, error} = usePoll<Snapshot>(path, site.ui.catalog_poll_ms, attempt);
  const [draft, edit] = useState<{base:Snapshot; values:Values} | null>(null);
  const [busy, wait] = useState(false), [message, notify] = useState("");
  const base = draft?.base ?? data;
  async function save() {
    if (!draft) return;
    wait(true); notify("");
    try {
      const overrides = Object.fromEntries(Object.entries(draft.values).filter(([,v]) => v !== "")
        .map(([k,v]) => [k, k === "default_recipe" ? v : Number(v)]));
      const response = await fetch(path, {method:"PUT", headers:{"Content-Type":"application/json",
        "X-Workcell-Action":"train","X-Dozo-Config":draft.base.revision},
        body:JSON.stringify({expected:draft.base.workspace_revision,overrides})});
      const result = await response.json();
      if (!response.ok) throw Error(result.error);
      edit(null); refresh(n => n+1); notify("Workspace defaults saved.");
      window.dispatchEvent(new Event("dozo:research-settings-saved"));
    } catch (e) { notify(String(e)); } finally { wait(false); }
  }
  return <section aria-label="Workspace training defaults">
    <h3>Workspace training defaults</h3>
    <p>Leave a field empty to inherit its site default.</p>
    {base && (Object.keys(labels) as Key[]).map(key => <label key={key} className="settings-row">
      <span>{labels[key]}</span><input aria-label={"Workspace " + labels[key]} placeholder={String(base.site_defaults[key])}
        disabled={!base.operator || busy || !!error} value={(draft?.values ?? base.overrides)[key] ?? ""}
        onChange={e => { notify(""); edit({base, values:{...(draft?.values ?? base.overrides), [key]:e.target.value}}); }} />
    </label>)}
    {draft && <><button className="btn" disabled={busy || !!error} onClick={save}>Save workspace defaults</button>
      <button className="btn" disabled={busy} onClick={() => {edit(null); refresh(n => n+1); notify("");}}>Discard workspace edits</button></>}
    {error && <Banner tone="warn">{error}</Banner>}{message && <p role="status">{message}</p>}
  </section>;
}
