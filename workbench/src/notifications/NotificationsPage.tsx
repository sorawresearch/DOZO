// Notifications (#notifications): finished runs and sweeps, machines that stop answering and review requests from
// every workspace the account reads, grouped by day, with the account's and this browser's delivery preferences beside
// them. Each item can be marked read or unread and dismissed; opening the page marks nothing read.
// Reads GET /api/notifications (one filter and page at a time, optionally the dismissed list) and
// /api/notifications/preferences; writes go to /read, /dismiss and /preferences under the same path (notifications/api).
// The list rereads whenever the shared summary that RunNotices polls reports a newer notification. main.tsx loads
// this page lazily for the "notifications" route; Settings → Preferences links here.
// Source: the Notifications step of the workspace walkthrough and design/prototype/Notifications.dc.html.
import { useEffect, useRef, useState } from "react";
import { useAuth } from "../auth";
import { errorText, unavailableRead } from "../access/api";
import { Banner, EmptyState, FieldError, invalidProps, Icon, PageHeader, PanelPending, Segmented, isoAt, useTimeFormat, type IconName } from "../ui";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { usePreferences, type Notices } from "../ui/preferences";
import { dismiss, filters, kinds, listNotifications, markRead, notificationScope, otherWorkspace, publish, readPreferences, refreshEvent, resourceHref,
  savePreferences, useNotificationSummary, useOpenNotification, type Filter, type Listing, type Notification, type Preferences } from "./api";
import "../settings/settings.css";
import "./notifications.css";

// The icon and the action label of each linked record type. A failure shows the fail icon instead, except for a
// machine, which keeps its signal icon; an unknown type falls back to the bell and "Open".
const icons: Record<string, IconName> = {
  "study-run": "flask", "study-sweep": "flask", training: "checkpoint", vla: "checkpoint", machine: "signal", "arena-submission": "user",
};
const actions: Record<string, string> = {
  "study-run": "Open run", "study-sweep": "Open study", training: "Open run", vla: "Open run", machine: "Open machine", "arena-submission": "Open review",
};
// The chip that names the filter an item belongs to.
const kindLabel: Record<Notification["filter"], string> = { runs: "Runs", compute: "Compute", reviews: "Reviews" };
/** Toasts this browser raises from its own reads, apart from the account's notifications. */
const browserNotices: [keyof Notices, string][] = [
  ["checkpoints", "Checkpoint saved"], ["devices", "Device lost signal"], ["tasks", "Benchmark task scored"],
];
const same = (a: Preferences, b: Preferences) => JSON.stringify(a) === JSON.stringify(b);

/** The Notifications page. It remounts when the account's admin flag or workspace memberships change, so no item,
 *  page cursor or late reply from the previous scope survives. Switching the active workspace does not remount: the
 *  feed spans every workspace the account reads. */
export default function NotificationsPage() {
  const auth = useAuth();
  return <AccountFeed key={notificationScope(auth)} />;
}

/** The list with its filters and pages, and the preference panels beside it. */
function AccountFeed() {
  const auth = useAuth();
  const summary = useNotificationSummary();
  const time = useTimeFormat();
  const [filter, setFilter] = useState<Filter>("all");
  const [hidden, setHidden] = useState(false);
  // The cursors of the older pages opened so far; Newer pops one. The first page has no cursor.
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  // Which view the shown data answers. Until the read for the current filter, page and dismissed choice answers, the
  // items are hidden rather than shown under the wrong heading.
  const [loaded, setLoaded] = useState<{ filter: Filter; cursor?: string; hidden: boolean }>();
  const pending = loaded?.filter !== filter || loaded.cursor !== cursor || loaded.hidden !== hidden;
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  // Reread on every view change, on a write (reload) and when the poller reports a newer notification (summary.latest).
  useEffect(() => {
    const controller = new AbortController();
    const live = () => !controller.signal.aborted;
    listNotifications({ filter, ...(cursor ? { cursor } : {}), ...(hidden ? { dismissed: 1 } : {}) }, controller.signal)
      .then((next) => {
        if (!live()) return;
        setData(next);
        setLoaded({ filter, cursor, hidden });
        setError("");
      })
      .catch((e) => { if (live()) setError(errorText(e)); });
    return () => controller.abort();
  }, [filter, cursor, hidden, summary.latest, reload]);

  // The preferences are their own read: the list and the two side panels answer independently.
  type Saved = Pick<Listing, "preferences" | "revision">;
  const [prefs, setPrefs] = useState<Saved | null>(null);
  const [prefsError, setPrefsError] = useState("");
  const [prefsReload, setPrefsReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    readPreferences(controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        // A save from this page may already hold a newer revision than a slow read.
        setPrefs((prev) => (prev && prev.revision > next.revision ? prev : next));
        setPrefsError("");
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (unavailableRead(e)) setPrefs(null);
        setPrefsError(errorText(e));
      });
    return () => controller.abort();
  }, [summary.latest, prefsReload]);

  const openRecord = useOpenNotification();
  // Each write answers with the counts of the visible list, which the bell shows at once.
  async function apply(write: Promise<Awaited<ReturnType<typeof markRead>>>) {
    const result = await write;
    publish({ unread: result.unread, counts: result.counts });
    setReload((n) => n + 1);
  }
  async function change(write: () => ReturnType<typeof markRead>) {
    setBusy(true);
    try { await apply(write()); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  // Opening an item follows its link (switching workspace first if needed) and then marks it read.
  async function open(n: Notification) {
    if (await openRecord(n) && !n.read) void apply(markRead({ ids: [n.id] })).catch(() => undefined);
  }

  const items = pending ? [] : data?.items ?? [];
  // The dismissed list has its own counts; the unread figure of the main list stays with the bell.
  const unread = data?.unread ?? summary.unread;
  const counts = data?.counts ?? summary.counts;
  // Days follow Settings → Time zone, like every time on the page.
  const day = (at: number) => time(at, "date");
  const today = day(Date.now() / 1000), yesterday = day(Date.now() / 1000 - 86400);
  const groups: [string, Notification[]][] = [
    ["Today", items.filter((n) => day(n.at) === today)],
    ["Yesterday", items.filter((n) => day(n.at) === yesterday)],
    ["Earlier", items.filter((n) => day(n.at) !== today && day(n.at) !== yesterday)],
  ];
  // Today's items show the time of day; older items show their date.
  const when = (n: Notification) => day(n.at) === today ? time(n.at, "time") : day(n.at);
  const workspaces = auth.workspaces.map((w) => w.name).join(", ");
  const empty = hidden ? "No dismissed notifications" : filter === "all" ? "No notifications" : "Nothing here";

  // Until its read answers, each panel waits or fails in its own body.
  const waiting = (label: string) => <PanelPending label={label} error={error} retry={() => setReload((n) => n + 1)} />;
  return (
    <div className="page nt-page">
      <PageHeader title="Notifications">
        <button type="button" className="btn" disabled={busy || pending || hidden || !unread[filter]} onClick={() => change(() => markRead({ filter }))}>
          <Icon name="check" size={14} />Mark all read</button>
      </PageHeader>
      {error && data && <Banner tone="warn" action={<button type="button" className="btn sm" onClick={() => setReload((n) => n + 1)}>Retry</button>}>
        {!pending ? "Showing the last reading. " : ""}{error}</Banner>}
      <div className="nt-layout">
        <section className="card nt-list" aria-label="Notifications">
          <div className="card-head nt-head">
            <div className="page-title"><h2>Runs, machines and reviews</h2>
              <span className="label">{workspaces || "No workspace"}{auth.user ? " · " + auth.user : ""}</span></div>
          </div>
          <div className="nt-body">
            <div className="nt-filters">
              <Segmented<Filter> label="Show" value={filter} onChange={(value) => { setFilter(value); setPages([]); }}
                options={filters.map(([id, label]) => [id, <>{label} <span className="mono">{counts[id]}</span></>] as const)} />
              <label className="nt-dismissed"><input type="checkbox" checked={hidden} onChange={(e) => { setHidden(e.target.checked); setPages([]); }} />
                Show dismissed</label>
              <span className="label" role="status">{pending ? "—" : items.length} shown · {unread[filter]} unread</span>
            </div>
            {(cursor || data?.next_cursor) && <div className="nt-filters" role="group" aria-label="Notification pages">
              <button className="btn sm" disabled={!cursor} onClick={() => setPages(pages.slice(0, -1))}>Newer</button>
              <span className="label">Page {pages.length + 1}</span>
              <button className="btn sm" disabled={pending || !!error || !data?.next_cursor}
                onClick={() => data?.next_cursor && setPages([...pages, data.next_cursor])}>Older</button>
            </div>}
            {pending && (!data || !error) && waiting("Loading notifications…")}
            {!pending && data && !items.length && <EmptyState icon="bell" title={empty}>
              {hidden ? "Dismissed notifications stay here until they expire. Restore one to return it to the list."
                : "Finished runs and sweeps, training results, machines that stop answering and review requests from your workspaces appear here."}
            </EmptyState>}
            {groups.map(([label, rows]) => rows.length > 0 && <div className="nt-group" key={label} role="group" aria-label={label}>
              <h3 className="nt-day">{label}</h3>
              {rows.map((n) => {
                const elsewhere = otherWorkspace(n, auth.workspace);
                return <article key={n.id} className={"nt-item" + (n.read ? "" : " unread")} aria-label={n.title}>
                  <span className={"nt-icon tone-" + n.tone} aria-hidden="true"><Icon name={n.tone === "danger" && n.kind !== "machine" ? "fail" : icons[n.resource.type] ?? "bell"} size={15} /></span>
                  <div className="nt-text">
                    <div className="nt-title"><b>{n.title}</b><span className="chip">{kindLabel[n.filter]}</span>
                      {elsewhere && <span className="chip nt-workspace" title="Opening it switches to this workspace">{elsewhere}</span>}</div>
                    <span className="nt-detail">{n.detail}</span>
                  </div>
                  {n.available === false
                    ? <span className="label nt-gone" title="The record this notification points to was deleted.">Deleted</span>
                    : <a className="btn sm" href={resourceHref(n)} onClick={(e) => { e.preventDefault(); void open(n); }}>{actions[n.resource.type] ?? "Open"}</a>}
                  <span className="nt-tools">
                    <button type="button" className="icon-btn" disabled={busy} aria-label={(n.read ? "Mark unread: " : "Mark read: ") + n.title}
                      title={n.read ? "Mark unread" : "Mark read"} onClick={() => change(() => markRead({ ids: [n.id], read: !n.read }))}>
                      <Icon name={n.read ? "dot" : "check"} size={15} /></button>
                    <button type="button" className="icon-btn" disabled={busy} aria-label={(hidden ? "Restore: " : "Dismiss: ") + n.title}
                      title={hidden ? "Restore to the list" : "Dismiss"} onClick={() => change(() => dismiss([n.id], !hidden))}>
                      <Icon name={hidden ? "undo" : "close"} size={15} /></button>
                  </span>
                  <time className="mono label" dateTime={isoAt(n.at)} title={time.full(n.at)}>{when(n)}</time>
                  <i className="nt-dot" aria-hidden="true" />{!n.read && <span className="visually-hidden">Unread</span>}
                </article>;
              })}
            </div>)}
          </div>
        </section>
        <aside className="nt-side">
          {prefs && prefsError && <Banner tone="warn" action={<button className="btn sm" onClick={() => setPrefsReload(n => n + 1)}>Retry</button>}>
            Showing the last saved preferences. {prefsError}
          </Banner>}
          {prefs ? <PreferencesPanel listing={prefs} refresh={() => setPrefsReload((n) => n + 1)}
          saved={(p, revision) => setPrefs((prev) => !prev || prev.revision <= revision ? { preferences: p, revision } : prev)} /> : ["Preferences", "Quiet hours"].map((title) =>
          <section className="card" aria-label={title} key={title}>
            <div className="card-head"><h2>{title}</h2></div>
            <div className="nt-quiet"><PanelPending label="Loading preferences…" error={prefsError} retry={() => setPrefsReload((n) => n + 1)} /></div>
          </section>)}
          <BrowserNotices />
        </aside>
      </div>
    </div>
  );
}

/**
 * The account's delivery preferences: which event kinds show in the app and as browser notifications, and quiet
 * hours. `listing` is the last read of the preferences with its revision; `saved` reports a successful save upward;
 * `refresh` rereads them. Save sends the revision the draft started from, so a change made elsewhere is rejected
 * with 409 and offered as Use saved preferences. Turning on a browser channel asks the browser for permission first.
 * Leaving with unsaved changes asks through the shared draft guard.
 */
function PreferencesPanel({ listing, saved, refresh }: { listing: Pick<Listing, "preferences" | "revision">; saved: (p: Preferences, revision: number) => void; refresh: () => void }) {
  const [draft, setDraft] = useState(listing.preferences);
  const [base, setBase] = useState<Pick<Listing, "preferences" | "revision">>(listing);
  const [state, setState] = useState<"" | "saving" | "conflict" | "saved">("");
  const [error, setError] = useState("");
  const dirty = !same(draft, base.preferences);
  useDraftNavigationGuard(dirty, "Discard unsaved notification preferences?");
  const permission = typeof Notification === "undefined" ? "unsupported" : Notification.permission;
  const [adopt, setAdopt] = useState(false);
  useEffect(() => {
    // A newer saved value replaces an unchanged draft; an edit in progress is kept until the person chooses.
    if ((!dirty && listing.revision >= base.revision) || adopt) { setDraft(listing.preferences); setBase(listing); setAdopt(false); }
  }, [listing.revision, listing.preferences]);
  const toggle = (kind: keyof Preferences["kinds"], channel: "app" | "browser") =>
    setDraft({ ...draft, kinds: { ...draft.kinds, [kind]: { ...draft.kinds[kind], [channel]: !draft.kinds[kind][channel] } } });
  // Quiet hours are stored and evaluated in UTC (quiet() in notifications/api, used by RunNotices), so the panel labels
  // them UTC whatever Settings → Time zone says.
  const quiet = (change: Partial<Preferences["quiet_hours"]>) => setDraft({ ...draft, quiet_hours: { ...draft.quiet_hours, ...change } });
  const startTime = useRef<HTMLInputElement>(null);
  const timeError = draft.quiet_hours.start === draft.quiet_hours.end ? "Choose different start and end times." : "";
  async function save() {
    if (timeError) { startTime.current?.focus(); return; }
    setState("saving"); setError("");
    try {
      if (permission === "default" && Object.values(draft.kinds).some((k) => k.browser)) await Notification.requestPermission();
      const result = await savePreferences(draft, base.revision);
      setBase(result); setDraft(result.preferences); saved(result.preferences, result.revision);
      setState("saved");
      window.dispatchEvent(new Event(refreshEvent));
    } catch (e) {
      setState((e as { httpStatus?: number }).httpStatus === 409 ? "conflict" : "");
      setError(errorText(e));
    }
  }
  return <>
    <section className="card" aria-label="Preferences">
      <div className="card-head"><h2>Preferences</h2></div>
      <div className="nt-prefs">
        <table>
          <thead><tr><th>Event</th><th>In app</th><th>Browser</th></tr></thead>
          <tbody>{kinds.map(([kind, label]) => <tr key={kind}>
            <td>{label}</td>
            {(["app", "browser"] as const).map((channel) => <td key={channel}><label>
              <input type="checkbox" checked={draft.kinds[kind][channel]} disabled={state === "saving"}
                aria-label={(channel === "app" ? "In app: " : "Browser: ") + label} onChange={() => toggle(kind, channel)} />
            </label></td>)}
          </tr>)}</tbody>
        </table>
        <p className="label">Per account. In app shows a notice while the workbench is open; browser notifications reach this browser when its tab is in the background{permission === "denied" ? ", but this browser blocks them for this site" : permission === "unsupported" ? ", which this browser does not support" : ""}.</p>
      </div>
    </section>
    <section className="card" aria-label="Quiet hours">
      <div className="card-head">
        <h2>Quiet hours</h2>
        <span className="label">UTC</span>
        <button type="button" role="switch" className="settings-switch" aria-label="Quiet hours" aria-checked={draft.quiet_hours.enabled}
          disabled={state === "saving"} onClick={() => quiet({ enabled: !draft.quiet_hours.enabled })}><span /></button>
      </div>
      <div className="nt-quiet">
        <div className="nt-quiet-row">
          <input className="input" type="time" ref={startTime} aria-label="Quiet hours start" {...invalidProps("quiet-time-error", timeError)} value={draft.quiet_hours.start} required
            disabled={state === "saving"} onChange={(e) => e.target.value && quiet({ start: e.target.value })} />
          <span>–</span>
          <input className="input" type="time" aria-label="Quiet hours end" {...invalidProps("quiet-time-error", timeError)} value={draft.quiet_hours.end} required
            disabled={state === "saving"} onChange={(e) => e.target.value && quiet({ end: e.target.value })} />
        </div>
        <FieldError id="quiet-time-error">{timeError}</FieldError>
        <p className="label">Failures and silent machines still notify. Everything else waits in this list.</p>
      </div>
    </section>
    {state === "conflict" ? <Banner tone="warn" action={<button type="button" className="btn sm" onClick={() => { setState(""); setError(""); setAdopt(true); refresh(); }}>Use saved preferences</button>}>{error}</Banner>
      : error && <Banner tone="danger">{error}</Banner>}
    <div className="nt-save">
      <span className="label" role="status">{state === "saving" ? "Saving…" : dirty ? "Unsaved changes" : state === "saved" ? "Preferences saved" : ""}</span>
      <button type="button" className="btn primary" disabled={!dirty || state === "saving"}
        title={!dirty && state !== "saving" ? "No unsaved changes." : undefined}
        onClick={save}>Save preferences</button>
    </div>
  </>;
}

/** Checkpoint, benchmark and device toasts come from this browser's own reads. They apply at once and stay in this
 *  browser (ui/preferences). Each choice is a labeled switch (role "switch" with aria-checked). */
function BrowserNotices() {
  const [{ notices }, set] = usePreferences();
  return <section className="card" aria-label="This browser">
    <div className="card-head"><h2>This browser</h2></div>
    <div className="nt-quiet">
      {browserNotices.map(([key, title]) => <div className="nt-browser-row" key={key}>
        <span>{title}</span>
        <button type="button" role="switch" className="settings-switch" aria-label={title} aria-checked={notices[key]}
          onClick={() => set({ notices: { ...notices, [key]: !notices[key] } })}><span /></button>
      </div>)}
      <p className="label">Notices while the workbench is open in this browser. Saved here as you switch them.</p>
    </div>
  </section>;
}
