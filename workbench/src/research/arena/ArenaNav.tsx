// The one header of every arena page: four views at the same level. A detail page (one model)
// keeps it with no view selected and adds a breadcrumb. Source: design/prototype/ArenaNav.dc.html.
// The header carries the title and the view's description, the Full model list preference
// (POST /api/arena/preferences), Refresh results (POST /api/arena/pull), Run in the lab, and the
// underlined .line-tabs row with the Compare selection and Sources review counts. It also owns the
// URL-state hook and the per-tab compare selection the other arena views share.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { navigateInApp } from "../../appNavigation";
import { routeHref } from "../../routes";
import { useToast, Icon, type IconName } from "../../ui";
import { arenaWrite, type Arena } from "./arenaApi";
import { arenaHref, arenaParams, setArenaParams, type ArenaView } from "./arenaModel";

/**
 * The URL is the state: re-read it after our own writes and after in-app navigation.
 *
 * @returns `[params, set]`: the current query parameters, read fresh on each render, and a setter that
 *   applies setArenaParams (replacing the history entry; null or "" removes a key) and re-renders the
 *   caller. Back and forward re-render through popstate. Other components using this hook do not
 *   re-render on a write made here; they read the new URL on their next render.
 */
export function useUrlState() {
  const [, bump] = useState(0);
  useEffect(() => {
    const changed = () => bump((n) => n + 1);
    window.addEventListener("popstate", changed);
    return () => window.removeEventListener("popstate", changed);
  }, []);
  const set = (update: Record<string, string | null>) => {
    setArenaParams(update);
    bump((n) => n + 1);
  };
  return [arenaParams(), set] as const;
}

// The compare selection travels between views for this tab, so the Compare badge and tray agree.
// It is stored in sessionStorage as a query string (models, benchmark, exact): it holds only model IDs,
// lasts for this browser tab, and is not shared with other tabs or accounts.
const PICKS = "dozo.arena.compare";
// Subscribers of useCompareSelection in this document; sessionStorage raises no event in its own tab.
const listeners = new Set<() => void>();
/** The saved selection as a query string (`models`, `benchmark`, `exact`), or "" when nothing is saved or storage is unavailable. */
function readPicks(): string {
  try { return sessionStorage.getItem(PICKS) ?? ""; } catch { return ""; }
}
/**
 * Save the compare selection for this browser tab and notify every useCompareSelection reader.
 *
 * @param ids Model IDs in selection order; an empty list clears the selection.
 * @param benchmark The benchmark the picks were made on, carried into the Compare link; null or omitted
 *   lets the Compare page choose one.
 * @param exact True when each card must show only the picked model's own result, not a variant's.
 */
export function setComparePicks(ids: string[], benchmark?: string | null, exact = false) {
  const params = new URLSearchParams({ models: ids.join(",") });
  if (benchmark) params.set("benchmark", benchmark);
  if (exact) params.set("exact", "1");
  try { sessionStorage.setItem(PICKS, params.toString()); } catch { /* storage unavailable */ }
  listeners.forEach(l => l());
}
/** The picks and the Compare link for a stored selection; `exact` forces `exact=1` on the link. */
function selection(raw: string, exact = false) {
  // A value without the models= prefix is a bare comma-separated list of model IDs.
  const params = raw.startsWith("models=") ? new URLSearchParams(raw) : new URLSearchParams({ models: raw });
  const models = params.get("models") ?? "";
  const benchmark = params.get("benchmark");
  const href = arenaHref("compare", { models, ...(benchmark ? { benchmark } : {}), ...(exact || params.get("exact") === "1" ? { exact: "1" } : {}) });
  return { picks: models ? models.split(",") : [], href };
}
/** The stored compare picks (model IDs in order), read once without subscribing. */
export function comparePicks() {
  return selection(readPicks()).picks;
}
/**
 * The stored compare selection as live state: `picks` (model IDs) and `href`, a Compare link that
 * reproduces it. Re-renders when setComparePicks runs anywhere in this document.
 */
export function useCompareSelection(exact = false) {
  const raw = useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, readPicks);
  return selection(raw, exact);
}

/** The arena header's tabs. */
type Tab = "overview" | "leaderboards" | "compare" | "sources";
// [tab, label, icon, view]. The underlined tabs render the label only, so the icon field is not read.
const TABS: [Tab, string, IconName, ArenaView][] = [
  ["overview", "Overview", "table", "matrix"],
  ["leaderboards", "Leaderboards", "podium", "board"],
  ["compare", "Compare", "compare", "compare"],
  ["sources", "Sources", "link", "sources"],
];

/**
 * The arena header: title, description, page tools and the view tabs.
 *
 * @param arena The fields of the arena read the header needs, or null while the first read is pending:
 *   then the tools are disabled, the badges read zero and the tabs use default links.
 * @param refresh Asks the page to read GET /api/arena again after a write made here.
 * @param active The tab to mark with aria-current, or null on a detail page (one model, one import).
 * @param description The line under the title that says what this view shows.
 * @param crumbs A breadcrumb row under the tabs, for detail pages.
 * @param compareHref The Compare tab's link when the caller holds a fresher selection (the leaderboard
 *   picks); otherwise the tab opens the selection saved for this browser tab.
 *
 * Writes: the Full model list checkbox saves the account's preference for this workspace and, when the URL
 * pins a population, rewrites `list` to match; Refresh results starts a source pull and opens Sources →
 * pull progress. Both report failures in a toast. The server requires workspace edit access for a pull.
 */
export default function ArenaNav({ arena, refresh, active, description, crumbs, compareHref }: {
  arena: Pick<Arena, "operator" | "protocols" | "full_list" | "pull" | "pending"> & Partial<Pick<Arena, "lab" | "lab_suites">> | null; refresh: () => void; active: Tab | null; description: string; crumbs?: ReactNode; compareHref?: string;
}) {
  const { picks, href: savedComparison } = useCompareSelection();
  const [busy, setBusy] = useState(false);
  // The checkbox value while its save is in flight; cleared when the server's full_list changes, which
  // also drops a value left over from a failed save.
  const [nextScope, setNextScope] = useState<boolean | null>(null);
  useEffect(() => setNextScope(null), [arena?.full_list]);
  const toast = useToast();
  const running = arena?.pull?.state === "running" || arena?.pull?.state === "stopping";
  const review = arena?.pending.length ?? 0;
  /** POST /api/arena/pull, then re-read and open Sources on its pull tab to watch progress. */
  async function pull() {
    setBusy(true);
    try { await arenaWrite("/api/arena/pull"); refresh(); navigateInApp(arenaHref("sources", { tab: "pull" })); }
    catch (cause) { toast({ tone: "danger", title: cause instanceof Error ? cause.message : "Refresh failed." }); }
    finally { setBusy(false); }
  }
  // "Same protocol only" (reference=1) travels between the overview and the leaderboards.
  const same = arenaParams().get("reference") === "1";
  // Leaderboards open on the RoboDojo simulation board when the arena has it, else the first protocol.
  // Compare prefers the caller's link, then the saved selection.
  const href = (tab: Tab, view: ArenaView) =>
    tab === "leaderboards" && !arena ? arenaHref("board") : tab === "leaderboards" && arena ? arenaHref("board", { ...(same ? { reference: "1" } : {}), tab: "robodojo-sim" in arena.protocols ? "robodojo-sim" : Object.keys(arena.protocols)[0] ?? "" })
      : tab === "overview" && same ? arenaHref("matrix", { view: "matrix", reference: "1" })
      : tab === "compare" ? compareHref ?? savedComparison : arenaHref(view);
  // The lab tab of the suite measured most recently, where a checkpoint and a run can be chosen.
  const labSuite = (arena?.lab ?? []).filter(row => arena?.lab_suites?.some(s => s.id === row.suite)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0]?.suite ?? arena?.lab_suites?.[0]?.id;
  return <header className="an-head">
    <div className="an-top">
      <div className="an-title"><h1>Model arena</h1><span>{description}</span></div>
      <div className="an-tools">
        {/* Full model list: every model the arena knows instead of the tracked list. Disabled until the first read and while a write runs. */}
        <label className="an-model-scope"><input type="checkbox" aria-label="Full model list" checked={nextScope ?? arena?.full_list ?? false} disabled={busy || !arena}
          onChange={async e => {
            const value = e.target.checked;
            setNextScope(value); setBusy(true);
            try {
              await arenaWrite("/api/arena/preferences", {full_list: value});
              if (arenaParams().has("list")) setArenaParams({ list: value ? "full" : "tracked" });
              refresh();
            }
            catch (cause) { setNextScope(null); toast({ tone: "danger", title: cause instanceof Error ? cause.message : "Could not save model list." }); }
            finally { setBusy(false); }
          }} />Full model list</label>
        {/* While a pull runs or stops, a link to its progress replaces the button. The button needs workspace edit access (`operator`); its title names that reason when it is missing. */}
        {running ? <a className="btn" href={arenaHref("sources", { tab: "pull" })}><Icon name="retry" size={16} />Refresh progress</a>
          : <button type="button" className="btn" disabled={!arena?.operator || busy} onClick={() => void pull()}
            title={!arena || arena.operator ? "Read current evidence from every registered source" : "Requires workspace edit access"}>
            <Icon name="retry" size={16} />Refresh results</button>}
        {/* Opens the lab tab of the latest measured suite (or the first lab suite); without lab suites, the Benchmarks page. */}
        <a className="btn primary" href={labSuite ? arenaHref("board", { tab: "lab:" + labSuite }) : routeHref("benchmarks")}
          title="Choose a checkpoint and run a benchmark on the Simulation Computer"><Icon name="play" size={16} />Run in the lab</a>
      </div>
    </div>
    <nav className="line-tabs an-tabs" aria-label="Model arena">
      {TABS.map(([tab, label, , view]) => {
        // Compare counts the saved picks; Sources counts source changes waiting for review (a warn badge).
        const badge = tab === "compare" ? picks.length : tab === "sources" ? review : 0;
        return <a key={tab} href={href(tab, view)} aria-current={tab === active ? "page" : undefined}>
          {label}
          {badge > 0 && <span className={"an-badge" + (tab === "sources" ? " warn" : "")}
            aria-label={tab === "sources" ? badge + " to review" : badge + " selected"}>{badge}</span>}
        </a>;
      })}
    </nav>
    {crumbs && <nav className="an-crumbs" aria-label="Breadcrumb">{crumbs}</nav>}
  </header>;
}
