// Hardware: the Hardware status of the lab's machines and devices, the library of robots, sensors and computers, one model page,
// the registered devices and linked sources.
// Source: design/prototype/HWLibrary.dc.html, HWAsset, HWDevices and HWSources.
// The page lives at #hardware; `?view=` picks the Status, Library, Devices or Sources tab and `?model=` opens one
// model. It reads /api/hardware/library (whole or one part) and a model's package manifest, and takes device state
// from the shared lab status. main.tsx loads it lazily for the hardware route.
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { readJson } from "../access/api";
import { Banner, Dialog, PanelPending, EmptyState, Icon } from "../ui";
import { workcellConfigured } from "../site";
import { EntryDialog } from "./EntryDialog";
import { HardwareDevices } from "./HardwareDevices";
import { HardwareStatus } from "./HardwareStatus";
import { DeviceBadge, useLabStatus } from "./labStatus";
import { HardwareSources, type Imported } from "./HardwareSources";
import { bytes, categoryIcon, fileUrl, hardwareHref, libraryHref, manifestPath, sourceName, sourceUrl, useLibrary, useLibraryPart, useLibraryStatus, type DevicesPart, type SourcesPart, availablePackage, type LibraryStatus, type Entry, type Library, type Manifest } from "./libraryApi";
import "./library.css";
import { plural } from "../ui/plural";

const ModelViewer = lazy(() => import("./ModelViewer").then(m => ({ default: m.ModelViewer })));

type View = "status" | "library" | "devices" | "sources";
const VIEWS: View[] = ["status", "library", "devices", "sources"];
// A lab with a workcell opens on its status. Without one, the library comes first.
const DEFAULT_VIEW: View = workcellConfigured ? "status" : "library";
const viewLabel: Record<View, string> = { status: "Status", library: "Library", devices: "Devices", sources: "Sources" };
/**
 * The Hardware page. The view and model come from the URL, so tabs and model links are plain links and Back works.
 * Administrators (`can_edit`) get Add to library on the Library and Sources tabs and Edit on a model page; both open
 * the entry dialog, which needs the whole library.
 */
export default function HardwarePage() {
  // In-document navigation changes only the URL; re-render on popstate to pick up the new view or model.
  const [, setUrl] = useState(location.href);
  useEffect(() => {
    const changed = () => setUrl(location.href);
    window.addEventListener("popstate", changed);
    return () => window.removeEventListener("popstate", changed);
  }, []);
  const params = new URLSearchParams(location.search);
  const view = VIEWS.includes(params.get("view") as View) ? params.get("view") as View : DEFAULT_VIEW;
  const model = params.get("model");
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<{ entry: Entry | null; imported?: Imported } | null>(null);
  // The Devices and Sources tabs read only their own part. The library, a model and the entry form read it all.
  // Status reads nothing from the library.
  const part = !model && (view === "devices" || view === "sources" || view === "status") ? view : null;
  const [libraryAttempt, retryLibrary] = useState(0);
  const library = useLibrary(libraryAttempt, !part || !!editing);
  // The library's "Devices online" count subscribes to the shared status only while the library itself is shown.
  const lab = useLabStatus(view === "library" && !model);
  const devices = useLibraryPart<DevicesPart>(part === "devices" ? part : null, attempt);
  const sources = useLibraryPart<SourcesPart>(part === "sources" ? part : null, attempt);
  const { data } = library;
  // Every part carries the library totals, so the tab counts come from whichever read the current tab uses.
  const counts = (part === "devices" ? devices.data : part === "sources" ? sources.data : data)?.counts;
  const live = useLibraryStatus((part === "devices" ? devices.data : data)?.devices ?? []);

  // Until its read answers, each panel keeps its frame and waits in its own body.
  const failed = part === "devices" ? devices.error : part === "sources" ? sources.error : part === "status" ? "" : library.error;
  const pending = (label: string) => <PanelPending label={label} error={failed} retry={() => (part ? setAttempt : retryLibrary)(n => n + 1)} />;
  const entry = model ? data?.entries.find(e => e.id === model) : undefined;
  // Models without files, with a missing package, or with a failed check.
  const attention = data?.entries.filter(e => !e.package || e.package.missing || e.package.checks.fail > 0).length ?? 0;
  // The same rows as Status: every monitored device, registered or built in.
  const watched = lab.devices.filter(row => row.state !== "Not monitored");
  const devicesOnline = { online: watched.filter(row => row.state === "Online").length, total: watched.length };
  // Removing the model on its own page leaves for the library instead of a dead detail view.
  // The popstate event lets this page and every other URL reader see the pushed address.
  function saved(next: Library) {
    setEditing(null); retryLibrary(n => n + 1);
    if (model && !next.entries.some(e => e.id === model)) {
      history.pushState(null, "", libraryHref());
      dispatchEvent(new PopStateEvent("popstate"));
    }
  }

  // The entry dialog opens only with a current library that still allows editing. Until the library answers, or after
  // edit permission is lost, a plain dialog says why instead.
  return (
    <div className="page hw-page">
      <header className="page-header">
        {model && <a className="icon-btn bordered btn" href={libraryHref()} aria-label="Back to the library"><Icon name="left" /></a>}
        <div className="page-title">
          <h1>{entry ? entry.name : "Hardware"}</h1>
        </div>
        <span className="spacer" />
        {(data ?? sources.data)?.can_edit && !model && (view === "library" || view === "sources") && (
          <button type="button" className="btn primary" onClick={() => setEditing({ entry: null })}><Icon name="plus" size={16} />Add to library</button>
        )}
        {data?.can_edit && entry && (
          <button type="button" className="btn" onClick={() => setEditing({ entry })}><Icon name="edit" size={16} />Edit</button>
        )}
      </header>
      {!model && (
        <nav className="line-tabs" aria-label="Hardware">
          {VIEWS.map(v => (
            <a key={v} href={hardwareHref(v === DEFAULT_VIEW ? {} : { view: v })} aria-current={view === v ? "page" : undefined} role="tab" aria-selected={view === v}>
              {viewLabel[v]}
              {v !== "status" && <span className="mono label">{!counts ? "—" : v === "library" ? counts.entries : v === "devices" ? counts.devices : counts.sources}</span>}
            </a>
          ))}
        </nav>
      )}
      {model && data && !entry && <Banner tone="warn">This model is no longer in the library. <a href={libraryHref()}>Open the library</a></Banner>}
      {model ? entry ? <ModelPage key={entry.id} entry={entry} library={data!} live={live} /> : !data && <ModelPending pending={pending("Reading the model…")} />
        : view === "status" ? <HardwareStatus />
        : view === "devices" ? <HardwareDevices library={devices.data} live={live} pending={pending("Reading registered devices…")} retry={() => setAttempt(n => n + 1)} />
        : view === "sources" ? <HardwareSources library={sources.data} onAdd={imported => setEditing({ entry: null, imported })} pending={pending("Reading linked sources…")} />
        : <LibraryView library={data} attention={attention} devicesOnline={devicesOnline} live={live} onAdd={() => setEditing({ entry: null })} pending={pending("Reading the library…")} />}
      {editing && !data?.can_edit && (
        <Dialog open wide icon="arm" title={editing.entry ? "Edit " + editing.entry.name : "Add to the library"} onClose={() => setEditing(null)}>
          {data ? <Banner tone="warn">You no longer have permission to edit this library.</Banner> :
            <PanelPending label="Reading the library…" error={library.error || (library.delayed ? "The library is temporarily unavailable." : "")}
              retry={() => retryLibrary(n => n + 1)} />}
        </Dialog>
      )}
      {editing && data?.can_edit && (
        <EntryDialog library={data} entry={editing.entry} imported={editing.imported} onClose={() => setEditing(null)}
          onSaved={saved} />
      )}
    </div>
  );
}

/** One model's page before the library answers: the same cards, each waiting in its own body. */
function ModelPending({ pending }: { pending: ReactNode }) {
  return (
    <div className="hw-model">
      <div className="hw-model-main"><section className="card card-pad hw-viewer-card">{pending}</section></div>
      <aside className="hw-model-side">
        {["Identity", "Files", "Devices of this model"].map(title =>
          <section key={title} className="card card-pad"><h2 className="label">{title}</h2>{pending}</section>)}
      </aside>
    </div>
  );
}

/**
 * The Library tab: summary figures, facet filters by type, maker, source and model format with counts, a text
 * search over name, maker, type, category and tags, and a card per matching model. Filters and search stay in
 * this view's state and reset when it unmounts.
 */
function LibraryView({ library, attention, devicesOnline, live, onAdd, pending }: { library: Library | null; live: LibraryStatus; attention: number; devicesOnline: { online: number; total: number }; onAdd: () => void; pending: ReactNode }) {
  const entries = library?.entries ?? [];
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Record<string, string>>({});
  // Facet values with their model counts, most common first, then by name.
  const facets = useMemo(() => {
    const count = (pick: (e: Entry) => string[]) => {
      const counts = new Map<string, number>();
      entries.forEach(e => pick(e).forEach(v => counts.set(v, (counts.get(v) ?? 0) + 1)));
      return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    };
    return {
      category: count(e => [e.category]),
      maker: count(e => [e.manufacturer || "Unspecified"]),
      source: count(e => [sourceName(e.source)]),
      format: count(e => availablePackage(e)?.formats ?? ["No model files"]),
    };
  }, [library?.entries]);
  const shown = entries.filter(e => {
    const text = [e.name, e.manufacturer, e.kind, e.category, ...e.tags].join(" ").toLowerCase();
    return text.includes(query.trim().toLowerCase())
      && (!filters.category || e.category === filters.category)
      && (!filters.maker || (e.manufacturer || "Unspecified") === filters.maker)
      && (!filters.source || sourceName(e.source) === filters.source)
      && (!filters.format || (availablePackage(e)?.formats ?? ["No model files"]).includes(filters.format));
  });
  // One value per facet: choosing the selected value again clears that facet.
  const toggle = (key: string, value: string) => setFilters(f => ({ ...f, [key]: f[key] === value ? "" : value }));
  const titles: Record<string, string> = { category: "Type", maker: "Maker", source: "Source", format: "Model format" };

  return (
    <>
      <div className="stat-grid">
        <div><span className="label">Models</span><span className="stat-value">{library ? entries.length : "—"}</span></div>
        <div><a className="label" href={hardwareHref({ view: "status" })}>Devices online</a><span className="stat-value">{devicesOnline.total ? <>{devicesOnline.online} <small className="label">of {devicesOnline.total} monitored</small></> : "—"}</span></div>
        <div><span className="label">Linked sources</span><span className="stat-value">{library ? library.sources.length : "—"}</span></div>
        <div><span className="label">Need attention</span><span className={"stat-value" + (attention ? " hw-warn" : "")}>{library ? attention : "—"}</span></div>
      </div>
      {library && !entries.length ? (
        <EmptyState icon="arm" title="No hardware yet" action={library.can_edit && <button className="btn primary" onClick={onAdd}>Add to library</button>}>
          Upload a robot description or link a library such as MuJoCo Menagerie. Each model gets checks and a 3D preview.
        </EmptyState>
      ) : (
        <div className="hw-library">
          <aside className="hw-filters" aria-label="Filters">
            {Object.entries(facets).map(([key, values]) => (
              <section key={key}>
                <h3 className="label">{titles[key]}</h3>
                {values.map(([value, n]) => (
                  <button key={value} type="button" className="hw-facet" aria-pressed={filters[key] === value} onClick={() => toggle(key, value)}>
                    <span>{value}</span><span className="mono label">{n}</span>
                  </button>
                ))}
              </section>
            ))}
          </aside>
          <div className="hw-results">
            <div className="hw-toolbar">
              <label className="search">
                <Icon name="search" size={15} />
                <input ref={search} type="search" placeholder="Search name, maker or tag" value={query} onChange={e => setQuery(e.target.value)} aria-label="Search hardware" />
              </label>
              {library && <span className="label" role="status">{shown.length} of {entries.length}</span>}
              {Object.values(filters).some(Boolean) && <button type="button" className="text-btn" onClick={() => setFilters({})}>Clear filters</button>}
            </div>
            {!library ? pending : !shown.length ? (
              <EmptyState icon="search" title="No matching models" action={
                <button type="button" className="btn sm" onClick={() => {
                  setQuery(""); setFilters({}); search.current?.focus();
                }}>Reset search and filters</button>
              }>
                Try another name, maker or tag, or remove a filter.
              </EmptyState>
            ) : <div className="hw-grid">
              {shown.map(e => <EntryCard key={e.id} entry={e} library={library} live={live} />)}
            </div>}
          </div>
        </div>
      )}
    </>
  );
}

/** A model card linking to its page: picture or category icon, formats, check summary, source and devices online. */
function EntryCard({ entry, library, live }: { entry: Entry; library: Library; live: LibraryStatus }) {
  const pkg = availablePackage(entry);
  const devices = library.devices.filter(d => d.model_id === entry.id);
  const online = devices.filter(d => live(d).online).length;
  const checks = pkg?.checks;
  return (
    <a className="card hw-card" href={hardwareHref({ model: entry.id })}>
      <div className="hw-thumb">{pkg?.picture ? <img src={fileUrl(pkg.id, pkg.picture)} alt="" loading="lazy" />
        : <Icon name={categoryIcon[entry.category] ?? "layers"} size={40} stroke={1.2} />}</div>
      <div className="hw-card-body">
        <strong>{entry.name}</strong>
        <span className="label">{[entry.manufacturer, entry.kind || entry.category].filter(Boolean).join(" · ")}</span>
        <div className="hw-chips">
          {pkg?.formats.map(f => <span key={f} className="badge">{f}</span>)}
          {entry.package?.missing && <span className="badge tone-danger">Package missing</span>}
          {!entry.package && <span className="badge tone-warn">No model files</span>}
          {checks && (checks.fail > 0 ? <span className="badge tone-danger">{checks.fail} failed</span>
            : checks.review > 0 ? <span className="badge tone-warn">{checks.review} to review</span>
            : <span className="badge tone-success">Checks pass</span>)}
        </div>
        <span className="label hw-card-foot">
          <span>{sourceName(entry.source)}</span>
          {devices.length > 0 && <span>{online} of {devices.length} online</span>}
        </span>
      </div>
    </a>
  );
}

/**
 * One model's page: the 3D viewer and kinematics table from its package manifest, then identity, checks, files,
 * provenance and the registered devices of this model. HardwarePage keys it by model ID.
 */
function ModelPage({ entry, library, live }: { entry: Entry; library: Library; live: LibraryStatus }) {
  const pkg = availablePackage(entry);
  const [attempt, retry] = useState(0);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [error, setError] = useState("");
  // Read the full manifest when the package changes or on Retry. Aborting on change keeps a late reply for an earlier
  // package from replacing the current one.
  useEffect(() => {
    setManifest(null); setError("");
    if (!entry.package || entry.package.missing) return;
    const controller = new AbortController();
    readJson<Manifest>(manifestPath(entry.package.id), { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setManifest(value); }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [entry.package?.id, entry.package?.missing, attempt]);
  const devices = library.devices.filter(d => d.model_id === entry.id);
  const joints = manifest?.robot?.joints.filter(j => j.type !== "fixed") ?? [];
  // A joint limit for the table: meters for linear joints, degrees (from radians) for rotary ones. When the manifest
  // gives no unit, the URDF or MJCF joint type decides.
  function limit(j: typeof joints[number], value?: number | null) {
    if (value == null) return "—";
    if (j.unit === "m" || ["slide", "prismatic"].includes(j.type)) return value + " m";
    if (j.unit === "rad" || ["continuous", "revolute", "hinge"].includes(j.type)) return (value * 180 / Math.PI).toLocaleString("en", {maximumFractionDigits: 2}) + "°";
    return String(value);
  }

  return (
    <div className="hw-model">
      <div className="hw-model-main">
        <section className="card hw-viewer-card">
          {manifest ? <Suspense fallback={<div className="hwv-stage hw-noview" role="status">Loading the 3D viewer…</div>}><ModelViewer manifest={manifest} /></Suspense>
            : <div className="hwv-stage hw-noview">
                <Icon name={categoryIcon[entry.category] ?? "layers"} size={56} stroke={1} />
                {entry.package && !entry.package.missing
                  ? <PanelPending label="Loading model…" error={error} retry={() => retry(n => n + 1)} />
                  : <p className="label">{entry.package?.missing ? "The model package is missing on the Simulation Computer."
                    : library.can_edit ? "No model files yet. Edit this entry to upload or import them." : "No model files yet."}</p>}
              </div>}
        </section>
        {joints.length > 0 && (
          <section className="card">
            <div className="card-head"><h2>Kinematics</h2><span className="label">{plural(manifest!.robot!.links, "link")} · {plural(joints.length, "joint")}{manifest!.robot!.mass_kg ? ` · ${manifest!.robot!.mass_kg.toFixed(3)} kg` : ""}</span></div>
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>Joint</th><th>Type</th><th>Parent → child</th><th className="num">Lower</th><th className="num">Upper</th><th className="num">Effort</th><th className="num">Velocity</th></tr></thead>
                <tbody>
                  {joints.map(j => (
                    <tr key={j.name}>
                      <td className="mono">{j.name}</td><td>{j.type}</td><td className="mono label">{j.parent ? `${j.parent} → ${j.child}` : "—"}</td>
                      <td className="num mono">{limit(j, j.lower)}</td>
                      <td className="num mono">{limit(j, j.upper)}</td>
                      <td className="num mono">{j.effort ?? "—"}</td><td className="num mono">{j.velocity ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
      <aside className="hw-model-side">
        {pkg?.picture && <div className="card hw-thumb hw-model-picture"><img src={fileUrl(pkg.id, pkg.picture)} alt={entry.name} /></div>}
        <section className="card card-pad hw-facts">
          <h2 className="label">Identity</h2>
          <dl>
            <div><dt>Maker</dt><dd>{entry.manufacturer || "—"}</dd></div>
            <div><dt>Type</dt><dd>{entry.kind || entry.category}</dd></div>
            <div><dt>Version</dt><dd>{entry.version || "—"}</dd></div>
            <div><dt>License</dt><dd>{entry.license || "—"}</dd></div>
            <div><dt>Model ID</dt><dd className="mono">{entry.id}</dd></div>
          </dl>
          {entry.tags.length > 0 && <div className="hw-chips">{entry.tags.map(t => <span key={t} className="chip">{t}</span>)}</div>}
          {entry.description && <p className="hw-description">{entry.description}</p>}
        </section>
        {manifest && (
          <section className="card card-pad">
            <h2 className="label">Checks</h2>
            <ul className="hw-checks">
              {manifest.checks.map(c => (
                <li key={c.id} className={"hw-check st-" + c.status}>
                  <Icon name={c.status === "pass" ? "ok" : c.status === "review" ? "warn" : "fail"} size={15} />
                  <div><strong>{c.label}</strong><span className="label">{c.detail}</span></div>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="card card-pad">
          <h2 className="label">Files</h2>
          {!pkg ? <p className="label">{entry.package?.missing ? (library.can_edit ? "Package missing. Edit this entry to restore its files." : "Package missing.") : "No model package."}</p> : (
            <dl className="hw-facts-list">
              <div><dt>Description</dt><dd className="mono">{pkg.entry ?? "—"}</dd></div>
              <div><dt>Formats</dt><dd>{pkg.formats.join(", ") || "—"}</dd></div>
              <div><dt>Size</dt><dd>{plural(pkg.files, "file")} · {bytes(pkg.bytes)}</dd></div>
              <div><dt>Package</dt><dd className="mono" title={pkg.id}>{pkg.id.slice(0, 12)}</dd></div>
            </dl>
          )}
          <p className="label">
            Source: {entry.source
              ? <a href={sourceUrl(entry.source)} target="_blank" rel="noreferrer">{sourceName(entry.source)} · {entry.source.repository}{entry.source.path ? "/" + entry.source.path : ""} @ <span className="mono">{entry.source.commit.slice(0, 7)}</span></a>
              : "Lab upload"}
            {entry.source && entry.source_verified === false && " · Legacy source, unverified"}
          </p>
        </section>
        <section className="card card-pad">
          <h2 className="label">Devices of this model</h2>
          {!devices.length ? <p className="label">No registered devices. Register a unit under Hardware → Devices and select its observation source.</p> : (
            <ul className="hw-device-mini">
              {devices.map(d => {
                const state = live(d);
                return <li key={d.id}><span><strong>{d.name}</strong><span className="label">{d.role}</span></span>
                  <DeviceBadge state={state.label} /></li>;
              })}
            </ul>
          )}
          <a className="text-btn" href={hardwareHref({ view: "devices" })}>Manage devices</a>
        </section>
      </aside>
    </div>
  );
}
