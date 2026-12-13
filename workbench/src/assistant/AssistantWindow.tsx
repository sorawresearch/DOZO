// The research assistant on every page: a launcher, a small window that can read the page, and
// "Ask the assistant about this" on a selection. Design: design/prototype/RAWidget.dc.html.
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePhone } from "../ui/usePhone";
import { WindowResize } from "../ui/WindowResize";
import { unavailableRead } from "../access/api";
import { navigateInApp } from "../appNavigation";
import { useAuth } from "../auth";
import { routeById, type RouteId } from "../routes";
import { Banner, Icon } from "../ui";
import { Conversation, Ideas } from "./Chat";
import { capture, describe, NEVER_READ, rowCount, safeSelection } from "./pageContext";
import { ra, useConversation, useSettings, type PageContext, type PersonalValues, type Scoped } from "./raApi";
import { conversationMark, RAMark } from "./RAMark";
import "./assistant.css";

const remember = (key: string, value: string | null) => { try { value ? sessionStorage.setItem(key, value) : sessionStorage.removeItem(key); } catch { /* private window */ } };
const recall = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };

const IDEAS: Partial<Record<RouteId, string[]>> = {
  arena: ["Explain the ranks on this page", "Which of these fit LoRA on the Simulation Computer?", "Compare the top two models here"],
  runs: ["Summarize the runs on this page", "Which run failed, and why?"],
  benchmarks: ["Which suites still need more episodes?", "Summarize the latest benchmark results"],
  training: ["How is the current run going?", "Compare the last two fine-tunes"],
  data: ["How do I build a dataset from runs?", "How should I choose a validation split?"],
};

export default function AssistantWindow({ page }: { page: RouteId | null }) {
  const auth = useAuth();
  const storageKey = "dozo.ra.window." + JSON.stringify([auth.user, auth.workspace]);
  return <WorkspaceWindow key={storageKey} page={page} storageKey={storageKey} />;
}

function WorkspaceWindow({ page, storageKey }: { page: RouteId | null; storageKey: string }) {
  const [savingModel, setSavingModel] = useState(false);
  const phone = usePhone();
  const [preferences, setPersonal] = useState<Scoped<PersonalValues> | null>(null);
  const [preferencesError, setPreferencesError] = useState(false);
  // The assistant page and a missing page keep the launcher in the top bar, without a window.
  const docked = page === null || page === "assistant";
  const launcherEnabled = !docked;
  useEffect(() => {
    // A full conversation takes over the window. Returning to the workspace keeps it tucked away.
    if (docked) setMinimized(true);
  }, [docked]);
  useEffect(() => {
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
  }, []);
  const [size, setSize] = useState<"floating" | "maximized" | null>(null);
  const [minimized, setMinimized] = useState(false);
  const open = size !== null && !minimized && !docked;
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
  // On the assistant page the launcher goes to its message field; elsewhere without a window, to that page.
  const dockedLaunch = useCallback(() => {
    if (page === "assistant") document.querySelector<HTMLTextAreaElement>(".ra-page .ra-composer textarea")?.focus();
    else void navigateInApp("#assistant");
  }, [page]);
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
  const blocked = page === null || NEVER_READ.includes(page);
  const allowed = !preferencesError && !settings.error && !!values?.page_context.enabled && !blocked;

  const read = useCallback(() => {
    if (!allowed || !reading || !values || !page) return null;
    const context = capture(page, values.page_context);
    if (context && values.page_context.selection && pinnedSelection) context.selection = pinnedSelection;
    return context;
  }, [allowed, reading, values, page, pinnedSelection]);

  useEffect(() => { setPinnedSelection(null); setSelection(null); }, [page]);
  useEffect(() => {
    if (!open) return;
    setPreview(read());
    const main = document.querySelector("main.app-main") ?? document.querySelector("main");
    if (!main || !allowed || !reading || !values?.page_context.tables) return;
    // Late table responses replace placeholders after navigation. Changing text
    // in existing cells does not change the summary or require another capture.
    let frame = 0;
    const changed = (node: Node) => node instanceof Element &&
      (node.matches("table, tbody, tr") || !!node.querySelector("table"));
    const observer = new MutationObserver(records => {
      if (!frame && records.some(r => [...r.addedNodes, ...r.removedNodes].some(changed))) {
        frame = requestAnimationFrame(() => { frame = 0; setPreview(read()); });
      }
    });
    observer.observe(main, {childList: true, subtree: true});
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [open, read, allowed, reading, values?.page_context.tables]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector("dialog[open]")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        if (docked) dockedLaunch();
        else if (open) minimize();
        else show();
      }
      if (e.key === "Escape" && open) minimize();
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [docked, dockedLaunch, open, minimize, show]);
  // "Ask the assistant about this" appears next to a selection in the page.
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
  if (!values) return null;
  const ideas = page === "data" && new URLSearchParams(location.search).get("version")
    ? ["Describe this dataset", "Is the validation split large enough?"]
    : (page && IDEAS[page]) || ["Explain what this page shows", "What should I look at first here?"];
  const start = (sid: string) => { setId(sid); remember(storageKey, sid); };

  const slot = document.getElementById(phone ? "phone-assistant" : "desktop-assistant");
  const button = <button type="button" ref={launcher} className={"ra-fab" + (running ? " working" : "")}
      aria-label={"Research assistant" + (waiting ? " · an action waits for you" : running ? " · working" : "")} title="Research assistant · ⌘J"
      onClick={docked ? dockedLaunch : show}>
      <RAMark size={phone ? 26 : 20} figure={values.launcher.mark} state={mark} />
      {!phone && <span className="ra-launcher-label">Assistant</span>}
      {waiting && <span className="ra-fab-badge">1</span>}
    </button>;

  if (docked || !page) return values.launcher.visible && (slot ? createPortal(button, slot) : button);
  const side = values.launcher.side;
  return <>
    {selection && !open && <button type="button" className="ra-pill" style={{ left: selection.x, top: selection.y }}
      onMouseDown={e => e.preventDefault()}
      onClick={() => { setPinnedSelection(selection.text); setSelection(null); show(); }}>
      <span className="ra-pill-mark"><RAMark size={18} figure={values.launcher.mark} /></span>Ask the assistant about this<span className="kbd">⌘J</span></button>}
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
        <div className="ra-context-row"><Icon name={allowed && reading ? "eye" : "eye-off"} /><b>{blocked ? "This page is never read" : allowed ? (reading ? "Reading this page" : "Page reading is off") : "Page reading is off in Settings"}</b>
          {allowed && <><button type="button" className="ra-link" aria-expanded={sent} onClick={() => { setPreview(read()); showSent(!sent); }}>What is sent</button>
            <button type="button" role="switch" aria-checked={reading} aria-label="Read this page" className={"ra-switch" + (reading ? " on" : "")} onClick={() => setReading(!reading)}><i /></button></>}</div>
        {allowed && reading && preview && <div className="ra-context-chips">
          <span className="ra-chip">{preview.label}</span>
          {(preview.tables ?? []).map((t, n) => <span key={n} className="ra-chip">{t.caption} · {rowCount(t.rows.length)}</span>)}
          {pinnedSelection && <span className="ra-chip on">Selected · {pinnedSelection.slice(0, 40)}{pinnedSelection.length > 40 ? "…" : ""}
            <button type="button" aria-label="Remove the selection" onClick={() => setPinnedSelection(null)}><Icon name="close" size={12} /></button></span>}
        </div>}
        {allowed && sent && preview && <ul className="ra-sent">{describe(preview).map((line, n) => <li key={n}>{line}</li>)}</ul>}
      </div>
      {preferencesError && <p role="status">Launcher preferences are unavailable. Showing the last verified conversation.</p>}
      {settings.error && <Banner tone="warn" action={<button className="btn sm" onClick={settings.reload}>Retry</button>}>{settings.error}</Banner>}
      <Conversation readOnly={preferencesError || !!settings.error || !full?.agent.ready} key={id ?? "new"} id={id} place="window" compact autoFocus={open} shared={conversation} settings={personal ? {personal} : null} context={read} onCreated={start}
        model={full ? { place: "window", saving: savingModel, setSaving: setSavingModel, personal: full.personal, settings: full,
          load: settings.reload, saved: settings.set } : undefined}
        empty={<div className="ra-window-empty"><p>Ask anything about this page. The assistant sees what is listed above, nothing else.</p>
          <Ideas items={ideas} /></div>} />
      <WindowResize anchor={side} />
    </section>}
  </>;
}
