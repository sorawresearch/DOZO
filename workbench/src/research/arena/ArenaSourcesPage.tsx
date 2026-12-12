// Where every published number comes from: pull the sources again, confirm or review values, and the change log.
// Source: design/prototype/ArenaSources.dc.html.
import { useEffect, useRef, useState } from "react";
import { Banner, Icon, useToast } from "../../ui";
import ArenaNav from "./ArenaNav";
import { arenaWrite, type Arena, type ArenaSources, type SampleCounts, type Pull, type Source, type SourceState } from "./arenaApi";
import { arenaHref, arenaParams, setArenaParams, sourceScore, suiteUnit } from "./arenaModel";
import { FamilyMark, SourceId, StateChip } from "./parts";
import { when } from "./ArenaModelPage";
import "./pages.css";

type Tab = "pull" | "review" | "log" | "all";
const TABS: Tab[] = ["pull", "review", "log", "all"];
const STATE_COLOR: Record<SourceState, string> = {
  current: "var(--success)", changed: "var(--warn)", unreachable: "var(--danger)", reading: "var(--accent)", waiting: "var(--disabled)", unconfirmed: "var(--warn)",
};
const LEGEND: SourceState[] = ["current", "changed", "unreachable", "reading", "waiting"];
const PROBLEM: (SourceState | undefined)[] = ["changed", "unreachable"];
const KIND: Record<Source["kind"], string> = { arxiv: "arXiv paper", github: "GitHub file", huggingface: "Hugging Face model card", page: "Web page", robodojo: "RoboDojo leaderboard" };
const reporter = (r: Source["reporter"]) => (r === "third" ? "Third-party" : "Self-reported");
const host = (url: string) => {
  try {
    const u = new URL(url);
    return u.host + u.pathname.replace(/\/$/, "");
  } catch {
    return url;
  }
};
const show = (v: unknown) => (typeof v === "number" ? String(v) : v == null ? "—" : String(v));

function countsText(counts: SampleCounts | undefined) {
  if (counts?.episodes == null && counts?.successes == null) return "Sample count unreported";
  return (counts.successes == null ? "" : counts.successes + " successes / ") + (counts.episodes ?? "unknown") + " episodes";
}

export default function ArenaSourcesPage({ arena, refresh }: { arena: ArenaSources; refresh: () => void }) {
  const toast = useToast();
  const initial = arenaParams().get("tab") as Tab;
  const [tab, setTabState] = useState<Tab>(TABS.includes(initial) ? initial : "pull");
  const target = tab === "all" ? arenaParams().get("source") : null;
  const targetRow = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    const row = targetRow.current;
    if (!row) return;
    row.querySelector("a")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center", inline: "nearest" });
  }, [target]);
  const savedSources = new Set(arena.published.map(p => p.source));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const setTab = (t: Tab) => {
    setTabState(t);
    setArenaParams({ tab: t === "pull" ? null : t, source: null });
  };

  const pull = arena.pull;
  const running = pull?.state === "running" || pull?.state === "stopping";
  const seeds = arena.sources.filter((s) => s.unconfirmed > 0);
  const missingEvidence = arena.published.filter(p => p.status === "unconfirmed" && !p.verification).length;
  const snapshotCount = arena.published.filter(p => p.status === "unconfirmed" && p.verification).length;
  const changeCount = arena.pending.length;
  const selected = new Set(arena.pending.filter(p => picked?.has(p.id)).map(p => p.id));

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
  const startPull = (sources?: string[]) => act("pull", async () => {
    await arenaWrite("/api/arena/pull", sources ? { sources } : {});
    refresh();
  });
  const stopPull = () => act("stop", async () => {
    if (!pull) return;
    await arenaWrite("/api/arena/stop", { pull_id: pull.id });
    refresh();
  });
  const decide = (label: string, decisions: { id: string; accept: boolean }[], done: string) => act(label, async () => {
    await arenaWrite("/api/arena/review", { decisions });
    refresh();
    setPicked(null);
    toast({ tone: "success", title: done });
  });

  const reading = pull?.only ?? arena.sources.map((s) => s.id);
  const done = pull ? reading.filter((id) => pull.sources[id] && pull.sources[id].state !== "waiting" && pull.sources[id].state !== "reading").length : 0;
  const total = reading.length;
  // Sources whose last reading needs attention can be pulled again without reading every source.
  const problems = pull && !running ? arena.sources.filter((s) => PROBLEM.includes(pull.sources[s.id]?.state)).map((s) => s.id) : [];
  const pullButton = running ? (
    <span className="arsrc-pulling" role="status">
      <Icon name="running" size={16} />
      {pull!.state === "stopping" ? "Stopping after this source" : `Pulling ${Math.min(done + 1, total)} of ${total}`}
      <button type="button" className="btn sm" onClick={stopPull} disabled={!arena.operator || pull!.state === "stopping" || busy === "stop"}
        title={arena.operator ? "Stop after the source being read" : "Stopping a pull requires edit access"}>Stop</button>
      <i style={{ width: (done / Math.max(1, total)) * 100 + "%" }} />
    </span>
  ) : (
    <>
      {problems.length > 0 && (
        <button type="button" className="btn" onClick={() => startPull(problems)} disabled={!arena.operator || busy === "pull"}
          title={arena.operator ? "Read only the changed and unreachable sources again" : "Pulling sources requires edit access to this workspace"}>
          <Icon name="retry" size={16} />Pull {problems.length} with problems
        </button>
      )}
      <button type="button" className="btn primary" onClick={() => startPull()} disabled={!arena.operator || busy === "pull"}
        title={arena.operator ? "Read every source again and list what changed" : "Pulling sources requires edit access to this workspace"}>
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
        {!arena.operator && !running && <span className="label">Pulling requires edit access</span>}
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
            {t === "all" && <span className="mono label">{arena.sources.length}</span>}
          </button>
        ))}
      </div>

      <div id={"arsrc-" + tab} role="tabpanel" className="arsrc-panel">
        {tab === "pull" && <PullTab arena={arena} pull={pull} pullOne={running || !arena.operator || busy === "pull" ? null : (id) => startPull([id])} />}
        {tab === "review" && (
          <>
            {!arena.can_review && <Banner tone="info">Confirming published values and accepting changes requires administrator access. You can read what is waiting.</Banner>}
            {!changeCount && !missingEvidence && <p className="arp-none">No changes or missing evidence require review.</p>}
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
                          <td className="label">{when(p.found_at)}</td>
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
            {seeds.filter((s) => !kept.has(s.id)).map((s) => {
              const values = arena.published.filter((p) => p.source === s.id && p.status === "unconfirmed");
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
            {!arena.log.length ? <p className="arp-none">No decisions recorded yet.</p> : (
              <div className="table-scroll">
                <table className="data-table arsrc-table">
                  <thead><tr><th>Date</th><th>What</th><th>Source</th><th>Decision</th><th>By</th></tr></thead>
                  <tbody>
                    {arena.log.map((l, i) => (
                      <tr key={i}>
                        <td className="mono label">{when(l.at)}</td>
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
        {tab === "all" && (
          <div className="card arp-table-card">
            <div className="table-scroll">
              <table className="data-table arsrc-table arsrc-list">
                <thead><tr><th>Source</th><th>State</th><th>Kind</th><th>Reports</th><th>Version</th><th>Last successful check</th><th className="num">Scores without lab attestation</th></tr></thead>
                <tbody>
                  {arena.sources.map((s) => (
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
                      <td className="label">{when(s.checked_at)}</td>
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

function PullTab({ arena, pull, pullOne }: { arena: ArenaSources; pull: Pull | null; pullOne: ((id: string) => void) | null }) {
  const stateOf = (s: Source): SourceState => pull?.sources[s.id]?.state ?? "waiting";
  const counts = new Map<SourceState, number>();
  arena.sources.forEach((s) => counts.set(stateOf(s), (counts.get(stateOf(s)) ?? 0) + 1));
  const max = Math.max(1, ...arena.history.map((h) => Object.values(h.counts).reduce((a, b) => a + (b ?? 0), 0)));
  return (
    <>
      <section className="card arp-table-card arsrc-pull">
        <div className="arp-head pad wrap">
          <h2 className="h2">
            {!pull ? "No pull has run yet" : pull.state === "running" ? `Pulling ${(pull.only ?? arena.sources).length} source${(pull.only ?? arena.sources).length === 1 ? "" : "s"}` : pull.state === "stopping" ? "Stopping the pull" : pull.state === "stopped" ? "Last pull was stopped" : "Last pull"}
          </h2>
          {pull && <span className="mono label">{pull.finished_at ? "finished " + when(pull.finished_at) : "started " + when(pull.started_at)} by {pull.by}</span>}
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
                const parts = (["unreachable", "changed", "current"] as const).map((k) => [k, h.counts[k] ?? 0] as const);
                const tip = `${when(h.at)} · ${parts.map(([k, n]) => n + " " + k).reverse().join(", ")}`;
                return (
                  <div key={i} className="arsrc-col" title={tip} aria-label={tip}>
                    {parts.filter(([, n]) => n > 0).map(([k, n]) => <span key={k} style={{ height: (n / max) * 100 + "%", background: STATE_COLOR[k] }} />)}
                  </div>
                );
              })}
            </div>
            <div className="arsrc-health labels">{arena.history.map((h, i) => <span key={i} className="mono label">{when(h.at)}</span>)}</div>
            <span className="arsrc-legend label">
              {(["current", "changed", "unreachable"] as const).map((k) => <span key={k}><i style={{ background: STATE_COLOR[k] }} />{k[0].toUpperCase() + k.slice(1)}</span>)}
            </span>
          </>
        )}
      </section>
    </>
  );
}
