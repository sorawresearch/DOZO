// Model arena: the overview, leaderboards, one model, a comparison, the sources or an import. The view is kept in the URL.
// This route component owns the one arena read, GET /api/arena (useArena in arenaApi.ts), and hands the
// response to the view the query string selects (arenaView in arenaModel.ts). Published results are
// lab-wide; lab results, imported boards and column preferences are scoped to the active workspace by
// the server. Each view renders its own ArenaNav header, so the header and tabs mount before data arrives.
import { useEffect, useState } from "react";
import { Banner, Icon, PanelPending } from "../../ui";
import { Select } from "../../ui/Select";
import { useArena, type Arena } from "./arenaApi";
import { arenaHref, arenaParams, arenaView, setArenaParams, type ArenaView } from "./arenaModel";
import ArenaMatrix from "./ArenaMatrix";
import ArenaNav from "./ArenaNav";
import ArenaBoard from "./ArenaBoard";
import ArenaImports from "./ArenaImports";
import ArenaModelPage from "./ArenaModelPage";
import ArenaComparePage from "./ArenaComparePage";
import ArenaSourcesPage from "./ArenaSourcesPage";
import "./arena.css";

/** Each view before the arena read answers: its tab, the header's description and the title of its panel. */
type DetailView = Exclude<ArenaView, "matrix" | "sources" | "imports" | "board">;
const shells: Record<DetailView, ["compare" | null, string, string]> = {
  compare: ["compare", "Two to four models side by side on one benchmark.", "Compare models"],
  model: [null, "One model: results, sources and what it needs to run.", "Model"],
};

/** What the model and compare views receive once the arena read has answered. */
export type ArenaProps = {
  /** The latest GET /api/arena response for this view's scope. */
  arena: Arena;
  /** Fetch again after a change (a pull, a review). */
  refresh: () => void;
};

/**
 * The Model arena route (#arena). Reads the query string on every render, so a replaceState through
 * setArenaParams is picked up on the next render without a history entry.
 *
 * Server data: GET /api/arena with `part=sources` on the Sources view; `list` when the URL pins the
 * model population; `models` with the model or comparison IDs, so those models are returned even when
 * they are outside the tracked list; `details=published` on the leaderboards (publisher task breakdowns)
 * or `details=<board ID>` on an import (that board's source cells). Polls at the site's run cadence while
 * a source pull is running or stopping, otherwise at the insights cadence.
 */
export default function ArenaPage() {
  const [locationKey, setLocationKey] = useState(location.href);
  const params = arenaParams();
  const view = arenaView(params);
  // Bumped by refresh() after a write so usePoll reads again at once.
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
  // The last response, kept while the same scope is re-read under the URL that now carries its list.
  const [pin, setPin] = useState<{ scope: string; list: string; data: Arena } | null>(null);
  // Never retain across an access loss (401/403/404/410 make `unavailable` true) or a different scope.
  const retaining = pin && !unavailable && pin.scope === scope && pin.list === population;
  const data = reading.data ?? (retaining ? pin.data : null);
  useEffect(() => {
    // Leaderboard and compare ranks depend on the population, so a link copied from them must name it.
    // Write the server's resolved list into the URL and keep showing this response meanwhile. The pinned
    // copy has `operator: false` so writes stay disabled until the server answers the new URL.
    if (reading.data && !population && (view === "board" || view === "compare")) {
      const list = reading.data.full_list ? "full" : "tracked";
      setArenaParams({ list });
      setPin({ scope, list, data: { ...reading.data, operator: false } });
    } else if (pin && (!retaining || reading.data)) setPin(null);
  }, [view, population, scope, reading.data, pin, retaining]);
  useEffect(() => {
    // Back, forward and hash changes re-key the views below so their local state follows the new URL.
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
  const pending = <PanelPending label={view === "matrix" ? "Loading benchmark matrix…" : "Loading benchmark records…"} error={error} retry={refresh} />;
  /**
   * The selected view. The overview and leaderboards are keyed on `unavailable` so an access loss or
   * its recovery remounts them and drops drafts and selections made under the previous access; the other
   * views are also keyed on the URL. Model and compare need a response, so before it they show the
   * header, the disabled controls their loaded view has and the pending panel.
   */
  function viewPanel() {
    if (view === "matrix") return <ArenaMatrix key={String(unavailable)} arena={data} refresh={refresh} pending={pending} />;
    if (view === "sources") return <ArenaSourcesPage key={locationKey + unavailable} arena={data} refresh={refresh} pending={pending} />;
    if (view === "imports") return <ArenaImports key={locationKey + unavailable} arena={data} refresh={refresh} pending={pending} selectedId={params.get("board")} />;
    if (view === "board") return <ArenaBoard key={String(unavailable)} arena={data} refresh={refresh} pending={pending} />;
    if (!data) {
      const [tab, description, title] = shells[view];
      return <>
        <ArenaNav arena={null} refresh={refresh} active={tab} description={description}
          crumbs={view === "model" && <a href={arenaHref("matrix")}>← Overview</a>} />
        <div className="page-header arc-top">
          <h2 className="arc-h">{title}</h2>
          {view === "compare" && <>
            <Select aria-label="Comparison benchmark" disabled onValueChange={() => {}}><option value="">Benchmark</option></Select>
            <Select aria-label="Add model" className="arc-add" disabled onValueChange={() => {}}><option value="">Add model</option></Select>
            <span className="spacer" />
            <button type="button" className="btn" disabled title="Available once the comparison loads"><Icon name="link" size={16} />Copy link</button>
          </>}
        </div>
        <section className="card ar-pending" aria-label={title}>{pending}</section>
      </>;
    }
    const props: ArenaProps = { arena: data, refresh };
    return view === "model" ? <ArenaModelPage key={locationKey} {...props} /> : <ArenaComparePage key={locationKey} {...props} />;
  }
  // The server echoes the population it used in `full_list`; a mismatch with the pinned list means ranks
  // on this page do not describe the population the link names. `lab_snapshot_ready: false` means the
  // server has not finished its first index of lab evaluations, so the lab lists are empty for now.
  return (
    <div className="page ar-page">
      {data && (population === "full" || population === "tracked") && data.full_list !== (population === "full") &&
        <Banner tone="warn">The server returned a different model list. Check Full model list before comparing ranks.</Banner>}
      {data?.lab_snapshot_ready === false && <p role="status">Indexing workspace evaluations…</p>}
      {viewPanel()}
    </div>
  );
}
