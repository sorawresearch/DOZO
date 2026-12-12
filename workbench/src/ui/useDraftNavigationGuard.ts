import { useEffect } from "react";

/** Keep a dirty editor mounted until the operator accepts the change of context. */
export function useDraftNavigationGuard(
  dirty: boolean, message: string, staysInEditor?: (next: URL, current: URL) => boolean,
) {
  useEffect(() => {
    if (!dirty) return;
    const original = new URL(location.href);
    const originalState = history.state;
    const confirmDiscard = () => window.confirm(message);
    const leaves = (next: URL) => next.href !== original.href && !staysInEditor?.(next, original);
    const navigation = (window as Window & {navigation?: EventTarget & {currentEntry?: {index: number}}}).navigation;
    const originalIndex = navigation?.currentEntry?.index;
    let approved = "";
    let restoring = false;
    function request(event: Event, next: URL) {
      if (!leaves(next)) return;
      if (!confirmDiscard()) event.preventDefault();
      else approved = next.href;
    }
    const beforeRoute = (event: Event) => request(event, new URL((event as CustomEvent<string>).detail));
    const beforeAccountChange = (event: Event) => { if (!confirmDiscard()) event.preventDefault(); };
    const unload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    function navigate(event: Event) {
      const nav = event as Event & {destination: {url: string; sameDocument: boolean}; navigationType: string};
      if (!event.cancelable || !nav.destination.sameDocument || nav.navigationType === "replace") return;
      const next = new URL(nav.destination.url);
      if (approved !== next.href) request(event, next);
    }
    function traverse(event: Event) {
      if (restoring) {
        if (location.href === original.href) restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      const next = new URL(location.href);
      if (!leaves(next)) return;
      if (approved === next.href) { approved = ""; return; }
      // Some browsers do not expose a cancellable navigate event for Back.
      if (confirmDiscard()) return;
      event.stopImmediatePropagation();
      const index = navigation?.currentEntry?.index;
      if (index !== undefined && originalIndex !== undefined && index !== originalIndex) {
        restoring = true;
        history.go(originalIndex - index);
      } else {
        history.pushState(originalState, "", original);
      }
    }
    window.addEventListener("dozo:before-route", beforeRoute);
    window.addEventListener("dozo:before-account-change", beforeAccountChange);
    window.addEventListener("beforeunload", unload);
    const hash = (event: Event) => { if (restoring) event.stopImmediatePropagation(); };
    window.addEventListener("popstate", traverse, true);
    window.addEventListener("hashchange", hash, true);
    navigation?.addEventListener("navigate", navigate);
    return () => {
      window.removeEventListener("dozo:before-route", beforeRoute);
      window.removeEventListener("dozo:before-account-change", beforeAccountChange);
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("popstate", traverse, true);
      window.removeEventListener("hashchange", hash, true);
      navigation?.removeEventListener("navigate", navigate);
    };
  }, [dirty, message, staysInEditor]);
}
