// RSI: the workspace's lines, one line (?line=<id>#rsi) and the new-line dialog.
// The page polls GET /api/rsi/catalog for the profile, the editor flag and the revision writes must send, and,
// on the list, GET /api/rsi/lines (faster while a line runs). The list shows the lines that wait for an editor
// (with the pending decision read from the line detail), summary tiles, a filterable table with each line's
// generation track, and what one generation does. An editor can start a line (NewLineDialog) and retry a failed
// line from its card; everything else happens on the line page (RsiLineView). Viewers read only.
import { useEffect, useMemo, useState } from "react";
import { errorText } from "../../access/api";
import { navigateInApp } from "../../appNavigation";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, Icon, Segmented, StatusBadge, Time, secondsFromIso, useTimeFormat } from "../../ui";
import { LoadingTableRow } from "../../ui/LoadingState";
import { formatNumber } from "../studies/api";
import { act, catalogPath, kindLabel, lineHref, lineParam, linePath, linesPath, needsReload, short, stateLabel, stateTone, type RsiCatalog, type RsiLine, type RsiLineDetail, type RsiState } from "./api";
import { NewLineDialog } from "./NewLineDialog";
import { Decision, rowSlots, Track, TrackLegend } from "./parts";
import { Change, reasonText, RsiLineView, ruleTable, useArtifact } from "./RsiLine";
import "./rsi.css";

/** The list filter: every line, running lines, lines that need an editor, or ended lines. */
type Filter = "all" | "active" | "attention" | "ended";
/** States that wait for an editor's answer before the next generation. */
const ATTENTION: RsiState[] = ["awaiting_approval", "paused", "failed"];
/** Final states: such a line runs no further generation. */
const ENDED: RsiState[] = ["completed", "cancelled"];
// An unreadable row (integrity_error) has a null state; it counts as needing attention so it is not hidden.
const inFilter = (row: RsiLine, filter: Filter) =>
  filter === "all" || (filter === "active" ? row.state === "running"
    : filter === "attention" ? !!row.integrity_error || ATTENTION.includes(row.state!) : ENDED.includes(row.state!));

/** What the state badge cannot say: which generation runs, what waits or why the line stopped. */
function stateDetail(row: RsiLine) {
  if (row.state === "awaiting_approval" && row.pending) return `${row.pending.kind === "promote" ? "promotion" : "rollback"} of generation ${row.pending.generation}`;
  if (row.state === "running") return row.active_run ? `generation ${row.generation} run` : "admitting the next generation";
  if (row.state === "paused" || row.state === "failed") return row.reason === "code_changed" ? "code changed" : row.reason?.replaceAll("_", " ") ?? "";
  if (row.state === "completed") return `all ${row.generations} generations`;
  return "";
}

/** How the current revision was written and in which generation ("Promoted · g4"), or "" when it is not listed. */
function currentKind(row: RsiLine) {
  const revision = row.revisions.find((r) => r.id === row.current);
  return revision ? `${kindLabel[revision.kind] ?? revision.kind} · g${revision.generation}` : "";
}

/**
 * One row of the lines table: title link and plug-in, state and its detail, the generation track, the current
 * revision, the last gate outcome and how long ago the line changed. `pluginTitle` maps a plug-in ID to the
 * catalog's title. A row whose records cannot be read shows the server's integrity message and no link.
 */
function LineRow({ row, pluginTitle }: { row: RsiLine; pluginTitle: (id: string | null) => string }) {
  if (row.integrity_error)
    return (
      <tr data-line={row.id} data-integrity="">
        <td><span className="rsi-cell"><b className="mono">{row.title ?? row.id}</b><span className="label">{pluginTitle(row.plugin)}</span></span></td>
        <td><StatusBadge status="failed" label="Unreadable" /></td>
        <td colSpan={4}><span className="label">{row.integrity_error}</span></td>
      </tr>
    );
  const slots = rowSlots(row);
  return (
    <tr data-line={row.id} data-state={row.state ?? undefined}>
      <td><span className="rsi-cell"><a className="rsi-title" href={lineHref(row.id)}>{row.title ?? row.id}</a>
        <span className="label">{pluginTitle(row.plugin)} · {row.approval === "editor" ? "an editor approves" : "automatic"}</span></span></td>
      <td><span className="rsi-cell start">{row.state ? <StatusBadge status={row.state} label={stateLabel[row.state]} tone={stateTone(row.state)} /> : "—"}
        <span className="label">{stateDetail(row)}</span></span></td>
      <td><span className="rsi-cell">{slots.length > 0 && <Track slots={slots} label={`${row.generation} of ${row.generations} generations recorded`} />}
        <span className="mono label">{row.generation ?? "—"} / {row.generations ?? "—"}</span></span></td>
      <td>{row.current ? <span className="rsi-cell"><span className="mono">{short(row.current)}</span><span className="label">{currentKind(row)}</span></span>
        : <span className="label">None yet</span>}</td>
      <td>{row.last_decision ? <Decision outcome={row.last_decision.outcome} generation={row.last_decision.generation} /> : <span className="label">—</span>}</td>
      <td className="num"><Time className="label" at={secondsFromIso(row.updated_at)} ago /></td>
    </tr>
  );
}

/**
 * One line that waits for an editor, with what it waits for: the change and its evidence, or the reason it stopped.
 * `revision` is the catalog revision when the reader may write and the catalog is current, otherwise null, which
 * hides Retry. `onChanged` asks the page to read the catalog and the list again. Review and every other action
 * open the line page.
 */
function NeedsCard({ row, revision, onChanged }: { row: RsiLine; revision: string | null; onChanged: () => void }) {
  const awaiting = row.state === "awaiting_approval", failed = row.state === "failed";
  const tone = failed ? "danger" : "warn";
  // Only an approval card needs the decision record. Keying the poll on the line's `n` rereads it after any write.
  const detail = usePoll<RsiLineDetail>(awaiting ? linePath(row.id) : null, site.ui.library_poll_ms, row.n ?? 0);
  // The current artifact supplies the "before" value of each rule the candidate changes.
  const artifact = useArtifact(row.id, awaiting ? row.current : null);
  const rules = ruleTable(artifact.data);
  const decision = detail.data?.generations.find((g) => g.generation === row.pending?.generation)?.decision ?? null;
  const gate = decision?.gate;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const time = useTimeFormat();
  // How long the line has waited, from its last change, in the shared recency format: "8 min ago" reads as
  // "waiting 8 min" below, and a date (past a week) as "waiting since <date>".
  const age = time.ago(secondsFromIso(row.updated_at));
  /**
   * Retry a failed line at the `n` this list read. After success, or when the catalog or line revision was stale
   * (409/428), the page reads both again; any other error stays on the card.
   */
  async function retry() {
    if (!revision || row.n == null || busy) return;
    setBusy(true);
    setProblem("");
    try {
      await act(row.id, "retry", { base_revision: row.n }, revision);
      onChanged();
    } catch (e) {
      setProblem(errorText(e));
      if (needsReload(e)) onChanged();
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className={"card rsi-need tone-" + tone} data-line={row.id}>
      <div className="rsi-row">
        <Icon name={failed ? "fail" : awaiting ? "warn" : "pause"} size={16} />
        <b className="rsi-need-title">{row.title ?? row.id}</b>
        <span className="spacer" />
        <StatusBadge status={row.state!} tone={tone} label={awaiting && row.pending
          ? `${row.pending.kind === "promote" ? "Promotion" : "Rollback"} · g${row.pending.generation}`
          : stateLabel[row.state!] + (stateDetail(row) ? " · " + stateDetail(row) : "")} />
      </div>
      {awaiting && row.pending?.kind === "promote" && decision?.proposal ? <>
        <Change decision={decision} rules={rules ? new Map(rules) : null} />
        {gate && gate.assigned > 0 && <p className="label">Candidate {gate.candidate} of {gate.assigned} vs incumbent {gate.incumbent} of {gate.assigned} paired checks
          · {gate.healthy_flipped === 0 ? "no healthy start lost" : `${formatNumber(gate.healthy_flipped)} of healthy starts lost`}</p>}
      </> : <p className="label">{awaiting
        ? (row.pending?.kind === "promote" ? "The gate promoted a candidate. It becomes the current revision once an editor approves it."
          : `The rollback check found that a provisional promotion did worse than its parent${decision?.rollback.probability != null ? ` (probability ${formatNumber(decision.rollback.probability)})` : ""}. Approve restores the parent.`)
        : reasonText(row.reason) || (row.state === "paused" ? "An editor paused the line. Resume admits the next generation." : "")}</p>}
      {problem && <span className="label danger" role="alert">{problem}</span>}
      <div className="rsi-row">
        {failed && revision && <button type="button" className="btn sm" disabled={busy} onClick={() => void retry()}><Icon name="retry" size={14} />Retry</button>}
        <a className={"btn sm" + (awaiting ? " warn" : "")} href={lineHref(row.id)}>{awaiting ? (row.pending?.kind === "promote" ? "Review promotion" : "Review rollback") : "Open line"}</a>
        <span className="label">{awaiting ? (age.endsWith(" ago") ? "waiting " + age.slice(0, -4) : "waiting since " + age) : `${row.generation} / ${row.generations} generations`}</span>
      </div>
    </article>
  );
}

/** A static explainer of the five steps of one generation, shown under the lines table. */
function Loop() {
  const steps: [string, string][] = [
    ["Handle failures", "The current revision handles a panel of development failures."],
    ["Assign credit", "A credit rule blames the rules behind the misses."],
    ["Propose an edit", "The proposer changes the artifact and forecasts the gain."],
    ["Gate on paired checks", "Candidate and incumbent face the same development starts."],
    ["Keep or discard", "Promote, reject or skip. A promotion can wait for an editor."],
  ];
  return (
    <section className="card rsi-block" aria-label="What one generation does">
      <div className="rsi-row wrap"><h3>What one generation does</h3>
        <span className="label">Each generation runs as one study, so its inputs, cases and decision are pinned.</span></div>
      <ol className="rsi-loop">
        {steps.map(([title, text], index) => (
          <li key={title} data-last={index === steps.length - 1 || undefined}><span className="mono label">{index + 1}</span><b>{title}</b><span className="label">{text}</span></li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The RSI page. Without `?line=` it shows the workspace's lines; with it, the line view. The catalog is polled in
 * both views because it authorizes every write; the list poll stops while a line is open.
 */
export default function RsiPage() {
  // Follow in-app navigation between the list and a line.
  const [href, setHref] = useState(location.href);
  useEffect(() => {
    const changed = () => setHref(location.href);
    window.addEventListener("popstate", changed);
    window.addEventListener("hashchange", changed);
    return () => {
      window.removeEventListener("popstate", changed);
      window.removeEventListener("hashchange", changed);
    };
  }, []);
  // Read on every render; `href` above only triggers the render that picks up a new address.
  const lineId = lineParam();
  // Bumping `refresh` makes both polls read again at once (after a write, Reload or a stale revision).
  const [refresh, bump] = useState(0);
  const [fast, setFast] = useState(false);
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const catalog = usePoll<RsiCatalog>(catalogPath, site.ui.catalog_poll_ms, refresh);
  const listing = usePoll<{ lines: RsiLine[] }>(lineId ? null : linesPath, fast ? site.ui.run_poll_ms : site.ui.library_poll_ms, refresh);
  const lines = listing.data?.lines;
  // Poll at the run cadence while any line runs, so its track and state keep up; otherwise at the library cadence.
  const moving = !!lines?.some((row) => row.state === "running");
  useEffect(() => setFast(moving), [moving]);
  // A stale or failed catalog read cannot authorize a write.
  const catalogFresh = !!catalog.data && !catalog.error && !catalog.delayed && !catalog.accessDenied;
  const canEdit = !!catalog.data?.can_edit;
  const pluginTitle = (id: string | null) => catalog.data?.plugins.find((p) => p.id === id)?.title ?? id ?? "—";
  const reload = () => bump((n) => n + 1);
  // The dialog belongs to the address it opened on; its draft guard has already asked before a change.
  useEffect(() => setCreating(false), [href]);

  // Filter counts and the summary tiles. `kept` counts promotion and approval revisions still on a line's
  // history; a later rollback supersedes the ones it undid.
  const counts = useMemo(() => {
    const rows = lines ?? [];
    const count = (f: Filter) => rows.filter((row) => inFilter(row, f)).length;
    return {
      all: rows.length, active: count("active"), attention: count("attention"), ended: count("ended"),
      running: rows.filter((row) => row.active_run).length,
      recorded: rows.reduce((sum, row) => sum + (row.generation ?? 0), 0),
      kept: rows.reduce((sum, row) => sum + row.revisions.filter((r) => (r.kind === "promote" || r.kind === "approve") && !r.superseded).length, 0),
      approvals: rows.filter((row) => row.state === "awaiting_approval").length,
    };
  }, [lines]);
  // Cards only for readable lines; an unreadable one stays in the table under the Needs an editor filter.
  // At most three cards show; the rest are reached through that filter.
  const needs = (lines ?? []).filter((row) => !row.integrity_error && ATTENTION.includes(row.state!));
  const shown = (lines ?? []).filter((row) => inFilter(row, filter));
  const legendSlots = ["promote", "reject", "none", "rollback", "waiting", "running", "failed"] as const;

  // The list opens with the shared page-header and page-title classes: the title, its description line and the
  // page tools. The line view draws its own head with a breadcrumb back to the list. New line needs a fresh
  // catalog: its button stays visible but disabled while the catalog is stale or the dialog is open, and the
  // banner below says why. Reload re-reads the catalog and the list.
  return (
    <section className="page rsi-page">
      {!lineId && (
        <header className="page-header rsi-head">
          <div className="page-title"><h1>RSI</h1>
            <span className="label">Recursive self-improvement. A line improves one artifact over generations. Each generation runs as a study, and a gate decides which revision the line keeps.</span></div>
          <span className="spacer" />
          {canEdit && (
            <button type="button" className="btn primary" disabled={!catalogFresh || creating} onClick={() => setCreating(true)}>
              <Icon name="plus" size={15} />New line</button>
          )}
        </header>
      )}
      {catalog.accessDenied && <Banner tone="warn">Select a workspace you can read to open its RSI lines.</Banner>}
      {!catalog.accessDenied && (catalog.error || catalog.delayed) && (
        <Banner tone="warn" action={<button type="button" className="btn sm" onClick={reload}>Reload</button>}>
          {catalog.data ? "Showing the last verified RSI catalog. Lines cannot be started or changed until it is read again. " : ""}{catalog.error}
        </Banner>
      )}

      {lineId ? (
        <RsiLineView key={lineId} id={lineId} catalog={catalog.data} catalogFresh={catalogFresh} reloadCatalog={reload} />
      ) : (
        <>
          {needs.length > 0 && (
            <section className="rsi-needs" aria-label="Needs an editor">
              <div className="rsi-row"><span className="rsi-sec">Needs an editor</span><span className="rsi-count tone-warn mono">{needs.length}</span>
                <span className="spacer" /><span className="label">Lines that wait for an answer before the next generation</span></div>
              <div className="rsi-needs-grid">{needs.slice(0, 3).map((row) => (
                <NeedsCard key={row.id} row={row} revision={canEdit && catalogFresh ? catalog.data!.revision : null} onChanged={reload} />))}</div>
              {needs.length > 3 && <span className="label">{needs.length - 3} more below · choose Needs an editor to list them</span>}
            </section>
          )}

          {lines && lines.length > 0 && (
            <section className="rsi-tiles" aria-label="Summary">
              <div className="card rsi-tile"><span className="label">Running</span>
                <b className="mono">{counts.running}<small> of {catalog.data?.limits.max_active_lines_per_workspace ?? "—"} allowed</small></b>
                <span className="label">generation runs at once in this workspace</span></div>
              <div className="card rsi-tile"><span className="label">Waiting on an editor</span><b className={"mono" + (counts.attention ? " warn" : "")}>{counts.attention}</b>
                <span className="label">{counts.approvals} approval{counts.approvals === 1 ? "" : "s"} · {counts.attention - counts.approvals} paused or failed</span></div>
              <div className="card rsi-tile"><span className="label">Generations recorded</span><b className="mono">{counts.recorded}</b>
                <span className="label">across {counts.all} line{counts.all === 1 ? "" : "s"}</span></div>
              <div className="card rsi-tile"><span className="label">Promotions kept</span><b className="mono accent">{counts.kept}</b>
                <span className="label">revisions written by a promotion or approval</span></div>
            </section>
          )}

          <section className="card rsi-lines" aria-label="Lines in this workspace">
            <header className="card-head">
              <h2>Lines in this workspace</h2>
              {lines && <span className="mono label">{lines.length}</span>}
              <span className="spacer" />
              {catalog.data && !canEdit && <span className="label">Read only · starting or changing a line needs editor access</span>}
              {lines && lines.length > 0 && (
                <Segmented label="Show lines" value={filter} onChange={setFilter} options={[
                  ["all", `All ${counts.all}`], ["active", `Active ${counts.active}`], ["attention", `Needs an editor ${counts.attention}`], ["ended", `Ended ${counts.ended}`],
                ] as const} />
              )}
            </header>
            {listing.data && (listing.error || listing.delayed) && <Banner tone="warn">Showing the last verified line list. {listing.error}</Banner>}
            <div className="table-scroll">
              <table className="data-table rsi-table" aria-label="RSI lines">
                <thead>
                  <tr><th style={{ width: "26%" }}>Line</th><th style={{ width: "16%" }}>State</th><th style={{ width: "25%" }}>Generations</th>
                    <th style={{ width: "12%" }}>Current revision</th>
                    <th style={{ width: "12%" }} title="The gate outcome of the newest recorded generation">Last decision</th><th className="num" style={{ width: "9%" }}>Updated</th></tr>
                </thead>
                <tbody>
                  {!lines && !listing.error && <LoadingTableRow columns={6} label="Reading the lines…" />}
                  {!lines && listing.error && <tr><td colSpan={6}>{listing.error}</td></tr>}
                  {lines && lines.length === 0 && (
                    <tr><td colSpan={6}><span className="rsi-empty">No line has been started in this workspace.{canEdit ? " Start one with New line." : ""}</span></td></tr>
                  )}
                  {lines && lines.length > 0 && shown.length === 0 && <tr><td colSpan={6}><span className="label">No line matches this filter.</span></td></tr>}
                  {shown.map((row) => <LineRow key={row.id} row={row} pluginTitle={pluginTitle} />)}
                </tbody>
              </table>
            </div>
            {lines && lines.length > 0 && <TrackLegend slots={[...legendSlots]} />}
          </section>
          <Loop />
        </>
      )}

      {creating && catalog.data && (
        <NewLineDialog catalog={catalog.data} lines={lines ?? []} writable={catalogFresh} onReload={reload} onClose={() => setCreating(false)}
          created={(line) => { setCreating(false); reload(); navigateInApp(lineHref(line.id)); }} />
      )}
    </section>
  );
}
