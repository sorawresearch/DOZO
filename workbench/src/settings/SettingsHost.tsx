// The dialog has its own history entry. The active workspace and drafts stay mounted underneath it.
import { lazy, Suspense, useEffect, useRef, useState } from "react";

const SettingsPage = lazy(() => import("./SettingsPage"));
const openEvent = "dozo:open-settings";
export const closeSettingsEvent = "dozo:close-settings";
const marked = () => history.state?.dozoSettings === true;
export type EntrySection = "viewer" | "devices" | "components";
const entrySection = (value: unknown): EntrySection => value === "devices" || value === "components" ? value : "viewer";
const pushDialog = (section: EntrySection = "viewer") => history.pushState({ ...history.state, dozoSettings: true, dozoSettingsSection: section }, "", location.href);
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
  history.replaceState(history.state, "", url);
  pushDialog();
}

export function SettingsHost() {
  const [open, setOpen] = useState(marked);
  const [section, setSection] = useState<EntrySection>(entrySection(history.state?.dozoSettingsSection));
  const shown = useRef(open);
  const origin = useRef(location.href);
  const focus = useRef<HTMLElement | null>(null);
  const scroll = useRef([window.scrollX, window.scrollY]);
  const afterClose = useRef("");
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
      if (!shown.current) {
        if (location.hash === "#settings") {
          // popstate precedes hashchange for a same-document link. Only the latter
          // carries the exact old URL, including the current selection and query.
          event.stopImmediatePropagation();
          if (!(event instanceof HashChangeEvent)) return;
          normalizeSettingsLink(event.oldURL);
        }
        if (marked()) show();
        return;
      }
      if (marked() && location.href === origin.current) return;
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
      event.stopImmediatePropagation();
      afterClose.current = location.href !== origin.current ? location.href : "";
      // Reconstruct the overlay entry until the person either saves or confirms discard.
      history.replaceState(history.state, "", origin.current);
      pushDialog();
      window.dispatchEvent(new Event(closeSettingsEvent));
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
    const next = afterClose.current;
    afterClose.current = "";
    if (marked()) {
      if (next) window.addEventListener("popstate", () => location.assign(next), { once: true });
      history.back();
    }
    const target = focus.current?.isConnected ? focus.current : document.querySelector<HTMLElement>(".phone-bar button");
    target?.focus({ preventScroll: true });
    if (!next) requestAnimationFrame(() => {
      if (!shown.current && location.href === origin.current)
        window.scrollTo(scroll.current[0], scroll.current[1]);
    });
  }
  if (!open) return null;
  return <Suspense fallback={null}><SettingsPage initialSection={section} close={close} keepEditing={() => { afterClose.current = ""; }} /></Suspense>;
}
