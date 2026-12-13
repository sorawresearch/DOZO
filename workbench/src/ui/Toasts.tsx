// Toasts: short notices stacked at the top right of the window, for action results and errors that are not tied to
// one panel, plus the shared "Data updates delayed" notice. ToastProvider, mounted once around the signed-in
// application in main.tsx, owns the stack; any component pushes with useToast(). The delayed-data notice reads the
// readDelay store in catalogReads.ts, which the shared response cache feeds; nothing here calls the server.
// Lifetime and stack size come from the site profile: site.ui.notice_duration_ms (1000 to 3600000 ms, 6000 by
// default) and site.ui.notice_stack_limit (1 to 10 toasts, 3 by default).
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { readDelay } from "../catalogReads";
import { site } from "../site";
import { Icon, type IconName } from "./Icon";
import { Time } from "./time";
import type { Tone } from "./index";

/**
 * One toast.
 * - `tone`: the icon and color, "neutral" by default. A danger toast is announced at once (role alert), sorts above
 *   the others, and replaces an identical danger toast (same title, and the same body and action by identity)
 *   instead of stacking a copy. Every other tone is announced politely (role status).
 * - `title`: one short line, e.g. "Checkpoint saved".
 * - `body`: optional detail under the title.
 * - `action`: one text button, such as Open; a click runs `onClick` and dismisses the toast.
 */
export type ToastMessage = {
  tone?: Tone;
  title: string;
  body?: ReactNode;
  action?: { label: string; onClick: () => void };
};
// A toast in the stack, with the id that dismisses it.
type Notice = ToastMessage & { id: number };
// The push function. Without a provider it does nothing.
const ToastContext = createContext<(message: ToastMessage) => () => void>(() => () => {});
/**
 * The function that pushes a toast. It returns a function that dismisses that toast early, for example when the
 * work it reports is over. Keep action errors in toasts and retry controls in their panel.
 * @example
 *   const toast = useToast();
 *   toast({ tone: "danger", title: "Rename failed", body: message });
 */
export const useToast = () => useContext(ToastContext);

// The icon each tone shows, so a toast's state reads without its color.
const icons: Record<Tone, IconName> = {
  neutral: "info", accent: "running", success: "ok", warn: "warn", danger: "fail", info: "info",
};

/**
 * One toast with its own countdown: it dismisses itself after site.ui.notice_duration_ms and shows the seconds left.
 * The countdown pauses while the pointer is over the toast or focus is inside it, and resumes with the time that was
 * left, so neither a reader nor a keyboard user loses it midway. The seconds are aria-hidden.
 */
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
      // Wake when the shown number next drops, not on every frame.
      timer = setTimeout(tick, Math.ceil(ms - (secondsLeft - 1) * 1000));
    };
    tick();
    // A pause keeps the time left for the next run of this effect.
    return () => { clearTimeout(timer); remaining.current = Math.max(0, end - performance.now()); };
  }, [paused, dismiss, item.id]);

  return <div className={"toast tone-" + (item.tone ?? "neutral")}
    role={item.tone === "danger" ? "alert" : "status"}
    onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
    onFocusCapture={() => setFocus(true)}
    onBlurCapture={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(false); }}>
    <Icon name={icons[item.tone ?? "neutral"]} size={16} />
    <div className="toast-body"><strong>{item.title}</strong>{item.body && <span>{item.body}</span>}</div>
    {item.action && <button type="button" className="text-btn" onClick={() => {
      item.action!.onClick(); dismiss(item.id);
    }}>{item.action.label}</button>}
    <span className="toast-countdown" aria-hidden="true" title={paused ? "Countdown paused" : "Time until dismissal"}>{seconds}s</span>
    <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(item.id)}><Icon name="close" size={14}/></button>
  </div>;
}

/**
 * The shared "Data updates delayed" toast: which data is late, when the last good response arrived (`lastRead`, in
 * ms since the epoch, shown in the shared time format), and Retry now and Dismiss. It has no timer: it stays until
 * the reads recover or the operator dismisses it, and a dismissal holds until that outage ends.
 */
function CatalogNotice({ delayed }: { delayed: NonNullable<ReturnType<typeof readDelay.current>> }) {
  return <div className="toast tone-warn" role="status" aria-label="Data connection">
    <Icon name="warn" size={16} />
    <div className="toast-body"><strong>Data updates delayed</strong><span>{delayed.labels}. {delayed.lastRead !== null
      ? <>Last received <Time at={delayed.lastRead / 1000} style="time-seconds" />. </>
      : null}Reconnecting…</span></div>
    <button type="button" className="text-btn" onClick={readDelay.retry}>Retry now</button>
    <button type="button" className="icon-btn" aria-label="Dismiss connection notice" onClick={readDelay.dismiss}><Icon name="close" size={14} /></button>
  </div>;
}

// Modal dialogs make the rest of the document inert. Move the same stack into
// the front dialog so notices stay visible and their timers survive opening and closing it.
// The stack is one element, labeled "Notifications", appended to the body. While something shows (`active`), it
// moves into the modal dialog that holds focus, else the last one opened, and back to the body when none is open;
// a MutationObserver re-places it whenever a dialog opens or closes. Moving the element keeps its toasts mounted.
function NoticeStack({ children, active }: { children: ReactNode; active: boolean }) {
  const [stack] = useState(() => {
    const node = document.createElement("div");
    node.className = "toast-stack";
    node.setAttribute("aria-label", "Notifications");
    return node;
  });
  useLayoutEffect(() => {
    document.body.append(stack);
    return () => stack.remove();
  }, [stack]);
  useLayoutEffect(() => {
    if (!active) return;
    function place() {
      const target = document.activeElement?.closest("dialog:modal")
        ?? Array.from(document.querySelectorAll("dialog:modal")).at(-1) ?? document.body;
      if (target !== stack.parentElement) target.append(stack);
    }
    place();
    const observer = new MutationObserver(changes => {
      if (!stack.isConnected || changes.some(change => change.type === "attributes" && change.target instanceof HTMLDialogElement)) place();
    });
    observer.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ["open"]});
    return () => {
      observer.disconnect();
      if (stack.parentElement !== document.body) document.body.append(stack);
    };
  }, [active, stack]);
  return createPortal(children, stack);
}

// A workspace change remounts the signed-in application with a new provider. A notice queued before
// the change is shown when the target workspace mounts; the returned function withdraws it if the change is canceled.
const carried = new Map<ToastMessage, string>();
/**
 * Queue a toast for the destination workspace, for work that ends in a workspace change
 * (notifications/api.ts opens a notification from another workspace this way). Returns a function that withdraws
 * the toast if the change is canceled before a provider shows it.
 */
export function carryNotice(workspace: string, message: ToastMessage) {
  carried.set(message, workspace);
  return () => { carried.delete(message); };
}

/**
 * Owns the toast stack for everything inside it and provides useToast. Toasts show newest first with danger toasts
 * above the rest, at most site.ui.notice_stack_limit at once: a push past the limit drops the lowest one, the
 * oldest routine toast before any danger toast. While the delayed-data notice shows, it takes the last place unless
 * danger toasts fill every place; a toast pushed out of view by it waits, without counting down, until it goes.
 * On mount it shows any toasts queued with carryNotice.
 */
export function ToastProvider({ children, workspace }: { children: ReactNode; workspace: string | null }) {
  const [items, setItems] = useState<Notice[]>([]);
  const delayed = useSyncExternalStore(readDelay.subscribe, readDelay.current);
  const limit = site.ui.notice_stack_limit;
  const next = useRef(0);
  const dismiss = useCallback((id: number) => setItems((all) => all.filter((n) => n.id !== id)), []);
  const push = useCallback((message: ToastMessage) => {
    const id = ++next.current;
    setItems(all => {
      // Repeated failures renew one notice. Keep actionable errors above routine updates.
      const rest = message.tone === "danger" ? all.filter(n =>
        n.tone !== "danger" || n.title !== message.title || n.body !== message.body || n.action !== message.action) : all;
      return [{ ...message, id }, ...rest]
        .sort((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger")).slice(0, limit);
    });
    return () => dismiss(id);
  }, [dismiss, limit]);
  useEffect(() => {
    for (const [message, target] of carried) {
      if (target !== workspace) continue;
      carried.delete(message);
      push(message);
    }
  }, [push, workspace]);
  const showDelay = delayed && items.filter(n => n.tone === "danger").length < limit;
  const visible = items.slice(0, limit - (showDelay ? 1 : 0));
  return <ToastContext.Provider value={push}>
    {children}
    <NoticeStack active={!!delayed || !!items.length}>
      {visible.map(item => <TimedNotice key={item.id} item={item} dismiss={dismiss} />)}
      {showDelay && <CatalogNotice delayed={delayed} />}
    </NoticeStack>
  </ToastContext.Provider>;
}
