// The Audit log tab of Account & access: account and resource events from GET /api/access/audit
// (web/audit_log.py, administrators only), with filters, older pages and a CSV export of the same query.
import { useEffect, useRef, useState } from "react";
import { Banner, Time, useTimeFormat } from "../ui";
import { Select } from "../ui/Select";
import { LoadingTableRow } from "../ui/LoadingState";
import { errorText, readJson, unavailableRead, type AuditEntry, type AuditPage, type Directory } from "./api";

/** The filter form. `from` and `to` are `YYYY-MM-DD` from the date inputs; an empty string means no filter. */
type Filters = { action: string; account: string; workspace: string; from: string; to: string };
const none: Filters = { action: "", account: "", workspace: "", from: "", to: "" };

/**
 * The server query for the filters. Dates are whole days in the Settings time zone; the end day is included.
 * `since` is the start of the From day and `until` the start of the day after To, both in Unix seconds, because
 * the server treats `until` as exclusive. `extra` adds the `before` cursor of an older page or `format=csv`.
 */
function query(f: Filters, utc: boolean, extra: Record<string, string> = {}) {
  const q = new URLSearchParams();
  for (const key of ["action", "account", "workspace"] as const) if (f[key]) q.set(key, f[key]);
  const day = (value: string, offset = 0) => {
    const [y, m, d] = value.split("-").map(Number);
    const start = utc ? Date.UTC(y, m - 1, d + offset) : new Date(y, m - 1, d + offset).getTime();
    return String(Math.floor(start / 1000));
  };
  if (f.from) q.set("since", day(f.from));
  if (f.to) q.set("until", day(f.to, 1));
  for (const [key, value] of Object.entries(extra)) q.set(key, value);
  const text = q.toString();
  return "/api/access/audit" + (text ? "?" + text : "");
}

/**
 * Account and resource events for administrators, newest first, with filters, more pages and CSV export.
 *
 * - `directory` supplies the Account and Workspace filter options; null leaves only "All" and the historical workspace.
 * - `revision` re-reads the first page when it changes; `retry` asks the page to bump it.
 *
 * A first-page read for another query (a filter change, or the time zone changing while a date is set) clears the
 * table until it answers. A refresh of the same query (a new `revision`) keeps the events on screen, and so does a
 * failed read of it, under the error; lost access clears them. A temporary failure while reading older events keeps the rows already shown.
 * Times use the shared format with seconds. Export CSV downloads every event that matches the current filters,
 * with times in UTC whatever the time zone preference.
 */
export function AuditLog({ directory, revision, retry }: { directory: Directory | null; revision: number; retry: () => void }) {
  const [filters, setFilters] = useState(none);
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [actions, setActions] = useState<AuditPage["actions"]>([]);
  const [error, fail] = useState(""), [busy, setBusy] = useState(false);
  const { utc } = useTimeFormat();
  const route = query(filters, utc);
  // The query of the list on screen, so a late older page for a previous query is dropped.
  const generation = useRef(0);
  const current = useRef(route);
  current.current = route;
  // The query whose verified events `rows` holds, or null when it holds none.
  const shown = useRef<string | null>(null);
  function discardList(denied: boolean) {
    generation.current++;
    shown.current = null;
    setRows(denied ? [] : null);
    setNext(null);
    setBusy(false);
  }
  function readFailed(e: unknown) {
    if (unavailableRead(e)) discardList(true);
    fail(errorText(e));
  }
  useEffect(() => {
    const controller = new AbortController();
    if (shown.current !== route) discardList(false);
    readJson<AuditPage>(route, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        generation.current++;
        setBusy(false);
        shown.current = route;
        setRows(page.events); setNext(page.next); setActions(page.actions); fail("");
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        // Lost access clears the events. Any other failure keeps the last verified events of this query.
        readFailed(e);
      });
    return () => controller.abort();
  }, [route, revision]);
  // Append the next older page, read with the `next` cursor of the last page.
  async function older() {
    if (!next || busy || shown.current !== route) return;
    const asked = route, batch = generation.current;
    setBusy(true);
    try {
      const page = await readJson<AuditPage>(query(filters, utc, { before: next }));
      // A page for filters that have since changed belongs to another list.
      if (current.current !== asked || generation.current !== batch) return;
      setRows((rows) => [...(rows ?? []), ...page.events]);
      setNext(page.next);
    } catch (e) {
      if (current.current === asked && generation.current === batch) readFailed(e);
    } finally {
      if (generation.current === batch) setBusy(false);
    }
  }
  const set = (key: keyof Filters) => (value: string) => setFilters((f) => ({ ...f, [key]: value }));
  const filtered = Object.values(filters).some(Boolean);
  return (
    <>
      <div className="access-tools audit-filters" role="search" aria-label="Filter audit log">
        <Select aria-label="Action" value={filters.action} onValueChange={set("action")}>
          <option value="">All actions</option>
          {actions.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
        </Select>
        <Select aria-label="Account" value={filters.account} onValueChange={set("account")}>
          <option value="">All accounts</option>
          {(directory?.accounts ?? []).map((a) => <option key={a.user} value={a.user}>{a.user}</option>)}
        </Select>
        <Select aria-label="Workspace" value={filters.workspace} onValueChange={set("workspace")}>
          <option value="">All workspaces</option>
          <option value="legacy">Existing lab resources</option>
          {(directory?.workspaces ?? []).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </Select>
        <label className="audit-date">From <input className="input" type="date" value={filters.from} max={filters.to || undefined}
          onChange={(e) => set("from")(e.target.value)} /></label>
        <label className="audit-date">To <input className="input" type="date" value={filters.to} min={filters.from || undefined}
          onChange={(e) => set("to")(e.target.value)} /></label>
        {filtered && <button type="button" className="btn" onClick={() => setFilters(none)}>Clear filters</button>}
        <span className="spacer" />
        <a className="btn" href={query(filters, utc, { format: "csv" })} download>Export CSV</a>
      </div>
      {error && (
        <Banner tone="warn" action={<button className="btn sm" onClick={retry}>Retry</button>}>
          {rows?.length ? "Showing the last verified events. " : "Audit log unavailable. "}{error}
        </Banner>
      )}
      <div className="table-scroll">
        <table className="data-table" aria-label="Audit log">
          <thead><tr><th>Time</th><th>Account</th><th>Action</th><th>Target</th><th>Workspace</th></tr></thead>
          <tbody>
            {!rows && !error && <LoadingTableRow columns={5} label="Loading audit log…" />}
            {rows?.map((entry) => (
              <tr key={entry.source + entry.id}>
                <td className="mono"><Time at={entry.at} style="seconds" /></td>
                <td>{entry.actor}</td>
                <td title={entry.action}>{entry.label}</td>
                <td>{entry.target || "—"}</td>
                <td>{entry.workspace_name ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows && !error && rows.length === 0 && <p>{filtered ? "No events match these filters." : "No events recorded."}</p>}
      </div>
      {next && <button type="button" className="btn audit-more" disabled={busy} onClick={() => void older()}>
        {busy ? "Loading…" : "Load older events"}
      </button>}
    </>
  );
}
