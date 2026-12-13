// The account's notifications. RunNotices polls the list and publishes the summary here; the sidebar
// bell and the Notifications page read it. Preferences are per account and saved on the server.
import { useCallback, useSyncExternalStore } from "react";
import { readJson } from "../access/api";
import { navigateInApp } from "../appNavigation";
import { selectWorkspace, useAuth } from "../auth";
import { carryNotice, useToast, type Tone } from "../ui";

export type Kind = "finished" | "failed" | "machine" | "review";
export type Filter = "all" | "runs" | "compute" | "reviews";
export type Notification = {
  id: number; kind: Kind; filter: Exclude<Filter, "all">; tone: Tone; title: string; detail: string;
  workspace: string | null; workspace_name: string | null; href: string; resource: { type: string; id: string }; at: number; read: boolean;
  /** False when the linked record no longer exists. */
  available?: boolean; dismissed?: boolean;
};
export type Preferences = {
  kinds: Record<Kind, { app: boolean; browser: boolean }>;
  quiet_hours: { enabled: boolean; start: string; end: string };
};
export type Counts = Record<Filter, number>;
export type Listing = { items: Notification[]; next_after?: number | null; next_cursor?: string | null; counts: Counts; unread: Counts; latest: number; preferences: Preferences; revision: number };

export const kinds: [Kind, string][] = [
  ["finished", "Run, sweep or training finished"], ["failed", "Run failed or stopped"],
  ["machine", "Machine stopped answering or came back"], ["review", "Review requested"],
];
export const filters: [Filter, string][] = [["all", "All"], ["runs", "Runs"], ["compute", "Compute"], ["reviews", "Reviews"]];
export const notificationScope = (auth: { admin?: boolean; workspaces: { id: string }[] }) =>
  JSON.stringify([auth.admin, auth.workspaces.map(w => w.id).sort()]);
export const route = "/api/notifications";
/** Ask the poller to read now, for example after preferences change. */
export const refreshEvent = "dozo:notifications-refresh";
const action = { "Content-Type": "application/json", "X-Workcell-Action": "notifications" };

export const listNotifications = (query: Record<string, string | number> = {}, signal?: AbortSignal) => {
  const q = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  return readJson<Listing>(route + (q ? "?" + q : ""), { signal });
};
type Marked = Pick<Listing, "unread" | "counts" | "latest"> & { marked: number };
export const markRead = (body: { ids: number[]; read?: boolean } | { filter: Filter }) =>
  readJson<Marked>(route + "/read", { method: "POST", headers: action, body: JSON.stringify(body) });
export const dismiss = (ids: number[], dismissed: boolean) =>
  readJson<Marked>(route + "/dismiss", { method: "POST", headers: action, body: JSON.stringify({ ids, dismissed }) });
/** The account's delivery preferences, read on their own so the Preferences panels do not wait for the list. */
export const readPreferences = (signal?: AbortSignal) =>
  readJson<{ preferences: Preferences; revision: number }>(route + "/preferences", { signal });
export const savePreferences = (preferences: Preferences, revision: number) =>
  readJson<{ preferences: Preferences; revision: number }>(route + "/preferences", { method: "POST", headers: action, body: JSON.stringify({ preferences, revision }) });

/** Inside the account's quiet hours (UTC) only failures and silent machines notify; the rest waits in the list. */
export function quiet(preferences: Preferences, at = new Date()) {
  const { enabled, start, end } = preferences.quiet_hours;
  if (!enabled) return false;
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const now = at.getUTCHours() * 60 + at.getUTCMinutes(), from = minutes(start), to = minutes(end);
  return from < to ? now >= from && now < to : now >= from || now < to;
}
export const urgent = (n: Notification) => n.tone === "danger";
/** A link the server gave as a query and fragment, on this workbench's path. */
export const resourceHref = (n: Notification) => location.pathname + n.href;
/** The workspace an item belongs to when it is not the active one (platform events have none). */
export const otherWorkspace = (n: Notification, active: string | null) => n.workspace && n.workspace !== active ? n.workspace_name ?? n.workspace : null;

/** Open a notification's record. An item of another workspace first switches to it through the account-change
 *  guard and says so; the server still checks access to the record itself. */
export function useOpenNotification() {
  const { workspace, workspaces } = useAuth();
  const toast = useToast();
  return useCallback(async (n: Notification) => {
    const target = n.workspace && n.workspace !== workspace ? workspaces.find((w) => w.id === n.workspace) : undefined;
    // The switch remounts the workspace, so the note is carried to its new notice stack.
    const withdraw = target && carryNotice(target.id, { tone: "info", title: "Switched to " + target.name, body: "This notification belongs to that workspace." });
    try {
      if (target && !await selectWorkspace(target.id)) { withdraw?.(); return false; }
      return await navigateInApp(resourceHref(n));
    } catch (e) {
      withdraw?.();
      toast({ tone: "danger", title: e instanceof Error ? e.message : "The workspace could not be changed." });
      return false;
    }
  }, [workspace, workspaces, toast]);
}

type Summary = { unread: Counts; counts: Counts; latest: number; preferences: Preferences | null; revision: number; ready: boolean };
const zero: Counts = { all: 0, runs: 0, compute: 0, reviews: 0 };
let summary: Summary = { unread: zero, counts: zero, latest: 0, preferences: null, revision: 0, ready: false };
const listeners = new Set<() => void>();
export function publish(next: Partial<Summary>) {
  summary = { ...summary, ...next, ready: true };
  for (const listener of listeners) listener();
}
export function clearSummary() {
  summary = { unread: zero, counts: zero, latest: 0, preferences: null, revision: 0, ready: false };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useNotificationSummary = () => useSyncExternalStore(subscribe, () => summary);
