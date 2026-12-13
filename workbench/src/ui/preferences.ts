// Viewer preferences: the time zone of every time shown, and notices. They live in this browser only.
// They are stored in localStorage under `dozo.preferences`, so each origin keeps its own (the Simulation Computer
// and the Onboard Computer serve the workbench from different origins), and they never follow the account. The
// account's Home layout and notification settings are server-side and separate. Read by ui/time.tsx (`clock`)
// and ui/RunNotices.tsx (`notices`); edited in Settings → Preferences (time zone, saved through savePreferences)
// and on the Notifications page (the browser notice switches, applied at once).
import { useEffect, useState } from "react";
import { loadSetting } from "../data";

/** The browser's viewer preferences. Every field always has a valid value; see sanitize for the defaults. */
export type Preferences = {
  /** Settings → Time zone, for every time the workbench shows (ui/time.tsx). Stored as `clock` so saved choices carry over. */
  clock: "utc" | "local";
  /** Which checkpoint, benchmark and device changes raise a toast in this browser. See RunNotices.tsx.
   *  Finished runs, machines and reviews are account notifications with their own preferences. */
  notices: Notices;
};
/**
 * The browser notices RunNotices.tsx raises as toasts while the workbench is open:
 * - `checkpoints`: a training run saved its first checkpoint ("Checkpoint saved"). Off by default.
 * - `devices`: a camera or arm lost or regained its signal, after the confirmation samples the site profile
 *   asks for. On by default; shown only to accounts that may see the workcell.
 * - `tasks`: a benchmark task of a running evaluation finished its planned episodes ("Benchmark task scored").
 *   Off by default.
 */
export type Notices = { checkpoints: boolean; devices: boolean; tasks: boolean };
const noticeDefaults: Notices = { checkpoints: false, devices: true, tasks: false };
// The localStorage key, and the window event that tells every usePreferences hook in this tab about a change.
const key = "dozo.preferences";
const event = "dozo-preferences";

// A complete, valid value from whatever storage holds: anything but "local" is UTC, each notice takes its saved
// boolean or its default, and fields this version does not know (such as legacy theme and density) are dropped.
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
// The preferences in effect in this tab: read once when the module loads, replaced only by setPreferences.
let current = sanitize(loadSetting<Partial<Preferences> | null>(key, null));

/** The preferences in effect in this tab, without subscribing to changes. Components use usePreferences. */
export function getPreferences() {
  return current;
}
/**
 * Apply a change in this tab and notify every usePreferences hook; invalid values fall back to the defaults.
 * @param next The fields to change; the others keep their current values. `notices` is replaced as a whole, so pass
 *   every switch.
 * @param persist Write localStorage (the default). false applies a value that is already stored, such as one
 *   another tab saved, without writing it back.
 * It does not check for a concurrent change in another tab; an editor that must not overwrite one uses
 * savePreferences.
 */
export function setPreferences(next: Partial<Preferences>, persist = true) {
  const value = sanitize({ ...current, ...next });
  if (persist) localStorage.setItem(key, JSON.stringify(value));
  current = value;
  window.dispatchEvent(new CustomEvent(event, { detail: current }));
}
/**
 * Compare the stored values, including changes from another tab whose event is still queued.
 * Saves `next` only when what is stored still equals `expected`, the values the editor started from. Otherwise it
 * applies the stored values to this tab and throws, so Settings shows the message and its draft can be reloaded
 * instead of overwriting the other tab's change.
 * @throws Error with an operator-facing message when the stored values differ from `expected`.
 */
export function savePreferences(expected: Preferences, next: Preferences) {
  const stored = sanitize(loadSetting<Partial<Preferences> | null>(key, null));
  if (JSON.stringify(stored) !== JSON.stringify(expected)) {
    setPreferences(stored, false);
    throw new Error("Browser preferences changed in another tab. Reload the saved values to edit them.");
  }
  setPreferences(next);
}
// Another tab saved, or storage was cleared (key null): apply the stored values here without writing them back.
window.addEventListener("storage", (message) => {
  if (message.key === key || message.key === null)
    setPreferences(sanitize(loadSetting<Partial<Preferences> | null>(key, null)), false);
});
/**
 * The current preferences and a setter, like useState. The component re-renders whenever they change, in this tab
 * or another. The setter is setPreferences, which saves at once.
 */
export function usePreferences(): [Preferences, (next: Partial<Preferences>) => void] {
  const [value, setValue] = useState(current);
  useEffect(() => {
    const changed = () => setValue(current);
    window.addEventListener(event, changed);
    return () => window.removeEventListener(event, changed);
  }, []);
  return [value, setPreferences];
}
