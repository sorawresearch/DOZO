// Research assistant, full page: conversations, the current one, and what it did.
// Design: design/prototype/RAChat.dc.html. Settings: AssistantSettings.tsx.
import { lazy, memo, Suspense, useCallback, useEffect, useState } from "react";
import { conversationMark, RAMark, type RAFigure } from "./RAMark";
import { LoadingState } from "../ui/LoadingState";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner, Icon, Skeleton } from "../ui";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { Conversation, Ideas, steps } from "./Chat";
import { ra, usageTotals, useConversation, useSettings, type RAEvent, type SessionSummary } from "./raApi";
import "./assistant.css";

const AssistantSettings = lazy(() => import("./AssistantSettings"));

function params() { return new URLSearchParams(location.search); }
function go(update: Record<string, string | null>, replace = false) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(update)) if (v) url.searchParams.set(k, v); else url.searchParams.delete(k);
  url.hash = "#assistant";
  history[replace ? "replaceState" : "pushState"](history.state, "", url);
  dispatchEvent(new PopStateEvent("popstate"));
}

function groupOf(at: number) {
  const days = (Date.now() / 1000 - at) / 86400;
  return days < 1 ? "Today" : days < 7 ? "This week" : "Earlier";
}

export default function AssistantPage() {
  const [, setLoc] = useState(0);
  useEffect(() => {
    const changed = () => setLoc(n => n + 1);
    addEventListener("popstate", changed);
    return () => removeEventListener("popstate", changed);
  }, []);
  const view = params().get("view") === "settings" ? "settings" : "chat";
  const id = params().get("c");
  const settings = useSettings();
  const [listRevision, setListRevision] = useState(0);
  const [query, setQuery] = useState("");
  const {data:directory, error:listError, delayed:listDelayed, accessDenied:listDenied} = usePoll<{sessions:SessionSummary[]}>(
    view === "chat" ? "/api/ra/sessions" : null, site.ui.tasks_poll_ms, listRevision);
  const list = directory?.sessions ?? null;
  const loadList = useCallback(() => setListRevision(n => n + 1), []);
  const shown = (list ?? []).filter(s => s.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const pinned = shown.filter(s => s.pinned);
  const groups = ["Today", "This week", "Earlier"].map(g => ({ g, items: shown.filter(s => !s.pinned && groupOf(s.updated_at) === g) })).filter(x => x.items.length);
  const current = list?.find(s => s.id === id) ?? null;
  const convo = useConversation(view === "chat" && !listDenied ? id : null);

  return <div className="page ra-page">
    <header className="ra-head">
      <span className="ra-tile" aria-hidden="true"><RAMark size={28} figure={settings.data?.personal.values.launcher.mark} state={settings.data && !settings.data.agent.ready ? "offline" : conversationMark(convo.state, convo.events)} /></span>
      <div className="ra-title"><h1>Research assistant</h1><span>Ask about research data, compare results and review proposed workspace changes.</span></div>
      {settings.data && <span className={"ra-status " + (settings.data.agent.ready ? "ok" : "bad")}><i />{settings.data.agent.ready ? "Assistant ready" : settings.data.agent.message}</span>}
    </header>
    <nav className="ra-tabs" aria-label="Research assistant">
      <a href="#assistant" aria-current={view === "chat" ? "page" : undefined} onClick={e => { e.preventDefault(); go({ view: null }); }}><Icon name="chat" size={18} />Conversations</a>
      <a href="?view=settings#assistant" aria-current={view === "settings" ? "page" : undefined} onClick={e => { e.preventDefault(); go({ view: "settings", c: null }); }}><Icon name="sliders" size={18} />Settings</a>
    </nav>
    {view === "settings" ? <Suspense fallback={<Skeleton height={320} />}><AssistantSettings state={settings} /></Suspense> :
      <div className="ra-layout">
        <aside className="ra-sessions" aria-label="Conversations">
          <button type="button" className="btn primary ra-new" onClick={() => go({ c: null })}><Icon name="plus" size={16} />New conversation</button>
          <label className="ra-search"><Icon name="search" size={16} /><input type="search" placeholder="Search conversations" aria-label="Search conversations" value={query} onChange={e => setQuery(e.target.value)} /></label>
          {(listError || listDelayed) && <Banner tone="warn">{list ? "Showing the last verified conversations." : listError}</Banner>}
          {list === null ? (listError ? null : <LoadingState label="Loading conversations…" />) : !list.length ? <p className="ra-empty-note">No conversations yet.</p> :
            [...(pinned.length ? [{ g: "Pinned", items: pinned }] : []), ...groups].map(({ g, items }) => <div key={g} className="ra-group">
              <span className="ra-group-head">{g}</span>
              {items.map(s => <a key={s.id} className="ra-session" aria-current={s.id === id ? "page" : undefined} href={"?c=" + s.id + "#assistant"}
                onClick={e => { e.preventDefault(); go({ c: s.id }); }}>
                <span className="ra-session-title"><i className={"dot " + s.state} />{s.title}</span>
                <small>{s.model ?? "no answer yet"} · {s.state === "running" ? "working" : s.state === "idle" ? s.messages + " messages" : s.state}{s.origin === "window" ? " · from a page" : ""}</small>
              </a>)}
            </div>)}
        </aside>
        <section className="ra-main" aria-label="Conversation">
          {current && (!convo.error || !!convo.session) && <ConversationHead readOnly={!!listError || listDelayed || !!convo.error} session={current} onChanged={loadList} />}
          {settings.error && <Banner tone="warn" action={<button className="btn sm" onClick={settings.reload}>Retry</button>}>{settings.error}</Banner>}
          <Conversation readOnly={!!settings.error || !settings.data?.agent.ready || listDelayed || !!listError} key={id ?? "new"} id={id} shared={convo} place="chat" settings={settings.data} context={() => null}
            onCreated={sid => go({ c: sid }, !id)} onChanged={loadList}
            empty={<Welcome ready={settings.data?.agent.ready ?? true} figure={settings.data?.personal.values.launcher.mark} />} />
        </section>
        <Inspector events={convo.events} />
      </div>}
  </div>;
}

function ConversationHead({ session, onChanged, readOnly }: { readOnly: boolean; session: SessionSummary; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const { ask, prompt } = useWorkbenchPrompt();
  async function act(fn: () => Promise<unknown>) { if (readOnly) return; setBusy(true); try { await fn(); onChanged(); } finally { setBusy(false); } }
  return <div className="ra-convo-head">
    <h2>{session.title}</h2>
    <button type="button" className="icon-btn" disabled={busy || readOnly} aria-pressed={session.pinned} title={session.pinned ? "Unpin" : "Pin"} aria-label={session.pinned ? "Unpin" : "Pin"}
      onClick={() => void act(() => ra.rename(session.id, { pinned: !session.pinned }))}><Icon name="star" size={16} /></button>
    <button type="button" className="icon-btn" disabled={busy || readOnly || session.state === "running"} title="Remove conversation" aria-label="Remove conversation"
      onClick={async () => { if (await ask({ title: "Remove this conversation and its results?", action: "Remove" })) void act(async () => { await ra.remove(session.id); go({ c: null }); }); }}><Icon name="trash" size={16} /></button>
    {prompt}
  </div>;
}

function Welcome({ ready, figure }: { ready: boolean; figure?: RAFigure }) {
  const ideas = ["Compare π0.5 and OpenVLA-OFT on LIBERO with intervals", "Which models fit LoRA fine-tuning on the Simulation Computer?",
    "Summarize my latest benchmark runs", "What changed on RoboDojo Real?"];
  return <div className="ra-welcome">
    <span className="ra-tile big" aria-hidden="true"><RAMark size={40} figure={figure} state={ready ? "ready" : "offline"} /></span>
    <h2>What should we look into?</h2>
    <p>RA reads the arena, your runs and public papers, shows results as tables and charts, and asks before it changes anything.</p>
    {!ready && <Banner tone="warn">The assistant worker is unavailable. Conversations can be read but not continued.</Banner>}
    <Ideas items={ideas} />
  </div>;
}

const Inspector = memo(function Inspector({ events }: { events: RAEvent[] }) {
  const list = steps(events);
  const usage = usageTotals(events);
  const parts = events.filter(e => e.type === "part");
  return <aside className="ra-inspector" aria-label="Steps">
    <h3><Icon name="activity" size={16} />Steps</h3>
    {!list.length ? <p className="ra-empty-note">Steps appear here as RA works.</p> :
      <ol className="ra-steps">{list.map(s => <li key={s.key} className={s.tone}><i /><span><b>{s.label}</b><small>{s.detail}</small></span>
        <time className="mono">{new Date(s.at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time></li>)}</ol>}
    {parts.length > 0 && <><h3><Icon name="folder" size={16} />Results</h3><ul className="ra-results">{parts.map(p => p.type === "part" &&
      <li key={p.seq}><Icon name={p.kind === "table" ? "table" : p.kind.startsWith("chart") ? "curve" : p.kind === "ref" ? "link" : "file"} size={15} />{p.title || p.kind}</li>)}</ul></>}
    <div className="ra-usage-grid"><div><span>Tokens</span><b className="mono">{(usage.i + usage.o).toLocaleString()}</b></div>
      <div><span>Cost</span><b className="mono">{usage.cost}</b></div></div>
  </aside>;
});
