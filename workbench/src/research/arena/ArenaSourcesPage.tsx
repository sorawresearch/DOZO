// Model arena → Sources: where every published number comes from. ArenaPage reads the sources part of the arena
// (GET /api/arena?part=sources, the ArenaSources fields) and passes it in. Tabs: Pull (the latest pull's progress
// and source health), Review (changed values and scores without evidence), Change log and All sources; the tab and
// a source to focus are kept in the URL (?tab=, ?source=). Workspace editors pull every source, or chosen ones,
// again (POST /api/arena/pull) and stop a running pull (/api/arena/stop); administrators accept or keep changed
// values and confirm a source's unconfirmed scores (/api/arena/review). The server enforces both roles; the page
// disables the controls and names the missing access.
// Source: design/prototype/ArenaSources.dc.html.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Banner, Icon, Time, useTimeFormat, useToast } from "../../ui";
import ArenaNav from "./ArenaNav";
import { arenaWrite, type Arena, type ArenaSources, type SampleCounts, type Pull, type Source, type SourceState } from "./arenaApi";
import { arenaHref, arenaParams, setArenaParams, sourceScore, suiteUnit } from "./arenaModel";
import { FamilyMark, SourceId, StateChip } from "./parts";
import "./pages.css";

/** The Sources tabs in display order. "pull" is the default and is left out of the URL. */
type Tab = "pull" | "review" | "log" | "all";
const TABS: Tab[] = ["pull", "review", "log", "all"];
/**
 * Status tokens per source state, for the progress bar, the legends and the health columns. A state is always shown
 * with its label as well. Reading takes the accent and waiting the disabled tone, as neither is an outcome.
 */
const STATE_COLOR: Record<SourceState, string> = {
  current: "var(--success)", changed: "var(--warn)", unreachable: "var(--danger)", reading: "var(--accent)", waiting: "var(--disabled)", unconfirmed: "var(--warn)",
};
/** States counted in the pull legend, in this order. */
const LEGEND: SourceState[] = ["current", "changed", "unreachable", "reading", "waiting"];
/** Outcomes that need attention: they offer "Pull n with problems" and show the source's note in All sources. */
const PROBLEM: (SourceState | undefined)[] = ["changed", "unreachable"];
/** What each kind of source is called in the source lists. */
const KIND: Record<Source["kind"], string> = { arxiv: "arXiv paper", github: "GitHub file", huggingface: "Hugging Face model card", page: "Web page", robodojo: "RoboDojo leaderboard" };
/** Who ran the evaluation a source reports: the model's authors, or a third party. */
const reporter = (r: Source["reporter"]) => (r === "third" ? "Third-party" : "Self-reported");
/** Host and path of a source URL without a trailing slash, or the text itself when it is not a URL. */
const host = (url: string) => {
  try {
    const u = new URL(url);
    return u.host + u.pathname.replace(/\/$/, "");
  } catch {
    return url;
  }
};
/** A pending change's earlier or new value as text: a version string, a number, or "—" when absent. */
const show = (v: unknown) => (typeof v === "number" ? String(v) : v == null ? "—" : String(v));

/** The sample behind a score change, such as "41 successes / 50 episodes"; either count may be unreported. */
function countsText(counts: SampleCounts | undefined) {
  if (counts?.episodes == null && counts?.successes == null) return "Sample count unreported";
  return (counts.successes == null ? "" : counts.successes + " successes / ") + (counts.episodes ?? "unknown") + " episodes";
}

/**
 * The Sources view.
 * @param arena The sources part of /api/arena, or null until the first read answers; the tabs and table heads
 *   render without it.
 * @param refresh Read the arena again; called after every pull, stop and review decision.
 * @param pending ArenaPage's shared loading or failure panel, shown where the data would be.
 */
export default function ArenaSourcesPage({ arena, refresh, pending }: { arena: ArenaSources | null; refresh: () => void; pending: ReactNode }) {
  const toast = useToast();
  // The tab is read from the URL once. ArenaPage remounts this view when the location changes through history
  // navigation, so a link to another tab still opens it.
  const initial = arenaParams().get("tab") as Tab;
  const [tab, setTabState] = useState<Tab>(TABS.includes(initial) ? initial : "pull");
  // A source named by ?source= (the Compare banner links to one) is focused and centered in All sources once the
  // list has loaded.
  const target = tab === "all" ? arenaParams().get("source") : null;
  const ready = !!arena;
  const targetRow = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    const row = targetRow.current;
    if (!row) return;
    row.querySelector("a")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center", inline: "nearest" });
  }, [target, ready]);
  // Sources that still back a published score, so an unreachable one is known to have saved values.
  const savedSources = new Set(arena?.published.map(p => p.source));
  // `busy` names the write in flight ("pull", "stop", "keep", "accept" or "seed:<source>") to disable its controls.
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Sources whose unconfirmed scores the operator set aside with Keep unconfirmed. This lives only in this view's
  // state, so a reload or a return to Sources shows them again.
  const [kept, setKept] = useState<Set<string>>(new Set());
  // The review selection as picked; `selected` below keeps only IDs that are still pending.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  // Switching tabs rewrites ?tab= in place and drops ?source=, so the focus target applies only to the opening link.
  const setTab = (t: Tab) => {
    setTabState(t);
    setArenaParams({ tab: t === "pull" ? null : t, source: null });
  };

  const pull = arena?.pull ?? null;
  const running = pull?.state === "running" || pull?.state === "stopping";
  // Sources with published scores nobody has confirmed yet; each gets a review card.
  const seeds = arena?.sources.filter((s) => s.unconfirmed > 0) ?? [];
  // Unconfirmed scores without verification evidence, and those backed by a verified publisher snapshot (which only
  // await an optional lab attestation).
  const missingEvidence = arena?.published.filter(p => p.status === "unconfirmed" && !p.verification).length ?? 0;
  const snapshotCount = arena?.published.filter(p => p.status === "unconfirmed" && p.verification).length ?? 0;
  const changeCount = arena?.pending.length ?? 0;
  // Picks filtered by the latest pending list, so once a read shows a change settled elsewhere it drops out of the
  // selection and the decision.
  const selected = new Set(arena?.pending.filter(p => picked?.has(p.id)).map(p => p.id));

  /** Run one write under a busy label; a failure shows in the page banner instead of a toast. */
  async function act(label: string, run: () => Promise<unknown>) {
    setBusy(label);
    setError(null);
    try {
      await run();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }
  // Start a pull of every source, or of `sources` only. The server answers at once (202); progress arrives by
  // polling, which ArenaPage speeds up while the pull runs.
  const startPull = (sources?: string[]) => act("pull", async () => {
    await arenaWrite("/api/arena/pull", sources ? { sources } : {});
    refresh();
  });
  // Ask the running pull to stop after the source it is reading. `pull_id` makes the server refuse to stop a
  // different pull than the one shown.
  const stopPull = () => act("stop", async () => {
    if (!pull) return;
    await arenaWrite("/api/arena/stop", { pull_id: pull.id });
    refresh();
  });
  // Send review decisions: accept or keep each pending change, or the "seed:<source>" decision that confirms a
  // source's unconfirmed scores. Administrators only. Success clears the selection and confirms with a toast.
  const decide = (label: string, decisions: { id: string; accept: boolean }[], done: string) => act(label, async () => {
    await arenaWrite("/api/arena/review", { decisions });
    refresh();
    setPicked(null);
    toast({ tone: "success", title: done });
  });

  // Progress counts the sources this pull reads (`only` when it was limited) that have left waiting and reading.
  const reading = pull?.only ?? arena?.sources.map((s) => s.id) ?? [];
  const done = pull ? reading.filter((id) => pull.sources[id] && pull.sources[id].state !== "waiting" && pull.sources[id].state !== "reading").length : 0;
  const total = reading.length;
  // Once the latest pull has ended, sources it found changed or unreachable can be pulled again without reading
  // every source.
  const problems = arena && pull && !running ? arena.sources.filter((s) => PROBLEM.includes(pull.sources[s.id]?.state)).map((s) => s.id) : [];
  // While a pull runs: its progress, with Stop for editors until the stop is requested. Otherwise Pull n with
  // problems and Pull all now; without edit access they stay disabled and their titles say why.
  const pullButton = running ? (
    <span className="arsrc-pulling" role="status">
      <Icon name="running" size={16} />
      {pull!.state === "stopping" ? "Stopping after this source" : `Pulling ${Math.min(done + 1, total)} of ${total}`}
      <button type="button" className="btn sm" onClick={stopPull} disabled={!arena?.operator || pull!.state === "stopping" || busy === "stop"}
        title={arena?.operator ? "Stop after the source being read" : "Stopping a pull requires edit access"}>Stop</button>
      <i style={{ width: (done / Math.max(1, total)) * 100 + "%" }} />
    </span>
  ) : (
    <>
      {problems.length > 0 && (
        <button type="button" className="btn" onClick={() => startPull(problems)} disabled={!arena?.operator || busy === "pull"}
          title={arena?.operator ? "Read only the changed and unreachable sources again" : "Pulling sources requires edit access to this workspace"}>
          <Icon name="retry" size={16} />Pull {problems.length} with problems
        </button>
      )}
      <button type="button" className="btn primary" onClick={() => startPull()} disabled={!arena?.operator || busy === "pull"}
        title={!arena || arena.operator ? "Read every source again and list what changed" : "Pulling sources requires edit access to this workspace"}>
        <Icon name="retry" size={16} />Pull all now
      </button>
    </>
  );

  return (
    <>
      <ArenaNav arena={arena} refresh={refresh} active="sources" description="Where every number in the arena comes from." />
      <div className="page-header arc-top">
        <h2 className="arc-h">Sources</h2>
        <a className="btn" href={arenaHref("imports")}><Icon name="plus" size={16} />Import a leaderboard or paper</a>
        <span className="spacer" />
        {arena && !arena.operator && !running && <span className="label">Pulling requires edit access</span>}
        {pullButton}
      </div>

      {error && <Banner tone="danger">{error}</Banner>}

      <div className="line-tabs" role="tablist" aria-label="Sources">
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} aria-controls={"arsrc-" + t} onClick={() => setTab(t)}>
            {t === "pull" ? "Pull" : t === "review" ? "Review" : t === "log" ? "Change log" : "All sources"}
            {t === "pull" && running && <span className="ar-chip st-reading arsrc-count">{done} of {total}</span>}
            {t === "review" && changeCount > 0 && <span className="ar-chip st-changed arsrc-count">{changeCount} change{changeCount === 1 ? "" : "s"}</span>}
            {t === "review" && missingEvidence > 0 && <span className="ar-chip st-unconfirmed arsrc-count">{missingEvidence} missing evidence</span>}
            {t === "all" && <span className="mono label">{arena?.sources.length ?? "—"}</span>}
          </button>
        ))}
      </div>

      <div id={"arsrc-" + tab} role="tabpanel" className="arsrc-panel">
        {!arena && (tab === "pull" || tab === "review") && <section className="card ar-pending">{pending}</section>}
        {!arena && tab === "pull" && <section className="card arp-card"><div className="arp-head"><h2 className="h2">Source health</h2></div></section>}
        {arena && tab === "pull" && <PullTab arena={arena} pull={pull} pullOne={running || !arena.operator || busy === "pull" ? null : (id) => startPull([id])} />}
        {arena && tab === "review" && (
          <>
            {!arena.can_review && <Banner tone="info">Confirming published values and accepting changes requires administrator access. You can read what is waiting.</Banner>}
            {!changeCount && !missingEvidence && <p className="arp-none">No changes or missing evidence require review.</p>}
            {/* Changes found by pulls; the arena keeps the earlier values until an administrator accepts or keeps each. */}
            {arena.pending.length > 0 && (
              <div className="card arsrc-review">
                <div className="arsrc-review-head">
                  <Icon name="warn" size={16} />
                  <h2 className="h2">{arena.pending.length} change{arena.pending.length > 1 ? "s" : ""} found by pulls</h2>
                </div>
                <div className="table-scroll">
                  <table className="data-table arsrc-table">
                    <thead><tr><th><input type="checkbox" aria-label="Select all current changes" disabled={!arena.can_review}
                      checked={selected.size === arena.pending.length}
                      onChange={e => setPicked(new Set(e.target.checked ? arena.pending.map(p => p.id) : []))} /></th><th>What changed</th><th>Source</th><th className="num">Was</th><th className="num">Now</th><th>Found</th></tr></thead>
                    <tbody>
                      {arena.pending.map((p) => (
                        <tr key={p.id}>
                          <td><input type="checkbox" aria-label={"Select " + p.label} checked={selected.has(p.id)} disabled={!arena.can_review}
                            onChange={(e) => {
                              const next = new Set(selected);
                              if (e.target.checked) next.add(p.id); else next.delete(p.id);
                              setPicked(next);
                            }} /></td>
                          <td>{p.label}<span className="label"> · {p.kind === "version" ? "version" : "value"}</span></td>
                          <td><a href={p.evidence_url || arena.sources.find(s => s.id === p.source)?.url} target="_blank" rel="noreferrer"><SourceId id={p.source} /> {p.locator || "Source"}</a></td>
                          <td className="num mono arsrc-was">{show(p.was)}{p.kind === "score" && <small className="label"> · {countsText(p.previous_counts)}</small>}</td>
                          <td className="num mono arsrc-now">{show(p.now)}{p.kind === "score" && <small className="label"> · {countsText(p)}</small>}</td>
                          <td className="label"><Time at={p.found_at || null} ago /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="arsrc-foot">
                  <span className="label">The arena keeps the earlier values until you decide.</span>
                  <button type="button" className="btn" disabled={!arena.can_review || !selected.size || !!busy}
                    onClick={() => decide("keep", [...selected].map((id) => ({ id, accept: false })), "Kept the earlier values")}>Keep as it was</button>
                  <button type="button" className="btn primary" disabled={!arena.can_review || !selected.size || !!busy}
                    title={arena.can_review ? undefined : "Requires administrator access"}
                    onClick={() => decide("accept", [...selected].map((id) => ({ id, accept: true })), `Accepted ${selected.size} change${selected.size > 1 ? "s" : ""}`)}>
                    <Icon name="check" size={16} />Accept {selected.size} selected
                  </button>
                </div>
              </div>
            )}
            {snapshotCount > 0 && <p className="label">{snapshotCount} verified publisher scores are available for optional lab attestation.</p>}
            {/* One card per source with unconfirmed scores, unless the operator chose Keep unconfirmed for it. */}
            {seeds.filter((s) => !kept.has(s.id)).map((s) => {
              const values = arena.published.filter((p) => p.source === s.id && p.status === "unconfirmed");
              // Confirm records a lab attestation for the whole source. It is offered only when every unconfirmed
              // value carries verification evidence; otherwise the card asks for evidence first.
              const verified = values.every(p => p.verification);
              // One row per model and benchmark, one column per suite.
              const groups = [...new Set(values.map((p) => p.model + "|" + p.benchmark))];
              const suites = [...new Set(values.map((p) => p.benchmark))].flatMap((b) => arena.protocols[b]?.suites ?? []);
              const suiteIds = [...new Set(suites.map((x) => x.id))];
              return (
                <div key={s.id} className="card arsrc-review">
                  <div className="arsrc-review-head">
                    <Icon name={verified ? "info" : "warn"} size={16} />
                    <h2 className="h2">{s.unconfirmed} published score{s.unconfirmed === 1 ? "" : "s"} · {verified ? "Optional lab attestation" : "Evidence needed"}</h2>
                    <span className="spacer" />
                    <a className="arp-src" href={s.url} target="_blank" rel="noreferrer" title={s.title}><SourceId id={s.id} /><span>{s.title}</span></a>
                  </div>
                  <div className="table-scroll">
                    <table className="data-table arsrc-table arsrc-matrix">
                      <thead><tr><th>Model</th>{suiteIds.map((id) => <th key={id} className="num">{suites.find((x) => x.id === id)?.label ?? id}</th>)}<th>Protocol</th></tr></thead>
                      <tbody>
                        {groups.map((g) => {
                          const [model, bench] = g.split("|");
                          const rows = values.filter((p) => p.model === model && p.benchmark === bench);
                          const m = arena.models.find((x) => x.id === model);
                          const first = rows[0];
                          return (
                            <tr key={g}>
                              <td><span className="arsrc-model"><FamilyMark family={arena.families.find((f) => f.id === m?.family)} size={18} />{m?.name ?? model}<span className="label">{arena.protocols[bench]?.label ?? bench}</span></span></td>
                              {suiteIds.map((id) => {
                                const p = rows.find((r) => r.suite === id);
                                return <td key={id} className="num mono">{p ? <a href={p.evidence_url || s.url} title={p.locator || s.title} target="_blank" rel="noreferrer">{sourceScore(p.value,p.metric_unit ?? suiteUnit(arena.protocols[bench]?.suites.find(suite => suite.id === id)))}</a> : "—"}</td>;
                              })}
                              <td className="label">{first.deviation ? "≠ " + first.deviation : first.third_party ? "Reference · third-party run" : "Reference"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div className="arsrc-foot">
                    <span className="label">A lab attestation records who reviewed these scores and when.</span>
                    <button type="button" className="btn" onClick={() => setKept(new Set(kept).add(s.id))} title="Leave these values marked as not yet confirmed and hide them until the page is reloaded">Keep unconfirmed</button>
                    <button type="button" className="btn primary" disabled={!arena.can_review || !verified || !!busy}
                      title={!verified ? "Verified source evidence is required" : !arena.can_review ? "Requires administrator access" : undefined}
                      onClick={() => decide("seed:" + s.id, [{ id: "seed:" + s.id, accept: true }], `Confirmed ${s.unconfirmed} value${s.unconfirmed > 1 ? "s" : ""} from source ${s.id}`)}>
                      <Icon name="check" size={16} />Confirm {s.unconfirmed}
                    </button>
                  </div>
                </div>
              );
            })}
            {kept.size > 0 && (
              <p className="label">{kept.size} source{kept.size > 1 ? "s" : ""} kept unconfirmed for now. <button type="button" className="text-btn" onClick={() => setKept(new Set())}>Show again</button></p>
            )}
          </>
        )}
        {tab === "log" && (
          <div className="card arp-table-card">
            {arena && !arena.log.length ? <p className="arp-none">No decisions recorded yet.</p> : (
              <div className="table-scroll">
                <table className="data-table arsrc-table">
                  <thead><tr><th>Date</th><th>What</th><th>Source</th><th>Decision</th><th>By</th></tr></thead>
                  <tbody>
                    {!arena && <tr><td colSpan={5} className="loading-table-cell">{pending}</td></tr>}
                    {arena?.log.map((l, i) => (
                      <tr key={i}>
                        <td className="mono label"><Time at={l.at || null} ago /></td>
                        <td>{l.what}</td>
                        <td><SourceId id={l.source} /></td>
                        <td><span className={"ar-chip" + (l.decision === "Accepted" ? " st-current" : "")}>{l.decision}</span></td>
                        <td>{l.by}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
        {/* Every registered source. One with unconfirmed scores that was never checked reads Waiting, not To confirm. */}
        {tab === "all" && (
          <div className="card arp-table-card">
            <div className="table-scroll">
              <table className="data-table arsrc-table arsrc-list">
                <thead><tr><th>Source</th><th>State</th><th>Kind</th><th>Reports</th><th>Version</th><th>Last successful check</th><th className="num">Scores without lab attestation</th></tr></thead>
                <tbody>
                  {!arena && <tr><td colSpan={7} className="loading-table-cell">{pending}</td></tr>}
                  {arena?.sources.map((s) => (
                    <tr key={s.id} ref={s.id === target ? targetRow : null} aria-current={s.id === target || undefined}>
                      <td><SourceCell s={s} /></td>
                      <td>
                        <StateChip state={s.state === "unconfirmed" && !s.checked_at ? "waiting" : s.state} />
                        {PROBLEM.includes(s.state) && s.note && <span className="label arsrc-note">{s.note}</span>}
                        {savedSources.has(s.id) && <span className="label arsrc-note">Saved scores available</span>}
                      </td>
                      <td>{KIND[s.kind]}<small className="label"> · {s.extracts_scores ? "Score extraction" : "Metadata"}</small></td>
                      <td><span className={"ar-chip" + (s.reporter === "third" ? " st-reading" : "")}>{reporter(s.reporter)}</span></td>
                      <td className="mono label">{s.version ?? "No live version"}</td>
                      <td className="label"><Time at={s.checked_at || null} ago /></td>
                      <td className="num mono">{s.unconfirmed || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

/** A source's ID badge (lab sources are marked as ours), its linked title and its host and path. */
function SourceCell({ s }: { s: Source }) {
  return (
    <span className="arsrc-source">
      <SourceId id={s.id} />
      <span className="arsrc-title">
        <a href={s.url} target="_blank" rel="noreferrer" title={s.title}>{s.title}</a>
        <span className="mono label">{host(s.url)}</span>
      </span>
    </span>
  );
}

/**
 * The Pull tab: the latest pull's per-source progress and outcome, then Source health, a stacked column per
 * recent pull (arena.history) colored by outcome.
 * @param pull The latest pull, or null when none has run.
 * @param pullOne Pull one source again; null disables the row buttons while a pull runs, without edit access, or
 *   while a pull request is in flight.
 */
function PullTab({ arena, pull, pullOne }: { arena: ArenaSources; pull: Pull | null; pullOne: ((id: string) => void) | null }) {
  const time = useTimeFormat();
  // A source the pull record does not mention counts as waiting.
  const stateOf = (s: Source): SourceState => pull?.sources[s.id]?.state ?? "waiting";
  const counts = new Map<SourceState, number>();
  arena.sources.forEach((s) => counts.set(stateOf(s), (counts.get(stateOf(s)) ?? 0) + 1));
  // Every health column shares one height scale: the largest number of sources any listed pull counted.
  const max = Math.max(1, ...arena.history.map((h) => Object.values(h.counts).reduce((a, b) => a + (b ?? 0), 0)));
  return (
    <>
      <section className="card arp-table-card arsrc-pull">
        <div className="arp-head pad wrap">
          <h2 className="h2">
            {!pull ? "No pull has run yet" : pull.state === "running" ? `Pulling ${(pull.only ?? arena.sources).length} source${(pull.only ?? arena.sources).length === 1 ? "" : "s"}` : pull.state === "stopping" ? "Stopping the pull" : pull.state === "stopped" ? "Last pull was stopped" : "Last pull"}
          </h2>
          {pull && <span className="mono label">{pull.finished_at ? <>finished <Time at={pull.finished_at} ago /></> : <>started <Time at={pull.started_at || null} ago /></>} by {pull.by}</span>}
          <span className="spacer" />
          {pull && (
            <span className="arsrc-legend label">
              {LEGEND.filter((s) => counts.get(s)).map((s) => <span key={s}><i style={{ background: STATE_COLOR[s] }} />{s[0].toUpperCase() + s.slice(1)} <b className="mono">{counts.get(s)}</b></span>)}
            </span>
          )}
        </div>
        {!pull ? (
          <p className="arp-none">Pull all now reads registered score tables and checks source metadata. Changed values appear for review. Published values stay as they are until an administrator accepts a change.</p>
        ) : (
          <>
            <div className="arsrc-bar" aria-hidden="true">
              {arena.sources.map((s) => <span key={s.id} className={stateOf(s) === "reading" ? "live" : ""} style={{ background: STATE_COLOR[stateOf(s)] }} title={`${s.id} · ${stateOf(s)}`} />)}
            </div>
            <div className="table-scroll">
              <table className="data-table arsrc-table arsrc-list">
                <thead><tr><th>Source</th><th>State</th><th>Reports</th><th>Version</th><th className="num">Took</th><th aria-label="Pull again" /></tr></thead>
                <tbody>
                  {arena.sources.map((s) => {
                    const r = pull.sources[s.id];
                    return (
                      <tr key={s.id} className={"st-row-" + stateOf(s)}>
                        <td><SourceCell s={s} /></td>
                        <td><StateChip state={stateOf(s)} />{r?.note && <span className="label arsrc-note">{r.note}</span>}</td>
                        <td><span className={"ar-chip" + (s.reporter === "third" ? " st-reading" : "")}>{reporter(s.reporter)}</span></td>
                        <td className="mono label">{r?.version ?? s.version ?? "—"}</td>
                        <td className="num mono label">{r?.took != null ? r.took + " s" : "—"}</td>
                        <td className="arsrc-act">
                          <button type="button" className="icon-btn sm" onClick={() => pullOne?.(s.id)} disabled={!pullOne}
                            aria-label={`Pull ${s.title} again`} title="Pull this source again"><Icon name="retry" size={14} /></button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <section className="card arp-card">
        <div className="arp-head"><h2 className="h2">Source health</h2><span className="label">{arena.history.length ? `Last ${arena.history.length} pull${arena.history.length > 1 ? "s" : ""}` : ""}</span></div>
        {!arena.history.length ? <p className="arp-none">No pull has finished yet.</p> : (
          <>
            <div className="arsrc-health">
              {arena.history.map((h, i) => {
                // Stacked top to bottom as unreachable, changed, current; the title lists them current first.
                const parts = (["unreachable", "changed", "current"] as const).map((k) => [k, h.counts[k] ?? 0] as const);
                const tip = `${time(h.at || null)} · ${parts.map(([k, n]) => n + " " + k).reverse().join(", ")}`;
                return (
                  <div key={i} className="arsrc-col" title={tip} aria-label={tip}>
                    {parts.filter(([, n]) => n > 0).map(([k, n]) => <span key={k} style={{ height: (n / max) * 100 + "%", background: STATE_COLOR[k] }} />)}
                  </div>
                );
              })}
            </div>
            <div className="arsrc-health labels">{arena.history.map((h, i) => <span key={i} className="mono label"><Time at={h.at || null} ago /></span>)}</div>
            <span className="arsrc-legend label">
              {(["current", "changed", "unreachable"] as const).map((k) => <span key={k}><i style={{ background: STATE_COLOR[k] }} />{k[0].toUpperCase() + k.slice(1)}</span>)}
            </span>
          </>
        )}
      </section>
    </>
  );
}
