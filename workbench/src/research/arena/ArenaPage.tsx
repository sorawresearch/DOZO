// Model arena: the overview, leaderboards, one model, a comparison, the sources or an import. The view is kept in the URL.
import { lazy, Suspense, useEffect, useState } from "react";
import { Banner, PanelPending } from "../../ui";
import { useArena, type Arena } from "./arenaApi";
import { arenaParams, arenaView, setArenaParams, type ArenaView } from "./arenaModel";
import ArenaMatrix from "./ArenaMatrix";
import ArenaNav from "./ArenaNav";
import "./arena.css";

// The view's code and the arena read start together.
const chunks = {
  board: () => import("./ArenaBoard"), imports: () => import("./ArenaImports"), model: () => import("./ArenaModelPage"),
  compare: () => import("./ArenaComparePage"), sources: () => import("./ArenaSourcesPage"),
};
const ArenaBoard = lazy(chunks.board);
const ArenaImports = lazy(chunks.imports);
const ArenaModelPage = lazy(chunks.model);
const ArenaComparePage = lazy(chunks.compare);
const ArenaSourcesPage = lazy(chunks.sources);

/** Each view before the arena read answers: its tab, the header's description and the title of its panel. */
const shells: Record<ArenaView, ["overview" | "leaderboards" | "compare" | "sources" | null, string, string]> = {
  matrix: ["overview", "Open a benchmark for its results or select models to compare.", "Benchmark matrix"],
  board: ["leaderboards", "Every result, ranked per benchmark. Official leaderboards first.", "Leaderboards"],
  compare: ["compare", "Two to four models side by side on one benchmark.", "Compare"],
  model: [null, "One model: results, sources and what it needs to run.", "Model"],
  sources: ["sources", "Where every number in the arena comes from.", "Sources"],
  imports: ["sources", "Where every number in the arena comes from.", "Import"],
};

/** The header and tabs need no read. The view's panel keeps its title and waits, or fails with a retry, in its own body. */
function ArenaPending({ view, error, refresh }: { view: ArenaView; error: string; refresh: () => void }) {
  const [tab, description, title] = shells[view];
  const body = <PanelPending label={view === "matrix" ? "Loading benchmark matrix…" : "Loading benchmark records…"} error={error} retry={refresh} />;
  return <div className={view === "matrix" ? "mx-page" : undefined}>
    <ArenaNav arena={null} refresh={refresh} active={tab} description={description} />
    {view === "matrix" ? <>
      <section className="mx-cards" aria-label="Summary">
        {["Models", "Columns shown", "Needs attention"].map(name => <div key={name} className="card mx-stat">
          <span className="label">{name}</span><span className="mx-stat-v"><b className="mono">—</b></span></div>)}
      </section>
      <section className="card mx-card" aria-labelledby="arena-matrix-heading">
        <header className="mx-heading"><h2 id="arena-matrix-heading">{title}</h2></header>
        <div className="ar-pending">{body}</div>
      </section>
    </> : <>
      <div className="page-header arc-top"><h2 className="arc-h">{title}</h2></div>
      <section className="card ar-pending" aria-label={title}>{body}</section>
    </>}
  </div>;
}

export type ArenaProps = {
  arena: Arena;
  /** Fetch again after a change (a pull, a review). */
  refresh: () => void;
};

export default function ArenaPage() {
  const [locationKey, setLocationKey] = useState(location.href);
  const params = arenaParams();
  const view = arenaView(params);
  const [revision, setRevision] = useState(0);
  const [pulling, setPulling] = useState(false);
  const focus = view === "model" ? params.get("model") : view === "compare" ? params.get("models") : null;
  const details = view === "board" ? "published" : view === "imports" ? params.get("board") : null;
  const population = params.get("list");
  // The Sources view reads only its own part; every other view reads the arena with its imports and matrix.
  const reading = useArena(revision, pulling, focus ?? "", details ?? "", population, view === "sources" ? "sources" : "");
  const { error, unavailable } = reading;
  // Adding the resolved list to a deep link changes the request URL, but the population is unchanged.
  const scope = JSON.stringify([view, focus, details]);
  const [pin, setPin] = useState<{ scope: string; list: string; data: Arena } | null>(null);
  const retaining = pin && !unavailable && pin.scope === scope && pin.list === population;
  const data = reading.data ?? (retaining ? pin.data : null);
  useEffect(() => {
    if (reading.data && !population && (view === "board" || view === "compare")) {
      const list = reading.data.full_list ? "full" : "tracked";
      setArenaParams({ list });
      setPin({ scope, list, data: { ...reading.data, operator: false } });
    } else if (pin && (!retaining || reading.data)) setPin(null);
  }, [view, population, scope, reading.data, pin, retaining]);
  useEffect(() => {
    const changed = () => setLocationKey(location.href);
    window.addEventListener("popstate", changed);
    window.addEventListener("hashchange", changed);
    return () => {
      window.removeEventListener("popstate", changed);
      window.removeEventListener("hashchange", changed);
    };
  }, []);
  useEffect(() => {
    setPulling(!!data && (data.pull?.state === "running" || data.pull?.state === "stopping"));
  }, [data]);
  useEffect(() => { if (view !== "matrix") void chunks[view]().catch(() => { /* The lazy page reports a failed import on render. */ }); }, [view]);
  const refresh = () => setRevision(r => r + 1);
  const pending = <ArenaPending view={view} error={error} refresh={refresh} />;
  if (!data) return <div className="page ar-page">{pending}</div>;
  const props: ArenaProps = { arena: data, refresh };
  return (
    <div className="page ar-page">
      {(population === "full" || population === "tracked") && data.full_list !== (population === "full") &&
        <Banner tone="warn">The server returned a different model list. Check Full model list before comparing ranks.</Banner>}
      {data.lab_snapshot_ready === false && <p role="status">Indexing workspace evaluations…</p>}
      <Suspense fallback={pending}>
      {view === "model" ? <ArenaModelPage key={locationKey} {...props} /> : view === "compare" ? <ArenaComparePage key={locationKey} {...props} />
        : view === "sources" ? <ArenaSourcesPage key={locationKey} {...props} /> : view === "board" ? <ArenaBoard {...props} />
        : view === "imports" ? <ArenaImports key={locationKey} {...props} selectedId={arenaParams().get("board")} /> : <ArenaMatrix {...props} />}
      </Suspense>
    </div>
  );
}
