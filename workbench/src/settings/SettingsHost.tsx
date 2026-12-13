// The dialog has its own history entry. The active workspace and drafts stay mounted underneath it.
import React, { useEffect, useRef, useState } from "react";
const SettingsPage = React.lazy(() => import("./SettingsPage"));
export const closeSettingsEvent = "dozo:close-settings";

const openEvent = "dozo:open-settings";
const marked = () => history.state?.dozoSettings === true;
export type EntrySection = "viewer" | "devices" | "components";
const entrySection = (value: unknown): EntrySection => value === "devices" || value === "components" ? value : "viewer";
const pushDialog = (section: EntrySection = "viewer") => history.pushState({
  ...history.state, dozoPosition: (history.state?.dozoPosition ?? 0) + 1,
  dozoSettings: true, dozoSettingsSection: section,
}, "", location.href);
export const openSettings = (section: EntrySection = "viewer") => window.dispatchEvent(new CustomEvent(openEvent,{detail:section}));

export function normalizeSettingsLink(previous?: string) {
  if (location.hash !== "#settings") return;
  if (previous && new URL(previous).origin === location.origin) {
    // An in-document legacy link already added a history entry above its workspace.
    history.replaceState({ ...history.state, dozoSettings: true }, "", previous);
    return;
  }
  const url = new URL(location.href);
  const query = url.searchParams;
  if (query.has("job") || query.has("view") || query.has("chart")) url.hash = "training";
  else if (query.has("version")) url.hash = "data";
  else if (query.has("studio") || query.has("scene") || query.has("sceneRun")) url.hash = "simulation";
  else url.hash = "home";
  // A legacy bookmark needs two distinct positions even before the navigation guard mounts.
  history.replaceState({ ...history.state, dozoPosition: history.state?.dozoPosition ?? 0 }, "", url);
  pushDialog();
}

export function SettingsHost() {
  const [open, setOpen] = useState(marked);
  const [section, setSection] = useState<EntrySection>(entrySection(history.state?.dozoSettingsSection));
  const shown = useRef(open);
  const origin = useRef(location.href);
  const closing = useRef(false);
  const focus = useRef<HTMLElement | null>(null);
  const scroll = useRef([window.scrollX, window.scrollY]);
  useEffect(() => {
    const show = (event?: Event) => {
      if (shown.current) return;
      origin.current = location.href;
      scroll.current = [window.scrollX, window.scrollY];
      focus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const next = entrySection(event instanceof CustomEvent ? event.detail : history.state?.dozoSettingsSection);
      setSection(next);
      if (!marked()) pushDialog(next);
      shown.current = true;
      setOpen(true);
    };
    const traverse = (event: Event) => {
      // Do not deliver overlay-only history entries to page readers. A page may have
      // canonicalized its query with replaceState while keeping an unsaved editor mounted.
      if (location.hash === "#settings") {
        event.stopImmediatePropagation();
        if (shown.current) {
          if (event instanceof HashChangeEvent) history.back();
          return;
        }
        if (!(event instanceof HashChangeEvent)) return;
        normalizeSettingsLink(event.oldURL);
      }
      if (!shown.current) {
        if (closing.current) {
          closing.current = false;
          if (location.href === origin.current) { event.stopImmediatePropagation(); return; }
        }
        if (marked()) { event.stopImmediatePropagation(); show(); }
        return;
      }
      if (marked() && location.href === origin.current) { event.stopImmediatePropagation(); return; }
      if (!marked() && location.href === origin.current) {
        event.stopImmediatePropagation();
        const request = new Event(closeSettingsEvent, { cancelable: true });
        if (window.dispatchEvent(request)) {
          // Browser Back has already returned to the original, unmodified history entry.
          close();
        } else {
          history.forward();
        }
        return;
      }
      // A destination outside the overlay was already cleared by the shared draft guard.
      // Let the workspace consume this same popstate without a reload or a second prompt.
      shown.current = false;
      setOpen(false);
    };
    window.addEventListener(openEvent, show);
    window.addEventListener("popstate", traverse, true);
    window.addEventListener("hashchange", traverse, true);
    return () => {
      window.removeEventListener(openEvent, show);
      window.removeEventListener("popstate", traverse, true);
      window.removeEventListener("hashchange", traverse, true);
    };
  }, []);
  function close() {
    shown.current = false;
    setOpen(false);
    if (marked()) { closing.current = true; history.back(); }
    const target = focus.current?.isConnected ? focus.current : document.querySelector<HTMLElement>(".phone-bar button");
    target?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (!shown.current && location.href === origin.current)
        window.scrollTo(scroll.current[0], scroll.current[1]);
    });
  }
  if (!open) return null;
  return <React.Suspense fallback={null}><SettingsPage initialSection={section} close={close} /></React.Suspense>;
}
