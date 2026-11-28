// Model arena: the overview, leaderboards, one model, a comparison, the sources or an import. The view is kept in the URL.
import { lazy, Suspense, useEffect, useState } from "react";
import { LoadingState, PageLoading } from "../../ui/LoadingState";
import { Banner } from "../../ui";
import { useArena, type Arena } from "./arenaApi";
import { arenaParams, arenaView } from "./arenaModel";
import ArenaMatrix from "./ArenaMatrix";
import "./arena.css";

const ArenaBoard = lazy(() => import("./ArenaBoard"));
const ArenaImports = lazy(() => import("./ArenaImports"));
const ArenaModelPage = lazy(() => import("./ArenaModelPage"));
const ArenaComparePage = lazy(() => import("./ArenaComparePage"));
const ArenaSourcesPage = lazy(() => import("./ArenaSourcesPage"));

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
  const { data, error } = useArena(revision, pulling, focus ?? "", details ?? "");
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
  const refresh = () => setRevision(r => r + 1);
  const retry = <button type="button" className="btn" onClick={refresh}>Retry now</button>;
  if (!data && !error) return <PageLoading title="Model arena" label={view === "matrix" ? "Loading benchmark matrix…" : "Loading benchmark records…"} />;
  if (!data)
    return (
      <div className="page ar-page">
        <header className="page-header"><h1>Model arena</h1></header>
        <Banner tone="danger" action={retry}>Arena data unavailable. {error}</Banner>
      </div>
    );
  const props: ArenaProps = { arena: data, refresh };
  return (
    <div className="page ar-page">
      {data.lab_snapshot_ready === false && <p role="status">Indexing workspace evaluations…</p>}
      <Suspense fallback={<LoadingState label="Loading benchmark view…" />}>
      {view === "model" ? <ArenaModelPage key={locationKey} {...props} /> : view === "compare" ? <ArenaComparePage key={locationKey} {...props} />
        : view === "sources" ? <ArenaSourcesPage key={locationKey} {...props} /> : view === "board" ? <ArenaBoard {...props} />
        : view === "imports" ? <ArenaImports key={locationKey} {...props} selectedId={arenaParams().get("board")} /> : <ArenaMatrix {...props} />}
      </Suspense>
    </div>
  );
}
