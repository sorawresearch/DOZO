// One RSI line: its generation track, the pending approval or the active run, the current revision, the gain of
// each generation, the generation table, the lineage, credit, calibration, settings and history.
// The address is ?line=<id>#rsi, so a reload reopens the line.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { relatedWrite } from "../../catalogReads";
import { routeHref } from "../../routes";
import { site } from "../../site";
import { Banner, PanelPending, Icon, StatusBadge } from "../../ui";
import { LoadingState } from "../../ui/LoadingState";
import { formatNumber, reasons } from "../studies/api";
import {
  act,
  digest,
  kindLabel,
  linePath,
  needsReload,
  outcomeLabel,
  revisionHref,
  short,
  stateLabel,
  stateTone,
  verdictLabel,
  when,
  type RsiAction,
  type RsiCatalog,
  type RsiDecision,
  type RsiGeneration,
  type RsiLineDetail,
  type RsiLineGenerations,
  type RsiLineHead,
  type RsiRevision,
  type RsiState,
} from "./api";
import { EvolutionTree } from "./EvolutionTree";
import { CalibrationChart, Decision, GainChart, groupGenerations, signed, TrackLegend, type GenerationGroup } from "./parts";

/** Actions an editor can take in each state. Approve and decline sit on the approval card. */
const ACTIONS: Record<RsiState, RsiAction[]> = {
  running: ["pause", "cancel"],
  paused: ["resume", "cancel"],
  failed: ["retry", "cancel"],
  awaiting_approval: ["pause", "cancel"],
  completed: [],
  cancelled: [],
};
/** States in which a rollback is accepted (dozo/robot_learning/rsi/lines.py). */
const ROLLBACK: RsiState[] = ["paused", "awaiting_approval", "failed"];
const actionLabel: Record<RsiAction, string> = {
  pause: "Pause", resume: "Resume", cancel: "Cancel line", retry: "Retry", approve: "Approve", decline: "Decline",
  rollback: "Roll back to this revision",
};
const actionIcon: Partial<Record<RsiAction, "pause" | "play" | "retry">> = { pause: "pause", resume: "play", retry: "retry" };

/** A Studies link that opens one generation run. */
function runHref(run: string) {
  const [path, hash] = routeHref("studies").split("#");
  return path + "?run=" + encodeURIComponent(run) + "#" + hash;
}
const option = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
export function reasonText(reason: string | null) {
  if (!reason) return "";
  if (reason === "code_changed") return "The code or the plug-in entry changed since the previous generation. Resume checks the line's settings against it and continues on the new code.";
  if (reason === "admission") return "The next generation run could not be admitted.";
  if (reason === "integrity") return "A record of the line does not match its digest.";
  if (reason === "driver") return "The driver could not record a generation.";
  return reasons[reason] ?? reason.replaceAll("_", " ");
}

/** The current revision's artifact, read once per revision. A rule table shows its rules; other kinds their keys. */
export function useArtifact(line: string, revision: string | null) {
  const [refresh, bump] = useState(0);
  const { data, error } = usePoll<Record<string, unknown>>(
    revision ? revisionHref(line, revision) : null, site.ui.library_poll_ms, refresh, false,
  );
  return { data, error, retry: () => bump(n => n + 1) };
}
export function ruleTable(artifact: Record<string, unknown> | null): [string, unknown][] | null {
  const rules = artifact?.rules;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return null;
  const order = Array.isArray(artifact.priority) ? (artifact.priority as string[]) : [];
  const names = Object.keys(rules as object).sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) || a.localeCompare(b);
  });
  return names.map((name) => [name, (rules as Record<string, unknown>)[name]]);
}

function Facts({ entries }: { entries: [string, ReactNode][] }) {
  return <dl className="rsi-facts">{entries.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>;
}

/** Filled squares for passes out of the paired checks; a bar once there are too many to count by eye. */
function Passes({ passed, of }: { passed: number; of: number }) {
  if (of > 32) return <span className="rsi-bar"><i style={{ width: (100 * passed) / Math.max(1, of) + "%" }} /></span>;
  return <span className="rsi-passes">{Array.from({ length: of }, (_, i) => <i key={i} data-pass={i < passed || undefined} />)}</span>;
}

export function Change({ decision, rules }: { decision: RsiDecision; rules: Map<string, unknown> | null }) {
  const changed = decision.proposal?.changed ?? [];
  return (
    <span className="rsi-change mono">
      {changed.map(([rule, value]) => (
        <span key={rule}><span className="label">{rule}</span>{" "}
          {rules?.has(rule) && <><s className="label">{option(rules.get(rule))}</s>{" → "}</>}
          {!rules?.has(rule) && "→ "}<b>{option(value)}</b></span>
      ))}
    </span>
  );
}

/** The approval card: what the candidate changes and the evidence the gate saw. */
function Approval({ detail, rules, writable, busy, send }: {
  detail: RsiLineDetail; rules: Map<string, unknown> | null; writable: boolean; busy: string; send: (action: RsiAction) => void;
}) {
  const pending = detail.pending!, line = detail.line, promote = pending.kind === "promote";
  const decision = detail.generations.find((row) => row.generation === pending.generation)?.decision ?? null;
  const proposal = decision?.proposal, gate = decision?.gate;
  const measured = detail.gains.find((row) => row.generation === pending.generation)?.measured_gain ?? null;
  const { accept, final_accept, gain_margin: margin } = line.settings.gate_params;
  const threshold = gate?.stopped_early ? accept : final_accept;
  const rollbackAt = line.settings.gate_params.rollback;
  return (
    <section className="card rsi-approval" aria-label="Pending approval" data-kind={pending.kind}>
      <div className="rsi-row start">
        <span className="rsi-glyph tone-warn"><Icon name="warn" size={18} /></span>
        <div className="rsi-cell">
          <h3>{promote ? `Generation ${pending.generation} proposes a promotion` : `Generation ${pending.generation} proposes a rollback`}</h3>
          <p className="label">{promote
            ? `The gate accepted the candidate${gate ? ` after ${gate.assigned} paired checks` : ""}. Approve makes it the current revision. Decline keeps the current revision and records the edit as rejected.`
            : "The rollback check found that the provisional promotion did worse than its parent. Approve restores the parent as a new revision. Decline keeps the current revision."}</p>
        </div>
      </div>
      {promote && proposal && (
        <div className="rsi-evidence wide">
          <span className="rsi-sec">Change</span>
          <Change decision={decision!} rules={rules} />
          <span className="spacer" />
          <span className="mono label">{digest(proposal.base_sha256)} → {digest(pending.sha256 ?? proposal.candidate_sha256)}</span>
        </div>
      )}
      <div className="rsi-evidence-grid">
        {promote ? <>
          <div className="rsi-evidence"><span className="label">Predicted gain</span>
            <b className="mono">{signed(proposal?.predicted_gain)}</b>
            {proposal?.interval ? <Interval low={proposal.interval[0]} high={proposal.interval[1]} value={proposal.predicted_gain!} /> : null}
            <span className="label">{proposal?.interval ? `95% interval ${signed(proposal.interval[0])} to ${signed(proposal.interval[1])}` : "No forecast · the proposer drew the option without a predictor"}</span></div>
          <div className="rsi-evidence"><span className="label">Paired development checks</span>
            {gate && gate.assigned > 0 ? <>
              <b className="mono">{gate.candidate} <small>vs</small> {gate.incumbent} <small>of {gate.assigned}</small></b>
              <span className="rsi-pair"><span className="label">candidate</span><Passes passed={gate.candidate} of={gate.assigned} /></span>
              <span className="rsi-pair"><span className="label">incumbent</span><Passes passed={gate.incumbent} of={gate.assigned} /></span>
              <span className="label">verified rate {signed(measured)} · {gate.healthy_flipped > 0 ? `${formatNumber(gate.healthy_flipped)} of healthy starts lost` : "no healthy start lost"}</span>
            </> : <span className="label">No paired check ran.</span>}</div>
          <div className="rsi-evidence"><span className="label">{gate?.gate === "paired_fixed" ? "Margin" : "Gate probability"}</span>
            {gate?.gate === "paired_fixed" ? <>
              <b className="mono">{signed(measured)}</b>
              <span className="label">promotes at {signed(margin)} or more · {gate.stopped_early ? "stopped early" : "all checks run"}</span>
            </> : <>
              <b className="mono">{gate?.probability == null ? "—" : formatNumber(gate.probability)}</b>
              {gate?.probability != null && <Threshold value={gate.probability} mark={threshold} />}
              <span className="label">accepts at {threshold ?? "—"} · {gate?.provisional ? "provisional" : "full panel"}</span>
            </>}</div>
        </> : <>
          <div className="rsi-evidence"><span className="label">Probability it beats its parent</span>
            <b className="mono">{decision?.rollback.probability == null ? "—" : formatNumber(decision.rollback.probability)}</b>
            {decision?.rollback.probability != null && <Threshold value={decision.rollback.probability} mark={rollbackAt} tone="warn" />}
            <span className="label">rolls back at {rollbackAt ?? "—"} or below</span></div>
          <div className="rsi-evidence"><span className="label">Restores</span>
            <b className="mono">{digest(decision?.rollback.parent_sha256 ?? pending.sha256)}</b>
            <span className="label">the parent of the provisional promotion</span></div>
        </>}
      </div>
      {!pending.sha256 && <Banner tone="warn">The scored artifact could not be verified. Restore it before approving, or decline to keep the current revision.</Banner>}
      {writable && line.state === "awaiting_approval" && (
        <div className="rsi-actions">
          <button type="button" className="btn primary" disabled={!!busy || !pending.sha256} onClick={() => send("approve")}>
            <Icon name="check" size={15} />{busy === "approve" ? "Approving…" : promote ? "Approve promotion" : "Approve rollback"}</button>
          <button type="button" className="btn" disabled={!!busy} onClick={() => send("decline")}>{busy === "decline" ? "Declining…" : "Decline"}</button>
          <span className="spacer" />
          {detail.generations.find((row) => row.generation === pending.generation)?.run &&
            <a className="label rsi-link" href={runHref(detail.generations.find((row) => row.generation === pending.generation)!.run!)}>
              Generation {pending.generation} run <span className="mono">{short(detail.generations.find((row) => row.generation === pending.generation)!.run)}</span></a>}
        </div>
      )}
      {line.state === "paused" && <span className="label">The line is paused. Resume it to answer this approval.</span>}
    </section>
  );
}

function Interval({ low, high, value }: { low: number; high: number; value: number }) {
  const span = Math.max(Math.abs(low), Math.abs(high), 0.05) * 1.25, x = (v: number) => 50 + (50 * v) / span;
  return (
    <span className="rsi-interval" aria-hidden="true">
      <i className="zero" style={{ left: "50%" }} />
      <i className="range" style={{ left: x(low) + "%", width: x(high) - x(low) + "%" }} />
      <i className="dot" style={{ left: x(value) + "%" }} />
    </span>
  );
}
function Threshold({ value, mark, tone }: { value: number; mark?: number; tone?: "warn" }) {
  return (
    <span className={"rsi-threshold" + (tone ? " tone-" + tone : "")} aria-hidden="true">
      <span className="rsi-bar"><i style={{ width: Math.min(100, Math.max(0, value * 100)) + "%" }} /></span>
      {mark != null && <i className="mark" style={{ left: mark * 100 + "%" }} />}
    </span>
  );
}

/** What the line is doing when nothing waits for an editor. */
function Status({ detail, lastMessage }: { detail: RsiLineDetail; lastMessage?: string | null }) {
  const line = detail.line, run = detail.active_run;
  const progress = run?.progress && run.progress.total > 0 ? run.progress : null;
  const live = ["waiting", "queued", "running"].includes(run?.state ?? "");
  if (run)
    return (
      <section className="card rsi-status" aria-label="Active generation">
        <div className="rsi-row wrap">
          <h3>Generation {line.generation} run</h3>
          {run.state ? <StatusBadge status={run.state} /> : <span className="label">record gone</span>}
          <span className="spacer" />
          <a className="btn sm" href={runHref(run.id)}><Icon name="flow" size={14} />Study run {short(run.id)}</a>
        </div>
        {live ? <LoadingState label={progress?.stage ?? run.message ?? "The generation has not reported progress yet."} completed={progress?.done} total={progress?.total} />
          : <span className="label">{line.state === "paused" ? "The line records this run's result while paused and admits nothing until Resume." : run.message ?? "The line reads this run's result next."}</span>}
      </section>
    );
  const text: Record<RsiState, string> = {
    running: `Generation ${line.generation} is being admitted.`,
    paused: reasonText(line.reason) || "An editor paused the line. Resume admits the next generation.",
    failed: [reasonText(line.reason), lastMessage, "Retry admits a new run of the same generation with the same inputs."].filter(Boolean).join(" "),
    awaiting_approval: "",
    completed: `All ${line.settings.generations} generations are recorded. The current revision is the line's result.`,
    cancelled: "The line was cancelled. Its revisions stay readable and can be pinned by a study.",
  };
  return (
    <section className={"card rsi-status tone-" + (line.state === "failed" ? "danger" : line.state === "paused" ? "warn" : "neutral")} aria-label="Line status">
      <div className="rsi-row"><StatusBadge status={line.state} label={stateLabel[line.state]} tone={stateTone(line.state)} /><span className="spacer" /><span className="label mono">{line.generation} / {line.settings.generations}</span></div>
      <p>{text[line.state]}</p>
    </section>
  );
}

function CurrentRevision({ detail, reading, pendingRule }: { detail: RsiLineDetail; reading: ReturnType<typeof useArtifact>; pendingRule: Map<string, unknown> }) {
  const artifact = reading.data;
  const line = detail.line, current = detail.revisions.find((r) => r.id === line.current);
  const rows = ruleTable(artifact);
  return (
    <section className="card rsi-block" aria-label="Current revision">
      <div className="rsi-row">
        <h3>Current revision</h3>
        {current && <span className="rsi-kind" data-kind={current.kind}>{kindLabel[current.kind] ?? current.kind} · g{current.generation}</span>}
        <span className="spacer" />
        {current && <a className="btn sm ghost" href={revisionHref(line.id, current.id)} download title={"SHA-256 " + current.sha256}><Icon name="download" size={14} />JSON</a>}
      </div>
      {!current ? <p className="label">The first generation writes the initial revision.</p> : <>
        <span className="label"><span className="mono">{digest(current.sha256)}</span>{current.restored ? <> · restores <span className="mono">{short(current.restored)}</span></> : ""}</span>
        {rows ? (
          <table className="data-table rsi-rules" aria-label="Rules of the current revision">
            <thead><tr><th>Rule</th><th>Option</th></tr></thead>
            <tbody>{rows.map(([rule, value]) => (
              <tr key={rule} data-changing={pendingRule.has(rule) || undefined}><td className="mono">{rule}</td>
                <td className="mono">{option(value)}{pendingRule.has(rule) && <b className="rsi-next"> → {option(pendingRule.get(rule))}</b>}</td></tr>
            ))}</tbody>
          </table>
        ) : artifact ? <span className="label">{Object.keys(artifact).length} top-level fields · {String(artifact.kind ?? "artifact")}</span> : <PanelPending label="Reading the artifact…" error={reading.error} retry={reading.retry} />}
        {rows && <span className="label">Listed in review priority. A study can pin this revision as an input on Studies.</span>}
      </>}
    </section>
  );
}

function Breakdown({ detail }: { detail: RsiLineDetail }) {
  const counts = new Map<string, number>();
  for (const row of detail.generations) {
    if (!row.completed || !row.decision) continue;
    const key = detail.pending?.generation === row.generation ? "waiting" : row.verdict === "decline" ? "declined" : row.decision.outcome;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const executions = detail.generations.reduce((sum, row) => sum + (row.decision?.executions ?? 0), 0);
  const residuals = detail.calibration.residuals;
  const mean = residuals.length ? residuals.reduce((a, b) => a + b, 0) / residuals.length : null;
  const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
  // Promotions still on the line's history: a later rollback supersedes the ones it undid.
  const kept = detail.revisions.filter((r) => (r.kind === "promote" || r.kind === "approve") && !r.superseded).length;
  const order: [string, string][] = [["promote", "Promoted"], ["reject", "Rejected"], ["declined", "Declined"], ["rollback", "Rolled back"],
    ["skip", "Skipped below signal"], ["none", "No candidate"], ["waiting", "Awaiting approval"]];
  return (
    <div className="rsi-breakdown">
      <span className="rsi-sec">Decisions</span>
      <span className="rsi-bar stacked">{order.filter(([key]) => counts.get(key)).map(([key]) => <i key={key} data-outcome={key} style={{ width: (100 * counts.get(key)!) / total + "%" }} />)}</span>
      <Facts entries={[
        ...order.filter(([key]) => counts.get(key)).map(([key, label]) => [label, <span className="mono">{counts.get(key)}{key === "promote" && kept !== counts.get(key) ? ` · ${kept} kept` : ""}</span>] as [string, ReactNode]),
        ["Target executions", <span className="mono">{executions.toLocaleString()}</span>],
        ...(mean == null ? [] : [["Forecast residual", <span className="mono">{signed(mean)}</span>]] as [string, ReactNode][]),
      ]} />
    </div>
  );
}

function GenerationRows({ group, rules, pending, selected }: { group: GenerationGroup; rules: Map<string, unknown> | null; pending: number | null; selected: number | null }) {
  if (group.kind === "quiet") {
    const first = group.rows[group.rows.length - 1].generation, last = group.rows[0].generation;
    return (
      <tr data-generation={`${first}-${last}`} className="rsi-quiet" data-selected={(selected != null && selected >= first && selected <= last) || undefined}>
        <td className="mono">{first}–{last}</td>
        <td><Decision outcome="none" /></td>
        <td><span className="label">{group.rows.length} generations · no edit reached the minimum forecast gain</span></td>
        <td className="num label">—</td><td className="num label">—</td><td className="num label">—</td>
        <td className="num mono">{group.rows.reduce((sum, row) => sum + (row.decision?.executions ?? 0), 0)}</td>
        <td><span className="label">{verdictLabel.auto}</span></td>
      </tr>
    );
  }
  return <GenerationRow row={group.row} rules={rules} waiting={pending === group.row.generation} selected={selected === group.row.generation} />;
}

function GenerationRow({ row, rules, waiting, selected }: { row: RsiGeneration; rules: Map<string, unknown> | null; waiting: boolean; selected: boolean }) {
  const decision = row.completed ? row.decision : null, proposal = decision?.proposal, gate = decision?.gate;
  const measured = gate && gate.assigned > 0 ? (gate.candidate - gate.incumbent) / gate.assigned : null;
  const run = row.run ? <a className="mono" href={runHref(row.run)}>{short(row.run)}</a> : null;
  let change: ReactNode = <span className="label">No candidate</span>;
  if (decision?.outcome === "rollback") change = <span className="rsi-cell"><span>Restore <span className="mono">{digest(decision.rollback.parent_sha256)}</span></span>
    <span className="label">probability it beats its parent fell to {formatNumber(decision.rollback.probability)}{run ? <> · run {run}</> : null}</span></span>;
  else if (proposal) change = <span className="rsi-cell"><Change decision={decision!} rules={null} />
    <span className="label mono">{digest(proposal.candidate_sha256)}{run ? <> · run {run}</> : null}</span></span>;
  else if (decision?.outcome === "skip") change = <span className="label">forecast below the minimum signal, not checked{run ? <> · run {run}</> : null}</span>;
  else if (run) change = <span className="label">No candidate · run {run}</span>;
  void rules;
  const verdict = !row.completed ? (row.run_state ? <StatusBadge status={row.run_state} /> : <span className="label">—</span>)
    : row.verdict ? <span className="rsi-cell"><span>{verdictLabel[row.verdict]}</span>{row.approval && <span className="label">by {row.approval.actor}</span>}</span>
    : <span className="rsi-decision tone-warn">Awaiting approval</span>;
  return (
    <tr data-generation={row.generation} data-waiting={waiting || undefined} data-selected={selected || undefined}>
      <td className="mono">{row.generation}</td>
      <td>{decision ? <Decision outcome={decision.outcome}>{decision.provisional && <small> · provisional</small>}</Decision> : <span className="label">—</span>}
        {decision?.rollback?.fired && decision.outcome !== "rollback" && <span className="label"> · rollback check fired</span>}</td>
      <td>{change}</td>
      <td className="num">{proposal?.predicted_gain == null ? <span className="label">—</span> : <><span className="mono">{signed(proposal.predicted_gain)}</span>
        {proposal.interval && <span className="mono label"> ±{formatNumber((proposal.interval[1] - proposal.interval[0]) / 2)}</span>}</>}</td>
      <td className="num">{measured == null ? <span className="label">—</span> : <><span className="mono">{signed(measured)}</span>
        <span className="mono label"> {gate!.candidate} vs {gate!.incumbent} / {gate!.assigned}</span></>}</td>
      <td className="num mono">{gate?.probability == null ? (decision?.outcome === "rollback" ? formatNumber(decision.rollback.probability) : <span className="label">—</span>) : formatNumber(gate.probability)}</td>
      <td className="num mono">{decision ? decision.executions : "—"}</td>
      <td>{verdict}</td>
    </tr>
  );
}

function Lineage({ detail, canRollBack, busy, rollback }: {
  detail: RsiLineDetail; canRollBack: boolean; busy: string; rollback: (revision: RsiRevision) => void;
}) {
  const line = detail.line;
  const changeOf = new Map(detail.generations.map((row) => [row.generation, row.decision?.proposal?.changed ?? []]));
  return (
    <section className="card rsi-block" aria-label="Lineage">
      <div className="rsi-row"><h3>Lineage</h3><span className="label">newest first · each step is a decision</span></div>
      {detail.revisions.length === 0 ? <p className="label">The first generation writes the initial revision.</p> : (
        <ol className="rsi-tree">
          {detail.pending?.kind === "promote" && (
            <li className="rsi-node" data-kind="candidate">
              <div className="rsi-row wrap"><b>Candidate</b><span className="mono label">{digest(detail.pending.sha256)} · g{detail.pending.generation}</span></div>
              <span className="label">awaiting approval</span>
            </li>
          )}
          {[...detail.revisions].reverse().map((revision) => {
            const current = revision.id === line.current;
            const changed = revision.kind === "promote" || revision.kind === "approve" ? changeOf.get(revision.generation) ?? [] : [];
            return (
              <li key={revision.id} className="rsi-node" data-kind={revision.kind} data-revision={revision.id} data-current={current || undefined} data-superseded={revision.superseded || undefined}>
                <div className="rsi-row wrap">
                  <b>{kindLabel[revision.kind] ?? revision.kind}</b>
                  <span className="mono label">{short(revision.id)} · g{revision.generation}</span>
                  {current && <span className="chip">Current</span>}
                  {revision.superseded && <span className="chip" title="A generation run whose result the line did not apply wrote it.">Superseded</span>}
                </div>
                <span className="label">
                  {changed.length ? <span className="mono">{changed.map(([rule, value]) => rule + " → " + option(value)).join(", ")}</span>
                    : revision.parent ? <>from <span className="mono">{short(revision.parent)}</span>{revision.decision ? " · " + revision.decision : ""}</> : "first revision"}
                  {revision.restored && <> · restores <span className="mono">{short(revision.restored)}</span></>}
                  {" · "}{when(revision.at)}
                </span>
                <div className="rsi-row wrap">
                  <a className="btn sm ghost" href={revisionHref(line.id, revision.id)} download title={"SHA-256 " + revision.sha256}><Icon name="download" size={13} />JSON</a>
                  {canRollBack && !current && !revision.superseded && (
                    <button type="button" className="btn sm ghost" disabled={!!busy || !!line.active_run}
                      title={line.active_run ? "Wait for the active generation run to end." : undefined}
                      onClick={() => rollback(revision)}><Icon name="undo" size={13} />{busy === "rollback" + revision.id ? "Rolling back…" : actionLabel.rollback}</button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

export function RsiLineView({ id, catalog, catalogFresh, reloadCatalog }: {
  id: string;
  catalog: RsiCatalog | null;
  /** The catalog was read without error; a stale read cannot authorize a write. */
  catalogFresh: boolean;
  reloadCatalog: () => void;
}) {
  const [refresh, bump] = useState(0);
  const [live, setLive] = useState(true);
  const [allHistory, setAllHistory] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const interval = live ? site.ui.run_poll_ms : site.ui.library_poll_ms;
  const { data, error, delayed, unavailable, readRevision } = usePoll<RsiLineHead>(linePath(id) + "?part=line", interval, refresh);
  const rows = usePoll<RsiLineGenerations>(linePath(id) + "?part=generations", interval, refresh);
  // Invalidate both action gates immediately, including writes reported by another tab.
  useEffect(() => {
    const written = (event: Event) => {
      if (relatedWrite(linePath(id), (event as CustomEvent).detail)) bump(n => n + 1);
    };
    window.addEventListener("dozo:catalog-write", written);
    return () => window.removeEventListener("dozo:catalog-write", written);
  }, [id]);
  const head = data?.line?.id === id ? data : null;
  // Independent polls can straddle a write, even when both responses name the same line.
  const matched = head && Number.isSafeInteger(head.line.n) && rows.data?.line_id === id && rows.data.n === head.line.n
    ? rows.data : null;
  const outOfSync = !!rows.data && !matched;
  // Until the generations answer, the panels drawn from them wait in their own bodies and the rest of the line is shown.
  const detail = useMemo<RsiLineDetail | null>(() => head && {
    ...head, generations: matched?.generations ?? [], credit: matched?.credit ?? null, gains: matched?.gains ?? [],
    calibration: matched?.calibration ?? { generations: [], residuals: [] },
  }, [head, matched]);
  // Keep the previous matched pair for historical panels only. The live head governs actions and lineage.
  const [snapshot, setSnapshot] = useState<RsiLineDetail | null>(null);
  useEffect(() => {
    if (unavailable || rows.unavailable) setSnapshot(null);
    else if (matched) setSnapshot(detail);
  }, [detail, matched, unavailable, rows.unavailable]);
  const gens = matched ? detail : snapshot?.line.id === id ? snapshot : null;
  const later = (node: ReactNode) => gens ? node
    : <PanelPending label={outOfSync ? "Waiting for matching generation records…" : "Reading generations…"} error={rows.error} retry={() => bump((n) => n + 1)} />;
  const moving = !!detail && (outOfSync || detail.line.state === "running" || !!detail.active_run);
  if (detail && moving !== live) setLive(moving);
  const [busy, setBusy] = useState("");
  // The line revision an accepted action wrote: the controls stay busy until a read includes it.
  const [settling, setSettling] = useState<number | null>(null);
  if (settling != null && detail && detail.line.n >= settling) {
    setSettling(null);
    setBusy("");
  }
  const [problem, setProblem] = useState<{ message: string; reload: boolean } | null>(null);
  const artifact = useArtifact(id, detail?.line.current ?? null);
  const breadcrumb = (title?: string) => (
    <nav className="rsi-crumbs" aria-label="Breadcrumb">
      <a href={routeHref("rsi")}><Icon name="improve" size={14} />RSI</a>
      {title && <><Icon name="right" size={12} /><span>{title}</span></>}
    </nav>
  );

  if (unavailable || rows.unavailable)
    return <section className="rsi-line" aria-label="RSI line">{breadcrumb()}<Banner tone="warn">This line is unavailable in the selected workspace.</Banner></section>;
  if (!detail)
    // One read feeds every panel of the line. Each keeps its title and waits, or fails with a retry, in its own body.
    return <section className="rsi-line" aria-label="RSI line">{breadcrumb()}
      {["Current revision", "Gain per generation", "Generations", "Lineage", "Settings", "History"].map((title) => (
        <section key={title} className="card rsi-block" aria-label={title}>
          <div className="rsi-row"><h3>{title}</h3></div>
          <PanelPending label="Opening the line…" error={error} retry={() => bump((n) => n + 1)} />
        </section>))}
    </section>;

  const line = detail.line;
  const plugin = catalog?.plugins.find((p) => p.id === line.plugin);
  const canEdit = !!catalog?.can_edit;
  // Only a current reading of both the catalog and the line can authorize a write.
  const writable = canEdit && catalogFresh && !error && !delayed && readRevision === refresh;
  const pendingRow = detail.generations.find((row) => row.generation === detail.pending?.generation);
  const pendingDecision = pendingRow?.completed ? pendingRow.decision : null;
  const decisionMatches = !!detail.pending && pendingDecision?.generation === detail.pending.generation
    && pendingDecision.outcome === detail.pending.kind;
  const awaiting = writable && line.state === "awaiting_approval" && !!detail.pending && Number.isSafeInteger(line.n);
  const rowsFresh = !!matched && !rows.error && !rows.delayed && rows.readRevision === refresh;
  const canDecide = awaiting && rowsFresh && decisionMatches;
  const interrupted = awaiting && rowsFresh && pendingRow?.approval?.verdict === "approve"
    && (!detail.pending?.sha256 || !pendingDecision);
  // Decline keeps the current revision. A missing file yields a null decision or no row.
  // An unreadable record reports an error, while a temporary outage only delays this poll.
  const canRecover = awaiting && !outOfSync && (!!rows.error ||
    (rowsFresh && (!pendingRow || (pendingRow.completed && !pendingRow.decision))));
  function reload() {
    setProblem(null);
    reloadCatalog();
    bump((n) => n + 1);
  }
  async function send(action: RsiAction, revision?: string) {
    if (!catalog || busy || !writable) return;
    if (action === "approve" && (!canDecide || !detail?.pending?.sha256)) return;
    if (action === "decline" && !canDecide && !canRecover) return;
    setBusy(action + (revision ?? ""));
    setProblem(null);
    try {
      const row = await act(id, action, revision ? { base_revision: line.n, revision } : { base_revision: line.n }, catalog.revision);
      setSettling(row.n ?? line.n + 1);
      bump((n) => n + 1);
    } catch (e) {
      setProblem({ message: errorText(e), reload: needsReload(e) });
      setBusy("");
    }
  }
  function confirmAndSend(action: RsiAction) {
    if (action === "cancel" && !window.confirm("Cancel this line? Its active generation run is cancelled too, and the line cannot be resumed.")) return;
    void send(action);
  }
  function rollback(revision: RsiRevision) {
    if (!window.confirm(`Roll back to revision ${short(revision.id)}? A new revision restores its artifact; the history is kept.`)) return;
    void send("rollback", revision.id);
  }

  const rules = ruleTable(artifact.data);
  const ruleMap = rules ? new Map(rules) : null;
  const pendingRule = new Map<string, unknown>(decisionMatches && detail.pending?.kind === "promote" ? pendingDecision?.proposal?.changed ?? [] : []);
  const canRollBack = writable && ROLLBACK.includes(line.state);
  const lastMessage = [...line.history].reverse().find((entry) => entry.message)?.message;
  const displayed = gens ?? detail;
  const recorded = displayed.generations.filter((row) => row.completed).length;
  const executions = displayed.generations.reduce((sum, row) => sum + (row.completed ? row.decision?.executions ?? 0 : 0), 0);
  const history = [...line.history].reverse();

  return (
    <section className="rsi-line" aria-label="RSI line" data-line={line.id} data-state={line.state}>
      <header className="rsi-line-head">
        {breadcrumb(line.title)}
        <div className="rsi-row wrap">
          <h1>{line.title}</h1>
          <StatusBadge status={line.state} label={stateLabel[line.state]} tone={stateTone(line.state)} />
          <span className="spacer" />
          {writable && ACTIONS[line.state].map((action) => (
            <button key={action} type="button" className={"btn sm" + (action === "cancel" ? " danger-outline" : action === "resume" || action === "retry" ? " primary" : "")}
              disabled={!!busy} onClick={() => confirmAndSend(action)}>
              {actionIcon[action] && <Icon name={actionIcon[action]!} size={14} />}{busy === action ? actionLabel[action] + "…" : actionLabel[action]}</button>
          ))}
        </div>
        <div className="rsi-row wrap">
          <span className="chip">{plugin?.title ?? line.plugin}</span>
          <span className="chip"><Icon name="user" size={12} />{line.settings.approval === "editor" ? "An editor approves" : "Automatic approval"}</span>
          <span className="chip mono">{line.settings.credit} · {line.settings.proposer} · {line.settings.gate}</span>
          <span className="label">started by {line.created_by} {when(line.created_at)} · <span className="mono">{short(line.id, 12)}</span></span>
        </div>
      </header>

      {(error || delayed) && <Banner tone="warn">Showing the last verified reading of this line. Changes are disabled until it is read again. {error}</Banner>}
      {outOfSync && <Banner tone="warn">The line and generation records have different revisions. Refreshing both before review.{gens && " Showing generation records from revision " + gens.line.n + "."}</Banner>}
      {gens && (rows.error || rows.delayed) && <Banner tone="warn">Showing the last verified generation records. Approval is disabled until the records refresh. {rows.error}</Banner>}
      {!canEdit && catalog && <Banner tone="info">You can read this line and download its revisions. Changing it needs editor access.</Banner>}
      {canEdit && !catalogFresh && <Banner tone="warn">The RSI catalog could not be read again. Changes are disabled until it is current.</Banner>}
      {problem && (
        <Banner tone="danger" action={problem.reload ? <button type="button" className="btn sm" onClick={reload}>Reload</button> : undefined}>
          {problem.message}
        </Banner>
      )}

      <section className="card rsi-block" aria-label="Evolution">
        <div className="rsi-row wrap">
          <h3>Generation {Math.min(line.generation + (line.state === "completed" ? 0 : 1), line.settings.generations)} of {line.settings.generations}</h3>
          <span className="label">{gens ? recorded : "—"} recorded{detail.pending ? ` · generation ${detail.pending.generation} waits for an editor` : detail.active_run ? ` · generation ${line.generation} runs` : ""}</span>
          <span className="spacer" />
          <span className="mono label">{gens ? executions.toLocaleString() : "—"} target executions</span>
        </div>
        {later(<EvolutionTree detail={displayed} selected={selected} onSelect={setSelected} />)}
      </section>

      <div className="rsi-split">
        {interrupted && line.current ? (
          <section className="card rsi-approval" aria-label="Pending approval">
            <h3>Approval was interrupted</h3>
            <p>The approval is recorded, but the evidence is unavailable. Restore it and retry, or keep the current artifact as a new revision and pause this line.</p>
            <button type="button" className="btn" disabled={!!busy} onClick={() => {
              if (line.current && window.confirm("Record a rollback to the current revision and pause this line? The original approval receipt will be kept."))
                void send("rollback", line.current);
            }}>Keep current revision and pause</button>
          </section>
        ) : detail.pending ? decisionMatches && !rows.error ? <Approval detail={detail} rules={ruleMap} writable={canDecide} busy={busy} send={(action) => void send(action)} />
          : <section className="card rsi-approval" aria-label="Pending approval"><h3>Generation {detail.pending.generation} waits for an editor</h3>
            {later(<PanelPending label="Reading decision…" error="The decision for this generation is unavailable." retry={() => bump((n) => n + 1)} />)}
            {canRecover && <div className="rsi-actions">
              <button type="button" className="btn" disabled={!!busy} onClick={() => void send("decline")}>{busy === "decline" ? "Declining…" : "Decline"}</button>
              <span className="label">Decline keeps the current revision.{line.generation < line.settings.generations && " The next generation still requires the original decision file."}</span>
            </div>}
          </section>
          : <Status detail={detail} lastMessage={lastMessage} />}
        <CurrentRevision detail={detail} reading={artifact} pendingRule={pendingRule} />
      </div>

      <section className="card rsi-block rsi-improvement" aria-label="Gain per generation">
        <div className="rsi-cell">
          <div className="rsi-row wrap"><h3>Gain per generation</h3>
            <span className="label">measured paired gain of each candidate, with the proposer's forecast and its 95% interval</span></div>
          {later(<GainChart detail={displayed} />)}
          <TrackLegend slots={["promote", "reject", "rollback", "waiting"]}><span><i className="rsi-key-forecast" />Forecast and interval</span></TrackLegend>
        </div>
        {gens && <Breakdown detail={gens} />}
      </section>

      <section className="card rsi-block" aria-label="Generations">
        <div className="rsi-row"><h3>Generations</h3><span className="mono label">{gens ? gens.generations.length : "—"}</span><span className="spacer" />
          <span className="label">Each generation is one run of the study rsi-generation</span></div>
        <div className="table-scroll">
          <table className="data-table rsi-table" aria-label="Generations">
            <thead><tr><th style={{ width: "6%" }}>Gen.</th><th style={{ width: "13%" }}>Decision</th><th style={{ width: "27%" }}>Change</th>
              <th className="num" style={{ width: "12%" }}>Predicted gain</th><th className="num" style={{ width: "14%" }}>Paired result</th>
              <th className="num" style={{ width: "7%" }}>Gate p</th><th className="num" style={{ width: "8%" }}>Executions</th><th style={{ width: "13%" }}>Verdict</th></tr></thead>
            <tbody>
              {!gens && <tr><td colSpan={8}>{later(null)}</td></tr>}
              {gens && gens.generations.length === 0 && (
                <tr><td colSpan={8}>{detail.active_run ? "No generation has been recorded yet." : "No generation has started yet."}</td></tr>
              )}
              {groupGenerations(displayed.generations).map((group) => (
                <GenerationRows key={group.kind === "one" ? group.row.generation : "q" + group.rows[0].generation} group={group} rules={ruleMap} pending={displayed.pending?.generation ?? null} selected={selected} />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="rsi-three-up">
        <Lineage detail={detail} canRollBack={canRollBack} busy={busy} rollback={rollback} />
        <section className="card rsi-block" aria-label="Credit">
          <div className="rsi-row"><h3>{displayed.credit ? `Credit after generation ${displayed.credit.generation}` : "Credit"}</h3><span className="spacer" /><span className="mono label">{line.settings.credit}</span></div>
          {!gens ? later(null) : !displayed.credit ? <p className="label">Credit appears once a generation has completed.</p>
            : displayed.credit.rows.length === 0 ? <p className="label">No rule was charged.</p> : (
              <ol className="rsi-credit" aria-label="Credit by rule">
                {displayed.credit.rows.map((row, index) => (
                  <li key={row.rule} data-top={index === 0 || undefined}>
                    <span className="rsi-row"><span className="mono">{row.rule}</span><span className="spacer" /><span className="mono">{formatNumber(row.score)}</span></span>
                    <span className="rsi-bar"><i style={{ width: (100 * row.score) / Math.max(1e-9, displayed.credit!.rows[0].score) + "%" }} /></span>
                  </li>
                ))}
              </ol>
            )}
          {displayed.credit && displayed.credit.rows.length > 0 && <span className="label">The proposer edits the rule with the highest score. Ties go to the review priority.</span>}
        </section>
        <section className="card rsi-block" aria-label="Calibration">
          <div className="rsi-row"><h3>Calibration</h3><span className="spacer" />
            <span className="mono label">{gens ? displayed.calibration.generations.reduce((sum, row) => sum + row.cases, 0) : "—"} cases</span></div>
          {!gens ? later(null) : displayed.calibration.generations.length === 0 ? <p className="label">{plugin && !plugin.predictor ? "This plug-in has no predictor." : "Calibration appears once a generation has completed."}</p> : <>
            <CalibrationChart rows={displayed.calibration.generations} />
            <div className="rsi-legend label"><span><i className="rsi-key line predicted" />Predicted</span><span><i className="rsi-key line observed" />Observed</span></div>
            <Facts entries={[["Mean forecast minus observed", <span className="mono">{displayed.calibration.residuals.length
              ? signed(displayed.calibration.residuals.reduce((a, b) => a + b, 0) / displayed.calibration.residuals.length) : "—"}</span>]]} />
            <span className="label">Deployment success of the submitted corrections, as the predictor forecast it and as it turned out.</span>
          </>}
        </section>
      </div>

      <div className="rsi-two-up">
        <section className="card rsi-block" aria-label="Settings">
          <div className="rsi-row"><h3>Settings</h3><span className="label">pinned when the line started</span></div>
          <div className="rsi-two">
            <Facts entries={[
              ["Credit rule", <span className="mono">{line.settings.credit}</span>], ["Proposer", <span className="mono">{line.settings.proposer}</span>],
              ["Gate", <span className="mono">{line.settings.gate}</span>],
              ...Object.entries(line.settings.params).map(([name, value]) => [name, <span className="mono">{String(value)}</span>] as [string, ReactNode]),
              ...Object.entries(line.settings.gate_params).map(([name, value]) => [name, <span className="mono">{formatNumber(value)}</span>] as [string, ReactNode]),
              ["Approval", line.settings.approval === "editor" ? "An editor approves" : "Automatic"],
            ]} />
            <Facts entries={[
              ["Seed · stream key", <span className="mono">{line.settings.seed} · {line.settings.stream_key}</span>],
              ["Ledger · promotion · library", <span className="mono">{line.settings.ledger_cases} · {line.settings.promotion_cases} · {line.settings.library_cases}</span>],
              ["Shortlist", <span className="mono">{line.settings.shortlist} of {line.settings.shortlist_cases}</span>],
              ["Minimum forecast gain", <span className="mono">{formatNumber(line.settings.min_predicted_gain)}</span>],
              ["Plug-in digest", <span className="mono">{digest(line.plugin_digest)}</span>],
              ["Profile revision", <span className="mono">{digest(line.profile_revision)}</span>],
              ["Line ID", <span className="mono">{line.id}</span>],
            ]} />
          </div>
        </section>
        <section className="card rsi-block" aria-label="History">
          <div className="rsi-row"><h3>History</h3><span className="label">every state change, newest first</span></div>
          <ol className="rsi-history">
            {(allHistory ? history : history.slice(0, 6)).map((entry, index) => (
              <li key={index}>
                <span><b>{entry.action ?? "created"}</b>{entry.generation != null ? ` · g${entry.generation}` : ""}
                  {entry.attempt != null ? ` · attempt ${entry.attempt + 1}` : ""}
                  {entry.outcome ? <> · <b>{outcomeLabel[entry.outcome] ?? entry.outcome}</b></> : ""} → {stateLabel[entry.state] ?? entry.state}</span>
                <span className="label">{entry.actor} · {when(entry.at)}{entry.reason ? " · " + entry.reason : ""}{entry.message ? " · " + entry.message : ""}</span>
              </li>
            ))}
          </ol>
          {history.length > 6 && <button type="button" className="btn sm ghost" onClick={() => setAllHistory(!allHistory)}>
            {allHistory ? "Show the latest 6" : `Show all ${history.length} entries`}</button>}
        </section>
      </div>
    </section>
  );
}
