// Model arena → Sources → Import (?view=imports): bring a leaderboard or a paper's results table into the active
// workspace in four steps, Source → Read → Match → Add, and show a saved board (?view=imports&board=<id>).
// The Simulation Computer reads the source as a job: POST /api/arena/imports/jobs for a link or an uploaded CSV/JSON,
// jobs/upload for a PDF and jobs/table to read another table of the same document, with progress polled from
// GET /api/arena/imports/jobs/<id>. A person then names the score column and maps each row to an arena model before
// POST /api/arena/imports/save stores the board. A saved board keeps its source bytes as a download, and editors can
// read a linked source again (imports/refresh) or remove the board (imports/remove). Values count only after a
// person maps them here. Boards, read jobs and the paper library belong to the active workspace; the page offers
// writes only with workspace edit access (arena.operator). Source: design/prototype/ArenaImport.dc.html.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "../../auth";
import { navigateInApp } from "../../appNavigation";
import { Banner, Icon, Segmented, Time } from "../../ui";
import { Select } from "../../ui/Select";
import { arenaWrite, type Arena } from "./arenaApi";
import { arenaHref } from "./arenaModel";
import ArenaNav from "./ArenaNav";
import PaperLibrary from "./PaperLibrary";
import AgentInbox from "./AgentInbox";
import { arenaGet } from "./arenaApi";
import { snapshotUrl, type ImportedBoard, type ImportSpec } from "./importTypes";
import "./imports.css";
import { plural } from "../../ui/plural";

/**
 * A source as the server read it. `preview_id` is the handle that save and jobs/table refer to; `total` is the
 * table's row count, `size` the stored source in bytes and `sha256` its digest; `columns` and `rows` are the parsed
 * table, a cell being a number where the server parsed one and text otherwise.
 */
type Preview = {
  source_url: string; preview_id: string; kind: "file" | "url"; total: number; size: number;
  sha256: string; columns: string[]; rows: Record<string, string | number>[];
  /** A paper (arXiv HTML or PDF) or a web page: its tables, the chosen one and, for a PDF, the rendered region. */
  document: { format: "html" | "pdf"; pages: number | null; table: number; image: string | null; tables: { page: number | null; caption: string; rows: number; columns: number }[] } | null;
};
/**
 * One server-side read of a source in this workspace. `state` moves from "queued" and "reading" to "ready" (with a
 * `preview`), "failed" (with `error`) or "reference_only": the source was kept but held no table, and `error` says why.
 */
type ReadJob = { id: string; source_url: string; kind: "url" | "file"; state: string; error: string | null; preview?: Preview | null };
/** The column mapping a new import starts from: every field empty and higher scores better. */
const blank: ImportSpec = { label: "", protocol: "", metric: "", unit: "", model_column: "", score_column: "", higher_is_better: true };
// The key for suggested matches: lowercase, π spelled "pi", punctuation and spaces dropped. Keep checkpoint
// qualifiers. Only numeric citation markers such as [12] are excluded from suggestions.
const norm = (s: string) => s.toLowerCase().replace(/\[\d+\]/g, "").replace(/π/g, "pi").replace(/[^a-z0-9]/g, "");
/** Score cells that mean "no value" (compared lowercase and trimmed) rather than a malformed number. */
const MISSING = new Set(["", "-", "--", "—", "n/a", "na", "null"]);
/** Source kinds shown as chips under the link field; `recognize` lights the one a link or upload matches. */
const KINDS = ["Paper", "Leaderboard page", "Hugging Face", "Table file"] as const;
/**
 * Guess what kind of source a link is, to light its chip and choose the hint under Read source. An upload is a table
 * file; a link must be a single https URL or the result is null. The server decides how the source is actually read.
 */
function recognize(url: string, file: boolean): (typeof KINDS)[number] | null {
  if (file) return "Table file";
  if (!/^https:\/\/\S+$/.test(url)) return null;
  if (/doi\.org\//i.test(url)) return "Paper";
  if (/arxiv\.org\/(abs|pdf|html)\/|\.pdf($|\?)/i.test(url)) return "Paper";
  if (/huggingface\.co\//i.test(url)) return "Hugging Face";
  if (/\.(csv|json)($|\?)/i.test(url)) return "Table file";
  return "Leaderboard page";
}

/**
 * `arena` is the /api/arena snapshot (null until the first read answers), `refresh` reads it again, `selectedId`
 * is the ?board= of a saved board (absent for the wizard) and `pending` is ArenaPage's loading or failure panel.
 */
type ImportProps = { arena: Arena | null; refresh: () => void; selectedId?: string | null; pending: ReactNode };

/**
 * The Import view. Keyed by account and workspace, so a switch discards the wizard draft, the locally held board
 * and any read in progress, and nothing from the previous workspace is shown in the next.
 */
export default function ArenaImports(props: ImportProps) {
  const auth = useAuth();
  return <WorkspaceImports key={JSON.stringify([auth.user, auth.workspace])} {...props} />;
}

/**
 * The Import layout: the wizard or a saved board, beside a column with the paper library, the agent inbox, who reads
 * what and this workspace's imported boards. Without edit access the main column explains that instead of the wizard.
 */
function WorkspaceImports({ arena, refresh, selectedId, pending }: ImportProps) {
  // Bumped after a paper is archived so the paper library reads again.
  const [papersRevision, setPapersRevision] = useState(0);
  const boards = arena?.imports ?? [];
  // Right after a save or refresh the polled arena can still carry the older board. Show the newer revision held
  // here until the poll catches up, then let the poll's copy take over.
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
        {!arena ? <section className="card ai-card">
          <h2 className="h2">{selectedId ? "Imported leaderboard" : "Import"}</h2>
          {pending}
        </section> : selectedId ? (board ? <BoardDetail arena={arena} board={board} refresh={refresh} updated={setSaved} />
          : <Banner tone="warn">This leaderboard is unavailable in the selected workspace.</Banner>)
          : arena.operator ? <Wizard arena={arena} paperAdded={() => setPapersRevision(n => n + 1)} refresh={refresh} added={b => { setSaved(b); navigateInApp(arenaHref("imports", { board: b.id })); }} />
          : <Banner tone="info">Importing needs workspace edit access. Imported leaderboards of this workspace are listed here.</Banner>}
      </div>
      <aside className="ai-side">
        {arena ? <PaperLibrary revision={papersRevision} /> : <section className="card ai-card"><h3>Paper library</h3></section>}
        {arena && <AgentInbox canEdit={arena.operator} refresh={refresh} />}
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
            <small>{b.rows.length} entries · {b.rows.filter(r => r.model).length} matched · <Time at={b.updated_at} style="date" /></small></li>)}</ul>
            : arena && <p className="label">No imported leaderboards in this workspace.</p>}
          {selectedId && arena?.operator && <a className="btn" href={arenaHref("imports")}><Icon name="plus" size={16} />Import another</a>}
        </section>
      </aside>
    </div>
  </>;
}

/**
 * The four-step import form. Submitting reads the source while there is no preview and saves the board once there
 * is one.
 * @param arena The snapshot: its models are the mapping targets and `import_config` holds the upload limits and the
 *   LIBERO example.
 * @param paperAdded Called after a paper is archived, so the paper library reads again.
 * @param refresh Read the arena again after a save.
 * @param added Receives the saved board; the caller holds it and opens its page.
 */
function Wizard({ arena, refresh, added, paperAdded }: { arena: Arena; paperAdded: () => void; refresh: () => void; added: (b: ImportedBoard) => void }) {
  const config = arena.import_config;
  const [kind, setKind] = useState<"url" | "file">("url");
  const [source, setSource] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [spec, setSpec] = useState<ImportSpec>(blank);
  const [preview, setPreview] = useState<Preview | null>(null);
  // Source name in the table → arena model ID. A name without an entry is kept as its own row.
  const [mapping, setMapping] = useState<Record<string, string>>({});
  // The request in flight ("preview", "save" or "archive"); any value disables the form's buttons.
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const recognized = recognize(source.trim(), kind === "file");
  // The step follows the data: 1 until a preview exists, 2 until both columns are named, then 3.
  const step = !preview ? 1 : !spec.model_column || !spec.score_column ? 2 : 3;

  /** Run one request under a busy label and show its failure in the form's banner. */
  async function act(label: string, handle: () => Promise<void>) {
    setBusy(label); setError("");
    try { await handle(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(""); }
  }
  // Recent reads of this workspace, newest first, which the operator can reopen.
  const [history, setHistory] = useState<ReadJob[]>([]);
  // The read job behind the current form; Archive this paper saves that job's document.
  const [reading, setReading] = useState("");
  const [paperTitle, setPaperTitle] = useState("");
  // A note for the archive card: why a reference-only source has no table, or that the paper was saved.
  const [paperState, setPaperState] = useState("");
  // Cancels superseded polls: every reopen() and the unmount bump it, and a poll that sees a newer value stops.
  const version = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    arenaGet<{ jobs: ReadJob[] }>("jobs", abort.signal).then(r => setHistory(r.jobs)).catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => { mounted.current = false; abort.abort(); version.current++; };
  }, []);
  /**
   * Load a read source into the form: guess the model and score columns, then suggest exact name matches.
   * Columns already chosen are kept when the new table still has them.
   */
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
    // Suggest exact name matches. The person still confirms every row before adding. A name is suggested only when
    // exactly one curated model matches it (workspace registrations and RoboDojo entries are left out), and each
    // model is suggested for one name at most.
    const names = [...new Set(p.rows.map(r => String(r[model] ?? "").trim()).filter(Boolean))];
    const suggested: Record<string, string> = {};
    for (const n of names) {
      const matches = arena.models.filter(x => !x.workspace_registration && x.family !== "robodojo-entries" && (norm(x.name) === norm(n) || norm(x.id) === norm(n)));
      const m = matches.length === 1 ? matches[0] : null;
      if (m && !Object.values(suggested).includes(m.id)) suggested[n] = m.id;
    }
    setMapping(suggested);
  };
  /**
   * Follow read job `id` every 750 ms until it is ready (its preview fills the form), reference-only (the archive
   * card explains) or failed (thrown, so act() shows the error). Opening another job or leaving the page stops it.
   */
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
  /**
   * Start a read and follow it. With `table`, read that table of the current document. A PDF upload is sent as raw
   * bytes with the citation URL in X-Arena-Source; a link or a CSV/JSON upload goes as JSON, the file decoded as
   * strict UTF-8. When the arena sent its upload limits, a larger file is refused here before any request.
   */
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
  // Store the board: the spec, the row mapping and, for a document, the chosen table. Then read the arena again and
  // open the new board.
  const save = () => preview && act("save", async () => {
    const next = await arenaWrite<ImportedBoard>("/api/arena/imports/save", { ...spec, preview_id: preview.preview_id, mapping, ...(preview.document?.table ? { table: preview.document.table } : {}) });
    refresh(); added(next);
  });
  // Back to step 1. The typed source stays so it can be read again or changed.
  const discard = () => { setPreview(null); setSpec(blank); setMapping({}); setError(""); setPaperState(""); setPaperTitle(""); };
  const edit = <K extends keyof ImportSpec>(key: K, value: ImportSpec[K]) => {
    setSpec(prev => ({ ...prev, [key]: value }));
    // The mapping is keyed by the names in the model column, so a different column invalidates all of it.
    if (key === "model_column") setMapping({});
  };

  const rows = preview?.rows ?? [];
  // One mapping row per distinct name; a repeated name shows the score of its first row.
  const names = [...new Set(rows.map(r => String(r[spec.model_column] ?? "").trim()).filter(Boolean))];
  const scoreOf = (n: string) => rows.find(r => String(r[spec.model_column]).trim() === n)?.[spec.score_column];
  // Text scores that are neither a missing marker nor a number (a trailing % allowed). They are listed under Checked
  // and highlighted under Match, but do not block saving.
  const flagged = names.filter(n => { const v = scoreOf(n); return typeof v === "string" && !MISSING.has(v.trim().toLowerCase()) && !Number.isFinite(Number(v.replace(/%$/, ""))); });
  // Saving needs a preview, a name, a protocol, a metric and a unit, and distinct model and score columns.
  const canSave = !!preview && !!spec.label.trim() && !!spec.protocol.trim() && !!spec.metric.trim() && !!spec.unit.trim() && spec.model_column !== spec.score_column;
  const sourceLabel = kind === "file" ? "Publisher citation URL" : "Leaderboard, paper or export URL";

  return <form className="ai-steps" onSubmit={e => { e.preventDefault(); if (!busy) void (preview ? save() : read()); }}>
    {/* A step reads done once the form is past it; when the board can be saved, Match reads done as well. */}
    <ol className="ai-rail" aria-label="Import steps">
      {["Source", "Read", "Match", "Add"].map((label, i) => <li key={label} className={i + 1 < step + (canSave ? 1 : 0) ? "done" : i + 1 === step ? "current" : ""}
        aria-current={i + 1 === step ? "step" : undefined}><span>{i + 1}</span>{label}</li>)}
    </ol>
    {error && <Banner tone="danger">{error}</Banner>}
    {history.length > 0 && <details className="card ai-card"><summary>Recent source reads ({history.length})</summary>
      <ul className="ai-recent">{history.map(j => <li key={j.id}><button type="button" className="btn sm" disabled={!!busy} onClick={() => {
        discard(); void act("preview", () => reopen(j.id));
      }}>{j.state} · {j.source_url}</button>{j.id === reading && busy === "preview" && <small>Reading on the Simulation Computer…</small>}</li>)}</ul></details>}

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

    {/* For a read document or a reference-only source: keep its citation and original file in the paper library. */}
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
        {preview.document?.pages && <li><Icon name="ok" size={16} /><b>Rendered</b><span>{plural(preview.document.pages, "page")} of the PDF</span></li>}
        {preview.document && <li><Icon name="ok" size={16} /><b>Found tables</b><span>{preview.document.tables.length} with numbers{preview.document.format === "html" ? " in the HTML" : ""}</span></li>}
        <li><Icon name="ok" size={16} /><b>Read table</b><span>{preview.document ? preview.document.tables[preview.document.table].caption.slice(0, 90) + " · " : ""}{plural(preview.total, "row")} · {plural(preview.columns.length, "column")}</span></li>
        <li><Icon name={flagged.length ? "warn" : "ok"} size={16} /><b>Checked</b><span>{flagged.length ? flagged.length + " value" + (flagged.length === 1 ? "" : "s") + " in the score column " + (flagged.length === 1 ? "is" : "are") + " not a number: " + flagged.slice(0, 3).join(", ") : "every score is a number or marked missing"}</span></li>
      </ul>
      {preview.document && preview.document.tables.length > 1 && <fieldset className="ai-tables"><legend className="label">Which table holds the results?</legend>
        {preview.document.tables.map((t, i) => <label key={i}><input type="radio" name="ai-table" checked={preview.document!.table === i} disabled={!!busy} onChange={() => void read(i)} />
          <b>{t.caption.split(/[:.]/)[0] || "Table " + (i + 1)}</b>{t.page ? " · page " + t.page : ""} · {plural(t.rows, "row")} × {plural(t.columns, "column")}<small>{t.caption}</small></label>)}</fieldset>}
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
      <p>{plural(names.length - flagged.length, "value")} · <b>{Object.keys(mapping).length}</b> matched to arena models · {names.length - Object.keys(mapping).length} kept by name.
        {preview.kind === "url" ? " Refresh reads the source again and keeps every earlier snapshot." : " An uploaded file is replaced by importing a new one."}</p>
      <div className="ai-line"><button type="button" className="btn" disabled={!!busy} onClick={discard}>Discard</button>
        <button className="btn primary" type="submit" disabled={!!busy || !canSave}><Icon name="check" size={16} />{busy === "save" ? "Adding…" : "Add leaderboard"}</button></div>
    </section>}
  </form>;
}

/**
 * A saved board: its protocol, metric, capture and check times, and its rows with the source's own columns.
 * Editors can read a linked source again or remove the board; both send the board's revision, and the server refuses
 * a stale one ("The leaderboard changed") rather than overwrite a newer board. Boards built from reviewed submissions
 * (`submission_kind`) have no refresh or remove here.
 * @param board The board to show: the poll's copy, or the newer one held after a save or refresh.
 * @param updated Receives the refreshed board, or null after removal, so the page shows it before the poll does.
 */
function BoardDetail({ arena, board, refresh, updated }: { arena: Arena; board: ImportedBoard; refresh: () => void; updated: (b: ImportedBoard | null) => void }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  // Remove asks for confirmation inline before anything is sent.
  const [removing, setRemoving] = useState(false);
  /** Run one request under a busy label and show its failure in the card's banner. */
  async function act(label: string, handle: () => Promise<void>) {
    setBusy(label); setError("");
    try { await handle(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed."); }
    finally { setBusy(""); }
  }
  // Read the source again. The arena is read again even when the refresh fails: the server records the failure on
  // the board (last_error) and bumps its revision.
  const update = () => act("refresh", async () => {
    try { updated(await arenaWrite<ImportedBoard>("/api/arena/imports/refresh", { id: board.id, revision: board.revision })); }
    finally { refresh(); }
  });
  // Remove the board and its saved source snapshots, then return to the import form.
  const erase = () => act("remove", async () => {
    await arenaWrite("/api/arena/imports/remove", { id: board.id, revision: board.revision });
    updated(null); refresh(); navigateInApp(arenaHref("imports"));
  });
  // Rows follow the arena's model list: with the tracked list, only rows whose model (or its base model) is tracked.
  const shown = board.rows.filter(r => arena.full_list || arena.tracked_models.includes(r.model ?? r.base_model ?? ""));
  const unscored = board.unscored_names.filter(name => arena.full_list || arena.tracked_models.includes(board.mapping[name]));
  // The source's own columns, present only when this board is the one requested in detail (?board=).
  const sourceColumns = [...new Set([...shown.flatMap(r => Object.keys(r.source_cells ?? {})),
    ...unscored.flatMap(name => Object.keys(board.unscored_cells?.[name] ?? {}))])];
  const hasRowEvidence = shown.some(row => row.publisher_url || row.publisher_verified != null);
  return <section className="card ai-card">
    {error && <Banner tone="danger">{error}</Banner>}
    <div className="ai-line"><h2>{board.label}</h2>{board.source_url && <a href={board.source_url} target="_blank" rel="noreferrer">Publisher ↗</a>}<a href={snapshotUrl(board)} download>Download source snapshot</a></div>
    <p>{board.protocol}</p>
    {board.submission_kind && <p className="label">{board.submission_kind === "published_claim" ? "Reviewed publisher claims" : "Reviewed externally evaluated runs"} · latest accepted evidence per checkpoint</p>}
    <div className="ai-meta label"><span>{board.metric} · {board.unit} · {board.higher_is_better ? "Higher" : "Lower"} is better</span>
      <span>Source captured <Time at={board.updated_at} /> · Checked <Time at={board.checked_at} /></span></div>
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
