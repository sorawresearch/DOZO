import { isWorkbenchPath } from "./loginDestination";
import { guardLeave, openGuide, requestLeave, reviewDrafts } from "./navigationDecision";

type Entry = { url: URL; state: unknown; index?: number; key?: string };
type Navigation = EventTarget & {
  currentEntry?: { index: number; key: string };
  traverseTo?: (key: string) => { finished: Promise<unknown> };
};
const navigation = (window as Window & { navigation?: Navigation }).navigation;
const entry = (): Entry => ({
  url: new URL(location.href), state: history.state, key: navigation?.currentEntry?.key,
  index: navigation?.currentEntry?.index ?? history.state?.dozoPosition,
});
let publishing = false;
let here: Entry;

// Editors use replaceState for saved records. A fallback browser has no currententrychange
// event, so take a fresh snapshot when protection starts and when an editor changes its URL.
export function rememberDraftEntry() {
  if (!navigation) here = entry();
}

function publish(next: URL) {
  publishing = true;
  try {
    // A settings overlay replaces itself on departure. Back still returns to its underlying workspace.
    const replace = history.state?.dozoSettings === true;
    const state = navigation ? null : { dozoPosition: (entry().index ?? 0) + (replace ? 0 : 1) };
    if (replace) history.replaceState(state, "", next);
    else history.pushState(state, "", next);
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  } finally { publishing = false; }
}

export async function navigateInApp(url: string | URL, beforePush?: () => void) {
  const next = new URL(url, location.href);
  if (next.origin !== location.origin) { location.assign(next); return true; }
  const from = location.href;
  if (!await requestLeave(new CustomEvent("dozo:before-route", { cancelable: true, detail: next.href }))
      || location.href !== from) return false;
  beforePush?.();
  if (next.pathname.startsWith("/docs/")) openGuide(next);
  else if (next.hash === "#settings") window.dispatchEvent(new Event("dozo:open-settings"));
  else publish(next);
  return true;
}

// Stop direct hash changes before they take effect. For Back and Forward, canceling a
// navigate event can suppress a subsequent request in the same direction in Chromium.
// Capture the traversal before page readers, restore the original entry, then replay by key.
function guardHistory() {
  if (!navigation && entry().index === undefined) history.replaceState({ ...history.state, dozoPosition: 0 }, "");
  here = entry();
  window.addEventListener("dozo:studio-location", rememberDraftEntry);
  window.addEventListener("dozo:dataset-location", rememberDraftEntry);
  let replay: Entry | undefined;
  let restore: (() => void) | undefined;
  let skipHash = false;
  const matches = (target: Entry) => replay && replay.key === target.key && replay.index === target.index && replay.url.href === target.url.href;

  function resume(next: Entry) {
    const delta = next.index !== undefined && here.index !== undefined ? next.index - here.index : 0;
    if (!delta) { publish(next.url); return; }
    replay = next;
    if (next.key && navigation?.traverseTo) {
      void navigation.traverseTo(next.key).finished?.catch(() => {
        if (replay === next) replay = undefined;
      });
    } else history.go(delta);
  }

  navigation?.addEventListener("currententrychange", event => {
    if ((event as Event & { navigationType: string }).navigationType === "replace" || location.href === here.url.href)
      here = entry();
  });
  navigation?.addEventListener("navigate", event => {
    const { destination, navigationType } = event as Event & {
      destination: { url: string; sameDocument: boolean }; navigationType: string;
    };
    if (publishing || restore || !event.cancelable || !destination.sameDocument || navigationType !== "push") return;
    const target = new URL(destination.url);
    if (target.hash === "#settings" && history.state?.dozoSettings) { event.preventDefault(); return; }
    const answer = reviewDrafts(target);
    if (!answer) return;
    event.preventDefault();
    const from = location.href;
    void answer.then(ok => { if (ok && location.href === from) publish(target); });
  });

  // Native fragment links create entries without state in browsers without the Navigation API.
  // Give each one a position before a draft can make the return trip subject to confirmation.
  function positionedEntry() {
    if (!navigation && history.state?.dozoPosition === undefined && location.hash !== "#settings") {
      history.replaceState({ ...history.state, dozoPosition: (here.index ?? 0) + 1 }, "");
    }
    return entry();
  }
  window.addEventListener("popstate", event => {
    const next = positionedEntry();
    skipHash = false;
    if (restore) {
      event.stopImmediatePropagation();
      skipHash = true;
      // The editor may have replaced the address after arriving at this position.
      if (next.index === here.index) {
        here = next;
        restore();
        restore = undefined;
      }
      return;
    }
    // Legacy hashes are consumed by SettingsHost. Keep the workspace as the current entry.
    if (next.url.hash === "#settings") return;
    const decision = publishing || matches(next) ? null : reviewDrafts(next.url, here.url);
    replay = undefined;
    if (!decision) { here = next; return; }
    event.stopImmediatePropagation();
    skipHash = true;
    const delta = here.index !== undefined && next.index !== undefined ? here.index - next.index : 0;
    const restored = new Promise<void>(done => {
      if (delta) { restore = done; history.go(delta); }
      else { history.replaceState(here.state, "", here.url); done(); }
    });
    void Promise.all([decision, restored]).then(([ok]) => { if (ok) resume(next); });
  }, true);
  window.addEventListener("hashchange", event => {
    if (skipHash) { event.stopImmediatePropagation(); skipHash = false; }
    else if (!navigation && location.hash !== "#settings") here = positionedEntry();
  }, true);
}

// Keep ordinary workbench links inside one document. Downloads, separate windows,
// fragment anchors in documents and links to external sites retain browser behavior.
export function installAppNavigation() {
  window.addEventListener("dozo:before-route", guardLeave);
  window.addEventListener("dozo:before-account-change", guardLeave);
  guardHistory();
  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (!link || link.hasAttribute("download")) return;
    const target = link.getAttribute("target");
    if (target && target !== "_self" && !(target === "_top" && window === window.top)) return;
    // HTML and SVG anchors expose their href properties with different browser types.
    const next = new URL(link.getAttribute("href")!, location.href);
    if (next.origin !== location.origin || next.searchParams.has("panel") || new URLSearchParams(location.search).has("panel")) return;
    if (!next.pathname.startsWith("/docs/") && (!isWorkbenchPath(next.pathname) || !next.hash)) return;
    if (next.href === location.href) { event.preventDefault(); return; }
    event.preventDefault();
    navigateInApp(next);
  });
}
