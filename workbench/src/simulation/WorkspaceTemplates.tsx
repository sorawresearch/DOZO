import { useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner } from "../ui";
import { sceneApi, sceneRequest, studioHref, type Catalog, type SceneRun } from "../studio/sceneApi";

export function WorkspaceTemplates({ operator }: { operator: boolean }) {
  const catalog = usePoll<{templates: Record<string, string>}>(sceneApi + "/templates", site.ui.catalog_poll_ms);
  const [selected, select] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const rows = Object.entries(catalog.data?.templates ?? {});
  const revision = rows.find(([name]) => name === selected)?.[1];
  async function run() {
    wait(true);
    fail("");
    try {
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
    {revision && <button className="btn" disabled={busy || !operator || !!catalog.error} onClick={run}>Run saved task</button>}
    {(error || catalog.error) && <Banner tone="warn">{error || catalog.error}</Banner>}
  </section>;
}
