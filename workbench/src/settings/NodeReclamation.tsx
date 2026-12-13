import { useEffect, useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { PanelPending } from "../ui";

const path = "/api/research/node-reclamation";
const labels = {cpu_keep_warm_s:"CPU keep-warm (s)", studio_idle_s:"Studio idle timeout (s)"};
type Key = keyof typeof labels;
type Policy = {revision:string; values:Record<Key,number>};

/** The panel is on screen at once; saving waits for the shared defaults revision the write carries. */
export function NodeReclamation({configRevision}: {configRevision?:string}) {
  const [reload, refresh] = useState(0);
  const policy = usePoll<Policy>(path, site.ui.catalog_poll_ms, reload);
  const [draft, edit] = useState<{expected:string; values:Record<Key,string | number>} | null>(null);
  const [busy, wait] = useState(false), [message, notify] = useState("");
  const data = policy.data;
  const disabled = !data || busy || !!policy.error || policy.delayed;
  useEffect(() => {
    if (policy.unavailable) { edit(null); notify(""); }
  }, [policy.unavailable]);
  async function save() {
    if (!draft || !configRevision || disabled) return;
    wait(true);
    try {
      const response = await fetch(path,{method:"PUT",headers:{"Content-Type":"application/json",
        "X-Workcell-Action":"settings","X-Dozo-Config":configRevision},
        body:JSON.stringify({expected:draft.expected,values:Object.fromEntries(Object.entries(draft.values).map(([k,v])=>[k,Number(v)]))})});
      const body = await response.json();
      if (!response.ok) throw Error(body.error);
      edit(null); refresh(n=>n+1); notify("Node policy saved.");
    } catch(e) {notify(String(e));} finally {wait(false);}
  }
  return <section aria-label="Node reclamation"><h3>Research node idle policy</h3>
    {!data && <PanelPending label="Loading the node policy…" error={policy.error} retry={()=>refresh(n=>n+1)} />}
    {(Object.keys(labels) as Key[]).map(k=><label className="settings-row" key={k}>{labels[k]}
      <input type="number" step="1" min={k === "studio_idle_s" ? 1 : 0} max={86400} disabled={disabled}
        value={data ? (draft?.values ?? data.values)[k] : ""} onChange={e=>{if (!data) return; notify("");edit({expected:draft?.expected ?? data.revision,
          values:{...(draft?.values ?? data.values),[k]:e.target.value}});}}/></label>)}
    {data && draft && <><button className="btn" disabled={disabled || !configRevision || Object.values(draft.values).includes("")} onClick={save}>Save node policy</button>
      <button className="btn" disabled={busy} onClick={()=>{edit(null);refresh(n=>n+1);notify("");}}>Discard node edits</button></>}
    {(message || (data && policy.error)) && <p role="status">{message || policy.error}</p>}
  </section>;
}
