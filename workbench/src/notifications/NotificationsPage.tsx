// Notifications: finished runs and sweeps, machines that stop answering and review requests from every
// workspace the account reads, grouped by day, with the account's delivery preferences beside them.
// Source: the Notifications step of the workspace walkthrough and design/prototype/Notifications.dc.html.
import { useEffect, useState } from "react";
import { useAuth } from "../auth";
import { errorText, unavailableRead } from "../access/api";
import { navigateInApp } from "../appNavigation";
import { Banner, EmptyState, Icon, PageHeader, PanelPending, Segmented, type IconName } from "../ui";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { usePreferences } from "../ui/preferences";
import { filters, kinds, listNotifications, markRead, notificationScope, publish, readPreferences, refreshEvent, resourceHref, savePreferences, useNotificationSummary,
  type Filter, type Listing, type Notification, type Preferences } from "./api";
import "../settings/settings.css";
import "./notifications.css";

const icons: Record<string, IconName> = {
  "study-run": "flow", "study-sweep": "flow", training: "checkpoint", vla: "checkpoint", machine: "signal", "arena-submission": "user",
};
const actions: Record<string, string> = {
  "study-run": "Open run", "study-sweep": "Open study", training: "Open run", vla: "Open run", machine: "Open machine", "arena-submission": "Open review",
};
const kindLabel: Record<Notification["filter"], string> = { runs: "Runs", compute: "Compute", reviews: "Reviews" };
const same = (a: Preferences, b: Preferences) => JSON.stringify(a) === JSON.stringify(b);

export default function NotificationsPage() {
  const auth = useAuth();
  return <AccountFeed key={notificationScope(auth)} />;
}

function AccountFeed() {
  const auth = useAuth();
  const summary = useNotificationSummary();
  const [{ clock }] = usePreferences();
  const utc = clock === "utc";
  const [filter, setFilter] = useState<Filter>("all");
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const [loaded, setLoaded] = useState<{ filter: Filter; cursor?: string }>();
  const pending = loaded?.filter !== filter || loaded.cursor !== cursor;
  const [data, setData] = useState<Listing | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const live = () => !controller.signal.aborted;
    listNotifications(cursor ? { filter, cursor } : { filter }, controller.signal)
      .then((next) => {
        if (!live()) return;
        setData(next);
        setLoaded({ filter, cursor });
        setError("");
      })
      .catch((e) => { if (live()) setError(errorText(e)); });
    return () => controller.abort();
  }, [filter, cursor, summary.latest, reload]);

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

  async function read(body: Parameters<typeof markRead>[0]) {
    const result = await markRead(body);
    publish({ unread: result.unread, counts: result.counts });
    setReload((n) => n + 1);
  }
  async function readAll() {
    setBusy(true);
    try { await read({ filter }); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  function open(n: Notification) {
    if (navigateInApp(resourceHref(n)) && !n.read) void read({ ids: [n.id] }).catch(() => undefined);
  }

  const items = pending ? [] : data?.items ?? [];
  const unread = data?.unread ?? summary.unread;
  const counts = data?.counts ?? summary.counts;
  const day = (at: number) => new Date(at * 1000).toLocaleDateString("en-CA", { timeZone: utc ? "UTC" : undefined });
  const today = day(Date.now() / 1000), yesterday = day(Date.now() / 1000 - 86400);
  const groups: [string, Notification[]][] = [
    ["Today", items.filter((n) => day(n.at) === today)],
    ["Yesterday", items.filter((n) => day(n.at) === yesterday)],
    ["Earlier", items.filter((n) => day(n.at) !== today && day(n.at) !== yesterday)],
  ];
  const time = (n: Notification) => new Date(n.at * 1000).toLocaleString(day(n.at) === today ? "en-GB" : "en-US", day(n.at) === today
    ? { timeZone: utc ? "UTC" : undefined, hour: "2-digit", minute: "2-digit", hour12: false }
    : { timeZone: utc ? "UTC" : undefined, month: "short", day: "numeric" });
  const workspaces = auth.workspaces.map((w) => w.name).join(", ");

  // Until its read answers, each panel waits or fails in its own body.
  const waiting = (label: string) => <PanelPending label={label} error={error} retry={() => setReload((n) => n + 1)} />;
  return (
    <div className="page nt-page">
      <PageHeader title="Notifications" eyebrow="Platform">
        <button type="button" className="btn" disabled={busy || pending || !unread[filter]} onClick={readAll}><Icon name="check" size={14} />Mark all read</button>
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
              <span className="label" role="status">{pending ? "—" : items.length} shown · {unread[filter]} unread</span>
            </div>
            {(cursor || data?.next_cursor) && <div className="nt-filters" role="group" aria-label="Notification pages">
              <button className="btn sm" disabled={!cursor} onClick={() => setPages(pages.slice(0, -1))}>Newer</button>
              <span className="label">Page {pages.length + 1}</span>
              <button className="btn sm" disabled={pending || !!error || !data?.next_cursor}
                onClick={() => data?.next_cursor && setPages([...pages, data.next_cursor])}>Older</button>
            </div>}
            {pending && (!data || !error) && waiting("Loading notifications…")}
            {!pending && data && !items.length && <EmptyState icon="bell" title={filter === "all" ? "No notifications" : "Nothing here"}>
              Finished runs and sweeps, training results, machines that stop answering and review requests from your workspaces appear here.
            </EmptyState>}
            {groups.map(([label, rows]) => rows.length > 0 && <div className="nt-group" key={label} role="group" aria-label={label}>
              <h3 className="nt-day">{label}</h3>
              {rows.map((n) => <article key={n.id} className={"nt-item" + (n.read ? "" : " unread")} aria-label={n.title}>
                <span className={"nt-icon tone-" + n.tone} aria-hidden="true"><Icon name={n.tone === "danger" && n.kind !== "machine" ? "fail" : icons[n.resource.type] ?? "bell"} size={15} /></span>
                <div className="nt-text">
                  <div className="nt-title"><b>{n.title}</b><span className="chip">{kindLabel[n.filter]}</span></div>
                  <span className="nt-detail">{n.detail}{n.workspace_name ? " · " + n.workspace_name : ""}</span>
                </div>
                <a className="btn sm" href={resourceHref(n)} onClick={(e) => { e.preventDefault(); open(n); }}>{actions[n.resource.type] ?? "Open"}</a>
                <time className="mono label" dateTime={new Date(n.at * 1000).toISOString()}>{time(n)}</time>
                <i className="nt-dot" aria-hidden="true" />{!n.read && <span className="visually-hidden">Unread</span>}
              </article>)}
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
          </section>)}</aside>
      </div>
    </div>
  );
}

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
  const quiet = (change: Partial<Preferences["quiet_hours"]>) => setDraft({ ...draft, quiet_hours: { ...draft.quiet_hours, ...change } });
  async function save() {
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
            {(["app", "browser"] as const).map((channel) => <td key={channel}>
              <input type="checkbox" checked={draft.kinds[kind][channel]} disabled={state === "saving"}
                aria-label={(channel === "app" ? "In app: " : "Browser: ") + label} onChange={() => toggle(kind, channel)} />
            </td>)}
          </tr>)}</tbody>
        </table>
        <p className="label">Per account. In app shows a notice while the workbench is open; browser notifications reach this browser when its tab is in the background{permission === "denied" ? ", but this browser blocks them for this site" : permission === "unsupported" ? ", which this browser does not support" : ""}.</p>
      </div>
    </section>
    <section className="card" aria-label="Quiet hours">
      <div className="card-head"><h2>Quiet hours</h2></div>
      <div className="nt-quiet">
        <div className="nt-quiet-row">
          <button type="button" role="switch" className="settings-switch" aria-label="Quiet hours" aria-checked={draft.quiet_hours.enabled}
            disabled={state === "saving"} onClick={() => quiet({ enabled: !draft.quiet_hours.enabled })}><span /></button>
          <input className="input" type="time" aria-label="Quiet hours start" value={draft.quiet_hours.start} required
            disabled={state === "saving"} onChange={(e) => e.target.value && quiet({ start: e.target.value })} />
          <span>–</span>
          <input className="input" type="time" aria-label="Quiet hours end" value={draft.quiet_hours.end} required
            disabled={state === "saving"} onChange={(e) => e.target.value && quiet({ end: e.target.value })} />
          <span className="label">UTC</span>
        </div>
        <p className="label">Failures and silent machines still notify. Everything else waits in this list.</p>
      </div>
    </section>
    {state === "conflict" ? <Banner tone="warn" action={<button type="button" className="btn sm" onClick={() => { setState(""); setError(""); setAdopt(true); refresh(); }}>Use saved preferences</button>}>{error}</Banner>
      : error && <Banner tone="danger">{error}</Banner>}
    <div className="nt-save">
      <span className="label" role="status">{state === "saving" ? "Saving…" : dirty ? "Unsaved changes" : state === "saved" ? "Preferences saved" : ""}</span>
      <button type="button" className="btn primary" disabled={!dirty || state === "saving" || draft.quiet_hours.start === draft.quiet_hours.end} onClick={save}>Save preferences</button>
    </div>
  </>;
}
