// Visual parts shared by the RSI list and line pages. Design: design/prototype/RSI.dc.html and RSILine.dc.html.
import type { ReactNode } from "react";
import { formatNumber } from "../studies/api";
import { outcomeLabel, type RsiGeneration, type RsiLine, type RsiLineDetail, type RsiOutcome, type RsiRevisionKind } from "./api";

/** What happened in one generation slot of a track. */
export type Slot = "promote" | "reject" | "none" | "rollback" | "waiting" | "running" | "failed" | "open";

export const slotLabel: Record<Slot, string> = {
  promote: "Promoted or approved", reject: "Rejected", none: "No change", rollback: "Rolled back",
  waiting: "Awaiting an editor", running: "Running", failed: "Failed", open: "Not run yet",
};

const fromOutcome: Record<RsiOutcome, Slot> = { promote: "promote", reject: "reject", skip: "none", none: "none", rollback: "rollback" };

/**
 * The track of a list row. A row carries only its revisions, so a generation that wrote a promoted, approved
 * or rolled back revision shows that, one whose rejection adjusted the artifact shows a rejection, and the rest
 * show no change. The generation that waits for an editor, runs or failed is marked over that.
 */
export function rowSlots(row: RsiLine): Slot[] {
  const planned = row.generations ?? 0, done = row.generation ?? 0;
  const rank: Partial<Record<RsiRevisionKind, [number, Slot]>> = {
    rollback: [3, "rollback"], promote: [2, "promote"], approve: [2, "promote"], adjust: [1, "reject"],
  };
  const best = new Map<number, [number, Slot]>();
  for (const revision of row.revisions) {
    const value = rank[revision.kind];
    if (value && !revision.superseded && (best.get(revision.generation)?.[0] ?? 0) < value[0]) best.set(revision.generation, value);
  }
  const slots: Slot[] = Array.from({ length: planned }, (_, g) => (g < done ? best.get(g)?.[1] ?? "none" : "open"));
  if (row.pending && row.pending.generation < planned) slots[row.pending.generation] = "waiting";
  else if (row.state === "failed" && done < planned) slots[done] = "failed";
  else if (row.active_run && done < planned) slots[done] = "running";
  return slots;
}

/** The track of a line from its generation records. */
export function lineSlots(detail: RsiLineDetail): Slot[] {
  const planned = detail.line.settings.generations;
  const slots: Slot[] = Array.from({ length: planned }, () => "open");
  for (const row of detail.generations) {
    if (row.generation >= planned) continue;
    if (!row.completed) slots[row.generation] = detail.line.state === "failed" ? "failed" : "running";
    else if (row.verdict == null && detail.pending?.generation === row.generation) slots[row.generation] = "waiting";
    else if (row.verdict === "decline") slots[row.generation] = "reject";
    else slots[row.generation] = row.decision ? fromOutcome[row.decision.outcome] : "none";
  }
  const next = detail.line.generation;
  if (detail.active_run && next < planned && slots[next] === "open") slots[next] = "running";
  if (detail.line.state === "failed" && next < planned && slots[next] === "open") slots[next] = "failed";
  return slots;
}

/** A row of generation slots. With labels, each slot is numbered below (every few when there are many). */
export function Track({ slots, labels, label }: { slots: Slot[]; labels?: boolean; label: string }) {
  const every = slots.length > 32 ? 8 : slots.length > 16 ? 4 : 1;
  return (
    <div className={"rsi-track" + (labels ? " labelled" : "")} role="img" aria-label={label}
      style={{ gap: slots.length > 40 ? 1 : slots.length > 16 ? 2 : labels ? 4 : 3 }}>
      {slots.map((slot, g) => (
        <span key={g} className="rsi-slot" data-slot={slot} title={`g${g} · ${slotLabel[slot]}`}>
          <i />{labels && <b className="mono">{g % every === 0 || g === slots.length - 1 ? "g" + g : ""}</b>}
        </span>
      ))}
    </div>
  );
}

export function TrackLegend({ slots, children }: { slots: Slot[]; children?: ReactNode }) {
  return (
    <div className="rsi-legend label">
      {slots.map((slot) => <span key={slot}><i className="rsi-key" data-slot={slot} />{slotLabel[slot]}</span>)}
      {children}
    </div>
  );
}

const outcomeTone: Record<RsiOutcome, string> = { promote: "accent", reject: "neutral", skip: "faint", none: "faint", rollback: "warn" };
export function Decision({ outcome, generation, children }: { outcome: RsiOutcome; generation?: number; children?: ReactNode }) {
  return (
    <span className={"rsi-decision tone-" + outcomeTone[outcome]}>
      {outcomeLabel[outcome] ?? outcome}{generation != null ? " · g" + generation : ""}{children}
    </span>
  );
}

/** Signed number with a real minus sign. */
export const signed = (value: number | null | undefined) =>
  value == null ? "—" : (value > 0 ? "+" : value < 0 ? "−" : "") + formatNumber(Math.abs(value));

/** Generation rows newest first, with each run of consecutive generations that proposed nothing folded into one. */
export type GenerationGroup = { kind: "one"; row: RsiGeneration } | { kind: "quiet"; rows: RsiGeneration[] };
export function groupGenerations(rows: RsiGeneration[]): GenerationGroup[] {
  const groups: GenerationGroup[] = [];
  for (const row of [...rows].sort((a, b) => b.generation - a.generation)) {
    const quiet = row.completed && row.verdict === "auto" && row.decision?.outcome === "none";
    const last = groups[groups.length - 1];
    if (quiet && last?.kind === "quiet" && last.rows[last.rows.length - 1].generation === row.generation + 1) last.rows.push(row);
    else groups.push(quiet ? { kind: "quiet", rows: [row] } : { kind: "one", row });
  }
  // A single quiet generation reads better as its own row.
  return groups.map((group) => (group.kind === "quiet" && group.rows.length === 1 ? { kind: "one", row: group.rows[0] } : group));
}

/** Measured paired gain per generation, with the proposer's forecast and its 95% interval. */
export function GainChart({ detail }: { detail: RsiLineDetail }) {
  const gains = new Map(detail.gains.map((row) => [row.generation, row]));
  const rows = [...detail.generations].filter((row) => row.decision).sort((a, b) => a.generation - b.generation);
  if (!rows.length) return <p className="label">The chart appears once a generation is recorded.</p>;
  const values = rows.flatMap((row) => {
    const gain = gains.get(row.generation), proposal = row.decision!.proposal;
    return [gain?.measured_gain, proposal?.interval?.[0], proposal?.interval?.[1], proposal?.predicted_gain].filter((v): v is number => v != null);
  });
  const top = Math.max(0.25, ...values) * 1.12, bottom = Math.min(-0.25, ...values) * 1.12;
  const H = 176, Y = (v: number) => 6 + ((top - v) / (top - bottom)) * H;
  const zero = Y(0);
  const ticks = [top / 1.12, top / 2.24, 0, bottom / 2.24, bottom / 1.12].map((v) => Math.round(v * 100) / 100);
  const every = rows.length > 32 ? 8 : rows.length > 16 ? 4 : 1;
  return (
    <div className="rsi-gain" role="img"
      aria-label={`Measured paired gain and forecast for ${rows.length} generations`}>
      {ticks.map((v, i) => (
        <div key={i} className={"rsi-gain-grid" + (v === 0 ? " zero" : "")} style={{ top: Y(v) }}><span className="mono">{v === 0 ? "0" : signed(v)}</span></div>
      ))}
      <div className="rsi-gain-cols">
        {rows.map((row, index) => {
          const decision = row.decision!, gain = gains.get(row.generation)?.measured_gain ?? null;
          const proposal = decision.proposal, waiting = detail.pending?.generation === row.generation;
          const outcome: Slot = waiting ? "waiting" : row.verdict === "decline" ? "reject" : fromOutcome[decision.outcome];
          const stub = gain == null;
          const barTop = stub ? zero - (outcome === "rollback" ? 14 : 1) : Math.min(Y(gain), zero);
          const barHeight = stub ? (outcome === "rollback" ? 14 : 2) : Math.max(2, Math.abs(Y(gain) - zero));
          const interval = proposal?.interval;
          return (
            <div key={row.generation} className="rsi-gain-col"
              title={`g${row.generation} · ${outcomeLabel[decision.outcome]} · measured ${signed(gain)} · forecast ${signed(proposal?.predicted_gain)}`}>
              <i className="rsi-gain-bar" data-slot={outcome} style={{ top: barTop, height: barHeight }} />
              {interval && <i className="rsi-gain-interval" style={{ top: Y(interval[1]), height: Math.max(1, Y(interval[0]) - Y(interval[1])) }} />}
              {proposal?.predicted_gain != null && <i className="rsi-gain-forecast" style={{ top: Y(proposal.predicted_gain) - 4.5 }} />}
              {stub && decision.outcome !== "promote" && every === 1 && <span className="rsi-gain-note" style={{ top: zero + 6 }}>{outcome === "rollback" ? "rollback" : decision.outcome === "skip" ? "skip" : "none"}</span>}
              <span className="rsi-gain-x mono">{index % every === 0 || index === rows.length - 1 ? "g" + row.generation : ""}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Predicted and observed deployment success over generations, on a fixed 0 to 1 scale. */
export function CalibrationChart({ rows }: { rows: RsiLineDetail["calibration"]["generations"] }) {
  const W = 300, H = 132, left = 24, x = (i: number) => left + (rows.length < 2 ? (W - left) / 2 : (i * (W - left - 6)) / (rows.length - 1));
  const y = (v: number) => 10 + (1 - v) * (H - 24);
  const line = (key: "predicted" | "observed") => rows.map((row, i) => (row[key] == null ? null : `${x(i).toFixed(1)},${y(row[key]!).toFixed(1)}`)).filter(Boolean).join(" ");
  return (
    <svg className="rsi-calibration" viewBox={`0 0 ${W} ${H}`} role="img"
      aria-label={`Predicted and observed deployment success over ${rows.length} generations`}>
      {[1, 0.5, 0].map((v) => (
        <g key={v}><line x1={left} x2={W} y1={y(v)} y2={y(v)} className={v === 0 ? "axis" : "grid"} />
          <text x={left - 6} y={y(v) + 3.5} textAnchor="end">{v === 0.5 ? ".5" : v}</text></g>
      ))}
      <polyline points={line("predicted")} className="predicted" />
      <polyline points={line("observed")} className="observed" />
      {rows.length === 1 && <>
        {rows[0].predicted != null && <circle cx={x(0)} cy={y(rows[0].predicted)} r="3" className="predicted-dot" />}
        {rows[0].observed != null && <circle cx={x(0)} cy={y(rows[0].observed)} r="3" className="observed-dot" />}
      </>}
      <text x={left} y={H - 1}>g{rows[0]?.generation ?? 0}</text>
      {rows.length > 1 && <text x={W} y={H - 1} textAnchor="end">g{rows[rows.length - 1].generation}</text>}
    </svg>
  );
}
