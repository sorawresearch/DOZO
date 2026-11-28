// Import a leaderboard or a paper's results table: Source → Read → Match → Add. A saved board keeps its source
// bytes as a download. Values count only after a person maps them here. Source: design/prototype/ArenaImport.dc.html.
import { useEffect, useRef, useState } from "react";
import { useAuth } from "../../auth";
import { navigateInApp } from "../../appNavigation";
import { Banner, Icon, Segmented } from "../../ui";
import { Select } from "../../ui/Select";
import type { ArenaProps } from "./ArenaPage";
import { arenaWrite, type Arena } from "./arenaApi";
import { arenaHref } from "./arenaModel";
import ArenaNav from "./ArenaNav";
import PaperLibrary from "./PaperLibrary";
import AgentInbox from "./AgentInbox";
import { arenaGet } from "./arenaApi";
import { snapshotUrl, type ImportedBoard, type ImportSpec } from "./importTypes";
import "./imports.css";

type Preview = {
  source_url: string; preview_id: string; kind: "file" | "url"; total: number; size: number;
  sha256: string; columns: string[]; rows: Record<string, string | number>[];
  /** A paper (arXiv HTML or PDF) or a web page: its tables, the chosen one and, for a PDF, the rendered region. */
  document: { format: "html" | "pdf"; pages: number | null; table: number; image: string | null; tables: { page: number | null; caption: string; rows: number; columns: number }[] } | null;
};
type ReadJob = { id: string; source_url: string; kind: "url" | "file"; state: string; error: string | null; preview?: Preview | null };
const blank: ImportSpec = { label: "", protocol: "", metric: "", unit: "", model_column: "", score_column: "", higher_is_better: true };
const timeLabel = (value: number) => new Date(value * 1000).toLocaleString();
// Keep checkpoint qualifiers. Only numeric citation markers are excluded from suggestions.
const norm = (s: string) => s.toLowerCase().replace(/\[\d+\]/g, "").replace(/π/g, "pi").replace(/[^a-z0-9]/g, "");
const MISSING = new Set(["", "-", "--", "—", "n/a", "na", "null"]);
const KINDS = ["Paper", "Leaderboard page", "Hugging Face", "Table file"] as const;
function recognize(url: string, file: boolean): (typeof KINDS)[number] | null {
  if (file) return "Table file";
  if (!/^https:\/\/\S+$/.test(url)) return null;
  if (/doi\.org\//i.test(url)) return "Paper";
  if (/arxiv\.org\/(abs|pdf|html)\/|\.pdf($|\?)/i.test(url)) return "Paper";
  if (/huggingface\.co\//i.test(url)) return "Hugging Face";
  if (/\.(csv|json)($|\?)/i.test(url)) return "Table file";
  return "Leaderboard page";
}

export default function ArenaImports(props: ArenaProps & { selectedId?: string | null }) {
  const auth = useAuth();
  return <WorkspaceImports key={JSON.stringify([auth.user, auth.workspace])} {...props} />;
}

function WorkspaceImports({ arena, refresh, selectedId }: ArenaProps & { selectedId?: string | null }) {
  const [papersRevision, setPapersRevision] = useState(0);
  const boards = arena.imports ?? [];
  const [saved, setSaved] = useState<ImportedBoard | null>(null);
  const live = boards.find(b => b.id === selectedId);
  const board = saved && saved.id === selectedId && (!live || live.revision < saved.revision) ? saved : live;
  useEffect(() => { if (live && saved && live.revision >= saved.revision) setSaved(null); }, [live, saved]);
  return <>
    <ArenaNav arena={arena} refresh={refresh} active="sources" description="Where every number in the arena comes from."
      crumbs={<><a href={arenaHref("sources")}>Sources</a><span aria-hidden="true">›</span>
        <span aria-current="page">{selectedId ? board?.label ?? "Imported leaderboard" : "Import"}</span></>} />
    <div className="ai-grid">
      <div className="ai-main">
        {selectedId ? (board ? <BoardDetail arena={arena} board={board} refresh={refresh} updated={setSaved} />
          : <Banner tone="warn">This leaderboard is unavailable in the selected workspace.</Banner>)
          : arena.operator ? <Wizard arena={arena} paperAdded={() => setPapersRevision(n => n + 1)} refresh={refresh} added={b => { setSaved(b); navigateInApp(arenaHref("imports", { board: b.id })); }} />
          : <Banner tone="info">Importing needs workspace edit access. Imported leaderboards of this workspace are listed here.</Banner>}
      </div>
      <aside className="ai-side">
        <PaperLibrary revision={papersRevision} />
        <AgentInbox canEdit={arena.operator} refresh={refresh} />
        <section className="card ai-card">
          <h3>Who reads what</h3>
          <dl className="ai-who">
            <dt><Icon name="table" size={16} />Parser</dt><dd>CSV and JSON exports, Hugging Face leaderboards. Read again on every refresh.</dd>
            <dt><Icon name="file" size={16} />Paper reader</dt><dd>Reads the tables of a paper's arXiv HTML version, or of its PDF, on the Simulation Computer and keeps the source as evidence.</dd>
            <dt><Icon name="user" size={16} />A person</dt><dd>Always picks the table, the score column and which arena model each row is. Nothing counts before that.</dd>
          </dl>
        </section>
        <section className="card ai-card">
          <h3>Imported in this workspace</h3>
          {boards.length ? <ul className="ai-recent">{boards.map(b => <li key={b.id}>
            <a href={arenaHref("imports", { board: b.id })} aria-current={b.id === selectedId ? "page" : undefined}>{b.label}</a>
            <small>{b.rows.length} entries · {b.rows.filter(r => r.model).length} matched · {new Date(b.updated_at * 1000).toLocaleDateString()}</small></li>)}</ul>
            : <p className="label">No imported leaderboards in this workspace.</p>}
          {selectedId && arena.operator && <a className="btn" href={arenaHref("imports")}><Icon name="plus" size={16} />Import another</a>}
        </section>
      </aside>
    </div>
  </>;
}

function Wizard({ arena, refresh, added, paperAdded }: { arena: Arena; paperAdded: () => void; refresh: () => void; added: (b: ImportedBoard) => void }) {
  const config = arena.import_config;
  const [kind, setKind] = useState<"url" | "file">("url");
  const [source, setSource] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [spec, setSpec] = useState<ImportSpec>(blank);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const recognized = recognize(source.trim(), kind === "file");
  const step = !preview ? 1 : !spec.model_column || !spec.score_column ? 2 : 3;

  async function act(label: string, handle: () => Promise<void>) {
    setBusy(label); setError("");
    try { await handle(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(""); }
  }
  const [history, setHistory] = useState<ReadJob[]>([]);
  const [reading, setReading] = useState("");
  const [paperTitle, setPaperTitle] = useState("");
  const [paperState, setPaperState] = useState("");
  const version = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    arenaGet<{ jobs: ReadJob[] }>("jobs", abort.signal).then(r => setHistory(r.jobs)).catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => { mounted.current = false; abort.abort(); version.current++; };
  }, []);
  const apply = (p: Preview) => {
    setSource(p.source_url);
    setKind(p.kind);
    setPreview(p);
    // Prefer named columns; in a paper, the first text column names the method and an average column holds the score.
    const numeric = (k: string) => typeof p.rows.find(r => r[k] !== "" && r[k] != null)?.[k] === "number";
    const prefer = (current: string, names: string[], fallback: (k: string) => boolean, exclude = "") =>
      p.columns.find(k => k === current && k !== exclude) ?? p.columns.find(k => k !== exclude && names.includes(k.toLowerCase()))
      ?? p.columns.find(k => k !== exclude && fallback(k)) ?? p.columns.find(k => k !== exclude) ?? "";
    const model = prefer(spec.model_column, ["model", "modelid", "model_id", "name", "policy", "method"], k => !numeric(k));
    const score = prefer(spec.score_column, ["score", "average", "avg", "value", "success_rate", "elo"], k => numeric(k) && /avg|average|mean|overall/i.test(k), model);
    setSpec(prev => ({ ...prev, model_column: model, score_column: score, metric: prev.metric || score, unit: prev.unit }));
    // Suggest exact name matches. The person still confirms every row before adding.
    const names = [...new Set(p.rows.map(r => String(r[model] ?? "").trim()).filter(Boolean))];
    const suggested: Record<string, string> = {};
    for (const n of names) {
      const matches = arena.models.filter(x => !x.workspace_registration && x.family !== "robodojo-entries" && (norm(x.name) === norm(n) || norm(x.id) === norm(n)));
      const m = matches.length === 1 ? matches[0] : null;
      if (m && !Object.values(suggested).includes(m.id)) suggested[n] = m.id;
    }
    setMapping(suggested);
  };
  const reopen = async (id: string) => {
    if (!mounted.current) return;
    const current = ++version.current;
    setReading(id); setPaperState(""); setPaperTitle("");
    for (;;) {
      if (current !== version.current) return;
      const job = await arenaGet<ReadJob>("jobs/" + id);
      if (current !== version.current) return;
      setHistory(previous => [job, ...previous.filter(j => j.id !== id)]);
      if (job.state === "reference_only") { setSource(job.source_url); setKind(job.kind); setPaperState(job.error || "No extracted tables."); return; }
      if (job.state === "failed") throw new Error(job.error || "The source could not be read.");
      if (job.state === "ready" && job.preview) { apply(job.preview); return; }
      await new Promise(resolve => window.setTimeout(resolve, 750));
    }
  };
  const read = (table?: number) => act("preview", async () => {
    let job: ReadJob;
    if (table !== undefined && preview) {
      job = await arenaWrite<ReadJob>("/api/arena/imports/jobs/table", { id: preview.preview_id, table });
    } else if (kind === "file" && file && /\.pdf$/i.test(file.name)) {
      if (config && file.size > config.upload_pdf_bytes) throw new Error("The PDF exceeds the upload limit.");
      const response = await fetch("/api/arena/imports/jobs/upload", {
        method: "POST", headers: { "Content-Type": "application/pdf", "X-Workcell-Action": "arena", "X-Arena-Source": encodeURIComponent(source.trim()) }, body: file,
      });
      job = await response.json();
      if (!response.ok) throw new Error(job.error || "The PDF upload failed.");
    } else {
      const payload: { source_url: string; text?: string } = { source_url: source.trim() };
      if (kind === "file") {
        if (!file) throw new Error("Select a CSV, JSON or PDF file.");
        if (config && file.size > config.upload_bytes) throw new Error("The table exceeds the upload limit.");
        try { payload.text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()); }
        catch { throw new Error("The uploaded leaderboard must use UTF-8 text encoding."); }
      }
      job = await arenaWrite<ReadJob>("/api/arena/imports/jobs", payload);
    }
    await reopen(job.id);
  });
  const save = () => preview && act("save", async () => {
    const next = await arenaWrite<ImportedBoard>("/api/arena/imports/save", { ...spec, preview_id: preview.preview_id, mapping, ...(preview.document?.table ? { table: preview.document.table } : {}) });
    refresh(); added(next);
  });
  const discard = () => { setPreview(null); setSpec(blank); setMapping({}); setError(""); setPaperState(""); setPaperTitle(""); };
  const edit = <K extends keyof ImportSpec>(key: K, value: ImportSpec[K]) => {
    setSpec(prev => ({ ...prev, [key]: value }));
    if (key === "model_column") setMapping({});
  };

  const rows = preview?.rows ?? [];
  const names = [...new Set(rows.map(r => String(r[spec.model_column] ?? "").trim()).filter(Boolean))];
  const scoreOf = (n: string) => rows.find(r => String(r[spec.model_column]).trim() === n)?.[spec.score_column];
  const flagged = names.filter(n => { const v = scoreOf(n); return typeof v === "string" && !MISSING.has(v.trim().toLowerCase()) && !Number.isFinite(Number(v.replace(/%$/, ""))); });
  const canSave = !!preview && !!spec.label.trim() && !!spec.protocol.trim() && !!spec.metric.trim() && !!spec.unit.trim() && spec.model_column !== spec.score_column;
  const sourceLabel = kind === "file" ? "Publisher citation URL" : "Leaderboard, paper or export URL";

  return <form className="ai-steps" onSubmit={e => { e.preventDefault(); if (!busy) void (preview ? save() : read()); }}>
    <ol className="ai-rail" aria-label="Import steps">
      {["Source", "Read", "Match", "Add"].map((label, i) => <li key={label} className={i + 1 < step + (canSave ? 1 : 0) ? "done" : i + 1 === step ? "current" : ""}
        aria-current={i + 1 === step ? "step" : undefined}><span>{i + 1}</span>{label}</li>)}
    </ol>
    {error && <Banner tone="danger">{error}</Banner>}
    {history.length > 0 && <details className="card ai-card"><summary>Recent source reads ({history.length})</summary>
      <ul className="ai-recent">{history.map(j => <li key={j.id}><button type="button" className="btn sm" disabled={!!busy} onClick={() => {
        discard(); void act("preview", () => reopen(j.id));
      }}>{j.state} · {j.source_url}</button>{j.id === reading && busy === "preview" && <small>Reading on the research host…</small>}</li>)}</ul></details>}

    <section className="card ai-card">
      <h3><span className="ai-n">1</span>Source</h3>
      <Segmented label="Source type" value={kind} onChange={v => { if (!busy) { setKind(v); setFile(null); discard(); } }} options={[["url", "Link"], ["file", "Upload CSV, JSON or PDF"]] as const} />
      <label className="ai-field">{sourceLabel}<input className="input" type="url" required value={source} disabled={!!busy || !!preview} placeholder="https://arxiv.org/abs/… or a leaderboard export"
        onChange={e => { setSource(e.target.value); setReading(""); setPaperState(""); setPaperTitle(""); }} /></label>
      {kind === "file" && <label className="ai-field">Leaderboard file<input className="input" type="file" required={!preview} disabled={!!preview || !!busy} accept=".csv,.json,.pdf,text/csv,application/json,application/pdf"
        onChange={e => setFile(e.target.files?.[0] ?? null)} /></label>}
      <div className="ai-line"><span className="label">Recognized as</span>
        {KINDS.map(k => <span key={k} className={"ar-chip" + (recognized === k ? " on" : "")}>{k}</span>)}</div>
      {!preview ? <div className="ai-line">
        <button className="btn primary" type="submit" disabled={!!busy || !source.trim() || (kind === "file" && !file)}><Icon name="download" size={16} />{busy === "preview" ? "Reading…" : "Read source"}</button>
        {kind === "url" && config?.example && <button className="btn" type="button" disabled={!!busy} onClick={() => { setSource(config.example.source_url); setSpec({ ...config.example }); }}>Use LIBERO example</button>}
        <span className="label">{recognized === "Paper" ? "The paper is downloaded, its result tables found, and the source kept as evidence." : "Public HTTPS only. Hugging Face Spaces need one populated table."}</span>
      </div> : <div className="ai-line"><a href={preview.source_url} target="_blank" rel="noreferrer">Open source ↗</a>
        <button type="button" className="btn sm" disabled={!!busy} onClick={discard}>Change source</button></div>}
    </section>

    {(preview?.document || paperState) && <section className="card ai-card"><h3>Archive this paper</h3>
      {paperState && <p className="label">{paperState}</p>}
      <label className="ai-field">Paper title<input className="input" maxLength={250} value={paperTitle} onChange={e => setPaperTitle(e.target.value)} /></label>
      <button type="button" className="btn" disabled={!!busy || !paperTitle.trim()} onClick={() => void act("archive", async () => {
        await arenaWrite("/api/arena/imports/papers/save", {job_id: reading, title: paperTitle.trim()});
        setPaperState("Saved in this workspace’s paper library."); paperAdded();
      })}>Save citation and document</button></section>}
    {preview && <section className="card ai-card">
      <h3><span className="ai-n">2</span>Read</h3>
      <ul className="ai-check">
        <li><Icon name="ok" size={16} /><b>Downloaded</b><span>{Math.max(1, Math.round(preview.size / 1024))} KB · sha256 <span className="mono">{preview.sha256.slice(0, 12)}</span></span></li>
        {preview.document?.pages && <li><Icon name="ok" size={16} /><b>Rendered</b><span>{preview.document.pages} pages of the PDF</span></li>}
        {preview.document && <li><Icon name="ok" size={16} /><b>Found tables</b><span>{preview.document.tables.length} with numbers{preview.document.format === "html" ? " in the HTML" : ""}</span></li>}
        <li><Icon name="ok" size={16} /><b>Read table</b><span>{preview.document ? preview.document.tables[preview.document.table].caption.slice(0, 90) + " · " : ""}{preview.total} rows · {preview.columns.length} columns</span></li>
        <li><Icon name={flagged.length ? "warn" : "ok"} size={16} /><b>Checked</b><span>{flagged.length ? flagged.length + " value" + (flagged.length === 1 ? "" : "s") + " in the score column " + (flagged.length === 1 ? "is" : "are") + " not a number: " + flagged.slice(0, 3).join(", ") : "every score is a number or marked missing"}</span></li>
      </ul>
      {preview.document && preview.document.tables.length > 1 && <fieldset className="ai-tables"><legend className="label">Which table holds the results?</legend>
        {preview.document.tables.map((t, i) => <label key={i}><input type="radio" name="ai-table" checked={preview.document!.table === i} disabled={!!busy} onChange={() => void read(i)} />
          <b>{t.caption.split(/[:.]/)[0] || "Table " + (i + 1)}</b>{t.page ? " · page " + t.page : ""} · {t.rows} rows × {t.columns} columns<small>{t.caption}</small></label>)}</fieldset>}
    </section>}

    {preview && <section className="card ai-card">
      <h3><span className="ai-n">3</span>Match</h3>
      <p className="label">Check the table against the source, then say which column holds the score and which arena model each row is.</p>
      {preview.document && <figure className="ai-page">
        {preview.document.image && <img src={"data:image/png;base64," + preview.document.image} alt={"The table as rendered on page " + preview.document.tables[preview.document.table].page} />}
        <figcaption><b>{preview.document.tables[preview.document.table].caption}</b>
          <span className="label">{preview.document.pages ? "Page " + preview.document.tables[preview.document.table].page + " of " + preview.document.pages : "arXiv HTML"} · the source is kept as evidence</span></figcaption></figure>}
      <div className="ai-form">
        <label>Leaderboard name<input className="input" required maxLength={100} value={spec.label} placeholder={preview.document ? "Paper · benchmark, e.g. OpenVLA-OFT paper · LIBERO" : ""} onChange={e => edit("label", e.target.value)} /></label>
        <label>Evaluation protocol<input className="input" required maxLength={640} value={spec.protocol} placeholder="Task set, split and evaluation conditions" onChange={e => edit("protocol", e.target.value)} /></label>
        {(["model_column", "score_column"] as const).map(k => <label key={k}>{k === "model_column" ? "Model column" : "Score column"}
          <Select aria-label={k === "model_column" ? "Model column" : "Score column"} value={spec[k]} onValueChange={v => edit(k, v)}>
            {preview.columns.map(c => <option key={c} value={c}>{c}</option>)}</Select></label>)}
        <label>Metric<input className="input" required maxLength={100} value={spec.metric} onChange={e => edit("metric", e.target.value)} /></label>
        <label>Reported unit<input className="input" required maxLength={48} value={spec.unit} placeholder="%, fraction, Elo or native unit" onChange={e => edit("unit", e.target.value)} /></label>
        <label>Best score<Select aria-label="Best score" value={spec.higher_is_better ? "high" : "low"} onValueChange={v => edit("higher_is_better", v === "high")}>
          <option value="high">Higher is better</option><option value="low">Lower is better</option></Select></label>
      </div>
      <div className="ai-scroll"><table><thead><tr><th>In the source</th><th>{spec.score_column || "Score"}</th><th>Arena model</th></tr></thead><tbody>
        {names.map(name => { const m = mapping[name]; return <tr key={name} className={flagged.includes(name) ? "flag" : undefined}><td>{name}</td><td className="mono">{String(scoreOf(name) ?? "—")}</td>
          <td><Select aria-label={"Map " + name} value={m ?? ""} onValueChange={v => setMapping(current => { const next = { ...current }; if (v) next[name] = v; else delete next[name]; return next; })}>
            <option value="">Keep the publisher's name</option>{arena.models.filter(x => x.family !== "robodojo-entries").map(x => <option key={x.id} value={x.id}>{x.name} · {x.id}</option>)}</Select>
            <small>{m ? "same as already in the arena" : "shown as its own row"}</small></td></tr>; })}
      </tbody></table></div>
    </section>}

    {preview && <section className="card ai-card">
      <h3><span className="ai-n">4</span>Add</h3>
      <p>{names.length - flagged.length} values · <b>{Object.keys(mapping).length}</b> matched to arena models · {names.length - Object.keys(mapping).length} kept by name.
        {preview.kind === "url" ? " Refresh reads the source again and keeps every earlier snapshot." : " An uploaded file is replaced by importing a new one."}</p>
      <div className="ai-line"><button type="button" className="btn" disabled={!!busy} onClick={discard}>Discard</button>
        <button className="btn primary" type="submit" disabled={!!busy || !canSave}><Icon name="check" size={16} />{busy === "save" ? "Adding…" : "Add leaderboard"}</button></div>
    </section>}
  </form>;
}

function BoardDetail({ arena, board, refresh, updated }: { arena: Arena; board: ImportedBoard; refresh: () => void; updated: (b: ImportedBoard | null) => void }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  async function act(label: string, handle: () => Promise<void>) {
    setBusy(label); setError("");
    try { await handle(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(""); }
  }
  const update = () => act("refresh", async () => {
    try { updated(await arenaWrite<ImportedBoard>("/api/arena/imports/refresh", { id: board.id, revision: board.revision })); }
    finally { refresh(); }
  });
  const erase = () => act("remove", async () => {
    await arenaWrite("/api/arena/imports/remove", { id: board.id, revision: board.revision });
    updated(null); refresh(); navigateInApp(arenaHref("imports"));
  });
  const shown = board.rows.filter(r => arena.full_list || arena.tracked_models.includes(r.model ?? r.base_model ?? ""));
  const unscored = board.unscored_names.filter(name => arena.full_list || arena.tracked_models.includes(board.mapping[name]));
  const sourceColumns = [...new Set([...shown.flatMap(r => Object.keys(r.source_cells ?? {})),
    ...unscored.flatMap(name => Object.keys(board.unscored_cells?.[name] ?? {}))])];
  const hasRowEvidence = shown.some(row => row.publisher_url || row.publisher_verified != null);
  return <section className="card ai-card">
    {error && <Banner tone="danger">{error}</Banner>}
    <div className="ai-line"><h2>{board.label}</h2>{board.source_url && <a href={board.source_url} target="_blank" rel="noreferrer">Publisher ↗</a>}<a href={snapshotUrl(board)} download>Download source snapshot</a></div>
    <p>{board.protocol}</p>
    {board.submission_kind && <p className="label">{board.submission_kind === "published_claim" ? "Reviewed publisher claims" : "Reviewed externally evaluated runs"} · latest accepted evidence per checkpoint</p>}
    <div className="ai-meta label"><span>{board.metric} · {board.unit} · {board.higher_is_better ? "Higher" : "Lower"} is better</span>
      <span>Source captured {timeLabel(board.updated_at)} · Checked {timeLabel(board.checked_at)}</span></div>
    {board.last_error && <Banner tone="warn">Latest refresh failed. Showing the last saved source. {board.last_error}</Banner>}
    <div className="ai-scroll"><table><thead><tr><th>Workspace rank</th><th>Model / checkpoint</th><th>{board.metric}{board.metric.includes(board.unit) ? "" : " (" + board.unit + ")"}</th><th>Arena model</th>{sourceColumns.map(k => <th key={k}>{k}</th>)}{hasRowEvidence && <th>Publisher evidence</th>}</tr></thead><tbody>
      {shown.map(r => <tr key={r.name}><td>{r.rank}</td><td>{r.name}{r.receipt && <small><a href={"/api/arena/imports/submissions/" + r.receipt + "/evidence"} download>Reviewed evidence</a></small>}</td><td className="mono">{r.reported_value ?? r.value}</td><td>{arena.models.find(m => m.id === r.model)?.name ?? "—"}</td>{sourceColumns.map(k => <td key={k}>{r.source_cells?.[k] ?? "—"}</td>)}
        {hasRowEvidence && <td>{r.publisher_url && <a href={r.publisher_url} target="_blank" rel="noreferrer">Source ↗</a>}
          {r.publisher_verified != null && <small>{r.publisher_verified ? "Publisher marked verified" : "Publisher marked unverified"}</small>}</td>}</tr>)}
      {unscored.filter(name => Object.keys(board.unscored_cells?.[name] ?? {}).length).map(name => <tr key={name}>
        <td>—</td><td>{name}</td><td>—</td><td>{arena.models.find(m => m.id === board.mapping[name])?.name ?? "—"}</td>
        {sourceColumns.map(k => <td key={k}>{board.unscored_cells?.[name]?.[k] ?? "—"}</td>)}{hasRowEvidence && <td>—</td>}</tr>)}
    </tbody></table></div>
    {!shown.length && <p className="label">No tracked model has a scored entry here. Select Full model list to see every entry.</p>}
    {unscored.length > 0 && <details><summary>{unscored.length} {unscored.length === 1 ? "entry" : "entries"} without a reported score</summary><p>{unscored.join(", ")}</p></details>}
    {arena.operator && !board.submission_kind && <div className="ai-line">{board.kind === "url" && <button type="button" className="btn" disabled={!!busy} onClick={() => void update()}>{busy === "refresh" ? "Refreshing…" : "Refresh leaderboard"}</button>}
      <button type="button" className="btn" disabled={!!busy} onClick={() => setRemoving(true)}>Remove leaderboard</button></div>}
    {removing && <div className="ai-confirm"><p>Remove {board.label} and its saved source snapshots from this workspace?</p>
      <div className="ai-line"><button type="button" className="btn" disabled={!!busy} onClick={() => setRemoving(false)}>Keep leaderboard</button>
        <button type="button" className="btn danger" disabled={!!busy} onClick={() => void erase()}>Confirm removal</button></div></div>}
  </section>;
}
