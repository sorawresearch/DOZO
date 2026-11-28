import { temporaryReadFailure } from "../catalogReads";
import { SuggestionInput } from "../ui/SuggestionInput";
import { Select } from "../ui/Select";
import { useCallback, useEffect, useRef, useState } from "react";
import { Banner, Dialog, Icon } from "../ui";
import { sceneApi, sceneRequest, type Catalog, type SceneFile } from "./sceneApi";
import "./sceneFiles.css";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";

const base = sceneApi + "/files";
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const stamp = (time: number) => new Date(time * 1000).toLocaleString();

export function SceneFilesDialog({ catalog, close, openRevision, updated }: {
  catalog: Catalog;
  close: () => void;
  openRevision: (id: string) => void;
  updated: (row: SceneFile) => void;
}) {
  const [files, setFiles] = useState<SceneFile[]>([]), [loading, setLoading] = useState(true);
  const [active, setActive] = useState<SceneFile | null>(null);
  const [query, search] = useState(""), [tab, setTab] = useState("files"), [folder, setFolder] = useState("");
  const [name, setName] = useState(""), [group, setGroup] = useState(""), [favorite, setFavorite] = useState(false);
  const [error, fail] = useState(""), [busy, work] = useState(false);
  const busyRef = useRef(false);
  const draft = active && (name !== active.name || group !== active.folder || favorite !== active.favorite);
  const {ask, prompt} = useWorkbenchPrompt();
  const discard = async () => !draft || !!await ask({title:"Discard unsaved file details?",action:"Discard changes"});
  const generation = useRef(0);
  const [readError, setReadError] = useState("");
  const reload = useCallback(async (signal?: AbortSignal) => {
    const started = ++generation.current;
    try {
      const result = await sceneRequest<{files: SceneFile[]}>(base, undefined, undefined, signal);
      if (signal?.aborted || started !== generation.current) return;
      setFiles(result.files);
      setActive(previous => previous && result.files.some(row => row.id === previous.id) ? previous : null);
      setReadError("");
    } catch (e) {
      if (signal?.aborted || started !== generation.current) return;
      if (!temporaryReadFailure(e)) { setFiles([]); setActive(null); }
      setReadError(message(e));
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => {
      void reload(controller.signal).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {controller.abort(); window.removeEventListener("focus", refresh);};
  }, [reload]);
  function edit(row: SceneFile) {
    setActive(row); setName(row.name); setGroup(row.folder); setFavorite(row.favorite);
  }
  async function perform(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; work(true); fail("");
    try { await action(); }
    catch (e) { fail(message(e)); }
    finally { busyRef.current = false; work(false); }
  }
  async function selectFile(id: string) {
    if (!await discard()) return;
    void perform(async () => edit(await sceneRequest<SceneFile>(base + "/" + id)));
  }
  async function mutate(action: "edit" | "trash" | "restore") {
    if (!active || !catalog.operator || busyRef.current) return;
    if (action !== "edit" && !await discard()) return;
    if (action === "trash" && !await ask({title:"Move to Trash?", action:"Move file to Trash", description:active.name + " · Saved versions, recordings and experiment links stay available."})) return;
    void perform(async () => {
      const body = action === "edit"
        ? {action, version: active.version, name: name.trim(), folder: group.trim(), favorite}
        : {action, version: active.version};
      const row = await sceneRequest<SceneFile>(base + "/" + active.id, catalog.revision, body);
      setFiles(previous => [row, ...previous.filter(f => f.id !== row.id)]);
      updated(row);
      if (action === "edit") edit(row);
      else { setActive(null); setTab(row.trashed ? "trash" : "files"); setFolder(""); search(""); }
    });
  }
  const visible = files.filter(f => f.trashed === (tab === "trash") && (tab !== "favorites" || f.favorite));
  const folders = [...new Set(visible.map(f => f.folder).filter(Boolean))].sort();
  const matches = visible.filter(f => (!folder || (folder === "unfiled" ? !f.folder : "f:" + f.folder === folder)) &&
    [f.name, f.folder, ...f.revision_ids].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const closeDialog = async () => { if (!busy && await discard()) close(); };
  return <Dialog open wide title="Scene files" icon="folder" onClose={closeDialog}>
    {prompt}
    {(error || readError) && <Banner tone="danger">{error || readError}</Banner>}
    {active ? <section className="sf-details">
      <button className="btn sm" onClick={async () => { if (await discard()) { setActive(null); fail(""); void reload(); } }} disabled={busy}>
        <Icon name="left" size={14} /> All files
      </button>
      <header><h3>{active.name}</h3><span className="label">{active.trashed ? "In Trash · " : ""}{active.revision_count} saved {active.revision_count === 1 ? "version" : "versions"}</span></header>
      <form onSubmit={e => { e.preventDefault(); mutate("edit"); }}>
        <fieldset disabled={busy || !catalog.operator || active.trashed}>
          <label className="field">File name<input value={name} onChange={e => setName(e.target.value)} maxLength={catalog.limits.max_name_length} /></label>
          <label className="field">Folder<SuggestionInput aria-label="Folder" value={group} onValueChange={setGroup} suggestions={folders} placeholder="Unfiled" maxLength={catalog.limits.max_name_length} /></label>
          <label className="sf-favorite"><input type="checkbox" checked={favorite} onChange={e => setFavorite(e.target.checked)} /> Favorite</label>
        </fieldset>
        {catalog.operator && <div className="sf-actions">
          {!active.trashed && <button className="btn primary sm" disabled={busy || !draft || !name.trim()}>Save file details</button>}
          <button className="btn sm" type="button" disabled={busy} onClick={() => mutate(active.trashed ? "restore" : "trash")}>{active.trashed ? "Restore file" : "Move to Trash"}</button>
        </div>}
      </form>
      <h3>Version history</h3>
      <div className="studio-library">{active.revisions?.map((r,i) => <div key={r.id} className="sf-row"><button disabled={busy} className="studio-version" onClick={async () => { if (await discard()) openRevision(r.id); }}>
        <span><strong>{i === 0 ? "Current version" : "Version " + (active.revision_count - i)}</strong><small>{r.name} · {r.object_count} objects · {r.id.slice(6,18)} · {r.size_bytes.toLocaleString()} bytes</small></span>
        <time>{stamp(r.created_at)}</time><Icon name="right" size={14}/>
      </button><a className="btn sm" download href={sceneApi + "/" + r.id + "/definition.json"} aria-label={"Download definition " + r.id.slice(6,18)}>JSON</a></div>)}</div>
    </section> : <>
      <div className="sf-tabs">{[["files","All files"], ["favorites","Favorites"], ["trash","Trash"]].map(([v, label]) =>
        <button key={v} aria-pressed={tab === v} className="btn sm" onClick={() => {setTab(v); setFolder("");}}>{label}</button>)}</div>
      <div className="sf-filters">
        <label className="field">Search files<input value={query} onChange={e => search(e.target.value)} placeholder="Name, folder or version ID" /></label>
        <label className="field">Filter by folder<Select value={folder} onValueChange={value => setFolder(value)}>
          <option value="">All folders</option><option value="unfiled">Unfiled</option>{folders.map(f => <option key={f} value={"f:" + f}>{f}</option>)}
        </Select></label>
      </div>
      <div className="studio-library">{matches.map(f => <div className="sf-row" key={f.id}>
        <button className="studio-version" disabled={busy} onClick={() => openRevision(f.head)}>
          <span><strong>{f.favorite && <Icon name="star" size={13}/>} {f.name}</strong>
          <small>{f.folder ? f.folder + " · " : ""}{f.object_count} objects · {f.revision_count} {f.revision_count === 1 ? "version" : "versions"}</small></span>
          <time>{stamp(f.updated_at)}</time>
        </button>
        <button className="btn sm" disabled={busy} aria-label={"Manage " + f.name} onClick={() => selectFile(f.id)}>Details</button>
      </div>)}</div>
      {loading && <p className="label" role="status">Loading scene files…</p>}
      {!loading && !readError && !matches.length && <p className="label">No {tab === "trash" ? "trashed " : ""}files {query || folder ? "match these filters." : "here."}</p>}
    </>}
  </Dialog>;
}
