// The conversation rail of the Research assistant page: identity, a new conversation, search, the grouped list and
// the way to settings. On the settings view it keeps its head and the way back, and lists no conversations.
import { useState, type ReactNode } from "react";
import { RAMark, type RAFigure, type RAState } from "./RAMark";
import { LoadingState } from "../ui/LoadingState";
import { Banner, Icon } from "../ui";
import { loadSetting, saveSetting } from "../data";
import { navigateInApp } from "../appNavigation";
import type { SessionSummary } from "./raApi";

/** Changes the page's address inside the assistant route and tells the page; an unsaved Settings draft may refuse it. */
export async function go(update: Record<string, string | null>, replace = false) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(update)) if (v) url.searchParams.set(k, v); else url.searchParams.delete(k);
  url.hash = "#assistant";
  if (!replace) return navigateInApp(url);
  history.replaceState(history.state, "", url);
  dispatchEvent(new PopStateEvent("popstate"));
  return true;
}

function groupOf(at: number) {
  const days = (Date.now() / 1000 - at) / 86400;
  return days < 1 ? "Today" : days < 7 ? "This week" : "Earlier";
}

const RAIL = "dozo.ra.rail";
const stateIcon = { idle: "clock", running: "running", done: "ok", failed: "fail", interrupted: "warn", stopped: "stop" } as const;

export function Rail({ view, current, onOpen, list, listError, listDelayed, status, mark, figure, drawer, onDrawer }: {
  /** On a phone the rail is a drawer: whether it is open, and how it asks to open or close. */
  drawer: boolean; onDrawer: (open: boolean) => void;
  view: "chat" | "settings"; current: string | null; onOpen: (id: string | null) => void;
  list: SessionSummary[] | null; listError: string; listDelayed: boolean;
  status: { ready: boolean; message: string | null } | null; mark: RAState; figure?: RAFigure }): ReactNode {
  const [query, setQuery] = useState("");
  // The member's choice once the toggle is used; before that a narrow window starts with the strip.
  const [collapsed, setCollapsed] = useState(() => loadSetting(RAIL, innerWidth <= 1179 ? "collapsed" : "expanded") === "collapsed");
  const collapse = (next: boolean) => { setCollapsed(next); saveSetting(RAIL, next ? "collapsed" : "expanded"); };
  const settingsLink: { href: string; label: string; icon: "sliders" | "chat"; to: Record<string, string | null> } = view === "chat"
    ? { href: "?view=settings#assistant", label: "Assistant settings", icon: "sliders", to: { view: "settings", provider: null, c: null } }
    : { href: "?#assistant", label: "Back to conversations", icon: "chat", to: { view: null, provider: null } };
  const follow = async (e: { preventDefault: () => void }) => { e.preventDefault(); if (await go(settingsLink.to)) onDrawer(false); };
  if (collapsed && !drawer) return <aside className="ra-rail collapsed" aria-label="Conversations">
    <div className="ra-head"><h1 className="visually-hidden">Research assistant</h1>
      <button key="toggle" type="button" className="icon-btn" title="Show conversations" aria-label="Show conversations" onClick={() => collapse(false)}><Icon name="sidebar-open" /></button></div>
    <button type="button" className="icon-btn" title="New conversation" aria-label="New conversation" onClick={() => onOpen(null)}><Icon name="plus" size={16} /></button>
    <div className="ra-rail-foot"><a href={settingsLink.href} title={settingsLink.label} aria-label={settingsLink.label} onClick={follow}><Icon name={settingsLink.icon} size={16} /></a></div>
  </aside>;
  const shown = (list ?? []).filter(s => s.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const pinned = shown.filter(s => s.pinned);
  const groups = ["Today", "This week", "Earlier"].map(g => ({ g, items: shown.filter(s => !s.pinned && groupOf(s.updated_at) === g) })).filter(x => x.items.length);
  const Container = drawer ? "div" : "aside";
  return <Container className={"ra-rail" + (drawer ? " open" : "")} aria-label="Conversations"
    role={drawer ? "dialog" : undefined} aria-modal={drawer || undefined}>
    <div className="ra-head">
      <span className="ra-tile sm" aria-hidden="true"><RAMark size={22} figure={figure} state={mark} /></span>
      <div className="ra-title"><h1>Research assistant</h1>
        {status && <small className={"ra-status " + (status.ready ? "ok" : "bad")}><i />{status.ready ? "Assistant ready" : status.message}</small>}</div>
      <button key="toggle" type="button" className="icon-btn ra-rail-toggle" title="Hide conversations" aria-label="Hide conversations"
        onClick={() => drawer ? onDrawer(false) : collapse(true)}><Icon name={drawer ? "close" : "sidebar-close"} /></button>
    </div>
    <button type="button" className="btn ra-new" onClick={() => onOpen(null)}><Icon name="plus" size={16} />New conversation</button>
    {view === "chat" && <>
      <label className="ra-search"><Icon name="search" size={16} /><input type="search" placeholder="Search conversations" aria-label="Search conversations" value={query} onChange={e => setQuery(e.target.value)} /></label>
      {(listError || listDelayed) && <Banner tone="warn">{list ? "Showing the last verified conversations." : listError}</Banner>}
      <div className="ra-rail-list">
        {list === null ? (listError ? null : <LoadingState label="Loading conversations…" />) : !list.length ? <p className="ra-empty-note">No conversations yet.</p> :
          [...(pinned.length ? [{ g: "Pinned", items: pinned }] : []), ...groups].map(({ g, items }) => <div key={g} className="ra-group">
            <span className="ra-group-head">{g}</span>
            {items.map(s => <a key={s.id} className="ra-session" aria-current={s.id === current ? "page" : undefined} href={"?c=" + s.id + "#assistant"}
              title={s.title + " · " + s.state} aria-label={s.title + " · " + s.state} onClick={e => { e.preventDefault(); onOpen(s.id); }}>
              <Icon name={stateIcon[s.state]} className={s.state} size={13} />{s.title}</a>)}
          </div>)}
      </div>
    </>}
    <div className="ra-rail-foot">
      <a href={settingsLink.href} onClick={follow}><Icon name={settingsLink.icon} size={16} />{settingsLink.label}</a>
    </div>
  </Container>;
}
