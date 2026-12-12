// Viewer preferences: the workcell clock and notices. They live in this browser only.
import { useEffect, useState } from "react";
import { loadSetting } from "../data";

export type Preferences = {
  clock: "utc" | "local";
  /** Which checkpoint, benchmark and device changes raise a toast in this browser. See RunNotices.tsx.
   *  Finished runs, machines and reviews are account notifications with their own preferences. */
  notices: Notices;
};
export type Notices = { checkpoints: boolean; devices: boolean; tasks: boolean };
const noticeDefaults: Notices = { checkpoints: false, devices: true, tasks: false };
const key = "dozo.preferences";
const event = "dozo-preferences";

function sanitize(value: Partial<Preferences> | null): Preferences {
  return {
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

export function getPreferences() {
  return current;
}
export function setPreferences(next: Partial<Preferences>, persist = true) {
  const value = sanitize({ ...current, ...next });
  if (persist) localStorage.setItem(key, JSON.stringify(value));
  current = value;
  window.dispatchEvent(new CustomEvent(event, { detail: current }));
}
/** Compare the stored values, including changes from another tab whose event is still queued. */
export function savePreferences(expected: Preferences, next: Preferences) {
  const stored = sanitize(loadSetting<Partial<Preferences> | null>(key, null));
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
