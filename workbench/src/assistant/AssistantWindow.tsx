// The research assistant on every page: a launcher, a small window that can read the page, and
// "Ask RA" on a selection. Design: design/prototype/RAWidget.dc.html.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePhone } from "../ui/usePhone";
import { unavailableRead } from "../access/api";
import { useAuth } from "../auth";
import { routeById, type RouteId } from "../routes";
import { Banner, Icon } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { capture, describe, NEVER_READ, safeSelection } from "./pageContext";
import { ra, useConversation, useSettings, type PageContext, type PersonalValues, type Scoped } from "./raApi";
import { conversationMark, RAMark } from "./RAMark";
import "./assistant.css";

const Conversation = lazy(() => import("./Chat").then(module => ({default:module.Conversation})));
const Ideas = lazy(() => import("./Chat").then(module => ({default:module.Ideas})));

const remember = (key: string, value: string | null) => { try { value ? sessionStorage.setItem(key, value) : sessionStorage.removeItem(key); } catch { /* private window */ } };
const recall = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };

const IDEAS: Partial<Record<RouteId, string[]>> = {
  arena: ["Explain the ranks on this page", "Which of these fit LoRA on the Simulation Computer?", "Compare the top two models here"],
  runs: ["Summarize the runs on this page", "Which run failed, and why?"],
  benchmarks: ["Which suites still need more episodes?", "Summarize the latest benchmark results"],
  training: ["How is the current run going?", "Compare the last two fine-tunes"],
  data: ["Describe this dataset", "Is the validation split large enough?"],
};

export default function AssistantWindow({ page }: { page: RouteId }) {
  const auth = useAuth();
  const storageKey = "dozo.ra.window." + JSON.stringify([auth.user, auth.workspace]);
  return <WorkspaceWindow key={storageKey} page={page} storageKey={storageKey} />;
}

function WorkspaceWindow({ page, storageKey }: { page: RouteId; storageKey: string }) {
  const [savingModel, setSavingModel] = useState(false);
  const phone = usePhone();
  const [preferences, setPersonal] = useState<Scoped<PersonalValues> | null>(null);
  const [preferencesError, setPreferencesError] = useState(false);
  const launcherEnabled = page !== "assistant";
  useEffect(() => {
    if (!launcherEnabled) return;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const prefs = await ra.launcher();
        if (generation === request) { setPersonal(prefs); setPreferencesError(false); }
      } catch (error) {
        if (generation === request) { if (unavailableRead(error)) setPersonal(null); setPreferencesError(true); }
      }
    };
    void refresh();
    window.addEventListener("dozo-ra-settings", refresh);
    return () => { generation++; window.removeEventListener("dozo-ra-settings", refresh); };
  }, [launcherEnabled]);
  const [size, setSize] = useState<"floating" | "maximized" | null>(null);
  const [minimized, setMinimized] = useState(false);
  const open = size !== null && !minimized && page !== "assistant";
  // Only an open window needs the workspace provider policy and model registry.
  const settings = useSettings(open);
  const full = settings.data;
  const personal = full?.personal ?? preferences;
  const launcher = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const show = useCallback(() => {
    setSize(current => current ?? "floating");
    setMinimized(false);
  }, []);
  const minimize = useCallback(() => {
    setMinimized(true);
    requestAnimationFrame(() => launcher.current?.focus());
  }, []);
  useEffect(() => {
    if (open) dialog.current?.querySelector("textarea")?.focus();
  }, [open]);
  const [id, setId] = useState<string | null>(() => recall(storageKey));
  const [reading, setReading] = useState(true);
  const [sent, showSent] = useState(false);
  const [preview, setPreview] = useState<PageContext | null>(null);
  const [selection, setSelection] = useState<{ text: string; x: number; y: number } | null>(null);
  const [pinnedSelection, setPinnedSelection] = useState<string | null>(null);
  const conversation = useConversation(launcherEnabled && !!personal && size !== null ? id : null);
  const running = conversation.state === "running";
  const mark = conversationMark(conversation.state, conversation.events);
  const waiting = mark === "approval";
  const values = personal?.values;
  const blocked = NEVER_READ.includes(page);
  const allowed = !preferencesError && !settings.error && !!values?.page_context.enabled && !blocked;

  const read = useCallback(() => {
    if (!allowed || !reading || !values) return null;
    const context = capture(page, values.page_context);
    if (context && values.page_context.selection && pinnedSelection) context.selection = pinnedSelection;
    return context;
  }, [allowed, reading, values, page, pinnedSelection]);

  useEffect(() => { setPinnedSelection(null); setSelection(null); }, [page]);
  useEffect(() => { if (open) setPreview(read()); }, [open, page, read]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (page === "assistant") document.querySelector<HTMLTextAreaElement>(".ra-page .ra-composer textarea")?.focus();
        else if (open) minimize();
        else show();
      }
      if (e.key === "Escape" && open) minimize();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [page, open, minimize, show]);
  // "Ask RA" appears next to a selection in the page.
  useEffect(() => {
    if (!values?.launcher.selection || !values.page_context.selection || !allowed) { setSelection(null); return; }
    const up = (e: MouseEvent) => {
      if ((e.target as Element).closest?.(".ra-window, .ra-pill")) return;
      setTimeout(() => {
        const s = getSelection();
        const main = document.querySelector("main.app-main");
        const text = main ? safeSelection(main, s) : "";
        if (!s || !s.rangeCount || !main?.contains(s.anchorNode) || text.length < 2) return setSelection(null);
        const r = s.getRangeAt(0).getBoundingClientRect();
        setSelection({ text: text.slice(0, 2000), x: Math.min(r.left, innerWidth - 220), y: Math.min(r.bottom + 8, innerHeight - 48) });
      }, 0);
    };
    addEventListener("mouseup", up);
    return () => removeEventListener("mouseup", up);
  }, [values?.launcher.selection, values?.page_context.selection, allowed]);
  if (!values || page === "assistant") return null;
  const side = values.launcher.side;
  const ideas = IDEAS[page] ?? ["Explain what this page shows", "What should I look at first here?"];
  const start = (sid: string) => { setId(sid); remember(storageKey, sid); };

  const slot = phone ? document.getElementById("phone-assistant") : null;
  const button = <button type="button" ref={launcher} className={"ra-fab" + (running ? " working" : "")}
      aria-label={"Research assistant" + (waiting ? " · an action waits for you" : running ? " · working" : "")} title="Research assistant · ⌘J" onClick={show}>
      <RAMark size={slot ? 26 : 36} figure={values.launcher.mark} state={mark} />
      {waiting && <span className="ra-fab-badge">1</span>}
    </button>;

  return <>
    {selection && !open && <button type="button" className="ra-pill" style={{ left: selection.x, top: selection.y }}
      onMouseDown={e => e.preventDefault()}
      onClick={() => { setPinnedSelection(selection.text); setSelection(null); show(); }}>
      <span className="ra-pill-mark"><RAMark size={18} figure={values.launcher.mark} /></span>Ask RA about this<span className="kbd">⌘J</span></button>}
    {values.launcher.visible && !open && (slot ? createPortal(button, slot) : button)}
    {size && <section ref={dialog} hidden={!open} className={"ra-window " + side + (size === "maximized" ? " maximized" : "")} role="dialog" aria-label="Research assistant">
      <header className="ra-window-head">
        <span className="ra-tile sm" aria-hidden="true"><RAMark size={22} figure={values.launcher.mark} state={mark === "ready" && allowed && reading ? "reading" : mark} /></span>
        <div><b>{id ? "This page's conversation" : "Ask about this page"}</b><small>{routeById[page].label}</small></div>
        <button type="button" className="icon-btn" title="New conversation" aria-label="New conversation" onClick={() => { remember(storageKey, null); setId(null); setPinnedSelection(null); }}><Icon name="plus" size={16} /></button>
        <a className="icon-btn" title="Open full chat" aria-label="Open full chat" href={(id ? "?c=" + encodeURIComponent(id) : "?") + "#assistant"}><Icon name="chat" size={16} /></a>
        <button type="button" className="icon-btn" title="Minimize · Esc" aria-label="Minimize" onClick={minimize}><Icon name="minus" size={16} /></button>
        <button type="button" className="icon-btn" title={size === "maximized" ? "Restore window" : "Maximize"} aria-label={size === "maximized" ? "Restore window" : "Maximize"}
          onClick={() => setSize(size === "maximized" ? "floating" : "maximized")}><Icon name={size === "maximized" ? "restore-window" : "maximize-window"} size={16} /></button>
      </header>
      <div className="ra-context">
        <div className="ra-context-row"><Icon name="eye" size={16} /><b>{blocked ? "This page is never read" : allowed ? (reading ? "Reading this page" : "Page reading is off") : "Page reading is off in Settings"}</b>
          {allowed && <><button type="button" className="ra-link" aria-expanded={sent} onClick={() => { setPreview(read()); showSent(!sent); }}>What is sent</button>
            <button type="button" role="switch" aria-checked={reading} aria-label="Read this page" className={"ra-switch" + (reading ? " on" : "")} onClick={() => setReading(!reading)}><i /></button></>}</div>
        {allowed && reading && preview && <div className="ra-context-chips">
          <span className="ra-chip">{preview.label}</span>
          {(preview.tables ?? []).map((t, n) => <span key={n} className="ra-chip">{t.caption} · {t.rows.length} rows</span>)}
          {pinnedSelection && <span className="ra-chip on">Selected · {pinnedSelection.slice(0, 40)}{pinnedSelection.length > 40 ? "…" : ""}
            <button type="button" aria-label="Remove the selection" onClick={() => setPinnedSelection(null)}><Icon name="close" size={12} /></button></span>}
        </div>}
        {allowed && sent && preview && <ul className="ra-sent">{describe(preview).map((line, n) => <li key={n}>{line}</li>)}</ul>}
      </div>
      <Suspense fallback={<LoadingState label="Opening conversation…" />}>
      {preferencesError && <p role="status">Launcher preferences are unavailable. Showing the last verified conversation.</p>}
      {settings.error && <Banner tone="warn" action={<button className="btn sm" onClick={settings.reload}>Retry</button>}>{settings.error}</Banner>}
      <Conversation readOnly={preferencesError || !!settings.error || !full?.agent.ready} key={id ?? "new"} id={id} place="window" compact autoFocus={open} shared={conversation} settings={personal ? {personal} : null} context={read} onCreated={start}
        model={full ? { place: "window", saving: savingModel, setSaving: setSavingModel, personal: full.personal, settings: full,
          load: settings.reload, saved: settings.set } : undefined}
        empty={<div className="ra-window-empty"><p>Ask anything about this page. RA sees what is listed above, nothing else.</p>
          <Ideas items={ideas} /></div>} />
      </Suspense>
    </section>}
  </>;
}
