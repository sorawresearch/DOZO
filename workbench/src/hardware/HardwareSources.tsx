// Sources: lab uploads and linked Hugging Face or GitHub libraries, pinned to a commit and browsable by folder.
import { useEffect, useState, type ReactNode } from "react";
import { readJson } from "../access/api";
import { Banner, Icon, PanelPending, useToast } from "../ui";
import { Select } from "../ui/Select";
import { bytes, post, sourceUrl, treePath, type SourcesPart, type Manifest, type Source, type TreeEntry } from "./libraryApi";

export type Imported = {
  package: Manifest; source: { id: string; path: string };
  prefill?: Partial<{ name: string; manufacturer: string; category: string; kind: string; license: string }>;
};

export function HardwareSources({ library, onAdd, pending }: {
  library: SourcesPart | null; onAdd: (imported?: Imported) => void; pending: ReactNode;
}) {
  const toast = useToast();
  // The first linked source is open until the operator picks another, also when the library answers after this mounts.
  const [picked, select] = useState<string | null | undefined>(undefined);
  const selected = picked === undefined ? library?.sources[0]?.id ?? null : picked;
  const [form, setForm] = useState({ kind: "github", repository: "", revision: "", label: "" });
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const uploads = library?.uploads;
  const linked = new Set(library?.sources.map(s => s.kind + ":" + (s.group === "datasets" ? "datasets/" : "") + s.repository.toLowerCase()));

  async function link(body: Record<string, string>) {
    setBusy("link"); setError("");
    try {
      const next = await post({ action: "link_source", ...body });
      select(next.sources.at(-1)?.id ?? null);
      setForm({ kind: "github", repository: "", revision: "", label: "" });
      toast({ tone: "success", title: "Linked at a pinned commit." });
    } catch (e) { setError(e instanceof Error ? e.message : "The source was not linked."); }
    finally { setBusy(""); }
  }
  async function unlink(source: Source) {
    setBusy(source.id); setError("");
    try {
      await post({ action: "remove_source", id: source.id });
      if (selected === source.id) select(null);
    } catch (e) { setError(e instanceof Error ? e.message : "The source was not removed."); }
    finally { setBusy(""); }
  }

  const current = library?.sources.find(s => s.id === selected);
  return (
    <div className="hw-sources">
      <div className="hw-source-list">
        {error && <Banner tone="danger">{error}</Banner>}
        <section className="card card-pad hw-source">
          <div><strong>Lab uploads</strong><span className="label">Model folders uploaded as .zip archives. Stored on the Simulation Computer by content digest.</span></div>
          {library && <span className="mono label">{uploads} {uploads === 1 ? "model" : "models"}</span>}
          {library?.can_edit && <button type="button" className="btn sm" onClick={() => onAdd()}><Icon name="upload" size={14} />Upload</button>}
        </section>
        {!library && pending}
        {library?.sources.map(s => (
          <section key={s.id} className={"card card-pad hw-source" + (s.id === selected ? " is-selected" : "")}>
            <button type="button" className="hw-source-pick" onClick={() => select(s.id)} aria-pressed={s.id === selected}>
              <strong>{s.label}</strong>
              <span className="label">{s.kind === "github" ? "GitHub" : "Hugging Face"} · {s.repository}</span>
              <span className="label">{s.revision} @ <span className="mono">{s.commit.slice(0, 7)}</span></span>
            </button>
            <a className="icon-btn" href={sourceUrl(s)} target="_blank" rel="noreferrer" aria-label={"Open " + s.repository}><Icon name="external" size={14} /></a>
            {library.can_edit && <button type="button" className="icon-btn" disabled={!!busy} onClick={() => unlink(s)} aria-label={"Unlink " + s.label} title="Unlink. Library entries keep their provenance.">
              <Icon name="trash" size={14} /></button>}
          </section>
        ))}
        {library?.can_edit && (
          <section className="card card-pad hw-link">
            <h2 className="label">Link a library</h2>
            <div className="hw-suggested">
              {library.suggested_sources.filter(s => !linked.has(s.kind + ":" + s.repository.toLowerCase())).map(s => (
                <button key={s.repository} type="button" className="chip" disabled={!!busy}
                  onClick={() => link({ kind: s.kind, repository: s.repository, revision: "", label: s.label })}>
                  <Icon name="link" size={13} />{s.label}<span className="label">{s.formats.join(", ")}</span>
                </button>
              ))}
            </div>
            <form className="hw-link-form" onSubmit={e => { e.preventDefault(); link(form); }}>
              <label className="field"><span>Host</span>
                <Select aria-label="Host" value={form.kind} onValueChange={kind => setForm({ ...form, kind })}>
                  <option value="github">GitHub</option><option value="huggingface">Hugging Face</option>
                </Select></label>
              <label className="field"><span>Repository</span>
                <input className="input" required placeholder={form.kind === "github" ? "owner/name or URL" : "owner/name or datasets/owner/name"}
                  value={form.repository} onChange={e => setForm({ ...form, repository: e.target.value })} /></label>
              <label className="field"><span>Branch, tag or commit</span>
                <input className="input" placeholder="main" value={form.revision} onChange={e => setForm({ ...form, revision: e.target.value })} /></label>
              <label className="field"><span>Name</span>
                <input className="input" placeholder="Shown in the library" value={form.label} onChange={e => setForm({ ...form, label: e.target.value })} /></label>
              <button className="btn primary" disabled={!!busy || !form.repository.trim()}>{busy === "link" ? "Linking…" : "Link"}</button>
            </form>
            <p className="label">The branch is resolved to a commit once. Imports from this link always read that commit and verify every file.</p>
          </section>
        )}
      </div>
      {current ? <SourceBrowser key={current.id} source={current} canEdit={library!.can_edit} onImported={onAdd} />
        : <section className="card card-pad hw-browser"><p className="label">Choose a linked library to browse its folders.</p></section>}
    </div>
  );
}

function SourceBrowser({ source, canEdit, onImported }: { source: Source; canEdit: boolean; onImported: (i: Imported) => void }) {
  const [path, setPath] = useState("");
  const [attempt, retry] = useState(0);
  const [entries, setEntries] = useState<TreeEntry[] | null>(null);
  const [error, setError] = useState("");
  const [importing, setImporting] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setEntries(null); setError("");
    readJson<{ entries: TreeEntry[] }>(treePath(source.id, path), { signal: controller.signal }, 120_000)
      .then(r => { if (!controller.signal.aborted) setEntries(r.entries); }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [source.id, path, attempt]);
  async function take(folder: string) {
    setImporting(folder); setError("");
    try {
      const result = await post({ action: "import", source: source.id, path: folder });
      onImported({ package: result.package!, source: { id: source.id, path: folder } });
    } catch (e) { setError(e instanceof Error ? e.message : "The folder was not imported."); }
    finally { setImporting(null); }
  }
  const crumbs = path ? path.split("/") : [];
  return (
    <section className="card hw-browser">
      <div className="card-head">
        <nav className="hw-crumbs" aria-label="Folder">
          <button type="button" className="text-btn" onClick={() => setPath("")}>{source.label}</button>
          {crumbs.map((c, i) => <span key={i}>/<button type="button" className="text-btn" onClick={() => setPath(crumbs.slice(0, i + 1).join("/"))}>{c}</button></span>)}
        </nav>
        <span className="spacer" />
        {canEdit && <button type="button" className="btn sm primary" disabled={!entries || importing !== null} onClick={() => take(path)}>
          {importing === path ? "Importing…" : path ? "Import this folder" : "Import repository root"}</button>}
      </div>
      {entries && error && <Banner tone="danger">{error}</Banner>}
      {!entries && <div className="card-pad"><PanelPending label={`Reading the file tree at ${source.commit.slice(0, 7)}…`}
        error={error} retry={() => retry(n => n + 1)} /></div>}
      {entries && (
        <ul className="hw-tree">
          {entries.map(e => (
            <li key={e.path}>
              {e.type === "folder"
                ? <button type="button" className="hw-tree-row" onClick={() => setPath(e.path)}><Icon name="folder" size={15} /><span>{e.name}</span><span className="label mono">{e.files == null ? "Folder" : e.files + " files · " + bytes(e.size)}</span></button>
                : <div className="hw-tree-row"><Icon name="file" size={15} /><span>{e.name}</span><span className="label mono">{bytes(e.size)}</span></div>}
              {e.type === "folder" && canEdit && <button type="button" className="btn sm" disabled={importing !== null} onClick={() => take(e.path)}>
                {importing === e.path ? "Importing…" : "Import"}</button>}
            </li>
          ))}
          {!entries.length && <li className="label">This folder is empty.</li>}
        </ul>
      )}
    </section>
  );
}
