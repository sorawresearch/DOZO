// The conversation used by both the full page and the window: transcript, composer, approvals.
import { submissionScope } from "../auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast, Banner, Icon } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { ModelButton, ModelNotice, type ModelHost } from "./ModelMenu";
import type { Picker } from "./useComposerPopover";
import { ra, useConversation, useSources, type PageContext, type RAEvent, type Settings } from "./raApi";
import { choiceReason, modelName, needsSources } from "./models";
import { fmtTokens, Transcript } from "./render";
export { fmtTokens };

type ModelSettings = Pick<Settings, "personal">;

// Unsent text per account, workspace, place and conversation. It survives a reload and ends with the tab.
function readDraft(key: string) {
  try { return sessionStorage.getItem(key) ?? ""; } catch { return ""; }
}
function writeDraft(key: string, text: string) {
  try { if (text) sessionStorage.setItem(key, text); else sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}
const draftKey = (place: string, id: string | null) => ["dozo.ra.draft", ...submissionScope(), place, id ?? "new"].join(":");
// Drafts end with the account that wrote them: signing out or switching accounts in this tab removes them.
let draftAccount = submissionScope()[0], accountEpoch = 0;
addEventListener("dozo:session-changed", () => {
  if (draftAccount !== submissionScope()[0]) {
    draftAccount = submissionScope()[0];
    accountEpoch++;
  }
  const own = "dozo.ra.draft:" + submissionScope()[0] + ":";
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith("dozo.ra.draft:") && !key.startsWith(own)) sessionStorage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
});

/** The message field. Send says why it cannot send; pressing it anyway shows the reason under the field. */
export function Composer({ blocked, running, canStop, onSend, onStop, placeholder, autoFocus, extra, draftKey }: {
  /** Why a message cannot be sent now, or null. */
  blocked: string | null; running: boolean; canStop: boolean; onSend: (text: string) => Promise<boolean>; onStop: () => void;
  placeholder: string; autoFocus?: boolean; extra?: React.ReactNode; draftKey: string;
}) {
  const [text, setText] = useState(() => readDraft(draftKey));
  const [shownKey, setShownKey] = useState(draftKey);
  // Set by a blocked send. The line under the field shows the current reason until the block ends or the text changes.
  const [said, setSaid] = useState(false);
  if (shownKey !== draftKey) { setShownKey(draftKey); setText(readDraft(draftKey)); setSaid(false); }
  const latest = useRef(text), shownNow = useRef(draftKey);
  latest.current = text; shownNow.current = draftKey;
  const ref = useRef<HTMLTextAreaElement>(null);
  const edit = (next: string, key = draftKey) => { setText(next); writeDraft(key, next); setSaid(false); };
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  useEffect(() => {
    const fill = (e: Event) => { edit((e as CustomEvent<string>).detail); ref.current?.focus(); };
    addEventListener("ra-idea", fill);
    return () => removeEventListener("ra-idea", fill);
  });
  useEffect(() => {
    const el = ref.current;
    if (el) { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 220) + "px"; }
  }, [text]);
  const why = blocked ?? (text.trim() ? null : "Type a message.");
  if (said && !why) setSaid(false);
  const send = async () => {
    if (!text.trim()) return;
    if (why) { setSaid(true); return; }
    const key = draftKey, sent = text, epoch = accountEpoch;
    edit("");
    // A refused message returns ahead of anything typed since.
    if (await onSend(sent.trim())) return;
    if (epoch !== accountEpoch) return;
    const mounted = ref.current && shownNow.current === key;
    const current = mounted ? latest.current : readDraft(key);
    const restored = current.trim() ? sent + "\n\n" + current : sent;
    if (mounted) edit(restored);
    else writeDraft(key, restored);
  };
  return <form className="ra-composer" onSubmit={e => { e.preventDefault(); void send(); }}>
    <div className="ra-message-field">
      <textarea ref={ref} rows={1} value={text} placeholder={placeholder} aria-label="Message"
        onChange={e => edit(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      <div className="ra-composer-actions">
        {extra}
        {running ? <button type="button" className="ra-send stop" aria-label="Stop" title="Stop" disabled={!canStop} onClick={onStop}><Icon name="stop" size={16} /></button>
          : <button type="submit" className="ra-send" aria-label="Send" title={why ?? "Send · Enter"} aria-disabled={!!why || undefined}><Icon name="send" size={17} stroke={2} /></button>}
      </div>
    </div>
    {said && why && <p className="ra-send-why" role="status">{why}</p>}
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
  const sources = useSources(!!provider && !!model?.settings && needsSources(model.settings, provider));
  const convo = shared ?? own;
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<Picker>(null);
  const toast = useToast();
  const follow = useRef(true);
  const scroller = useRef<HTMLDivElement>(null);
  const locked = readOnly || !settings || !!convo.error || (!!id && !convo.session);
  const canSend = !locked && !picker && !!model?.settings && !model.saving &&
    !choiceReason(model.settings, sources.sources, model.personal.values.models[place]);
  const running = convo.state === "running" || busy;
  const lastSeq = convo.events.length ? convo.events[convo.events.length - 1].seq : 0;
  useEffect(() => {
    // Start at the introduction. Only an existing transcript follows its last message.
    if (!id) return;
    const el = scroller.current;
    if (el && (follow.current || el.scrollHeight - el.scrollTop - el.clientHeight < 240)) el.scrollTop = el.scrollHeight;
    follow.current = false;
  }, [id, lastSeq, convo.partial?.text, convo.partial?.thinking]);
  useEffect(() => {
    const el = scroller.current;
    if (!id || !el) return;
    // Follow a growing draft only if the last message was already visible.
    let height = el.clientHeight;
    const resize = new ResizeObserver(() => {
      if (el.clientHeight < height && el.scrollHeight - el.scrollTop - height <= 2) el.scrollTop = el.scrollHeight;
      height = el.clientHeight;
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [id]);
  useEffect(() => { if (convo.state !== "running") onChanged?.(); }, [convo.state]);

  // The account owns a submitted turn. Only its original pane may follow the new conversation.
  async function submit(input: string | { seq: number }) {
    if (!canSend) return false;
    const pane = scroller.current;
    const scope = submissionScope();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const sameScope = () => submissionScope().every((value, i) => value === scope[i]);
    window.addEventListener("dozo:session-changed", cancel);
    try {
      const { signal } = controller;
      let sid = id, text: string, page: PageContext | null = null;
      if (typeof input === "string") {
        setBusy(true);
        follow.current = true;
        text = input;
        page = context();
        sid ??= (await ra.create(text.slice(0, 80), place === "window" ? "window" : "page", signal)).id;
      } else {
        if (!id) return false;
        const branch = await ra.fork(id, input.seq, signal);
        sid = branch.session.id;
        text = branch.text;
      }
      if (signal.aborted || !sameScope()) return false;
      await ra.send(sid, text, place, page, signal);
      if (signal.aborted || !sameScope()) return true;
      if (pane?.isConnected && pane === scroller.current) {
        if (sid === id) convo.refresh();
        else {
          // Text typed while a new conversation was created moves with it.
          const typed = id ? "" : readDraft(draftKey(place, null));
          if (typed) { writeDraft(draftKey(place, sid), typed); writeDraft(draftKey(place, null), ""); }
          onCreated(sid);
        }
      }
      onChanged?.();
      return true;
    } catch (cause) {
      if (sameScope()) toast({ tone: "danger", title: controller.signal.aborted
        ? "Your session changed. Check the conversation before sending again."
        : cause instanceof Error ? cause.message : "The message could not be sent." });
      return false;
    } finally {
      window.removeEventListener("dozo:session-changed", cancel);
      if (typeof input === "string") setBusy(false);
    }
  }
  async function decide(approval: string, decision: "approve" | "deny") {
    if (!id || locked) return;
    try { await ra.decide(id, approval, decision); } catch (cause) { toast({ tone: "danger", title: cause instanceof Error ? cause.message : "The answer was not recorded." }); }
  }
  const turnRunning = convo.state === "running";
  const modelReason = model?.settings ? choiceReason(model.settings, sources.sources, model.personal.values.models[place]) : null;
  const blocked = readOnly ? "This conversation is read only."
    : !settings ? "Loading assistant settings…"
    : !!id && !convo.session ? "Opening the conversation…"
    : convo.error ? "Retry reading the conversation first."
    : busy ? "Sending…"
    : turnRunning && convo.events.some((e, n) => n >= convo.liveFrom && e.type === "approval" && e.state === "waiting") ? "Answer the approval above first."
    : turnRunning ? "Wait for the reply, or stop it."
    : !model?.settings ? "Loading models…"
    : model.saving ? "Saving the model…"
    : modelReason === "Checking model status" ? "Checking the model…"
    : modelReason ? "Choose a model first."
    : picker ? "Close the menu first."
    : null;
  const fresh = !id && !busy;
  const known = model?.settings ?? null;
  const nameOf = useCallback((provider: string, name: string) => modelName(known, sources.sources, { provider, model: name }), [known, sources.sources]);
  return <div className={"ra-conversation" + (compact ? " compact" : "") + (fresh && !compact ? " new" : "")}>
    <div className="ra-scroll" ref={scroller}>
      {fresh ? empty : convo.pending ? <LoadingState label="Opening conversation…" /> : <Transcript figure={settings?.personal.values.launcher.mark} events={convo.events} liveFrom={convo.liveFrom} partial={convo.partial} running={running} compact={compact}
        nameOf={compact ? undefined : nameOf} onExpand={onExpand} onDecide={locked ? undefined : (a, d) => void decide(a, d)} onFork={compact || !canSend ? undefined : seq => void submit({ seq })} />}
    </div>
    {convo.error && <Banner tone="warn" action={<button className="btn sm" onClick={convo.refresh}>Retry</button>}>{convo.session && "Showing the last verified conversation. "}{convo.error}</Banner>}
    <Composer blocked={blocked} running={turnRunning} canStop={!busy && !locked} onSend={submit} onStop={() => id && void ra.stop(id)} autoFocus={autoFocus ?? !compact}
      draftKey={draftKey(place, id)}
      placeholder={compact ? "Ask about this page…" : "Ask, or give a task"}
      extra={model && <ModelButton host={model} sources={sources} picker={picker} setPicker={setPicker} running={turnRunning}
        events={id && (convo.pending || !convo.session) ? null : convo.events} />} />
    {model && <ModelNotice choosing={picker === "model"} host={model} sources={sources} />}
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
