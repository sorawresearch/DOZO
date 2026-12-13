// Scene files dialog of the Scene editor: browse the workspace's scene files (All files, Favorites, Trash),
// rename, refile, favorite, trash or restore a file, and open or download any saved version.
// Reads GET /api/scenes/files (the workspace's files, most recently updated first) and
// GET /api/scenes/files/{id} (one file with its version history); writes POST /api/scenes/files/{id}.
// The server scopes files to the active workspace. SceneStudio opens it from the Open scene button.
import { temporaryReadFailure } from "../catalogReads";
import { SuggestionInput } from "../ui/SuggestionInput";
import { Select } from "../ui/Select";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast, Banner, Dialog, Icon, Time } from "../ui";
import { sceneApi, sceneRequest, type Catalog, type SceneFile } from "./sceneApi";
import "./sceneFiles.css";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { plural } from "../ui/plural";

const base = sceneApi + "/files";
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * Modal list and detail view of scene files.
 *
 * Unsaved file details (name, folder, favorite) are guarded: leaving the details view, opening a version,
 * closing the dialog or navigating away asks before discarding them.
 *
 * @param props.catalog The scene catalog: `operator` enables the write controls, `revision` is sent with
 *   each write and `limits.max_name_length` caps the name and folder fields.
 * @param props.close Closes the dialog.
 * @param props.openRevision Opens a scene version (a file's head or a revision from its history) in the editor.
 * @param props.updated Receives the file row returned by a successful write so the editor can follow a
 *   rename or trash of the open file.
 */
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
  const toast = useToast();
  const [busy, work] = useState(false);
  const busyRef = useRef(false);
  const draft = active && (name !== active.name || group !== active.folder || favorite !== active.favorite);
  useDraftNavigationGuard(!!draft, "Discard unsaved file details?", undefined, busy);
  const {ask, prompt} = useWorkbenchPrompt();
  const discard = async () => !draft || !!await ask({title:"Discard unsaved file details?",action:"Discard changes"});
  // Each list read takes a generation number; only the latest read may apply its result.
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
      // Keep the last list through a temporary failure; clear it on a definite one such as lost access.
      if (!temporaryReadFailure(e)) { setFiles([]); setActive(null); }
      setReadError(message(e));
    }
  }, []);
  // Read the list on open and again whenever the window regains focus.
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
  // Run one action at a time (the ref closes the gap before the busy state renders); errors go to a toast.
  async function perform(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; work(true);
    try { await action(); }
    catch (e) { toast({ tone: "danger", title: message(e) }); }
    finally { busyRef.current = false; work(false); }
  }
  async function selectFile(id: string) {
    if (!await discard()) return;
    void perform(async () => edit(await sceneRequest<SceneFile>(base + "/" + id)));
  }
  // Save details, trash or restore the active file. The file's `version` makes the write conditional: the
  // server answers 409 when the file changed since it was read.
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
  // Tab, folder and search filters. Folder options carry an "f:" prefix so a folder named "unfiled" stays
  // distinct from the Unfiled option. Search matches the name, folder and any version ID.
  const visible = files.filter(f => f.trashed === (tab === "trash") && (tab !== "favorites" || f.favorite));
  const folders = [...new Set(visible.map(f => f.folder).filter(Boolean))].sort();
  const matches = visible.filter(f => (!folder || (folder === "unfiled" ? !f.folder : "f:" + f.folder === folder)) &&
    [f.name, f.folder, ...f.revision_ids].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const closeDialog = async () => { if (!busy && await discard()) close(); };
  return <Dialog open wide title="Scene files" icon="folder" onClose={closeDialog}>
    {prompt}
    {readError && <Banner tone="danger">{readError}</Banner>}
    {active ? <section className="sf-details">
      <button className="btn sm" onClick={async () => { if (await discard()) { setActive(null); void reload(); } }} disabled={busy}>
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
        <span><strong>{i === 0 ? "Current version" : "Version " + (active.revision_count - i)}</strong><small>{r.name} · {plural(r.object_count, "object")} · {r.id.slice(6,18)} · {r.size_bytes.toLocaleString()} bytes</small></span>
        <Time at={r.created_at} /><Icon name="right" size={14}/>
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
          <Time at={f.updated_at} />
        </button>
        <button className="btn sm" disabled={busy} aria-label={"Manage " + f.name} onClick={() => selectFile(f.id)}>Details</button>
      </div>)}</div>
      {loading && <p className="label" role="status">Loading scene files…</p>}
      {!loading && !readError && !matches.length && <p className="label">No {tab === "trash" ? "trashed " : ""}files {query || folder ? "match these filters." : "here."}</p>}
    </>}
  </Dialog>;
}
