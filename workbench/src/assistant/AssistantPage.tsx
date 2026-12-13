// Research assistant, full page: a conversation rail, the current conversation, and what it did.
// Design: design/prototype/RAChat.dc.html. Settings: AssistantSettings.tsx.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { conversationMark } from "./RAMark";
import { go, Rail } from "./Rail";
import { usePoll } from "../data";
import { useAuth } from "../auth";
import { site } from "../site";
import { Banner, Icon } from "../ui";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { Conversation, Ideas } from "./Chat";
import { ResultPanel, type PanelTarget } from "./ResultPanel";
import { ra, useConversation, useSettings, type SessionSummary } from "./raApi";
import AssistantSettings from "./AssistantSettings";
import "./assistant.css";

function params() { return new URLSearchParams(location.search); }

export default function AssistantPage() {
  const { user, workspace } = useAuth();
  return <AssistantWorkspace key={JSON.stringify([user, workspace])} />;
}

function AssistantWorkspace() {
  const [savingModel, setSavingModel] = useState(false);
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
  const {data:directory, error:listError, delayed:listDelayed, accessDenied:listDenied} = usePoll<{sessions:SessionSummary[]}>(
    view === "chat" ? "/api/ra/sessions" : null, site.ui.tasks_poll_ms, listRevision);
  const list = directory?.sessions ?? null;
  const loadList = useCallback(() => setListRevision(n => n + 1), []);
  const current = list?.find(s => s.id === id) ?? null;
  const convo = useConversation(view === "chat" && !listDenied ? id : null);
  const data = settings.data;
  // Ready means the agent runs and this workspace has a provider turned on.
  const status = !data ? null : data.agent.ready && Object.values(data.workspace.values.providers).some(p => p.enabled)
    ? { ready: true, message: null }
    : { ready: false, message: !data.agent.ready ? data.agent.message : "No provider is on" };
  const ready = data?.agent.ready ?? true;
  // The side panel belongs to one conversation: another conversation, or none, starts with it closed.
  const [panel, setPanel] = useState<{ of: string | null; target: PanelTarget } | null>(null);
  const unavailable = listDenied || (!!convo.error && !convo.session);
  const target = panel && panel.of === id && view === "chat" && !unavailable ? panel.target : null;
  useEffect(() => { setPanel(null); }, [id, view, unavailable]);   // and it stays closed on the way back
  const opener = useRef<{ of: string | null; element: HTMLElement | null } | null>(null);
  const openPanel = useCallback((next: PanelTarget) => {
    if (!target) opener.current = { of: id, element: document.activeElement instanceof HTMLElement ? document.activeElement : null };
    setPanel({ of: id, target: next });
  }, [id, target]);
  const expand = useCallback((seq: number) => openPanel({ kind: "part", seq }), [openPanel]);
  const closePanel = useCallback(() => setPanel(null), []);
  // On a phone the rail is a drawer. Escape closes it and returns to the button that opened it.
  const [drawer, setDrawer] = useState(false);
  const railButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (!drawer) {
      if (wasOpen.current) railButton.current?.focus();
      wasOpen.current = false;
      return;
    }
    wasOpen.current = true;
    const phone = matchMedia("(max-width: 760px)");
    const resize = () => { if (!phone.matches) setDrawer(false); };
    const rail = document.querySelector<HTMLElement>(".ra-page .ra-rail.open");
    rail?.querySelector<HTMLElement>(".ra-rail-toggle")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest("dialog[open]")) return;
      if (e.key === "Escape") setDrawer(false);
      if (e.key !== "Tab" || !rail) return;
      const controls = rail.querySelectorAll<HTMLElement>("button:enabled, input:enabled, a[href]");
      const first = controls[0], last = controls[controls.length - 1];
      if (document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    };
    phone.addEventListener("change", resize);
    addEventListener("keydown", key);
    return () => { removeEventListener("keydown", key); phone.removeEventListener("change", resize); };
  }, [drawer]);
  const openRail = <button ref={railButton} type="button" className="icon-btn ra-open-rail" title="Conversations" aria-label="Conversations" onClick={() => setDrawer(true)}><Icon name="chat" size={20} /><span>Conversations</span></button>;
  // Opening the panel, or another result in it, moves focus to its Close button. Where the panel covers the
  // conversation (a narrow window), the conversation behind it cannot be reached until the panel closes.
  const shown = target ? target.kind + (target.kind === "part" ? target.seq : "") : null;
  useLayoutEffect(() => {
    if (shown) {
      document.querySelector<HTMLElement>('.ra-page .ra-panel button[aria-label="Close"]')?.focus();
      return;
    }
    // Restore focus after React removes inert, only in the conversation that opened the panel.
    const from = opener.current;
    opener.current = null;
    if (from && from.of === id && view === "chat")
      (from.element?.isConnected ? from.element : document.querySelector<HTMLElement>(".ra-page .ra-composer textarea"))?.focus();
  }, [shown, id, view]);
  const [covers, setCovers] = useState(() => matchMedia("(max-width: 1179px)").matches);
  useEffect(() => {
    const narrow = matchMedia("(max-width: 1179px)"), read = () => setCovers(narrow.matches);
    narrow.addEventListener("change", read);
    return () => narrow.removeEventListener("change", read);
  }, []);
  useEffect(() => {
    if (!target) return;
    // A model menu that takes Escape stops it before it reaches the window.
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) closePanel(); };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [!!target, closePanel]);

  return <div className="page ra-page">
    <Rail view={view} current={id} drawer={drawer} onDrawer={setDrawer} onOpen={async sid => { if (await go({ view: null, provider: null, c: sid })) setDrawer(false); }} list={list} listError={listError} listDelayed={listDelayed}
      status={status} figure={data?.personal.values.launcher.mark} mark={data && !data.agent.ready ? "offline" : conversationMark(convo.state, convo.events)} />
    {view === "settings" ? <section className="ra-main ra-settings" aria-label="Assistant settings" inert={drawer}>
        <div className="ra-convo-head bare">{openRail}</div>
        <AssistantSettings key={settings.scope} state={settings} />
      </section> : <>
      <section className="ra-main" aria-label="Conversation" inert={drawer || (!!target && covers)}>
        {current && (!convo.error || !!convo.session) ? <ConversationHead rail={openRail} readOnly={!!listError || listDelayed || !!convo.error} session={current} onChanged={loadList}
          details={target?.kind === "details"} onDetails={() => target?.kind === "details" ? closePanel() : openPanel({ kind: "details" })} />
          : <div className="ra-convo-head bare">{openRail}</div>}
        {settings.error && <Banner tone="warn" action={<button className="btn sm" onClick={settings.reload}>Retry</button>}>{settings.error}</Banner>}
        <Conversation readOnly={!!settings.error || !ready || listDelayed || !!listError} key={id ?? "new"} id={id} shared={convo} place="chat" settings={data} context={() => null}
          onCreated={sid => go({ c: sid }, !id)} onChanged={loadList} onExpand={expand}
          empty={<div className="ra-welcome"><h2>What should we look into?</h2>
            {!ready && <Banner tone="warn">The assistant worker is unavailable. Conversations can be read but not continued.</Banner>}</div>}
          model={data ? { place: "chat", saving: savingModel, setSaving: setSavingModel, personal: data.personal, settings: data, load: settings.reload, saved: settings.set } : undefined}
          below={<Ideas items={IDEAS} />} />
      </section>
      {target && <ResultPanel target={target} events={convo.events} liveFrom={convo.liveFrom} onOpen={openPanel} onClose={closePanel} />}
    </>}
  </div>;
}

const IDEAS = ["Compare π0.5 and OpenVLA-OFT on LIBERO with intervals", "Which models fit LoRA fine-tuning on the Simulation Computer?",
  "Summarize my latest benchmark runs", "What changed on RoboDojo Real?"];

function ConversationHead({ session, onChanged, readOnly, details, onDetails, rail }: {
  rail: ReactNode; readOnly: boolean; session: SessionSummary; onChanged: () => void; details: boolean; onDetails: () => void }) {
  const [busy, setBusy] = useState(false);
  const { ask, prompt } = useWorkbenchPrompt();
  async function act(fn: () => Promise<unknown>) { if (readOnly) return; setBusy(true); try { await fn(); onChanged(); } finally { setBusy(false); } }
  return <div className="ra-convo-head">
    {rail}<h2>{session.title}</h2>
    <button type="button" className="icon-btn" disabled={busy || readOnly} aria-pressed={session.pinned} title={session.pinned ? "Unpin" : "Pin"} aria-label={session.pinned ? "Unpin" : "Pin"}
      onClick={() => void act(() => ra.rename(session.id, { pinned: !session.pinned }))}><Icon name="star" size={16} /></button>
    <button type="button" className="icon-btn" disabled={busy || readOnly || session.state === "running"} title="Remove conversation" aria-label="Remove conversation"
      onClick={async () => { if (await ask({ title: "Remove this conversation and its results?", action: "Remove" })) void act(async () => { await ra.remove(session.id); go({ c: null }); }); }}><Icon name="trash" size={16} /></button>
    <button type="button" className="btn ghost sm" aria-pressed={details} onClick={onDetails}><Icon name="activity" size={15} />Details</button>
    {prompt}
  </div>;
}
