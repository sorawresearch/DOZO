// Viewer preferences: theme, density and the workcell clock. They live in this browser only.
import { useEffect, useState } from "react";
import { loadSetting } from "../data";

export type Preferences = {
  theme: "ink" | "paper" | "system";
  density: "compact" | "comfortable";
  clock: "utc" | "local";
  /** Which checkpoint, benchmark and device changes raise a toast in this browser. See RunNotices.tsx.
   *  Finished runs, machines and reviews are account notifications with their own preferences. */
  notices: Notices;
};
export type Notices = { checkpoints: boolean; devices: boolean; tasks: boolean };
const noticeDefaults: Notices = { checkpoints: false, devices: true, tasks: false };
const key = "dozo.preferences";
const fallback: Preferences = { theme: "ink", density: "compact", clock: "utc", notices: noticeDefaults };
const event = "dozo-preferences";

function sanitize(value: Partial<Preferences> | null): Preferences {
  return {
    theme: value?.theme === "paper" || value?.theme === "system" ? value.theme : "ink",
    density: value?.density === "comfortable" ? "comfortable" : "compact",
    clock: value?.clock === "local" ? "local" : "utc",
    notices: Object.fromEntries(
      Object.entries(noticeDefaults).map(([k, on]) => {
        const saved = (value?.notices as Partial<Notices> | undefined)?.[k as keyof Notices];
        return [k, typeof saved === "boolean" ? saved : on];
      }),
    ) as Notices,
  };
}
let current = sanitize(loadSetting<Partial<Preferences> | null>(key, null));
const light = window.matchMedia?.("(prefers-color-scheme: light)");

function apply() {
  const root = document.documentElement;
  const paper = current.theme === "paper" || (current.theme === "system" && !!light?.matches);
  root.dataset.theme = paper ? "paper" : "ink";
  root.dataset.density = current.density;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", paper ? "#f4f1ea" : "#100f0e");
}
apply();
light?.addEventListener("change", apply);

export function getPreferences() {
  return current;
}
export function setPreferences(next: Partial<Preferences>, persist = true) {
  const value = sanitize({ ...current, ...next });
  if (persist) localStorage.setItem(key, JSON.stringify(value));
  current = value;
  apply();
  window.dispatchEvent(new CustomEvent(event, { detail: current }));
}
/** Compare the stored values, including changes from another tab whose event is still queued. */
export function savePreferences(expected: Preferences, next: Preferences) {
  const stored = sanitize(JSON.parse(localStorage.getItem(key) ?? "null"));
  if (JSON.stringify(stored) !== JSON.stringify(expected)) {
    setPreferences(stored, false);
    throw new Error("Browser preferences changed in another tab. Reload the saved values to edit them.");
  }
  setPreferences(next);
}
window.addEventListener("storage", (message) => {
  if (message.key === key || message.key === null)
    setPreferences(sanitize(loadSetting<Partial<Preferences> | null>(key, null)), false);
});
export function usePreferences(): [Preferences, (next: Partial<Preferences>) => void] {
  const [value, setValue] = useState(current);
  useEffect(() => {
    const changed = () => setValue(current);
    window.addEventListener(event, changed);
    return () => window.removeEventListener(event, changed);
  }, []);
  return [value, setPreferences];
}
