// The conversation used by both the full page and the window: transcript, composer, approvals.
import { useCallback, useEffect, useRef, useState } from "react";
import { Banner, Icon } from "../ui";
import { ModelButton, ModelNotice, type ModelHost } from "./ModelMenu";
import { ra, useConversation, useSources, type PageContext, type RAEvent, type Settings } from "./raApi";
import { choiceReason, modelName } from "./models";
import { fmtTokens, Transcript } from "./render";
export { fmtTokens };

type ModelSettings = Pick<Settings, "personal">;

export function Composer({ busy, running, onSend, onStop, placeholder, autoFocus, extra }: {
  busy: boolean; running: boolean; onSend: (text: string) => void; onStop: () => void; placeholder: string; autoFocus?: boolean; extra?: React.ReactNode;
}) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  useEffect(() => {
    const fill = (e: Event) => { setText((e as CustomEvent<string>).detail); ref.current?.focus(); };
    addEventListener("ra-idea", fill);
    return () => removeEventListener("ra-idea", fill);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el) { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 220) + "px"; }
  }, [text]);
  const send = () => { const t = text.trim(); if (t && !busy && !running) { onSend(t); setText(""); } };
  return <form className="ra-composer" onSubmit={e => { e.preventDefault(); send(); }}>
    <textarea ref={ref} rows={1} value={text} placeholder={placeholder} aria-label="Message"
      onChange={e => setText(e.target.value)}
      onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
    <div className="ra-composer-row">
      <span className="spacer" />
      {extra}
      {running ? <button type="button" className="ra-send stop" aria-label="Stop" title="Stop" disabled={busy} onClick={onStop}><Icon name="stop" size={16} /></button>
        : <button type="submit" className="ra-send" aria-label="Send" title="Send · Enter" disabled={busy || !text.trim()}><Icon name="send" size={17} stroke={2} /></button>}
    </div>
  </form>;
}

/** One conversation. With no id yet, the first message creates it. */
export function Conversation({ id, place, settings, context, onCreated, onChanged, compact, empty, below, model, onExpand, shared, autoFocus, readOnly = false }: {
  id: string | null; place: "chat" | "window"; settings: ModelSettings | null; compact?: boolean; autoFocus?: boolean; readOnly?: boolean;
  context: () => PageContext | null; onCreated: (id: string) => void; onChanged?: () => void; empty?: React.ReactNode;
  /** Rendered under the composer while no conversation is open. */
  below?: React.ReactNode;
  /** Where the model is chosen. */
  model?: ModelHost;
  /** Opens one result in the page's side panel. */
  onExpand?: (seq: number) => void;
  /** The page passes its own poller so the steps panel and the transcript read one stream. */
  shared?: ReturnType<typeof useConversation>;
}) {
  const own = useConversation(shared ? null : id);
  const provider = model?.personal.values.models[place].provider;
  const kind = provider && model?.settings?.providers[provider]?.kind;
  const sources = useSources(!!provider && !!model?.settings?.workspace.values.providers[provider]?.enabled && (kind === "plan" || kind === "local"));
  const convo = shared ?? own;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const follow = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);
  const locked = readOnly || !settings || !!convo.error || (!!id && !convo.session);
  const canSend = !locked && !!model?.settings && !model.saving &&
    !choiceReason(model.settings, sources.sources, model.personal.values.models[place], sources.error, sources.checking);
  const running = convo.state === "running" || busy;
  const lastSeq = convo.events.length ? convo.events[convo.events.length - 1].seq : 0;
  useEffect(() => {
    // Start at the introduction. Only an existing transcript follows its last message.
    if (!id) return;
    const el = scroller.current;
    if (el && (follow.current || el.scrollHeight - el.scrollTop - el.clientHeight < 240)) el.scrollTop = el.scrollHeight;
    follow.current = false;
  }, [id, lastSeq, convo.partial?.text, convo.partial?.thinking]);
  useEffect(() => { if (convo.state !== "running") onChanged?.(); }, [convo.state]);

  async function send(text: string) {
    if (!canSend) return;
    setBusy(true); setError("");
    try {
      follow.current = true;
      const sid = id ?? (await ra.create(text.slice(0, 80), place === "window" ? "window" : "page")).id;
      await ra.send(sid, text, place, context());
      // A new conversation gets its id only once the turn runs, so its view starts by following it.
      if (sid !== id) onCreated(sid); else convo.refresh();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The message could not be sent.");
    } finally { setBusy(false); }
  }
  async function decide(approval: string, decision: "approve" | "deny") {
    if (!id || locked) return;
    try { await ra.decide(id, approval, decision); } catch (cause) { setError(cause instanceof Error ? cause.message : "The answer was not recorded."); }
  }
  async function fork(seq: number) {
    if (!id || !canSend) return;
    try { const { session, text } = await ra.fork(id, seq); onCreated(session.id); await ra.send(session.id, text, place, null); onChanged?.(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The branch could not be started."); }
  }
  const fresh = !id && !busy;
  const known = model?.settings ?? null;
  const nameOf = useCallback((provider: string, name: string) => modelName(known, sources.sources, { provider, model: name }), [known, sources.sources]);
  return <div className={"ra-conversation" + (compact ? " compact" : "") + (fresh && !compact ? " new" : "")}>
    <div className="ra-scroll" ref={scroller}>
      {fresh ? empty : <Transcript figure={settings?.personal.values.launcher.mark} events={convo.events} liveFrom={convo.liveFrom} partial={convo.partial} running={running} compact={compact}
        nameOf={compact ? undefined : nameOf} onExpand={onExpand} onDecide={locked ? undefined : (a, d) => void decide(a, d)} onFork={compact || !canSend ? undefined : seq => void fork(seq)} />}
    </div>
    {(error || convo.error) && <Banner tone="warn" action={convo.error ? <button className="btn sm" onClick={convo.refresh}>Retry</button> : undefined}>{convo.error && convo.session ? "Showing the last verified conversation. " : ""}{error || convo.error}</Banner>}
    <Composer busy={busy || locked || (!canSend && !running)} running={convo.state === "running"} onSend={t => void send(t)} onStop={() => id && void ra.stop(id)} autoFocus={autoFocus ?? !compact}
      placeholder={compact ? "Ask about this page…" : "Ask, or give a task"}
      extra={model && <ModelButton host={model} sources={sources} />} />
    {model && <ModelNotice host={model} sources={sources} />}
    {fresh && below}
  </div>;
}

/** Suggested questions. A click puts the text in the composer to edit or send. */
export function Ideas({ items }: { items: string[] }) {
  return <div className="ra-ideas">{items.map(i => <button type="button" key={i} className="ra-idea"
    onClick={() => dispatchEvent(new CustomEvent("ra-idea", { detail: i }))}>{i}</button>)}</div>;
}

export function steps(events: RAEvent[], liveFrom: number) {
  return events.flatMap((e, index) => {
    if (e.type === "tool") {
      const tone = e.state === "running" && index < liveFrom ? "interrupted" : e.state;
      return [{ key: "t" + e.id, label: e.label, detail: e.state === "running" ? tone : e.summary ?? tone, at: e.at, tone }];
    }
    return e.type === "approval" ? [{ key: "a" + e.id, label: e.label, detail: e.state === "waiting" ? "waiting for your approval" : e.state, at: e.at, tone: e.state }]
      : e.type === "assistant" && e.text ? [{ key: "m" + e.seq, label: "Answer", detail: fmtTokens(e.usage?.output ?? 0) + " tokens", at: e.at, tone: "answer" }]
      : e.type === "user" ? [{ key: "u" + e.seq, label: e.context ? "Read the page" : "Your message", detail: e.context?.label ?? e.text.slice(0, 60), at: e.at, tone: "user" }] : [];
  });
}
