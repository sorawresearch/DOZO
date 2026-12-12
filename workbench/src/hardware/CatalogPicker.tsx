// Choose a model from a linked library's public gallery. The pick is imported at the pinned commit and prefills the entry.
import { useEffect, useMemo, useState } from "react";
import { readJson } from "../access/api";
import { Banner, Icon } from "../ui";
import { catalogPath, post, sourceImageUrl, type CatalogEntry, type Library, type Source } from "./libraryApi";
import type { Imported } from "./HardwareSources";

export function CatalogPicker({ library, onImported }: { library: Library; onImported: (imported: Imported) => void }) {
  const [sources, setSources] = useState<Source[]>(library.sources);
  const [catalogs, setCatalogs] = useState<{ source: Source; entries: CatalogEntry[] }[] | null>(null);
  const [query, setQuery] = useState("");
  const [section, setSection] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const ids = sources.map(s => s.id).join(",");
  useEffect(() => {
    const controller = new AbortController();
    setCatalogs(null);
    Promise.all(sources.map(source => readJson<{ entries: CatalogEntry[] }>(catalogPath(source.id), { signal: controller.signal }, 120_000)
      .then(r => ({ source, entries: r.entries })).catch(() => ({ source, entries: [] as CatalogEntry[] }))))
      .then(all => { if (!controller.signal.aborted) setCatalogs(all.filter(c => c.entries.length)); });
    return () => controller.abort();
  }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => (catalogs ?? []).flatMap(c => c.entries.map(entry => ({ source: c.source, entry }))), [catalogs]);
  const sections = [...new Set(rows.map(r => r.entry.section))];
  const words = query.trim().toLowerCase();
  const shown = rows.filter(({ entry }) => (!section || entry.section === section) &&
    (!words || [entry.name, entry.maker ?? "", entry.section].join(" ").toLowerCase().includes(words)));
  const suggested = library.suggested_sources.find(s => s.kind === "github");

  async function link() {
    if (!suggested) return;
    setBusy("link"); setError("");
    try { setSources((await post({ action: "link_source", kind: suggested.kind, repository: suggested.repository, revision: "", label: suggested.label })).sources); }
    catch (e) { setError(e instanceof Error ? e.message : "The library was not linked."); }
    finally { setBusy(""); }
  }
  async function take(source: Source, entry: CatalogEntry) {
    setBusy(source.id + "/" + entry.folder); setError("");
    try {
      const result = await post({ action: "import", source: source.id, path: entry.folder });
      onImported({ package: result.package!, source: { id: source.id, path: entry.folder }, prefill: {
        name: entry.name, manufacturer: entry.maker ?? "", category: entry.category ?? undefined, kind: entry.kind ?? "", license: entry.license ?? "" } });
    } catch (e) { setError(e instanceof Error ? e.message : "The model was not imported."); }
    finally { setBusy(""); }
  }

  if (catalogs === null) return <p className="label" role="status">Reading the linked libraries…</p>;
  if (!catalogs.length) return (
    <div className="hw-catalog-empty">
      {error && <Banner tone="danger">{error}</Banner>}
      <p className="label">Link a public library to choose a model with its files, maker and type filled in.</p>
      {suggested && <button type="button" className="btn lg primary" disabled={!!busy} onClick={link}>
        <Icon name="link" size={16} />{busy ? "Linking…" : "Link " + suggested.label}</button>}
    </div>
  );
  return (
    <div className="hw-catalog">
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="hw-catalog-bar">
        <input className="input" type="search" aria-label="Search models" placeholder="Search by model, maker or group"
          value={query} onChange={e => setQuery(e.target.value)} />
        <div className="hw-catalog-sections">
          {sections.map(s => <button key={s} type="button" className="chip" aria-pressed={section === s}
            onClick={() => setSection(section === s ? "" : s)}>{s}</button>)}
        </div>
      </div>
      {shown.length ? <ul className="hw-catalog-grid" aria-label="Public models">
        {shown.map(({ source, entry }) => {
          const key = source.id + "/" + entry.folder;
          return <li key={key + "/" + entry.name}>
            <button type="button" className="hw-catalog-card" disabled={!!busy} onClick={() => take(source, entry)}>
              <span className="hw-thumb">{entry.preview ? <img src={sourceImageUrl(source.id, entry.preview)} alt="" loading="lazy" />
                : <Icon name="layers" size={32} stroke={1.2} />}</span>
              <strong>{entry.name}</strong>
              <span className="label">{[entry.maker, entry.section, entry.dofs != null ? entry.dofs + " DoFs" : null, entry.license].filter(Boolean).join(" · ")}</span>
              {busy === key && <span className="label" role="status">Importing…</span>}
            </button>
          </li>;
        })}
      </ul> : <p className="label">No model matches. Try another word, or upload your own files.</p>}
      <p className="label">{sources.filter(s => catalogs.some(c => c.source.id === s.id)).map(s => `${s.label} @ ${s.commit.slice(0, 7)}`).join(", ")} · files are imported at this pinned commit and verified.</p>
    </div>
  );
}
