// The one header of every arena page: four views at the same level. A detail page (one model)
// keeps it with no view selected and adds a breadcrumb. Source: design/prototype/ArenaNav.dc.html.
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { navigateInApp } from "../../appNavigation";
import { routeHref } from "../../routes";
import { Banner, Icon, type IconName } from "../../ui";
import { arenaWrite, type Arena } from "./arenaApi";
import { arenaHref, type ArenaView } from "./arenaModel";

// The compare selection travels between views for this tab, so the Compare badge and tray agree.
const PICKS = "dozo.arena.compare";
const listeners = new Set<() => void>();
function readPicks(): string {
  try { return sessionStorage.getItem(PICKS) ?? ""; } catch { return ""; }
}
export function setComparePicks(ids: string[]) {
  try { sessionStorage.setItem(PICKS, ids.join(",")); } catch { /* private window: the selection stays in memory */ }
  listeners.forEach(l => l());
}
export function comparePicks() {
  const raw = readPicks();
  return raw ? raw.split(",") : [];
}
export function useComparePicks(): string[] {
  const raw = useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, readPicks);
  return raw ? raw.split(",") : [];
}

type Tab = "overview" | "leaderboards" | "compare" | "sources";
const TABS: [Tab, string, IconName, ArenaView][] = [
  ["overview", "Overview", "table", "matrix"],
  ["leaderboards", "Leaderboards", "podium", "board"],
  ["compare", "Compare", "compare", "compare"],
  ["sources", "Sources", "link", "sources"],
];

export default function ArenaNav({ arena, refresh, active, description, crumbs }: {
  arena: Arena; refresh: () => void; active: Tab | null; description: string; crumbs?: ReactNode;
}) {
  const picks = useComparePicks();
  const [busy, setBusy] = useState(false);
  const [nextScope, setNextScope] = useState<boolean | null>(null);
  useEffect(() => setNextScope(null), [arena.full_list]);
  const [error, setError] = useState("");
  const running = arena.pull?.state === "running" || arena.pull?.state === "stopping";
  const review = arena.pending.length;
  async function pull() {
    setBusy(true); setError("");
    try { await arenaWrite("/api/arena/pull"); refresh(); navigateInApp(arenaHref("sources", { tab: "pull" })); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Refresh failed."); }
    finally { setBusy(false); }
  }
  const href = (tab: Tab, view: ArenaView) =>
    tab === "leaderboards" ? arenaHref("board", { tab: "robodojo-sim" in arena.protocols ? "robodojo-sim" : Object.keys(arena.protocols)[0] ?? "" })
      : arenaHref(view);
  return <header className="an-head">
    <div className="an-top">
      <span className="an-tile" aria-hidden="true"><Icon name="podium" size={22} /></span>
      <div className="an-title"><h1>Model arena</h1><span>{description}</span></div>
      <div className="an-tools">
        <label className="an-model-scope"><input type="checkbox" aria-label="Full model list" checked={nextScope ?? arena.full_list} disabled={busy}
          onChange={async e => {
            const value = e.target.checked;
            setNextScope(value); setBusy(true); setError("");
            try { await arenaWrite("/api/arena/preferences", {full_list: value}); refresh(); }
            catch (cause) { setNextScope(null); setError(cause instanceof Error ? cause.message : "Could not save model list."); }
            finally { setBusy(false); }
          }} />Full model list</label>
        {running ? <a className="btn" href={arenaHref("sources", { tab: "pull" })}><Icon name="retry" size={16} />Refresh progress</a>
          : <button type="button" className="btn" disabled={!arena.operator || busy} onClick={() => void pull()}
            title={arena.operator ? "Read current evidence from every registered source" : "Requires workspace edit access"}>
            <Icon name="retry" size={16} />Refresh results</button>}
        <a className="btn primary" href={routeHref("benchmarks")}><Icon name="play" size={16} />Run in the lab</a>
      </div>
    </div>
    <nav className="an-tabs" aria-label="Model arena">
      {TABS.map(([tab, label, icon, view]) => {
        const badge = tab === "compare" ? picks.length : tab === "sources" ? review : 0;
        return <a key={tab} href={href(tab, view)} aria-current={tab === active ? "page" : undefined}>
          <Icon name={icon} size={18} />{label}
          {badge > 0 && <span className={"an-badge" + (tab === "sources" ? " warn" : "")}
            aria-label={tab === "sources" ? badge + " to review" : badge + " selected"}>{badge}</span>}
        </a>;
      })}
    </nav>
    {crumbs && <nav className="an-crumbs" aria-label="Breadcrumb">{crumbs}</nav>}
    {error && <Banner tone="danger">{error}</Banner>}
  </header>;
}
