// Add or edit a library entry: model files first (upload or import), then name, maker, type and tags.
import { useRef, useState } from "react";
import { Banner, Dialog, Icon } from "../ui";
import { Select } from "../ui/Select";
import { bytes, post, uploadArchive, type Entry, type Library, type Manifest } from "./libraryApi";
import type { Imported } from "./HardwareSources";
import { CatalogPicker } from "./CatalogPicker";

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);

export function EntryDialog({ library, entry, imported, onClose, onSaved }: {
  library: Library; entry: Entry | null; imported?: Imported; onClose: () => void; onSaved: (next: Library) => void;
}) {
  const [manifest, setManifest] = useState<Manifest | null>(imported?.package ?? null);
  const [source, setSource] = useState(imported?.source ?? null);
  const [packageChanged, setPackageChanged] = useState(!!imported);
  const [form, setForm] = useState({
    name: entry?.name ?? imported?.package.robot?.name ?? "",
    id: entry?.id ?? "",
    manufacturer: entry?.manufacturer ?? "",
    category: entry?.category ?? library.categories[0],
    kind: entry?.kind ?? "",
    tags: entry?.tags.join(", ") ?? "",
    version: entry?.version ?? "",
    license: entry?.license ?? "",
    description: entry?.description ?? "",
  });
  // A new entry starts from a public library; a folder imported from Sources or an edit opens the form directly.
  const [tab, setTab] = useState<"catalog" | "upload">(entry || imported ? "upload" : "catalog");
  const optional = (f: typeof form) => [f.manufacturer, f.kind, f.version, f.license, f.tags, f.description].some(Boolean);
  const [details, setDetails] = useState(optional(form));
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const id = entry?.id ?? (form.id || slug(form.name));
  const makers = [...new Set(library.entries.map(e => e.manufacturer).filter(Boolean))];
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [key]: e.target.value }));

  async function upload(chosen: File) {
    if (chosen.size > library.upload_bytes) { setError(`The archive is larger than ${bytes(library.upload_bytes)}.`); return; }
    setBusy("upload"); setError("");
    try {
      const result = await uploadArchive(chosen);
      setManifest(result); setSource(null); setPackageChanged(true);
      if (!form.name && result.robot?.name) setForm(f => ({ ...f, name: result.robot!.name }));
    } catch (e) { setError(e instanceof Error ? e.message : "The archive was not accepted."); }
    finally { setBusy(""); }
  }

  function pick(chosen: Imported) {
    const prefill = chosen.prefill;
    setManifest(chosen.package); setSource(chosen.source); setPackageChanged(true); setError("");
    setForm(f => {
      const next = { ...f, name: chosen.package.robot?.name ?? f.name, ...prefill,
        category: prefill ? prefill.category ?? "" : f.category, kind: prefill?.kind ?? "" };
      if (optional(next)) setDetails(true);
      return next;
    });
  }

  async function save() {
    setBusy("save"); setError("");
    const body: Record<string, unknown> = {
      action: "save_entry", id, revision: entry?.revision ?? null, name: form.name.trim(), manufacturer: form.manufacturer.trim(),
      category: form.category, kind: form.kind, tags: form.tags.split(",").map(t => t.trim()).filter(Boolean),
      version: form.version, license: form.license, description: form.description,
    };
    if (packageChanged) { body.package = manifest?.id ?? null; body.source = source; }
    try { onSaved(await post(body)); }
    catch (e) { setError(e instanceof Error ? e.message : "The entry was not saved."); }
    finally { setBusy(""); }
  }

  async function remove() {
    if (!entry) return;
    setBusy("remove"); setError("");
    try { onSaved(await post({ action: "remove_entry", id: entry.id, revision: entry.revision, confirmation: entry.id })); }
    catch (e) { setError(e instanceof Error ? e.message : "The entry was not removed."); setConfirmRemove(false); }
    finally { setBusy(""); }
  }

  const checks = manifest?.checks ?? [];
  const current = packageChanged ? manifest : null;
  return (
    <Dialog open wide onClose={onClose} icon="arm" title={entry ? "Edit " + entry.name : "Add to the library"}
      subtitle={source ? `Imported from ${source.path || "the repository root"} at a pinned commit.` : "A robot, gripper, sensor or computer, with its model files."}
      footer={<>
        {entry && (confirmRemove
          ? <button type="button" className="btn danger" disabled={!!busy} onClick={remove}>Confirm removal</button>
          : <button type="button" className="btn danger-outline" disabled={!!busy} onClick={() => setConfirmRemove(true)}>Remove from library</button>)}
        <span className="spacer" />
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={!!busy || (tab === "catalog" && !manifest) || !form.name.trim() || !form.category || !id} onClick={save}>
          {busy === "save" ? "Saving…" : entry ? "Save" : "Add to library"}</button>
      </>}>
      <div className="hw-dialog">
        {error && <Banner tone="danger">{error}</Banner>}
        {!entry && !imported && <div className="seg" role="tablist" aria-label="Model files from">
          {([["catalog", "From a public library"], ["upload", "Upload files"]] as const).map(([key, label]) =>
            <button key={key} type="button" role="tab" aria-selected={tab === key} disabled={!!busy}
              onClick={() => {
                if (key === tab) return;
                setTab(key); setManifest(null); setSource(null); setPackageChanged(false); setError("");
              }}>{label}</button>)}
        </div>}
        {tab === "catalog" && !manifest ? <CatalogPicker library={library} onImported={pick} onImporting={active => setBusy(active ? "import" : "")} /> : <>
        {tab === "catalog" ? <section className="hw-drop">
          <div><strong>Model files</strong>
            <span className="label">{manifest!.format ?? "No description"} · {manifest!.entry ?? "—"} · {manifest!.files.length} files · {bytes(manifest!.bytes)}</span></div>
          <button type="button" className="btn" disabled={!!busy} onClick={() => { setManifest(null); setSource(null); setPackageChanged(false); }}>Choose another model</button>
        </section> : <section className="hw-drop">
          <div>
            <strong>Model files</strong>
            {current ? <span className="label">{current.format ?? "No description"} · {current.entry ?? "—"} · {current.files.length} files · {bytes(current.bytes)}</span>
              : !packageChanged && entry?.package?.missing ? <span className="label">Package missing. Upload to restore it.</span>
              : !packageChanged && entry?.package && !entry.package.missing ? <span className="label">{entry.package.format} · {entry.package.entry} · {entry.package.files} files. Upload to replace.</span>
              : <span className="label">Zip the model folder: a URDF, MJCF, glTF or USD file with its meshes. Up to {bytes(library.upload_bytes)}.</span>}
          </div>
          <input ref={file} type="file" accept=".zip,application/zip" hidden onChange={e => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
          <button type="button" className="btn" disabled={!!busy} onClick={() => file.current?.click()}>
            <Icon name="upload" size={15} />{busy === "upload" ? "Checking…" : manifest || entry?.package ? "Replace" : "Upload .zip"}</button>
          {(manifest || (!packageChanged && entry?.package)) && <button type="button" className="text-btn" disabled={!!busy} onClick={() => { setManifest(null); setSource(null); setPackageChanged(true); }}>Remove files</button>}
        </section>}
        {checks.length > 0 && (
          <ul className="hw-checks compact">
            {checks.map(c => (
              <li key={c.id} className={"hw-check st-" + c.status}>
                <Icon name={c.status === "pass" ? "ok" : c.status === "review" ? "warn" : "fail"} size={14} />
                <div><strong>{c.label}</strong><span className="label">{c.detail}</span></div>
              </li>
            ))}
          </ul>
        )}
        <div className="hw-form">
          <label className="field"><span>Name<span className="hw-required" aria-hidden="true">Required</span></span>
            <input className="input" required value={form.name} onChange={set("name")} placeholder="RoArm-M3" /></label>
          <label className="field"><span>Model ID</span>
            <input className="input mono" value={id} disabled={!!entry} onChange={set("id")} pattern="[a-z0-9][a-z0-9_-]{0,47}" /></label>
          <label className="field"><span>Category<span className="hw-required" aria-hidden="true">Required</span></span>
            <Select className="input" aria-label="Category" aria-required value={form.category} onValueChange={category => setForm(f => ({ ...f, category, kind: "" }))}>
              {!form.category && <option value="" disabled>Choose a category</option>}
              {library.categories.map(c => <option key={c}>{c}</option>)}
            </Select></label>
        </div>
        <details className="hw-optional" open={details} onToggle={e => setDetails(e.currentTarget.open)}>
          <summary>Optional details</summary>
          <div className="hw-form">
          <label className="field"><span>Maker</span>
            <input className="input" list="hw-makers" value={form.manufacturer} onChange={set("manufacturer")} placeholder="Waveshare" />
            <datalist id="hw-makers">{makers.map(m => <option key={m} value={m} />)}</datalist></label>
          <label className="field"><span>Type</span>
            <Select className="input" aria-label="Type" value={form.kind} onValueChange={kind => setForm(f => ({ ...f, kind }))}>
              <option value="">—</option>
              {(library.kinds[form.category] ?? []).map(k => <option key={k}>{k}</option>)}
            </Select></label>
          <label className="field"><span>Version</span><input className="input" value={form.version} onChange={set("version")} placeholder="1.0" /></label>
          <label className="field"><span>License</span><input className="input" value={form.license} onChange={set("license")} placeholder="Apache-2.0" /></label>
          <label className="field"><span>Tags</span><input className="input" value={form.tags} onChange={set("tags")} placeholder="6-dof, desktop, servo" /></label>
          <label className="field hw-wide"><span>Description</span>
            <textarea className="input" rows={3} value={form.description} onChange={set("description")} placeholder="What it is, how the lab uses it, calibration notes." /></label>
          </div>
        </details>
        </>}
      </div>
    </Dialog>
  );
}
