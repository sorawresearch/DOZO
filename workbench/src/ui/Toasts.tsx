import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { readDelay } from "../catalogReads";
import { site } from "../site";
import { Icon, type IconName } from "./Icon";
import type { Tone } from "./index";

export type ToastMessage = {
  tone?: Tone;
  title: string;
  body?: ReactNode;
  action?: { label: string; onClick: () => void };
};
type Notice = ToastMessage & { id: number };
const ToastContext = createContext<(message: ToastMessage) => () => void>(() => () => {});
export const useToast = () => useContext(ToastContext);

const icons: Record<Tone, IconName> = {
  neutral: "info", accent: "running", success: "ok", warn: "warn", danger: "fail", info: "info",
};

function TimedNotice({ item, dismiss }: { item: Notice; dismiss: (id: number) => void }) {
  const [hover, setHover] = useState(false), [focus, setFocus] = useState(false);
  const remaining = useRef(site.ui.notice_duration_ms);
  const [seconds, showSeconds] = useState(Math.ceil(remaining.current / 1000));
  const paused = hover || focus;
  useEffect(() => {
    if (paused) return;
    const end = performance.now() + remaining.current;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const ms = end - performance.now();
      if (ms <= 0) { dismiss(item.id); return; }
      const secondsLeft = Math.ceil(ms / 1000);
      showSeconds(secondsLeft);
      timer = setTimeout(tick, Math.ceil(ms - (secondsLeft - 1) * 1000));
    };
    tick();
    return () => { clearTimeout(timer); remaining.current = Math.max(0, end - performance.now()); };
  }, [paused, dismiss, item.id]);

  return <div className={"toast tone-" + (item.tone ?? "neutral")}
    role={item.tone === "danger" ? "alert" : "status"}
    onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
    onFocusCapture={() => setFocus(true)}
    onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false); }}>
    <Icon name={icons[item.tone ?? "neutral"]} size={16} />
    <div className="toast-body"><strong>{item.title}</strong>{item.body && <span>{item.body}</span>}</div>
    {item.action && <button className="text-btn" onClick={() => {
      item.action!.onClick(); dismiss(item.id);
    }}>{item.action.label}</button>}
    <span className="toast-countdown" aria-hidden="true" title={paused ? "Countdown paused" : "Time until dismissal"}>{seconds}s</span>
    <button className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(item.id)}><Icon name="close" size={14}/></button>
  </div>;
}

function CatalogNotice({ delayed }: { delayed: NonNullable<ReturnType<typeof readDelay.current>> }) {
  return <div className="toast tone-warn" role="status" aria-label="Data connection">
    <Icon name="warn" size={16} />
    <div className="toast-body"><strong>Data updates delayed</strong><span>{delayed.labels}. {delayed.lastRead !== null
      ? <>Last received <time dateTime={new Date(delayed.lastRead).toISOString()}>{new Date(delayed.lastRead).toLocaleTimeString()}</time>. </>
      : null}Reconnecting…</span></div>
    <button type="button" className="text-btn" onClick={readDelay.retry}>Retry now</button>
    <button type="button" className="icon-btn" aria-label="Dismiss connection notice" onClick={readDelay.dismiss}><Icon name="close" size={14} /></button>
  </div>;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Notice[]>([]);
  const delayed = useSyncExternalStore(readDelay.subscribe, readDelay.current);
  const slots = site.ui.notice_stack_limit - (delayed ? 1 : 0);
  const next = useRef(0);
  const dismiss = useCallback((id: number) => setItems((all) => all.filter((n) => n.id !== id)), []);
  const push = useCallback((message: ToastMessage) => {
    const id = ++next.current;
    setItems((all) => [...all, { ...message, id }].slice(-site.ui.notice_stack_limit));
    return () => dismiss(id);
  }, [dismiss]);
  return <ToastContext.Provider value={push}>
    {children}
    <div className="toast-stack" aria-label="Notifications">
      {delayed && <CatalogNotice delayed={delayed} />}
      {items.slice(Math.max(0, items.length - slots)).map((item) => <TimedNotice key={item.id} item={item} dismiss={dismiss} />)}
    </div>
  </ToastContext.Provider>;
}
