// The arena's landing page: every model against the benchmarks that matter.
// Source: design/prototype/ArenaMatrix.dc.html. Columns: ArenaColumns.tsx. Data: matrixData.ts.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { EmptyState, Icon, Segmented } from "../../ui";
import type { ArenaProps } from "./ArenaPage";
import type { MatrixPreferences } from "./arenaApi";
import { arenaAttention, arenaHref, budgetLabel, fitRow } from "./arenaModel";
import ArenaNav, { setComparePicks, useCompareSelection, useUrlState } from "./ArenaNav";
import ArenaColumns from "./ArenaColumns";
import { BANDS, cellsFor, columnsFor, rowsFor, scaler, suggestMatches, tone, toneGradient, type Band, type Cell, type Column, type Row } from "./matrixData";
import { FamilyMark } from "./parts";
import "./matrix.css";

const ORDER: Band[] = ["official", "papers", "lab", "imported"];
const ago = (at: number | null | undefined) => {
  if (!at) return "not yet";
  const h = (Date.now() / 1000 - at) / 3600;
  return h < 1 ? "under an hour ago" : h < 48 ? Math.round(h) + " h ago" : Math.round(h / 24) + " days ago";
};

type Hover = { row: Row; column: Column; cell: Cell; x: number; y: number };
const rankLabel = ({ rank }: Cell) => rank ? rank.scope + " rank " + rank.text.replace("/", " of ") : "not ranked";

export default function ArenaMatrix({ arena, refresh }: ArenaProps) {
  // Keep the score on this history entry so Back can reveal it on both scroll axes.
  const [anchor] = useState(() => history.state?.arenaScore);
  const returnScore = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!anchor) return;
    const frame = requestAnimationFrame(() => returnScore.current?.scrollIntoView({ block: "center", inline: "center" }));
    return () => cancelAnimationFrame(frame);
  }, [anchor]);
  const [drawer, setDrawer] = useState(false);
  const [saved, setSaved] = useState<{ base: string; next: MatrixPreferences } | null>(null);
  const prefs = saved && saved.base === arena.matrix.revision ? saved.next : arena.matrix;
  const [params, setParams] = useUrlState();
  const mode = params.get("reference") === "1" ? "same" : "all";
  const all = useMemo(() => columnsFor(arena, mode === "same"), [arena, mode]);
  const shown = useMemo(() => {
    const byId = new Map(all.map(c => [c.id, c]));
    // Bands keep their order; the chosen order applies within each band.
    return prefs.visible_benchmarks.flatMap(id => byId.get(id) ?? [])
      .sort((a, b) => ORDER.indexOf(a.band) - ORDER.indexOf(b.band));
  }, [all, prefs.visible_benchmarks]);
  const [query, setQuery] = useState("");
  const [colour, setColour] = useState<"column" | "absolute">("column");
  const [resultFilter, setHasResult] = useState<boolean | null>(null);
  const hasResult = resultFilter ?? arena.full_list;
  const [variantRows, setVariantRows] = useState(Boolean(anchor?.variantRows));
  const [hideEntrants, setHideEntrants] = useState(false);
  const entrants = arena.full_list && !hideEntrants;
  const [publishers, setPublishers] = useState<string[]>([]);
  const [fitOn, setFitOn] = useState("");
  const [hover, setHover] = useState<Hover | null>(null);
  const { picks, href: compareHref } = useCompareSelection(variantRows);

  const groups = useMemo(() => rowsFor(arena, shown, { variantRows, entrants }), [arena, shown, variantRows, entrants]);
  const everyRow = useMemo(() => groups.flatMap(g => g.rows), [groups]);
  // Ranks and colours use every row of the current kind, so search and filters never change a rank.
  const cells = useMemo(() => cellsFor(everyRow, shown, mode), [everyRow, shown, mode]);
  const scales = useMemo(() => new Map(shown.map(c => [c.id,
    scaler(c, everyRow.flatMap(r => cells.get(r.key)?.get(c.id)?.entry.value ?? []), colour)])),
    [shown, everyRow, cells, colour]);
  const q = query.trim().toLocaleLowerCase().replaceAll("pi", "π");
  const fits = [
    { id: "sim", mode: "Inference", budget: arena.computers.simulation, of: (m: NonNullable<Row["model"]>) => fitRow(m).simulation[0] },
    { id: "lora", mode: "LoRA", budget: arena.computers.simulation, of: (m: NonNullable<Row["model"]>) => fitRow(m).simulation[1] },
    { id: "onboard", mode: "Inference", budget: arena.computers.onboard, of: (m: NonNullable<Row["model"]>) => fitRow(m).onboard[0] },
  ];
  const fit = fits.find(f => f.id === fitOn);
  const keep = (row: Row, group: (typeof groups)[number]) =>
    (!q || row.search.toLocaleLowerCase().replaceAll("pi", "π").includes(q))
    && (!hasResult || shown.some(c => cells.get(row.key)?.has(c.id)))
    && (!publishers.length || (group.family && publishers.includes(group.family.id)) || (group.ours && publishers.includes("ours")))
    && (!fit || (!!row.model && ["fits", "tight"].includes(fit.of(row.model))));
  const visible = groups.map(g => ({ ...g, rows: g.rows.filter(r => keep(r, g)) })).filter(g => g.rows.length);
  const rowCount = visible.reduce((n, g) => n + g.rows.length, 0);

  // Summary cards.
  const bases = arena.models.filter(m => !m.parent_model && m.family !== "robodojo-entries");
  const entrantModels = arena.models.filter(m => m.family === "robodojo-entries");
  const official = Object.keys(arena.protocols).filter(id => id.startsWith("robodojo") && id !== "robodojo-agent");
  const board = official.map(id => {
    const rows = arena.published.filter(p => p.benchmark === id && p.suite === "average" && p.official_rank);
    const leader = rows.find(p => p.official_rank === 1);
    const ours = rows.filter(p => { const m = arena.models.find(x => x.id === p.model); return m && arena.tracked_models.includes(m.id); })
      .sort((a, b) => a.official_rank! - b.official_rank!)[0];
    const name = (id: string | undefined) => arena.models.find(m => m.id === id)?.name ?? "";
    const offline = rows.some(p => arena.sources.some(s => s.id === p.source && s.state === "unreachable"));
    return { id, offline, label: arena.protocols[id].label.replace("RoboDojo ", ""), size: rows[0]?.ranked_entries ?? 0, edition: rows[0]?.edition,
      leader: leader && { name: name(leader.model), value: leader.value }, best: ours && { name: name(arena.models.find(m => m.id === ours.model)?.parent_model ?? ours.model), rank: ours.official_rank!, total: ours.ranked_entries! } };
  });
  const attention = arenaAttention(arena);
  const lastPull = Math.max(0, ...arena.sources.map(s => s.checked_at ?? 0));
  const labCount = new Set(arena.lab.map(r => r.checkpoint)).size;
  const matches = suggestMatches(arena);
  const missingPublishers = arena.families.filter(f => f.id !== "robodojo-entries" && !groups.some(g => g.family?.id === f.id && g.rows.some(r => shown.some(c => cells.get(r.key)?.has(c.id)))));
  const firstEntrants = entrantModels.map(m => ({ m, rank: Math.min(...arena.published.filter(p => p.model === m.id && p.official_rank).map(p => p.official_rank!)) }))
    .sort((a, b) => a.rank - b.rank).slice(0, 4);

  const toggle = (id: string) => setComparePicks(picks.includes(id) ? picks.filter(p => p !== id) : [...picks, id].slice(0, 4));
  const pickedNames = picks.map(id => arena.models.find(m => m.id === id)?.name).filter(Boolean);
  const bandSpans = ORDER.map(b => ({ band: b, span: shown.filter(c => c.band === b).length })).filter(b => b.span);

  return <div className="mx-page">
    <ArenaNav arena={arena} refresh={refresh} active="overview" compareHref={compareHref}
      description="Open a benchmark for its results or select models to compare." />

    <section className="mx-cards" aria-label="Summary">
      {board.length > 0 && <a className="card mx-featured" href={arenaHref("board", { tab: board[0].id, ...(mode === "same" ? { reference: "1" } : {}) })}>
        <span className="mx-featured-head"><Icon name="star" size={18} /><b>RoboDojo · featured</b>
          <span className="label">{board[0].edition && "edition " + new Date(board[0].edition).toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " · "}{board.map(b => b.size + " " + b.label.toLowerCase()).join(" · ")} entries</span></span>
        {board.some(b => b.offline) && <span className="label warn">Source unreachable · Showing saved scores</span>}
        <span className="mx-featured-lead">{board[0].leader && <span className="mono">{Number(board[0].leader.value.toFixed(1))}</span>}
          <span>{board.filter(b => b.leader).map(b => b.leader!.name + " leads " + b.label + (b === board[0] ? "" : " (" + Number(b.leader!.value.toFixed(1)) + ")")).join(" · ")}</span></span>
        <span className="label">Highest tracked model: {board.filter(b => b.best).map(b => b.best!.name + " #" + b.best!.rank + " of " + b.best!.total + " in " + b.label).join(", ") || "none ranked yet"}</span>
      </a>}
      <div className="card mx-stat"><span className="label">Models</span><span className="mx-stat-v"><b className="mono">{bases.length}</b><span>from {new Set(bases.map(m => m.family)).size} publishers</span></span>
        <span className="label">{labCount ? "+ " + labCount + " of our checkpoints · " : ""}{arena.full_list ? entrantModels.length + " unmatched publisher entries" : "Locally tracked models and variants"}</span></div>
      <button type="button" className="card mx-stat" onClick={() => setDrawer(true)}><span className="label">Columns shown</span>
        <span className="mx-stat-v"><b className="mono accent">{shown.length}</b><span>of {all.length} · {prefs.visible_benchmarks === prefs.default_benchmarks || JSON.stringify(prefs.visible_benchmarks) === JSON.stringify(prefs.default_benchmarks) ? "lab default" : "my view"}</span></span>
        <span className="label">{shown.map(c => c.label).filter((l, i, a) => a.indexOf(l) === i).join(", ")}. Add more in Columns.</span></button>
      <a className="card mx-stat" href={arenaHref("sources")}><span className="label">Needs attention</span>
        <span className="mx-stat-v"><b className="mono warn">{attention.total}</b><span>{attention.total ? "to check" : "No action needed"}</span></span>
        <span className="label">{attention.total ? attention.details.join(" · ") : lastPull ? "Last pulled " + ago(lastPull) : "Not pulled yet"}</span></a>
    </section>

    <section className="card mx-card" aria-labelledby="arena-matrix-heading">
      <header className="mx-heading">
        <h2 id="arena-matrix-heading">Benchmark matrix</h2>
        <span className="label mono">{rowCount} rows · {shown.length} of {all.length} columns</span>
        <span className="spacer" />
        <label className="mx-search"><Icon name="search" size={16} /><input type="search" value={query} placeholder="Models or publishers" aria-label="Search models or publishers" onChange={e => setQuery(e.target.value)} /></label>
        <button type="button" className="btn mx-columns" onClick={() => setDrawer(true)}><Icon name="sliders" size={16} />Columns · {shown.length} of {all.length}</button>
        <a className="btn" href={arenaHref("imports")} title="Import a leaderboard or a paper"><Icon name="upload" size={16} />Import</a>
      </header>
      <div className="mx-controls">
        <span className="label">Ranks</span>
        <Segmented label="Ranks" value={mode} onChange={value => setParams(value === "same" ? { view: "matrix", reference: "1" } : { view: null, reference: null })} options={[["all", "All results, protocol marked"], ["same", "Same protocol only"]] as const} />
        <span className="label">Colour</span>
        <Segmented label="Colour" value={colour} onChange={setColour} options={[["column", "Within column"], ["absolute", "0–100"]] as const} />
        <span className="spacer" />
        <details className="mx-menu"><summary className={"mx-chip" + (publishers.length ? " on" : "")}>Publisher{publishers.length ? " · " + publishers.length : ""}<Icon name="down" size={14} /></summary>
          <div role="group" aria-label="Publishers">
            {groups.filter(g => g.family || g.ours).map(g => { const id = g.ours ? "ours" : g.family!.id; return <label key={id}>
              <input type="checkbox" checked={publishers.includes(id)} onChange={() => setPublishers(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id])} />
              <FamilyMark family={g.family} size={20} />{g.group}</label>; })}
            {publishers.length > 0 && <button type="button" className="btn sm" onClick={() => setPublishers([])}>Any publisher</button>}
          </div></details>
        <details className="mx-menu"><summary className={"mx-chip" + (fit ? " on" : "")}>{fit ? fit.mode + " · " + fit.budget.capacity_gib + " GiB" : "Fits"}<Icon name="down" size={14} /></summary>
          <div role="group" aria-label="Fits">
            <label><input type="radio" name="mx-fit" checked={!fit} onChange={() => setFitOn("")} />Any budget</label>
            {fits.map(({id, mode, budget}) => <label key={id}><input type="radio" name="mx-fit" checked={fitOn === id} onChange={() => setFitOn(id)} />{mode} · {budgetLabel(budget)}</label>)}
          </div></details>
        <button type="button" className={"mx-chip" + (variantRows ? " on" : "")} aria-pressed={variantRows} onClick={() => setVariantRows(!variantRows)}>Variants as rows</button>
        <button type="button" className={"mx-chip" + (hasResult ? " on" : "")} aria-pressed={hasResult} onClick={() => setHasResult(!hasResult)}>Has a result{hasResult && <Icon name="check" size={14} />}</button>
      </div>

      {rowCount === 0 ? <EmptyState icon="search" title="No matching models">Adjust the search or filters to see other rows.</EmptyState> :
        <div className="mx-scroll" tabIndex={0} role="region" aria-label="Benchmark matrix, scroll horizontally for more columns" onScroll={() => setHover(null)}>
          <table className="mx-table" aria-labelledby="arena-matrix-heading" style={{ "--cols": shown.length } as CSSProperties}>
            <colgroup><col className="mx-model-col" /><col span={shown.length} /><col className="mx-add-col" /></colgroup>
            <thead>
              <tr className="mx-bands"><td />{bandSpans.map(({ band, span }) => <th key={band} colSpan={span} scope="colgroup" style={{ "--band": BANDS[band].color } as CSSProperties}>
                <span><Icon name={BANDS[band].icon} size={16} /><b>{BANDS[band].label}</b><small>{BANDS[band].detail}</small></span></th>)}<td /></tr>
              <tr><th scope="col" className="mx-corner"><span>Model</span><small>{variantRows ? "variants as their own rows" : "by publisher · variants inside each cell"}</small></th>
                {shown.map(c => <th key={c.id} scope="col" className={hover?.column.id === c.id ? "lane" : undefined}>
                  <a href={c.href}>{c.label}{c.id.includes("/") ? " · " + c.metric.split(" · ")[0] : ""}<Icon name="right" size={14} /></a>
                  <small>{c.id.includes("/") ? c.unit : c.metric}</small>
                  <small className={"mono mx-count " + c.band}>{headCount(c, everyRow, cells)}</small></th>)}
                <th scope="col" className="mx-add"><button type="button" onClick={() => setDrawer(true)} aria-label="Add a column"><Icon name="plus" size={18} /></button><small>Column</small></th></tr>
            </thead>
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
                    const marks = [e.deviation && "other protocol: " + e.deviation, cell.via && "result of " + cell.via, e.thirdParty && "run by a third party", e.pending && "not yet confirmed"].filter(Boolean).join(" · ");
                    return <td key={c.id} className={hover?.column.id === c.id ? "lane" : undefined}>
                      <a className={"mx-cell" + (e.lab ? " lab" : "") + (e.deviation ? " dev" : "") + (k >= 0.999 ? " best" : "")}
                        ref={anchor?.row === row.key && anchor?.column === c.id ? returnScore : undefined}
                        onClick={ev => {
                          if (!e.external && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey)
                            history.replaceState({ ...history.state, arenaScore: { row: row.key, column: c.id, variantRows } }, "");
                        }}
                        href={e.href} target={e.external ? "_blank" : undefined} rel={e.external ? "noreferrer" : undefined}
                        style={{ "--c": color, background: e.thirdParty ? `repeating-linear-gradient(135deg, ${color}66 0 3px, ${color}2E 3px 6px)` : `linear-gradient(160deg, ${color}D9, ${color}73)` } as CSSProperties}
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
        </div>}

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
        <span>{colour === "column" ? "Colour within each column" : "Colour on 0–100"} <span className="mono">low</span><i className="mx-scale" style={{ background: toneGradient }} /><span className="mono">best</span></span>
        <span><span className="mono gold">#5/14</span>publisher's rank</span>
        <span><span className="mono">#2/5</span>Arena rank among {mode === "all" ? "all" : "verified reference"} {variantRows ? "checkpoint" : "grouped model"} scores before filters</span>
        <span><span className="mono warn">≠</span>{mode === "all" ? "other protocol, ranked with a mark" : "other protocol, not ranked"}</span>
        <span><i className="mx-key via" />result of a variant</span>
        <span><i className="mx-key hatch" />run by a third party</span>
        <span><i className="mx-key lab" />our lab</span>
        <span><i className="mx-key corner" />not yet confirmed</span>
      </div>
    </section>

    {hover && <HoverCard hover={hover} />}

    {picks.length > 0 && <div className="mx-tray" role="region" aria-label="Models to compare">
      <span>{picks.length} of 4 selected</span><span className="label">{pickedNames.join(" · ")}</span>
      <button type="button" className="btn sm" onClick={() => setComparePicks([])}>Clear</button>
      {picks.length >= 2 && <a className="btn primary" href={compareHref}><Icon name="compare" size={16} />Compare</a>}
    </div>}

    {drawer && <ArenaColumns arena={arena} columns={all} preferences={prefs} close={() => setDrawer(false)}
      saved={next => { setSaved({ base: arena.matrix.revision, next }); refresh(); }} />}
  </div>;
}

function headCount(c: Column, rows: Row[], cells: Map<string, Map<string, Cell>>) {
  const filled = rows.filter(r => cells.get(r.key)?.has(c.id));
  if (c.band === "lab") return filled.length + (filled.length === 1 ? " checkpoint" : " checkpoints");
  if (c.boardSize) return c.boardSize + " entries · " + filled.filter(r => r.kind !== "entrant").length + " in arena";
  const other = filled.filter(r => cells.get(r.key)!.get(c.id)!.entry.deviation).length;
  return filled.length + (filled.length === 1 ? " model" : " models") + (other ? " · " + other + " ≠" : "");
}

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
