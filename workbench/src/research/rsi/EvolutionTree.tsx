// The evolution tree of a line: the trunk of revisions the line kept, the candidate each generation branched
// off it, the other edits its proposer scored and did not put forward, and rollbacks back to an earlier node.
// Hover shows a node's evidence; a click traces its path from the initial revision and selects its
// generation. Design: design/prototype/RSILine.dc.html.
import { useMemo, useState, type KeyboardEvent } from "react";
import { formatNumber } from "../studies/api";
import { digest, outcomeLabel, verdictLabel, type RsiLineDetail } from "./api";
import { signed } from "./parts";

type Kind = "initial" | "kept" | "promoted" | "adjusted" | "restored" | "pending" | "rejected" | "declined" | "skipped" | "running" | "considered";
type Node = {
  id: string; col: number; lane: number; kind: Kind; generation: number | null; sha: string | null;
  title: string; lines: string[]; parent: string | null; trunk: boolean;
};
type Edge = { from: string; to: string; kind: "trunk" | "promote" | "reject" | "skip" | "adjust" | "rollback" | "pending" | "running" | "considered" };

// Above the trunk: candidates put forward and not kept. Below it: the edits the proposer scored and passed over,
// best first, at most FAN of them per generation.
const COL = 66, LANE = 44, PAD_X = 28, PAD_Y = 22, FAN = 8, STEP = 10;
const option = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const edits = (changed: [string, unknown][]) => changed.map(([rule, value]) => `${rule} → ${option(value)}`).join(", ");

/** Nodes and edges from the generation records. Everything drawn is in the records; nothing is inferred. */
function build(detail: RsiLineDetail) {
  const nodes: Node[] = [], edges: Edge[] = [];
  const rows = detail.generations.filter((row) => row.decision).sort((a, b) => a.generation - b.generation);
  const first = rows[0]?.decision?.incumbent_sha256 ?? detail.revisions[0]?.sha256 ?? null;
  let trunk: Node = { id: "n0", col: 0, lane: 0, kind: "initial", generation: null, sha: first, title: "Initial revision", lines: [digest(first)], parent: null, trunk: true };
  nodes.push(trunk);
  const add = (node: Omit<Node, "id">, edge: Edge["kind"], from: Node) => {
    const made = { ...node, id: "n" + nodes.length };
    nodes.push(made);
    edges.push({ from: from.id, to: made.id, kind: edge });
    return made;
  };
  for (const row of rows) {
    const d = row.decision!, g = row.generation, p = d.proposal, gate = d.gate;
    const waiting = detail.pending?.generation === g && row.verdict == null;
    const scored = d.considered ?? [];
    const evidence = [
      p?.changed.length ? edits(p.changed) : "",
      p?.predicted_gain != null ? `forecast ${signed(p.predicted_gain)}${p.interval ? ` [${signed(p.interval[0])}, ${signed(p.interval[1])}]` : ""}` : "",
      gate && gate.assigned > 0 ? `paired ${gate.candidate} vs ${gate.incumbent} of ${gate.assigned}${gate.probability != null ? ` · p ${formatNumber(gate.probability)}` : ""}` : "",
      row.verdict ? `verdict ${verdictLabel[row.verdict]}${row.approval ? " by " + row.approval.actor : ""}` : waiting ? "awaiting an editor" : "",
      p && scored.length > 1 ? `best of ${scored.length} scored edits` : "",
    ].filter(Boolean);
    const next = (kind: Kind, sha: string | null, edge: Edge["kind"], title: string, lines: string[], col = g + 1) =>
      (trunk = add({ col, lane: 0, kind, generation: g, sha, title, lines, parent: trunk.id, trunk: true }, edge, trunk));
    if (d.outcome === "rollback") {
      const restored = d.rollback.parent_sha256;
      if (waiting) add({ col: g + 1, lane: 0, kind: "pending", generation: g, sha: restored, title: `g${g} · rollback awaiting approval`, lines: [`restores ${digest(restored)}`, ...evidence], parent: trunk.id, trunk: false }, "pending", trunk);
      else if (row.verdict === "decline") next("kept", trunk.sha, "trunk", `g${g} · rollback declined`, ["the current revision stays", ...evidence]);
      else next("restored", restored, "rollback", `g${g} · rolled back`, [`restores ${digest(restored)}`, `probability it beats its parent ${formatNumber(d.rollback.probability)}`, ...evidence.slice(-1)]);
      continue;
    }
    if (d.rollback.fired) // automatic mode: the parent is restored and the same generation proposes from it
      next("restored", d.rollback.parent_sha256, "rollback", `g${g} · rolled back`, [digest(d.rollback.parent_sha256), `probability it beats its parent ${formatNumber(d.rollback.probability)}`], g + 0.5);
    const chosen = p ? JSON.stringify(p.changed) : null;
    const others = scored.filter((entry) => JSON.stringify(entry.changed) !== chosen);
    others.slice(0, FAN).forEach((entry, rank) => add({
      col: g + 0.5, lane: 0.5 + (rank * STEP) / LANE, kind: "considered", generation: g, sha: null,
      title: `g${g} · scored, not put forward`,
      lines: [edits(entry.changed), `forecast ${signed(entry.predicted_gain)}${entry.standard_error != null ? ` ± ${formatNumber(1.96 * entry.standard_error)}` : ""}`,
        p ? `rank ${scored.indexOf(entry) + 1} of ${scored.length} · the chosen edit forecast ${signed(p.predicted_gain)}` : `rank ${rank + 1} of ${scored.length} · below the minimum forecast gain`,
        ...(rank === FAN - 1 && others.length > FAN ? [`${others.length - FAN} lower-ranked edits are not drawn`] : [])],
      parent: trunk.id, trunk: false }, "considered", trunk));
    if (p) {
      const accepted = d.outcome === "promote" && (row.verdict === "auto" || row.verdict === "approve");
      if (waiting) {
        add({ col: g + 1, lane: 0, kind: "pending", generation: g, sha: p.candidate_sha256, title: `g${g} · candidate awaiting approval`, lines: [digest(p.candidate_sha256), ...evidence], parent: trunk.id, trunk: false }, "pending", trunk);
        continue;
      }
      if (accepted) {
        next("promoted", p.candidate_sha256, "promote", `g${g} · ${d.provisional ? "promoted, provisional" : "promoted"}`, [digest(p.candidate_sha256), ...evidence]);
        continue;
      }
      const kind: Kind = row.verdict === "decline" ? "declined" : d.outcome === "skip" ? "skipped" : "rejected";
      add({ col: g + 0.5, lane: -1, kind, generation: g, sha: p.candidate_sha256,
        title: `g${g} · ${kind === "declined" ? "declined by an editor" : outcomeLabel[d.outcome].toLowerCase()}`, lines: [digest(p.candidate_sha256), ...evidence], parent: trunk.id, trunk: false },
        kind === "skipped" ? "skip" : "reject", trunk);
    }
    if (d.adjusted_sha256) next("adjusted", d.adjusted_sha256, "adjust", `g${g} · adjusted after the rejection`, [digest(d.adjusted_sha256)]);
    else next("kept", trunk.sha, "trunk", `g${g} · ${p ? "incumbent kept" : "no candidate"}`, p ? [digest(trunk.sha)]
      : [scored.length ? `none of ${scored.length} scored edits reached the minimum forecast gain` : "no edit reached the minimum forecast gain", `${d.executions} target executions`]);
  }
  if (detail.active_run && !detail.pending)
    add({ col: detail.line.generation + 1, lane: 0, kind: "running", generation: detail.line.generation, sha: null,
      title: `g${detail.line.generation} · running`, lines: ["the generation run has not reported a result"], parent: trunk.id, trunk: false }, "running", trunk);
  return { nodes, edges };
}

export function EvolutionTree({ detail, selected, onSelect }: { detail: RsiLineDetail; selected: number | null; onSelect: (generation: number | null) => void }) {
  const { nodes, edges } = useMemo(() => build(detail), [detail]);
  const [hover, setHover] = useState<string | null>(null);
  // The clicked node; a generation has a trunk node and may have a branch, so the trace follows the node itself.
  const [picked, setPicked] = useState<string | null>(null);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  // Recorded generations and one column of room; the rest of the plan is a count, not empty columns.
  const planned = detail.line.settings.generations;
  const reached = Math.max(...nodes.map((node) => Math.ceil(node.col)));
  const columns = Math.min(planned, Math.max(reached + 1, 8)) + 1;
  const later = planned - (columns - 1);
  const x = (node: Node) => PAD_X + node.col * COL, y = (node: Node) => PAD_Y + (node.lane + 1) * LANE;
  const bottom = Math.max(PAD_Y + 1.75 * LANE, ...nodes.map(y));
  const width = PAD_X * 2 + (columns - 1) * COL + (later > 0 ? 96 : 0), height = bottom + PAD_Y + 14;
  // The traced path: the selected generation's node and every node before it on its way from the initial revision.
  const chosen = picked ? byId.get(picked) : undefined;
  const target = selected == null ? null : chosen?.generation === selected ? chosen : [...nodes].reverse().find((node) => node.generation === selected) ?? null;
  const traced = new Set<string>();
  for (let node: Node | undefined = target ?? undefined; node; node = node.parent ? byId.get(node.parent) : undefined) traced.add(node.id);
  const shown = hover ? byId.get(hover) : target;
  const pick = (node: Node) => {
    const off = node.id === target?.id || node.generation == null;
    setPicked(off ? null : node.id);
    onSelect(off ? null : node.generation);
  };
  const key = (event: KeyboardEvent, node: Node) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(node); } };

  return (
    <div className="rsi-tree-wrap">
      <div className="rsi-tree-scroll">
        <svg className="rsi-evolution" width={width} height={height} viewBox={`0 0 ${width} ${height}`} data-traced={traced.size > 0 || undefined}>
          {Array.from({ length: columns }, (_, c) => (
            <g key={c} className="col"><line x1={PAD_X + c * COL} x2={PAD_X + c * COL} y1={PAD_Y - 6} y2={bottom + 6} />
              {c > 0 && (c - 1) % (columns > 33 ? 4 : 1) === 0 && <text x={PAD_X + c * COL} y={height - 4}>g{c - 1}</text>}</g>
          ))}
          {later > 0 && <text className="later" x={width - 4} y={PAD_Y + LANE + 4}>{later} more planned</text>}
          {edges.map((edge, index) => {
            const a = byId.get(edge.from)!, b = byId.get(edge.to)!;
            const ax = x(a), ay = y(a), bx = x(b), by = y(b);
            const d = edge.kind === "rollback"
              ? `M${ax} ${ay} C ${ax + COL * 0.35} ${ay + LANE * 0.95}, ${bx - COL * 0.35} ${by + LANE * 0.95}, ${bx} ${by}`
              : a.lane === b.lane ? `M${ax} ${ay} L${bx} ${by}` : `M${ax} ${ay} C ${ax + COL * 0.3} ${ay}, ${bx - COL * 0.25} ${by}, ${bx} ${by}`;
            return <path key={index} d={d} className="edge" data-edge={edge.kind} data-traced={(traced.has(edge.from) && traced.has(edge.to)) || undefined} />;
          })}
          {nodes.map((node) => {
            const big = node.kind !== "kept" && node.kind !== "considered", fan = node.kind === "considered";
            return (
              <g key={node.id} className="node" data-kind={node.kind} data-traced={traced.has(node.id) || undefined} data-hover={hover === node.id || undefined}
                transform={`translate(${x(node)} ${y(node)})`} role="button" tabIndex={fan ? -1 : 0}
                aria-label={`${node.title}. ${node.lines.join(". ")}`} aria-pressed={node.id === target?.id}
                onMouseEnter={() => setHover(node.id)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(node.id)} onBlur={() => setHover(null)}
                onClick={() => pick(node)} onKeyDown={(event) => key(event, node)}>
                <circle r={fan ? 5 : 14} className="hit" />
                {node.kind === "rejected" || node.kind === "declined" ? <path d="M-4.5 -4.5L4.5 4.5M4.5 -4.5L-4.5 4.5" className="mark" />
                  : <circle r={big ? 6.5 : fan ? 2.6 : 3.5} className="dot" />}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="rsi-tree-side" aria-live="polite">
        {shown ? <>
          <b>{shown.title}</b>
          {shown.lines.map((line, index) => <span key={index} className={index === 0 && shown.sha ? "mono label" : "label"}>{line}</span>)}
          {shown.generation != null && <span className="label rsi-hint">{shown.id === target?.id ? "Selected · its row is marked in Generations" : "Click to trace this generation"}</span>}
        </> : <>
          <b>Evolution tree</b>
          <span className="label">The trunk is the revision the line kept after each generation. Above it, each generation's candidate that was not kept. Below it, the other edits the proposer scored, best first.</span>
          <span className="label rsi-hint">Hover a node for its evidence, click to trace it.</span>
        </>}
        <div className="rsi-tree-keys label">
          <span><i data-k="promoted" />promoted</span><span><i data-k="rejected" />rejected</span><span><i data-k="skipped" />skipped</span>
          <span><i data-k="restored" />rolled back</span><span><i data-k="pending" />awaiting</span><span><i data-k="considered" />scored</span>
        </div>
      </div>
    </div>
  );
}
