// One RSI line: its generation track, the pending approval or the active run, the current revision, the gain of
// each generation, the generation table, the lineage, credit, calibration, settings and history.
// The address is ?line=<id>#rsi, so a reload reopens the line.
// It polls GET /api/rsi/lines/<id>?part=line (the head) and ?part=generations as two reads, faster while the line
// moves, and reads the current revision's artifact once per revision. Editors pause, resume, retry or cancel the
// line, approve or decline a pending promotion or rollback, and roll back to an earlier revision; each write is
// POST /api/rsi/lines/<id>/<action> with the catalog revision and the line's `n`. Viewers read and download.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { relatedWrite } from "../../catalogReads";
import { routeHref } from "../../routes";
import { site } from "../../site";
import { Banner, PanelPending, Icon, StatusBadge, Time, secondsFromIso } from "../../ui";
import { ConfirmButton } from "../../ui/ConfirmAction";
import { LoadingState } from "../../ui/LoadingState";
import { ChartMark } from "../ChartReading";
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
import { plural } from "../../ui/plural";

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
// Button labels and icons for the editor actions; actions without an icon show text only.
const actionLabel: Record<RsiAction, string> = {
  pause: "Pause", resume: "Resume", cancel: "Cancel line", retry: "Retry", approve: "Approve", decline: "Decline",
  rollback: "Roll back to this revision",
};
/** Icons of the actions that carry one; the other action buttons are text only. */
const actionIcon: Partial<Record<RsiAction, "pause" | "play" | "retry">> = { pause: "pause", resume: "play", retry: "retry" };

/** A Studies link that opens one generation run. The query goes before the route's hash, where Studies reads it. */
function runHref(run: string) {
  const [path, hash] = routeHref("studies").split("#");
  return path + "?run=" + encodeURIComponent(run) + "#" + hash;
}
/** A rule option as text: strings as they are, anything else as JSON. */
const option = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
/**
 * Words for a line's stop reason (RsiLine.reason): the driver's own codes first, then the Studies run reasons,
 * then the code with underscores as spaces. Returns "" when there is no reason.
 */
export function reasonText(reason: string | null) {
  if (!reason) return "";
  if (reason === "code_changed") return "The code or the plug-in entry changed since the previous generation. Resume checks the line's settings against it and continues on the new code.";
  if (reason === "admission") return "The next generation run could not be admitted.";
  if (reason === "integrity") return "A record of the line does not match its digest.";
  if (reason === "driver") return "The driver could not record a generation.";
  return reasons[reason] ?? reason.replaceAll("_", " ");
}

/**
 * The current revision's artifact, read once per revision. A rule table shows its rules; other kinds their keys.
 * `line` is the line ID and `revision` the revision to read, or null to read nothing. Returns the parsed JSON (null
 * until it arrives), the read error text, and `retry`, which forces another read. A revision is immutable, so the
 * poll is not live: after a successful read it does not poll again.
 */
export function useArtifact(line: string, revision: string | null) {
  const [refresh, bump] = useState(0);
  const { data, error } = usePoll<Record<string, unknown>>(
    revision ? revisionHref(line, revision) : null, site.ui.library_poll_ms, refresh, false,
  );
  return { data, error, retry: () => bump(n => n + 1) };
}
/**
 * The rules of a rule-table artifact as [rule, option] pairs, in review priority (the artifact's `priority` list,
 * then the rest alphabetically). Returns null when the artifact is missing or has no `rules` object.
 */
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

/** A two-column list of labeled values. */
function Facts({ entries }: { entries: [string, ReactNode][] }) {
  return <dl className="rsi-facts">{entries.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>;
}

/**
 * Filled squares for passes out of the paired checks; a bar once there are too many to count by eye (over 32).
 * `of` must be positive (callers check `assigned > 0`); the reading gives the count and percentage in words.
 */
function Passes({ name, passed, of }: { name: string; passed: number; of: number }) {
  return <ChartMark className={of > 32 ? "rsi-bar" : "rsi-passes"}
    reading={`${name} · ${passed} of ${of} passed · ${formatNumber(100 * passed / of)}%`}>
    {of > 32 ? <i style={{ width: (100 * passed) / of + "%" }} />
      : Array.from({ length: of }, (_, i) => <i key={i} data-pass={i < passed || undefined} />)}
  </ChartMark>;
}

/**
 * The rule options a decision's proposal changes, as "rule old → new". `rules` maps each rule of the current
 * artifact to its option; without it, or for a rule the artifact lacks, only the new option shows.
 */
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

/**
 * The approval card: what the candidate changes and the evidence the gate saw. Rendered only while
 * `detail.pending` is set and its decision record matches it. `writable` is true when the reader may decide now
 * (fresh catalog, line and generation records); `busy` names the action in flight ("" when none); `send` posts
 * approve or decline. Approve also stays disabled until the pending artifact's digest was verified.
 */
function Approval({ detail, rules, writable, busy, send }: {
  detail: RsiLineDetail; rules: Map<string, unknown> | null; writable: boolean; busy: string; send: (action: RsiAction) => void;
}) {
  const pending = detail.pending!, line = detail.line, promote = pending.kind === "promote";
  const decision = detail.generations.find((row) => row.generation === pending.generation)?.decision ?? null;
  const proposal = decision?.proposal, gate = decision?.gate;
  const measured = detail.gains.find((row) => row.generation === pending.generation)?.measured_gain ?? null;
  const { accept, final_accept, gain_margin: margin } = line.settings.gate_params;
  // A sequential gate that stopped early promoted against `accept`; one that ran every check, against `final_accept`.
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
            {proposal?.interval ? <Interval low={proposal.interval[0]} high={proposal.interval[1]} value={proposal.predicted_gain} /> : null}
            <span className="label">{proposal?.interval ? `95% interval ${signed(proposal.interval[0])} to ${signed(proposal.interval[1])}` : "No forecast · the proposer drew the option without a predictor"}</span></div>
          <div className="rsi-evidence"><span className="label">Paired development checks</span>
            {gate && gate.assigned > 0 ? <>
              <b className="mono">{gate.candidate} <small>vs</small> {gate.incumbent} <small>of {gate.assigned}</small></b>
              <span className="rsi-pair"><span className="label">candidate</span><Passes name="Candidate" passed={gate.candidate} of={gate.assigned} /></span>
              <span className="rsi-pair"><span className="label">incumbent</span><Passes name="Incumbent" passed={gate.incumbent} of={gate.assigned} /></span>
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

/**
 * A forecast interval on a scale centered on zero: a dashed zero line, the 95% range and the point forecast.
 * The scale reaches 1.25 times the largest magnitude (at least 0.05), so the range never touches an edge.
 */
function Interval({ low, high, value }: { low: number; high: number; value: number | null }) {
  const span = Math.max(Math.abs(low), Math.abs(high), 0.05) * 1.25, x = (v: number) => 50 + (50 * v) / span;
  return (
    <ChartMark className="rsi-interval" reading={`Forecast ${signed(value)} · 95% interval ${signed(low)} to ${signed(high)}`}>
      <i className="zero" style={{ left: "50%" }} />
      <i className="range" style={{ left: x(low) + "%", width: x(high) - x(low) + "%" }} />
      {value != null && <i className="dot" style={{ left: x(value) + "%" }} />}
    </ChartMark>
  );
}
/**
 * A probability (0 to 1) as a bar with the gate threshold `mark` drawn across it. `tone="warn"` draws the
 * rollback check instead of acceptance; the reading names which threshold it is.
 */
function Threshold({ value, mark, tone }: { value: number; mark?: number; tone?: "warn" }) {
  return (
    <ChartMark className={"rsi-threshold" + (tone ? " tone-" + tone : "")}
      reading={`Probability ${formatNumber(value)} · ${tone ? "Rollback" : "Acceptance"} threshold ${formatNumber(mark)}`}>
      <span className="rsi-bar"><i style={{ width: Math.min(100, Math.max(0, value * 100)) + "%" }} /></span>
      {mark != null && <i className="mark" style={{ left: mark * 100 + "%" }} />}
    </ChartMark>
  );
}

/**
 * What the line is doing when nothing waits for an editor: the active generation run with its progress and a
 * link to it on Studies, or a sentence for the line's state. `lastMessage` is the newest history message, added
 * to a failure's explanation.
 */
function Status({ detail, lastMessage }: { detail: RsiLineDetail; lastMessage?: string | null }) {
  const line = detail.line, run = detail.active_run;
  // A progress report without a known total shows as an indeterminate loading state.
  const progress = run?.progress && run.progress.total > 0 ? run.progress : null;
  // Studies states that have not ended; a run that ended waits for the line to read its result.
  const live = ["waiting", "queued", "running"].includes(run?.state ?? "");
  if (run)
    return (
      <section className="card rsi-status" aria-label="Active generation">
        <div className="rsi-row wrap">
          <h3>Generation {line.generation} run</h3>
          {run.state ? <StatusBadge status={run.state} /> : <span className="label">record gone</span>}
          <span className="spacer" />
          <a className="btn sm" href={runHref(run.id)}><Icon name="flask" size={14} />Study run {short(run.id)}</a>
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

/**
 * The current revision: its kind, digest and download, and its rules. `reading` is the artifact read
 * (useArtifact); `pendingRule` maps each rule a pending promotion would change to its new option, highlighted
 * in the table. An artifact without a rule table lists only its number of top-level fields and its kind.
 */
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

/**
 * The decision breakdown beside the gain chart: a stacked bar and counts by outcome over completed generations
 * (a declined promotion counts as Declined, the pending one as Awaiting approval), the target executions summed
 * over the decision records, and the mean forecast residual.
 */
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
  // At least 1, so an empty breakdown divides safely; the bar then has no segments.
  const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
  // Promotions still on the line's history: a later rollback supersedes the ones it undid.
  const kept = detail.revisions.filter((r) => (r.kind === "promote" || r.kind === "approve") && !r.superseded).length;
  const order: [string, string][] = [["promote", "Promoted"], ["reject", "Rejected"], ["declined", "Declined"], ["rollback", "Rolled back"],
    ["skip", "Skipped below signal"], ["none", "No candidate"], ["waiting", "Awaiting approval"]];
  return (
    <div className="rsi-breakdown">
      <span className="rsi-sec">Decisions</span>
      <span className="rsi-bar stacked">{order.map(([key, label]) => {
        const count = counts.get(key);
        return count && <ChartMark key={key} data-outcome={key} className="rsi-outcome"
          reading={`${label} · ${count} of ${total} decisions · ${formatNumber(100 * count / total)}%`}
          style={{ width: 100 * count / total + "%" }} />;
      })}</span>
      <Facts entries={[
        ...order.filter(([key]) => counts.get(key)).map(([key, label]) => [label, <span className="mono">{counts.get(key)}{key === "promote" && kept !== counts.get(key) ? ` · ${kept} kept` : ""}</span>] as [string, ReactNode]),
        ["Target executions", <span className="mono">{executions.toLocaleString()}</span>],
        ...(mean == null ? [] : [["Forecast residual", <span className="mono">{signed(mean)}</span>]] as [string, ReactNode][]),
      ]} />
    </div>
  );
}

/**
 * One group of the generation table: a single generation, or one folded row for consecutive quiet generations.
 * `pending` is the generation awaiting approval and `selected` the one chosen in the evolution tree (both null
 * when none); a folded row is selected when the choice falls inside its range.
 */
function GenerationRows({ group, rules, pending, selected }: { group: GenerationGroup; rules: Map<string, unknown> | null; pending: number | null; selected: number | null }) {
  if (group.kind === "quiet") {
    // Group rows are newest first, so the range runs from the last row to the first.
    const first = group.rows[group.rows.length - 1].generation, last = group.rows[0].generation;
    return (
      <tr data-generation={`${first}-${last}`} className="rsi-quiet" data-selected={(selected != null && selected >= first && selected <= last) || undefined}>
        <td className="mono">{first}–{last}</td>
        <td><Decision outcome="none" /></td>
        <td><span className="label">{plural(group.rows.length, "generation")} · no edit reached the minimum forecast gain</span></td>
        <td className="num label">—</td><td className="num label">—</td><td className="num label">—</td>
        <td className="num mono">{group.rows.reduce((sum, row) => sum + (row.decision?.executions ?? 0), 0)}</td>
        <td><span className="label">{verdictLabel.auto}</span></td>
      </tr>
    );
  }
  return <GenerationRow row={group.row} rules={rules} waiting={pending === group.row.generation} selected={selected === group.row.generation} />;
}

/**
 * One generation in the table: its outcome, the change or rollback it proposed with its run, the forecast gain
 * and half-width of its interval, the paired result, the gate probability, target executions and the verdict.
 * A generation not yet read into the line shows its run's Studies state as the verdict.
 */
function GenerationRow({ row, rules, waiting, selected }: { row: RsiGeneration; rules: Map<string, unknown> | null; waiting: boolean; selected: boolean }) {
  // Only a completed generation's decision is final; an earlier record is not shown.
  const decision = row.completed ? row.decision : null, proposal = decision?.proposal, gate = decision?.gate;
  // The paired result: the candidate's pass rate minus the incumbent's over the same assigned checks.
  const measured = gate && gate.assigned > 0 ? (gate.candidate - gate.incumbent) / gate.assigned : null;
  const run = row.run ? <a className="mono" href={runHref(row.run)}>{short(row.run)}</a> : null;
  let change: ReactNode = <span className="label">No candidate</span>;
  if (decision?.outcome === "rollback") change = <span className="rsi-cell"><span>Restore <span className="mono">{digest(decision.rollback.parent_sha256)}</span></span>
    <span className="label">probability it beats its parent fell to {formatNumber(decision.rollback.probability)}{run ? <> · run {run}</> : null}</span></span>;
  else if (proposal) change = <span className="rsi-cell"><Change decision={decision!} rules={null} />
    <span className="label mono">{digest(proposal.candidate_sha256)}{run ? <> · run {run}</> : null}</span></span>;
  else if (decision?.outcome === "skip") change = <span className="label">forecast below the minimum signal, not checked{run ? <> · run {run}</> : null}</span>;
  else if (run) change = <span className="label">No candidate · run {run}</span>;
  // The table shows only the new options, so the current rules passed in are not used here.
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

/**
 * The lineage: the pending candidate (if any), then every revision newest first with its change or parent, the
 * revision it restores, its time and its JSON download. `canRollBack` shows "Roll back to this revision" on each
 * earlier revision that is not superseded; it stays disabled while a generation run is active (its title says
 * why) or another action is in flight (`busy`). `rollback` posts the rollback after the confirmation, which is
 * keyed on the line's `n` so an open question closes when the line changes underneath it.
 */
function Lineage({ detail, canRollBack, busy, rollback }: {
  detail: RsiLineDetail; canRollBack: boolean; busy: string; rollback: (revision: RsiRevision) => void;
}) {
  const line = detail.line;
  // The rules each generation's proposal changed, to describe promoted and approved revisions.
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
                  {" · "}<Time at={secondsFromIso(revision.at)} />
                </span>
                <div className="rsi-row wrap">
                  <a className="btn sm ghost" href={revisionHref(line.id, revision.id)} download title={"SHA-256 " + revision.sha256}><Icon name="download" size={13} />JSON</a>
                  {canRollBack && !current && !revision.superseded && (
                    <ConfirmButton key={line.n} className="btn sm ghost" disabled={!!busy || !!line.active_run}
                      title={line.active_run ? "Wait for the active generation run to end." : undefined}
                      question={`Roll back to revision ${short(revision.id)}?`}
                      detail="A new revision restores this artifact and keeps the existing history."
                      action="Roll back" onConfirm={() => rollback(revision)}>
                      <Icon name="undo" size={13} />{busy === "rollback" + revision.id ? "Rolling back…" : actionLabel.rollback}
                    </ConfirmButton>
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

/** The generation table's frame and header; `count` is the number of generations, or "—" while unknown. */
function GenerationTable({ count, children }: { count?: number; children: ReactNode }) {
  return (
    <section className="card rsi-block" aria-label="Generations">
      <div className="rsi-row"><h3>Generations</h3><span className="mono label">{count ?? "—"}</span><span className="spacer" />
        <span className="label">Each generation is one run of the study rsi-generation</span></div>
      <div className="table-scroll">
        <table className="data-table rsi-table" aria-label="Generations">
          <thead><tr><th style={{ width: "6%" }}>Gen.</th><th style={{ width: "13%" }}>Decision</th><th style={{ width: "27%" }}>Change</th>
            <th className="num" style={{ width: "12%" }}>Predicted gain</th><th className="num" style={{ width: "14%" }}>Paired result</th>
            <th className="num" style={{ width: "7%" }}>Gate p</th><th className="num" style={{ width: "8%" }}>Executions</th><th style={{ width: "13%" }}>Verdict</th></tr></thead>
          <tbody>{children}</tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * The line page. The parent keys it on `id`, so opening another line starts with empty state.
 * Writes need editor access (`catalog.can_edit`), a fresh catalog and a current read of the head; approve and
 * decline also need generation records read at the same line revision. After an accepted action the controls
 * stay busy until a read shows the revision the action wrote, so a second click cannot act on stale state.
 */
export function RsiLineView({ id, catalog, catalogFresh, reloadCatalog }: {
  /** The line ID from `?line=`. */
  id: string;
  /** The RSI catalog, or null before its first read; it names the plug-in and carries the write revision. */
  catalog: RsiCatalog | null;
  /** The catalog was read without error; a stale read cannot authorize a write. */
  catalogFresh: boolean;
  /** Ask the page to read the catalog again, after a stale or missing catalog revision. */
  reloadCatalog: () => void;
}) {
  // Bumped to force both reads now; usePoll reports the bump a result answers as `readRevision`.
  const [refresh, bump] = useState(0);
  const [live, setLive] = useState(true);
  const [allHistory, setAllHistory] = useState(false);
  // The generation chosen in the evolution tree, highlighted in the table.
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
  // A reply for another line (a late answer after navigation) is never shown.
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
  // Poll at the run cadence while the line runs, has an active run or the two reads disagree.
  const moving = !!detail && (outOfSync || detail.line.state === "running" || !!detail.active_run);
  if (detail && moving !== live) setLive(moving);
  // The action in flight: its name, plus the revision ID for a rollback; "" when idle.
  const [busy, setBusy] = useState("");
  // The line revision an accepted action wrote: the controls stay busy until a read includes it.
  const [settling, setSettling] = useState<number | null>(null);
  if (settling != null && detail && detail.line.n >= settling) {
    setSettling(null);
    setBusy("");
  }
  // A failed action; `reload` offers Reload when the catalog or line revision was stale.
  const [problem, setProblem] = useState<{ message: string; reload: boolean } | null>(null);
  const artifact = useArtifact(id, detail?.line.current ?? null);
  // The breadcrumb back to the RSI list, with the line's title once it is known.
  const breadcrumb = (title?: string) => (
    <nav className="rsi-crumbs" aria-label="Breadcrumb">
      <a href={routeHref("rsi")}><Icon name="improve" size={14} />RSI</a>
      {title && <><Icon name="right" size={12} /><span>{title}</span></>}
    </nav>
  );

  // 401, 403, 404 or 410: the line is gone or belongs to another workspace, and nothing of it stays on screen.
  if (unavailable || rows.unavailable)
    return <section className="rsi-line" aria-label="RSI line">{breadcrumb()}<Banner tone="warn">This line is unavailable in the selected workspace.</Banner></section>;
  // Before the first head arrives, every panel keeps its frame and waits in its own body.
  if (!detail) {
    const waiting = <PanelPending label="Opening the line…" error={error} retry={() => bump((n) => n + 1)} />;
    const panel = (title: string) => (
      <section className="card rsi-block" aria-label={title}>
        <div className="rsi-row"><h3>{title}</h3></div>
        {waiting}
      </section>
    );
    return <section className="rsi-line" aria-label="RSI line">
      {breadcrumb()}
      {panel("Evolution")}
      <div className="rsi-split">{panel("Status")}{panel("Current revision")}</div>
      {panel("Gain per generation")}
      <GenerationTable><tr><td colSpan={8}>{waiting}</td></tr></GenerationTable>
      <div className="rsi-three-up">{panel("Lineage")}{panel("Credit")}{panel("Calibration")}</div>
      <div className="rsi-two-up">{panel("Settings")}{panel("History")}</div>
    </section>;
  }

  const line = detail.line;
  const plugin = catalog?.plugins.find((p) => p.id === line.plugin);
  const canEdit = !!catalog?.can_edit;
  // Only a current reading of both the catalog and the line can authorize a write.
  const writable = canEdit && catalogFresh && !error && !delayed && readRevision === refresh;
  // The evidence behind a pending approval: the completed generation's decision, and only if it is the outcome the
  // head says is pending. Approving on a mismatched record would decide on evidence the editor did not see.
  const pendingRow = detail.generations.find((row) => row.generation === detail.pending?.generation);
  const pendingDecision = pendingRow?.completed ? pendingRow.decision : null;
  const decisionMatches = !!detail.pending && pendingDecision?.generation === detail.pending.generation
    && pendingDecision.outcome === detail.pending.kind;
  const awaiting = writable && line.state === "awaiting_approval" && !!detail.pending && Number.isSafeInteger(line.n);
  // Generation records read at this head's `n`, without error, and after the latest forced read.
  const rowsFresh = !!matched && !rows.error && !rows.delayed && rows.readRevision === refresh;
  const canDecide = awaiting && rowsFresh && decisionMatches;
  // An approval was recorded but the artifact or decision it applies is missing: offer to keep the current
  // revision (a rollback onto itself) and pause, instead of approving again.
  const interrupted = awaiting && rowsFresh && pendingRow?.approval?.verdict === "approve"
    && (!detail.pending?.sha256 || !pendingDecision);
  // Decline keeps the current revision. A missing file yields a null decision or no row.
  // An unreadable record reports an error, while a temporary outage only delays this poll.
  const canRecover = awaiting && !outOfSync && (!!rows.error ||
    (rowsFresh && (!pendingRow || (pendingRow.completed && !pendingRow.decision))));
  /** Clear the error and read the catalog, the head and the generations again. */
  function reload() {
    setProblem(null);
    reloadCatalog();
    bump((n) => n + 1);
  }
  /**
   * Post one editor action at the head's `n`; `revision` is the revision a rollback restores. The guards repeat the
   * controls' conditions, so a click that raced a refresh cannot act on a state that now forbids it. On success
   * the controls stay busy until a read reaches the line revision the server returned (or `n + 1`).
   */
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
  const rules = ruleTable(artifact.data);
  const ruleMap = rules ? new Map(rules) : null;
  // Rules a verified pending promotion would change, highlighted in the current revision's table.
  const pendingRule = new Map<string, unknown>(decisionMatches && detail.pending?.kind === "promote" ? pendingDecision?.proposal?.changed ?? [] : []);
  const canRollBack = writable && ROLLBACK.includes(line.state);
  const lastMessage = [...line.history].reverse().find((entry) => entry.message)?.message;
  // Panels drawn from generation records use the newest matched pair, the kept snapshot while out of sync, or else
  // the head with no generation records (those panels then show `later`'s pending state).
  const displayed = gens ?? detail;
  const recorded = displayed.generations.filter((row) => row.completed).length;
  const executions = displayed.generations.reduce((sum, row) => sum + (row.completed ? row.decision?.executions ?? 0 : 0), 0);
  const history = [...line.history].reverse();

  // The head's action buttons appear only when the reader may write now; a stale read hides them and a banner
  // says why. The evolution heading counts the generation in progress (capped at the plan); a completed line
  // shows its last one. Each panel fed by generation records waits through `later` until a matched pair arrives.
  return (
    <section className="rsi-line" aria-label="RSI line" data-line={line.id} data-state={line.state}>
      <header className="rsi-line-head">
        {breadcrumb(line.title)}
        <div className="rsi-row wrap">
          <h1>{line.title}</h1>
          <StatusBadge status={line.state} label={stateLabel[line.state]} tone={stateTone(line.state)} />
          <span className="spacer" />
          {writable && ACTIONS[line.state].map((action) => action === "cancel" ? (
            <ConfirmButton key={line.n} className="btn sm danger-outline" disabled={!!busy}
              question="Cancel this line?" detail="This also cancels the active generation run. You cannot resume the line."
              action="Cancel line" cancel="Keep line" onConfirm={() => void send("cancel")}>
              {busy === action ? "Cancelling…" : actionLabel[action]}
            </ConfirmButton>
          ) : (
            <button key={action} type="button" className={"btn sm" + (action === "resume" || action === "retry" ? " primary" : "")}
              disabled={!!busy} onClick={() => void send(action)}>
              {actionIcon[action] && <Icon name={actionIcon[action]!} size={14} />}{busy === action ? actionLabel[action] + "…" : actionLabel[action]}</button>
          ))}
        </div>
        <div className="rsi-row wrap">
          <span className="chip">{plugin?.title ?? line.plugin}</span>
          <span className="chip"><Icon name="user" size={12} />{line.settings.approval === "editor" ? "An editor approves" : "Automatic approval"}</span>
          <span className="chip mono">{line.settings.credit} · {line.settings.proposer} · {line.settings.gate}</span>
          <span className="label">started by {line.created_by} <Time at={secondsFromIso(line.created_at)} /> · <span className="mono">{short(line.id, 12)}</span></span>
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
            <ConfirmButton key={line.n} className="btn" disabled={!!busy}
              question="Keep the current revision and pause this line?"
              detail="This records a rollback and keeps the original approval receipt."
              action="Keep and pause" onConfirm={() => { if (line.current) void send("rollback", line.current); }}>
              Keep current revision and pause
            </ConfirmButton>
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

      <GenerationTable count={gens?.generations.length}>
        {!gens && <tr><td colSpan={8}>{later(null)}</td></tr>}
        {gens && gens.generations.length === 0 && (
          <tr><td colSpan={8}>{detail.active_run ? "No generation has been recorded yet." : "No generation has started yet."}</td></tr>
        )}
        {groupGenerations(displayed.generations).map((group) => (
          <GenerationRows key={group.kind === "one" ? group.row.generation : "q" + group.rows[0].generation} group={group} rules={ruleMap} pending={displayed.pending?.generation ?? null} selected={selected} />
        ))}
      </GenerationTable>

      <div className="rsi-three-up">
        <Lineage detail={detail} canRollBack={canRollBack} busy={busy} rollback={revision => void send("rollback", revision.id)} />
        <section className="card rsi-block" aria-label="Credit">
          <div className="rsi-row"><h3>{displayed.credit ? `Credit after generation ${displayed.credit.generation}` : "Credit"}</h3><span className="spacer" /><span className="mono label">{line.settings.credit}</span></div>
          {!gens ? later(null) : !displayed.credit ? <p className="label">Credit appears once a generation has completed.</p>
            : displayed.credit.rows.length === 0 ? <p className="label">No rule was charged.</p> : (
              <ol className="rsi-credit" aria-label="Credit by rule">
                {displayed.credit.rows.map((row, index) => (
                  <li key={row.rule} data-top={index === 0 || undefined}>
                    <span className="rsi-row"><span className="mono">{row.rule}</span><span className="spacer" /><span className="mono">{formatNumber(row.score)}</span></span>
                    <ChartMark className="rsi-bar" reading={`${row.rule} · credit ${row.score} · highest ${displayed.credit!.rows[0].score}`}>
                      <i style={{ width: (100 * row.score) / Math.max(1e-9, displayed.credit!.rows[0].score) + "%" }} />
                    </ChartMark>
                  </li>
                ))}
              </ol>
            )}
          {displayed.credit && displayed.credit.rows.length > 0 && <span className="label">The proposer edits the rule with the highest score. Ties go to the review priority.</span>}
        </section>
        <section className="card rsi-block" aria-label="Calibration">
          <div className="rsi-row"><h3>Calibration</h3><span className="spacer" />
            <span className="mono label">{gens ? plural(displayed.calibration.generations.reduce((sum, row) => sum + row.cases, 0), "case") : "— cases"}</span></div>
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
                <span className="label">{entry.actor} · <Time at={secondsFromIso(entry.at)} />{entry.reason ? " · " + entry.reason : ""}{entry.message ? " · " + entry.message : ""}</span>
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
