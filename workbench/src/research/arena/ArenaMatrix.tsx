// Model arena → Overview, the arena's landing page: every model against the benchmarks that matter, as a matrix of
// score cells grouped by publisher, with summary cards above it. ArenaPage passes the /api/arena snapshot (models,
// published values, lab results of this workspace, imported boards and the user's matrix preferences). The operator
// searches and filters rows, ranks by all results or the same protocol only, colors within a column or on 0–100,
// picks up to four models for Compare (kept for this browser tab), opens a cell's leaderboard, run or imported board,
// and chooses the columns in the Columns drawer (ArenaColumns saves them). Nothing else here writes.
// Source: design/prototype/ArenaMatrix.dc.html. Columns: ArenaColumns.tsx. Data: matrixData.ts.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { EmptyState, Icon, Segmented, Time } from "../../ui";
import type { Arena, MatrixPreferences } from "./arenaApi";
import { arenaAttention, arenaHref, budgetLabel, fitRow } from "./arenaModel";
import ArenaNav, { setComparePicks, useCompareSelection, useUrlState } from "./ArenaNav";
import ArenaColumns from "./ArenaColumns";
import { BANDS, cellsFor, columnsFor, rowsFor, scaler, suggestMatches, tone, toneGradient, type Band, type Cell, type Column, type Row } from "./matrixData";
import { FamilyMark } from "./parts";
import "./matrix.css";
import { plural } from "../../ui/plural";

/** Column bands left to right: official leaderboards, paper results, our lab, then imported boards. */
const ORDER: Band[] = ["official", "papers", "lab", "imported"];

/** The cell under the pointer or focus, with the viewport position (px) of its bottom-left corner for the hover card. */
type Hover = { row: Row; column: Column; cell: Cell; x: number; y: number };
/** A cell's rank in words, such as "Publisher rank #5 of 14", or "not ranked". */
const rankLabel = ({ rank }: Cell) => rank ? rank.scope + " rank " + rank.text.replace("/", " of ") : "not ranked";

/**
 * A filter chip that opens a menu (a native <details>). The menu closes on Escape, which returns focus to the chip,
 * and on a pointer press or focus outside it.
 * @param label The chip text, including the active count or choice.
 * @param active Highlights the chip while the filter narrows the rows.
 */
function MatrixFilter({ label, active, children }: { label: string; active: boolean; children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  // Outside listeners exist only while the menu is open.
  useEffect(() => {
    const el = menu.current;
    if (!open || !el) return;
    const dismiss = (event: Event) => {
      if (!el.contains(event.target as Node)) el.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);
  return <details className="mx-menu" ref={menu} onToggle={event => setOpen(event.currentTarget.open)}
    onKeyDown={event => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.preventDefault();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
    <summary className={"mx-chip" + (active ? " on" : "")}>{label}<Icon name="down" size={14} /></summary>
    {children}
  </details>;
}

/**
 * The Overview. The page layout, the table head and the filter chips render before the first read answers.
 * @param arena The /api/arena snapshot, or null until the first read answers (`pending` fills the table body).
 * @param refresh Read the arena again; used after the Columns drawer saves and by ArenaNav.
 * @param pending ArenaPage's shared loading or failure panel.
 */
export default function ArenaMatrix({ arena, refresh, pending }: { arena: Arena | null; refresh: () => void; pending: ReactNode }) {
  // Keep the score on this history entry so Back can reveal it on both scroll axes.
  const [anchor] = useState(() => history.state?.arenaScore);
  const ready = !!arena;
  const returnScore = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!anchor || !ready) return;
    const frame = requestAnimationFrame(() => returnScore.current?.scrollIntoView({ block: "center", inline: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [anchor, ready]);
  const [drawer, setDrawer] = useState(false);
  // Preferences just saved in the drawer, tagged with the revision they replaced. They apply until the next read
  // carries a different revision, so the columns change at once instead of after the poll.
  const [saved, setSaved] = useState<{ base: string; next: MatrixPreferences } | null>(null);
  const prefs = saved && saved.base === arena?.matrix.revision ? saved.next : arena?.matrix;
  const [params, setParams] = useUrlState();
  // ?reference=1 ranks the same protocol only; it is part of the URL so a copied link keeps it.
  const mode = params.get("reference") === "1" ? "same" : "all";
  const all = useMemo(() => arena ? columnsFor(arena, mode === "same") : [], [arena, mode]);
  const shown = useMemo(() => {
    if (!prefs) return [];
    const byId = new Map(all.map(c => [c.id, c]));
    // Bands keep their order; the chosen order applies within each band.
    return prefs.visible_benchmarks.flatMap(id => byId.get(id) ?? [])
      .sort((a, b) => ORDER.indexOf(a.band) - ORDER.indexOf(b.band));
  }, [all, prefs]);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const [colorScale, setColorScale] = useState<"column" | "absolute">("column");
  // Has a result: null until the operator chooses, and until then on with the full model list and off with the
  // tracked list.
  const [resultFilter, setHasResult] = useState<boolean | null>(null);
  const hasResult = resultFilter ?? arena?.full_list;
  // Restored from the history entry so Back finds the cell in the same row layout.
  const [variantRows, setVariantRows] = useState(Boolean(anchor?.variantRows));
  // RoboDojo entrant rows exist only in the full model list, and the operator can hide them there.
  const [hideEntrants, setHideEntrants] = useState(false);
  const entrants = !!arena?.full_list && !hideEntrants;
  // Selected family IDs, or "ours" for the lab group; empty means any publisher.
  const [publishers, setPublishers] = useState<string[]>([]);
  // The Fits filter: "" for any budget, otherwise one of the `fits` IDs below.
  const [fitOn, setFitOn] = useState("");
  const [hover, setHover] = useState<Hover | null>(null);
  // The tab's Compare selection. With variants as rows, the Compare link compares the exact checkpoints picked.
  const { picks, href: compareHref } = useCompareSelection(variantRows);

  const groups = useMemo(() => arena ? rowsFor(arena, shown, { variantRows, entrants }) : [], [arena, shown, variantRows, entrants]);
  const everyRow = useMemo(() => groups.flatMap(g => g.rows), [groups]);
  // Ranks and colors use every row of the current kind, so search and filters never change a rank.
  const cells = useMemo(() => cellsFor(everyRow, shown, mode), [everyRow, shown, mode]);
  const scales = useMemo(() => new Map(shown.map(c => [c.id,
    scaler(c, everyRow.flatMap(r => cells.get(r.key)?.get(c.id)?.entry.value ?? []), colorScale)])),
    [shown, everyRow, cells, colorScale]);
  // Search treats "pi" and "π" alike (π0 models), applying the same replacement to the query and each row's text.
  const q = query.trim().toLocaleLowerCase().replaceAll("pi", "π");
  // Fits filter choices: a mode against a reference budget. A row passes when its fit is "fits" or "tight".
  const fits = !arena ? [] : [
    { id: "sim", mode: "Inference", budget: arena.computers.simulation, of: (m: NonNullable<Row["model"]>) => fitRow(m).simulation[0] },
    { id: "lora", mode: "LoRA", budget: arena.computers.simulation, of: (m: NonNullable<Row["model"]>) => fitRow(m).simulation[1] },
    { id: "onboard", mode: "Inference", budget: arena.computers.onboard, of: (m: NonNullable<Row["model"]>) => fitRow(m).onboard[0] },
  ];
  const fit = fits.find(f => f.id === fitOn);
  // Filters only hide rows; ranks and colors above were computed before them. Lab and imported rows have no model,
  // so an active Fits filter hides them.
  const keep = (row: Row, group: (typeof groups)[number]) =>
    (!q || row.search.toLocaleLowerCase().replaceAll("pi", "π").includes(q))
    && (!hasResult || shown.some(c => cells.get(row.key)?.has(c.id)))
    && (!publishers.length || (group.family && publishers.includes(group.family.id)) || (group.ours && publishers.includes("ours")))
    && (!fit || (!!row.model && ["fits", "tight"].includes(fit.of(row.model))));
  const visible = groups.map(g => ({ ...g, rows: g.rows.filter(r => keep(r, g)) })).filter(g => g.rows.length);
  const rowCount = visible.reduce((n, g) => n + g.rows.length, 0);

  // Summary cards.
  // Base models (no parent, not a RoboDojo entrant) for the Models card, and the entrants for the footer.
  const bases = arena?.models.filter(m => !m.parent_model && m.family !== "robodojo-entries") ?? [];
  const entrantModels = arena?.models.filter(m => m.family === "robodojo-entries") ?? [];
  // The featured card: each official RoboDojo board except the agent track, with its leader by publisher rank and
  // the best-ranked tracked model (named by its base model when it is a variant).
  const official = Object.keys(arena?.protocols ?? {}).filter(id => id.startsWith("robodojo") && id !== "robodojo-agent");
  const board = !arena ? [] : official.map(id => {
    const rows = arena.published.filter(p => p.benchmark === id && p.suite === "average" && p.official_rank);
    const leader = rows.find(p => p.official_rank === 1);
    const ours = rows.filter(p => { const m = arena.models.find(x => x.id === p.model); return m && arena.tracked_models.includes(m.id); })
      .sort((a, b) => a.official_rank! - b.official_rank!)[0];
    const name = (id: string | undefined) => arena.models.find(m => m.id === id)?.name ?? "";
    const offline = rows.some(p => arena.sources.some(s => s.id === p.source && s.state === "unreachable"));
    return { id, offline, label: arena.protocols[id].label.replace("RoboDojo ", ""), size: rows[0]?.ranked_entries ?? 0, edition: rows[0]?.edition,
      leader: leader && { name: name(leader.model), value: leader.value }, best: ours && { name: name(arena.models.find(m => m.id === ours.model)?.parent_model ?? ours.model), rank: ours.official_rank!, total: ours.ranked_entries! } };
  });
  // Needs attention: scores without evidence, changes to review and unreachable sources (arenaAttention).
  const attention = arena && arenaAttention(arena);
  // The most recent check of any source, in seconds since the epoch; 0 when none has been checked.
  const lastPull = !arena ? 0 : Math.max(0, ...arena.sources.map(s => s.checked_at ?? 0));
  const labCount = new Set(arena?.lab.map(r => r.checkpoint)).size;
  // Entrants whose name is a prefix of an arena model's, offered as suggestions in the entrants footer.
  const matches = arena ? suggestMatches(arena) : [];
  // Publishers with no result in the shown columns, named in a footer while Has a result hides them.
  const missingPublishers = !arena ? [] : arena.families.filter(f => f.id !== "robodojo-entries" && !groups.some(g => g.family?.id === f.id && g.rows.some(r => shown.some(c => cells.get(r.key)?.has(c.id)))));
  // The four best-ranked entrants by publisher rank, named in the entrants footer.
  const firstEntrants = !arena ? [] : entrantModels.map(m => ({ m, rank: Math.min(...arena.published.filter(p => p.model === m.id && p.official_rank).map(p => p.official_rank!)) }))
    .sort((a, b) => a.rank - b.rank).slice(0, 4);

  // Add or remove a row from the tab's Compare selection, at most four models.
  const toggle = (id: string) => setComparePicks(picks.includes(id) ? picks.filter(p => p !== id) : [...picks, id].slice(0, 4));
  const pickedNames = picks.map(id => arena?.models.find(m => m.id === id)?.name).filter(Boolean);
  // How many shown columns each band spans, for the band header row.
  const bandSpans = ORDER.map(b => ({ band: b, span: shown.filter(c => c.band === b).length })).filter(b => b.span);

  return <div className="mx-page">
    <ArenaNav arena={arena} refresh={refresh} active="overview" compareHref={compareHref}
      description="Open a benchmark for its results or select models to compare." />

    <section className="mx-cards" aria-label="Summary">
      {arena && prefs && attention ? <>
      {board.length > 0 && <a className="card mx-featured" href={arenaHref("board", { tab: board[0].id, ...(mode === "same" ? { reference: "1" } : {}) })}>
        <span className="mx-featured-head"><Icon name="star" size={18} /><b>RoboDojo · featured</b>
          <span className="label">{board[0].edition && "edition " + board[0].edition.slice(0, 10) + " · "}{board.map(b => b.size + " " + b.label.toLowerCase()).join(" · ")} entries</span></span>
        {board.some(b => b.offline) && <span className="label warn">Source unreachable · Showing saved scores</span>}
        <span className="mx-featured-lead">{board[0].leader && <span className="mono">{Number(board[0].leader.value.toFixed(1))}</span>}
          <span>{board.filter(b => b.leader).map(b => b.leader!.name + " leads " + b.label + (b === board[0] ? "" : " (" + Number(b.leader!.value.toFixed(1)) + ")")).join(" · ")}</span></span>
        <span className="label">Highest tracked model: {board.filter(b => b.best).map(b => b.best!.name + " #" + b.best!.rank + " of " + b.best!.total + " in " + b.label).join(", ") || "none ranked yet"}</span>
      </a>}
      <div className="card mx-stat"><span className="label">Models</span><span className="mx-stat-v"><b className="mono">{bases.length}</b><span>from {plural(new Set(bases.map(m => m.family)).size, "publisher")}</span></span>
        <span className="label">{labCount ? "+ " + labCount + " of our checkpoints · " : ""}{arena.full_list ? entrantModels.length + " unmatched publisher entries" : "Locally tracked models and variants"}</span></div>
      <button type="button" className="card mx-stat" onClick={() => setDrawer(true)}><span className="label">Columns shown</span>
        <span className="mx-stat-v"><b className="mono accent">{shown.length}</b><span>of {all.length} · {prefs.visible_benchmarks === prefs.default_benchmarks || JSON.stringify(prefs.visible_benchmarks) === JSON.stringify(prefs.default_benchmarks) ? "lab default" : "my view"}</span></span>
        <span className="label">{shown.map(c => c.label).filter((l, i, a) => a.indexOf(l) === i).join(", ")}. Add more in Columns.</span></button>
      <a className="card mx-stat" href={arenaHref("sources")}><span className="label">Needs attention</span>
        <span className="mx-stat-v"><b className="mono warn">{attention.total}</b><span>{attention.total ? "to check" : "No action needed"}</span></span>
        <span className="label">{attention.total ? attention.details.join(" · ") : lastPull ? <>Last pulled <Time at={lastPull} ago /></> : "Not pulled yet"}</span></a>
      </> : ["Models", "Columns shown", "Needs attention"].map(name => <div key={name} className="card mx-stat">
        <span className="label">{name}</span><span className="mx-stat-v"><b className="mono">—</b></span></div>)}
    </section>

    <section className="card mx-card" aria-labelledby="arena-matrix-heading">
      <header className="mx-heading">
        <h2 id="arena-matrix-heading">Benchmark matrix</h2>
        {arena && <span className="label tabular">{plural(rowCount, "row")} · {shown.length} of {all.length} columns</span>}
        <span className="spacer" />
        <label className="search mx-search"><Icon name="search" size={16} /><input ref={search} type="search" value={query} placeholder="Models or publishers" aria-label="Search models or publishers" onChange={e => setQuery(e.target.value)} /></label>
        <button type="button" className="btn mx-columns" disabled={!arena} onClick={() => setDrawer(true)}><Icon name="sliders" size={16} />Columns{arena && <> · {shown.length} of {all.length}</>}</button>
        <a className="btn" href={arenaHref("imports")} title="Import a leaderboard or a paper"><Icon name="upload" size={16} />Import</a>
      </header>
      <div className="mx-controls">
        <span className="label">Ranks</span>
        <Segmented label="Ranks" value={mode} onChange={value => setParams(value === "same" ? { view: "matrix", reference: "1" } : { view: null, reference: null })} options={[["all", "All results, protocol marked"], ["same", "Same protocol only"]] as const} />
        <span className="label">Color</span>
        <Segmented label="Color" value={colorScale} onChange={setColorScale} options={[["column", "Within column"], ["absolute", "0–100"]] as const} />
        <span className="spacer" />
        <div className="mx-filters">
          {!arena ? <>
            <button type="button" className="mx-chip" disabled>Publisher<Icon name="down" size={14} /></button>
            <button type="button" className="mx-chip" disabled>Fits<Icon name="down" size={14} /></button>
          </> : <>
          <MatrixFilter active={!!publishers.length} label={"Publisher" + (publishers.length ? " · " + publishers.length : "")}>
            <div role="group" aria-label="Publishers">
              {groups.filter(g => g.family || g.ours).map(g => { const id = g.ours ? "ours" : g.family!.id; return <label key={id}>
                <input type="checkbox" checked={publishers.includes(id)} onChange={() => setPublishers(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id])} />
                <FamilyMark family={g.family} size={20} />{g.group}</label>; })}
              {publishers.length > 0 && <button type="button" className="btn sm" onClick={() => setPublishers([])}>Any publisher</button>}
            </div>
          </MatrixFilter>
          <MatrixFilter active={!!fit} label={fit ? fit.mode + " · " + fit.budget.capacity_gib + " GiB" : "Fits"}>
            <div role="group" aria-label="Fits">
              <label><input type="radio" name="mx-fit" checked={!fit} onChange={() => setFitOn("")} />Any budget</label>
              {fits.map(({id, mode, budget}) => <label key={id}><input type="radio" name="mx-fit" checked={fitOn === id} onChange={() => setFitOn(id)} />{mode} · {budgetLabel(budget)}</label>)}
            </div>
          </MatrixFilter>
          </>}
          <button type="button" className={"mx-chip" + (variantRows ? " on" : "")} aria-pressed={variantRows} onClick={() => setVariantRows(!variantRows)}>Variants as rows</button>
          <button type="button" className={"mx-chip" + (hasResult ? " on" : "")} aria-pressed={hasResult} disabled={!arena} onClick={() => setHasResult(!hasResult)}>Has a result{hasResult && <Icon name="check" size={14} />}</button>
        </div>
      </div>

      {arena && rowCount === 0 ? <EmptyState icon="search" title="No matching models" action={
        (q || publishers.length > 0 || fit || hasResult) && <button type="button" className="btn" onClick={() => {
          setQuery(""); setPublishers([]); setFitOn(""); setHasResult(false); search.current?.focus();
        }}>Clear filters</button>
      }>Adjust the search or filters to see other rows.</EmptyState> :
        <><p className="label mx-hint">Swipe sideways for more benchmarks.</p>
        <div className="mx-scroll" tabIndex={0} role="region" aria-label="Benchmark matrix, scroll horizontally for more columns" onScroll={() => setHover(null)}>
          <table className="mx-table" aria-labelledby="arena-matrix-heading" style={{ "--cols": shown.length } as CSSProperties}>
            <colgroup><col className="mx-model-col" />{shown.length > 0 && <col span={shown.length} />}<col className="mx-add-col" /></colgroup>
            <thead>
              <tr className="mx-bands"><td />{bandSpans.map(({ band, span }) => <th key={band} colSpan={span} scope="colgroup" style={{ "--band": BANDS[band].color } as CSSProperties}>
                <span><Icon name={BANDS[band].icon} size={16} /><b>{BANDS[band].label}</b><small>{BANDS[band].detail}</small></span></th>)}<td /></tr>
              <tr><th scope="col" className="mx-corner"><span>Model</span><small>{variantRows ? "variants as their own rows" : "by publisher · variants inside each cell"}</small></th>
                {shown.map(c => <th key={c.id} scope="col" className={hover?.column.id === c.id ? "lane" : undefined}>
                  <a href={c.href}>{c.label}{c.id.includes("/") ? " · " + c.metric.split(" · ")[0] : ""}<Icon name="right" size={14} /></a>
                  <small>{c.id.includes("/") ? c.unit : c.metric}</small>
                  <small className={"tabular mx-count " + c.band}>{headCount(c, everyRow, cells)}</small></th>)}
                <th scope="col" className="mx-add"><button type="button" disabled={!arena} onClick={() => setDrawer(true)} aria-label="Add a column"><Icon name="plus" size={18} /></button><small>Column</small></th></tr>
            </thead>
            {!arena && <tbody><tr><td className="loading-table-cell" colSpan={2}>{pending}</td></tr></tbody>}
            {visible.map(g => <tbody key={g.group} className={g.ours ? "mx-local" : undefined}>
              <tr className={"mx-group" + (g.ours ? " ours" : "")}><th scope="rowgroup" colSpan={shown.length + 2}>
                <span><FamilyMark family={g.family} size={28} />{g.group}{g.ours && " · ours"}<small>{g.ours ? "checkpoints trained in this workspace" : g.rows.length + (g.rows.length === 1 ? " model" : " models")}</small></span></th></tr>
              {g.rows.map(row => {
                const mine = cells.get(row.key);
                const checkable = row.kind !== "lab" && row.kind !== "external";
                return <tr key={row.key} className={(hover?.row.key === row.key ? "lane " : "") + row.kind}>
                  <th scope="row"><div className="mx-model">
                    {checkable ? <input type="checkbox" aria-label={"Compare " + row.name} checked={picks.includes(row.key)} disabled={picks.length >= 4 && !picks.includes(row.key)} onChange={() => toggle(row.key)} />
                      : <span className="mx-nobox" />}
                    <span className="mx-name"><span><a href={row.href}>{row.name}</a>{row.kind === "lab" && <span className="ar-chip mx-ours">Ours</span>}</span>
                      <small>{row.sub}</small></span></div></th>
                  {shown.map(c => {
                    const cell = mine?.get(c.id);
                    if (!cell) return <td key={c.id} className={"mx-blank" + (hover?.column.id === c.id ? " lane" : "")} aria-label={row.name + " · " + c.label + " · no result"}>—</td>;
                    const k = scales.get(c.id)!(cell.entry.value);
                    const color = tone(k);
                    const e = cell.entry;
                    // Words for the marks the cell shows as glyphs, so the cell's accessible name carries them too.
                    const marks = [e.deviation && "other protocol: " + e.deviation, cell.via && "result of " + cell.via, e.thirdParty && "run by a third party", e.pending && "not yet confirmed"].filter(Boolean).join(" · ");
                    // A plain click on an in-app cell records it in history state (arenaScore), so Back to the matrix
                    // restores the variant setting and scrolls that cell into view. Modified clicks open a new tab and
                    // external links leave the app, so neither is recorded. Hover and focus both open the hover card.
                    return <td key={c.id} className={hover?.column.id === c.id ? "lane" : undefined}>
                      <a className={"mx-cell" + (e.lab ? " lab" : "") + (e.deviation ? " dev" : "") + (k >= 0.999 ? " best" : "")}
                        ref={anchor?.row === row.key && anchor?.column === c.id ? returnScore : undefined}
                        onClick={ev => {
                          if (!e.external && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey)
                            history.replaceState({ ...history.state, arenaScore: { row: row.key, column: c.id, variantRows } }, "");
                        }}
                        href={e.href} target={e.external ? "_blank" : undefined} rel={e.external ? "noreferrer" : undefined}
                        style={{ "--c": color } as CSSProperties}
                        data-third-party={e.thirdParty || undefined}
                        aria-label={[row.name, c.label + " " + c.metric, e.text + " " + c.unit, rankLabel(cell), marks, e.source, e.detail].filter(Boolean).join(" · ")}
                        onMouseEnter={ev => { const r = ev.currentTarget.getBoundingClientRect(); setHover({ row, column: c, cell, x: r.left, y: r.bottom }); }}
                        onFocus={ev => { const r = ev.currentTarget.getBoundingClientRect(); setHover({ row, column: c, cell, x: r.left, y: r.bottom }); }}
                        onMouseLeave={() => setHover(null)} onBlur={() => setHover(null)}>
                        <strong>{e.text}</strong>
                        {cell.rank && <small className={e.publisherRank ? "pub" : undefined}>{cell.rank.scope} {cell.rank.text}</small>}
                        <i className="bar" style={{ width: Math.max(4, k * 100) + "%" }} />
                        {e.deviation && <b className="mk" aria-hidden="true">≠</b>}
                        {cell.via && <i className="via" aria-hidden="true" />}
                        {e.pending && <i className="corner" aria-hidden="true" />}
                      </a></td>;
                  })}
                  <td className="mx-cover mono">{shown.filter(c => mine?.has(c.id)).length} / {shown.length}</td>
                </tr>;
              })}
            </tbody>)}
          </table>
        </div></>}

      {entrantModels.length > 0 && <div className="mx-foot gold">
        <Icon name="podium" size={18} />
        <span><b>{entrantModels.length} RoboDojo entries</b> are not models in the arena yet{firstEntrants.length ? ": " + firstEntrants.map(e => e.m.name + (isFinite(e.rank) ? " (#" + e.rank + ")" : "")).join(", ") + "…" : "."}</span>
        {matches.slice(0, 2).map(s => <span key={s.entrant.id} className="ar-chip">Suggested: {s.entrant.name} → {s.model.name}</span>)}
        <span className="spacer" />
        <button type="button" className="btn sm" aria-pressed={entrants} onClick={() => { setHideEntrants(entrants); setHasResult(true); }}>{entrants ? "Hide entrant rows" : "Show as rows"}</button>
      </div>}
      {missingPublishers.length > 0 && hasResult && <div className="mx-foot">
        {missingPublishers.slice(0, 4).map(f => <FamilyMark key={f.id} family={f} size={24} />)}
        <span>{missingPublishers.length} {missingPublishers.length === 1 ? "publisher has" : "publishers have"} no result in these columns · {bases.filter(m => missingPublishers.some(f => f.id === m.family)).map(m => m.name).join(", ")}</span>
        <button type="button" className="mx-link" onClick={() => setHasResult(false)}>Show</button>
      </div>}
      <div className="mx-legend label">
        <span>{colorScale === "column" ? "Color within each column" : "Color on 0–100"} <span className="mono">low</span><i className="mx-scale" style={{ background: toneGradient }} /><span className="mono">best</span></span>
        <span><span className="mono gold">#5/14</span>publisher's rank</span>
        <span><span className="mono">#2/5</span>Arena rank among {mode === "all" ? "all" : "verified reference"} {variantRows ? "checkpoint" : "grouped model"} scores before filters</span>
        <span><span className="mono warn">≠</span>{mode === "all" ? "other protocol, ranked with a mark" : "other protocol, not ranked"}</span>
        <span><i className="mx-key via" />result of a variant</span>
        <span><i className="mx-key hatch" />run by a third party</span>
        <span><i className="mx-key lab" />our lab</span>
        <span><i className="mx-key corner" />not yet confirmed</span>
      </div>
    </section>

    {arena && hover && <HoverCard hover={hover} />}

    {picks.length > 0 && <div className="mx-tray" role="region" aria-label="Models to compare">
      <span>{picks.length} of 4 selected</span><span className="label">{pickedNames.join(" · ")}</span>
      <button type="button" className="btn sm" onClick={() => setComparePicks([])}>Clear</button>
      {picks.length >= 2 && <a className="btn primary" href={compareHref}><Icon name="compare" size={16} />Compare</a>}
    </div>}

    {arena && prefs && drawer && <ArenaColumns arena={arena} columns={all} preferences={prefs} close={() => setDrawer(false)}
      saved={next => { setSaved({ base: arena.matrix.revision, next }); refresh(); }} />}
  </div>;
}

/**
 * The count under a column header, over every row of the current kind (not only the filtered rows): checkpoints for
 * a lab column; for an imported or publisher board with a known size, its entry count and how many of its entries are
 * arena models; otherwise the models with a result and how many of those used another protocol (≠).
 */
function headCount(c: Column, rows: Row[], cells: Map<string, Map<string, Cell>>) {
  const filled = rows.filter(r => cells.get(r.key)?.has(c.id));
  if (c.band === "lab") return filled.length + (filled.length === 1 ? " checkpoint" : " checkpoints");
  if (c.boardSize) return c.boardSize + " entries · " + filled.filter(r => r.kind !== "entrant").length + " in arena";
  const other = filled.filter(r => cells.get(r.key)!.get(c.id)!.entry.deviation).length;
  return filled.length + (filled.length === 1 ? " model" : " models") + (other ? " · " + other + " ≠" : "");
}

/**
 * The card shown beside a hovered or focused score cell: the model, the value with its unit (and the publisher's
 * success rate when the detail carries one), the rank, the variant it rolls up from, any protocol deviation, the
 * source and where a click leads. Positioned in viewport coordinates below the cell, shifted left to stay within the
 * window and flipped above the cell when it would run past the bottom edge. It is a tooltip only: the cell's own
 * accessible name already carries the same facts.
 */
function HoverCard({ hover: { row, column, cell, x, y } }: { hover: Hover }) {
  const e = cell.entry;
  const left = Math.min(x, innerWidth - 340), top = y + 8 + 260 > innerHeight ? y - 300 : y + 8;
  return <div className="mx-hover" role="tooltip" style={{ left, top }}>
    <div className="mx-hover-head"><FamilyMark family={row.family} model={row.model} size={24} /><b>{row.name}</b><span className="label">· {column.label}</span></div>
    <div className="mx-hover-value"><span className="mono">{e.text}</span><span className="label">{column.unit}{e.detail?.match(/success [0-9.]+%/) ? " · " + e.detail.match(/success [0-9.]+%/)![0] : ""}</span></div>
    <span className={"ar-chip" + (e.publisherRank ? " gold" : "")}><Icon name="podium" size={14} />{rankLabel(cell)}</span>
    {cell.via && <span className="mx-hover-text">Shown on {row.name}'s row as its variant {cell.via}.</span>}
    {e.deviation && <span className="mx-hover-text warn">≠ {e.deviation}</span>}
    {e.detail && <span className="mx-hover-text">{e.detail.replace(/ · success [0-9.]+%/, "")}</span>}
    <span className="label">{e.source}</span>
    <span className="label">Click: {e.lab ? "the run that measured it" : column.band === "imported" ? "the imported leaderboard" : column.label + " leaderboard"}</span>
  </div>;
}
