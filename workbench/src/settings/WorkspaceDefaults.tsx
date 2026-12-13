import { useEffect, useState } from "react";
import { unavailableRead } from "../access/api";
import { submissionScope } from "../auth";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner, PanelPending } from "../ui";

const path = "/api/research/workspace-defaults";
const labels = {default_epochs:"Epochs", default_learning_rate:"Learning rate", finetune_learning_rate:"Fine-tune learning rate", default_recipe:"Recipe ID"};
type Key = keyof typeof labels;
const keys = Object.keys(labels) as Key[];
type Values = Partial<Record<Key, number | string>>;
type Snapshot = {revision:string; workspace_revision:string | null; overrides:Values; site_defaults:Values; operator:boolean};

export function useWorkspaceDefaults(active: boolean) {
  const [attempt, refresh] = useState(0);
  const [draft, setDraft] = useState<{base:Snapshot; values:Values; scope:string} | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const read = usePoll<Snapshot>(path, site.ui.catalog_poll_ms, attempt, true, {enabled: active || !!draft});
  // Use the PUT receipt until a fresh read arrives, including for an immediate second edit.
  const [receipt, setReceipt] = useState<Snapshot | null>(null);
  useEffect(() => { setReceipt(null); }, [read.lastRead]);
  const revoked = read.unavailable || read.data?.operator === false;
  useEffect(() => {
    if (revoked) { setDraft(null); setReceipt(null); setSaved(false); setConflict(false); }
  }, [revoked]);
  const base = revoked ? read.data : draft?.base ?? receipt ?? read.data;
  const values = revoked ? base?.overrides : draft?.values ?? base?.overrides;
  const disabled = !read.data?.operator || read.delayed || !!read.error;
  function edit(key: Key, value: string) {
    if (!base || disabled) return;
    setSaved(false);
    const next = {...values, [key]:value};
    if (keys.every(k => String(next[k] ?? "") === String(base.overrides[k] ?? ""))) discard();
    else setDraft({base, values:next, scope:draft?.scope ?? JSON.stringify(submissionScope())});
  }
  function discard() {
    setDraft(null); setSaved(false); setConflict(false); refresh(n => n + 1);
  }
  async function save() {
    if (!draft || disabled || conflict) throw Error("Review workspace defaults before saving.");
    // AuthEntry remounts on workspace changes. Guard a queued save before that render commits.
    if (draft.scope !== JSON.stringify(submissionScope())) {
      discard();
      throw Error("The workspace changed. Review its defaults before saving.");
    }
    const overrides = Object.fromEntries(Object.entries(draft.values).filter(([,v]) => v !== "")
      .map(([k,v]) => [k, k === "default_recipe" ? v : Number(v)]));
    const response = await fetch(path, {method:"PUT", headers:{"Content-Type":"application/json",
      "X-Workcell-Action":"train","X-Dozo-Config":draft.base.revision},
      body:JSON.stringify({expected:draft.base.workspace_revision,overrides}),
      signal:AbortSignal.timeout(site.ui.action_timeout_ms)});
    if (response.status === 409) { setConflict(true); refresh(n => n + 1); }
    if (unavailableRead(response.status)) discard();
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Workspace defaults could not be saved.");
    setReceipt(result); setDraft(null); setSaved(true); refresh(n => n + 1);
    window.dispatchEvent(new Event("dozo:research-settings-saved"));
  }
  return {base, values, edit, save, discard, dirty:!!draft && !revoked, disabled, conflict, error:read.error, saved};
}

export function WorkspaceDefaults({state, busy, onSave, clearError}: {
  state:ReturnType<typeof useWorkspaceDefaults>; busy:boolean; onSave:() => void; clearError:() => void;
}) {
  const {base, values, disabled, dirty, conflict, error, saved} = state;
  return <section aria-label="Workspace training defaults">
    <h3>Workspace training defaults</h3>
    <p>Leave a field empty to inherit its site default.</p>
    {!base && <PanelPending label="Loading workspace defaults…" error={error} />}
    {keys.map(key => <label key={key} className="settings-row">
      <span>{labels[key]}</span><input aria-label={"Workspace " + labels[key]} placeholder={String(base?.site_defaults[key] ?? "")}
        disabled={!base || busy || disabled} value={values?.[key] ?? ""}
        onChange={e => { clearError(); state.edit(key, e.target.value); }} />
    </label>)}
    {dirty && <><button className="btn" disabled={busy || disabled || conflict} onClick={onSave}>Save workspace defaults</button>
      <button className="btn" disabled={busy} onClick={() => {clearError(); state.discard();}}>Discard workspace edits</button></>}
    {conflict && <Banner tone="warn">Defaults changed while you were editing. Discard workspace edits to load the latest values.</Banner>}
    {error && base && <Banner tone="warn">{error}</Banner>}{saved && <p role="status">Workspace defaults saved.</p>}
  </section>;
}
