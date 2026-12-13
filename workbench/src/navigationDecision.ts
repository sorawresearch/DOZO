import { isWorkbenchPath } from "./loginDestination";

/** Leave requests are synchronous browser events. A dirty editor can defer the caller's next step. */
type LeaveEvent = Event & { defer?: (decision: Promise<boolean>) => void };

export async function requestLeave(event: LeaveEvent) {
  let answer: Promise<boolean> | undefined;
  event.defer = decision => { answer = decision; };
  return window.dispatchEvent(event) && (answer ?? true);
}

export const requestAccountChange = () => requestLeave(new Event("dozo:before-account-change", { cancelable: true }));

type Draft = { message: string; busy: boolean; stays?: (next: URL, current: URL) => boolean };
const drafts = new Set<Draft>();
export type Decision = { messages: string[]; finish: (accepted: boolean) => void };
let pending: Decision | null = null;
let render: ((decision: Decision | null) => void) | undefined;
let approvedUnload = false;

// Only a real document exit needs the browser safeguard. A guide link was reviewed in the app.
function unload(event: BeforeUnloadEvent) {
  if (approvedUnload) { approvedUnload = false; return; }
  event.preventDefault();
  event.returnValue = "";
}

export function openGuide(url: URL) {
  approvedUnload = true;
  try { location.assign(url); }
  finally { approvedUnload = false; }
}

const cancelPending = () => pending?.finish(false);

export function showDecisions(show: (decision: Decision | null) => void) {
  render = show;
  window.addEventListener("dozo:session-changed", cancelPending);
  return () => {
    render = undefined;
    window.removeEventListener("dozo:session-changed", cancelPending);
    cancelPending();
  };
}

export function askToDiscard(...messages: string[]) {
  if (pending || !render) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const decision: Decision = { messages, finish(accepted) {
      if (pending !== decision) return;
      pending = null;
      render?.(null);
      resolve(accepted);
    } };
    pending = decision;
    render?.(decision);
  });
}

export function protectDraft(draft: Draft) {
  cancelPending();
  drafts.add(draft);
  window.addEventListener("beforeunload", unload);
  return () => {
    if (!drafts.delete(draft)) return;
    if (!drafts.size) window.removeEventListener("beforeunload", unload);
    // A saved, replaced or unmounted draft invalidates any choice made against its old state.
    cancelPending();
  };
}

/** Null means the action can proceed immediately. Never reuse a decision for another destination. */
export function reviewDrafts(next?: URL, current = new URL(location.href)) {
  if (pending) return Promise.resolve(false);
  if (next && isWorkbenchPath(next.pathname) && (next.href === current.href || next.hash === "#settings")) return null;
  const leaving = [...drafts].filter(draft => !next || !isWorkbenchPath(next.pathname) || !draft.stays?.(next, current));
  if (leaving.some(draft => draft.busy)) return Promise.resolve(false);
  return leaving.length ? askToDiscard(...leaving.map(draft => draft.message)) : null;
}

export function guardLeave(event: LeaveEvent) {
  const decision = reviewDrafts(event instanceof CustomEvent ? new URL(event.detail) : undefined);
  if (!decision) return;
  if (event.defer) event.defer(decision);
  else event.preventDefault();
}
