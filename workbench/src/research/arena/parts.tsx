// Shared arena parts. Source: design/prototype/ArenaParts.dc.html and ArenaMark.dc.html.
import { useState, type CSSProperties, type ReactNode } from "react";
import { ChartMark } from "../ChartReading";
import { Icon, Mark } from "../../ui";
import type { Computers, Family, Model, SourceState } from "./arenaApi";
import { budgetLabel, fitLabel, fitRow, gapTone, scoreColor, type Fit } from "./arenaModel";
import "./arena.css";

/** The family's mark: a monogram in its colors. Ours uses the DOZO mark. */
export function FamilyMark({ family, model, size = 24 }: { family?: Family | null; model?: Model; size?: number }) {
  const [failed, setFailed] = useState<string[]>([]);
  const logo = [model?.logo_url, family?.logo_url].find(url => url && !failed.includes(url));
  const style = { width: size, height: size, borderRadius: Math.round(size * 0.28), fontSize: Math.round(size * ((family?.monogram.length ?? 1) > 2 ? 0.3 : (family?.monogram.length ?? 1) > 1 ? 0.38 : 0.54)) } as CSSProperties;
  if (!family) return <span className="ar-mark ours" style={style} aria-hidden="true"><Mark size={Math.round(size * 0.72)} /></span>;
  const c = family.color;
  return (
    <span className="ar-mark" data-family={family.id} title={family.name} style={{ ...style, background: `linear-gradient(135deg, ${c}F0, ${c} 45%, color-mix(in srgb, ${c} 62%, #000))` }}>
      {logo
        ? <img src={logo} alt="" loading="lazy" className="ar-publisher-logo" onError={() => setFailed(prev => [...prev, logo])} />
        : family.monogram}
    </span>
  );
}

export type CellMarks = {
  /** Lab result: dashed iris outline. */
  ours?: boolean;
  /** Run by someone other than the model's authors: hatched. */
  thirdParty?: boolean;
  /** Another protocol, not ranked: ≠ and muted. */
  deviation?: string | null;
  /** Waiting for review or not yet confirmed: ochre corner. */
  pending?: boolean;
  unreachable?: boolean;
  best?: boolean;
  /** The column the table is sorted by gets the full tile. */
  sorted?: boolean;
  ci?: number | null;
  title?: string;
};
export function ScoreCell({ value, marks = {}, empty = "—" }: { value: number | null | undefined; marks?: CellMarks; empty?: ReactNode }) {
  if (value == null) return <span className="ar-cell empty">{empty}</span>;
  const c = scoreColor(value);
  const bg = marks.thirdParty
    ? `repeating-linear-gradient(135deg, ${c}${marks.sorted ? "4D" : "40"} 0 3px, ${c}${marks.sorted ? "24" : "1A"} 3px 6px)`
    : marks.sorted && !marks.deviation ? c + "4D" : c + (marks.deviation ? "26" : "2E");
  const cls = ["ar-cell", marks.ours && "ours", marks.best && "best", marks.deviation && "dev", marks.sorted && "sorted"].filter(Boolean).join(" ");
  return (
    <span className={cls} title={marks.title} style={{ background: bg, ["--c" as string]: c, borderColor: marks.best && !marks.ours ? c + "AA" : undefined }}>
      <span>{Number(value.toFixed(2))}</span>
      {marks.ci != null && <small>±{marks.ci.toFixed(1)}</small>}
      <i className="bar" style={{ width: Math.max(0, Math.min(100, value)) + "%", background: c }} />
      {(marks.pending || marks.unreachable) && <i className={"corner " + (marks.unreachable ? "bad" : "warn")} />}
      {marks.deviation && <b className="mk">≠</b>}
    </span>
  );
}

const fitWord: Record<Fit, string> = { fits: "fits", tight: "tight", unclear: "unclear", estimated_over: "estimate exceeds memory", no: "does not fit", unknown: "unknown" };
/** Group the three GPU modes and the two edge modes by reference budget. */
export function FitGlyph({ model, computers }: { model: Model; computers: Computers }) {
  const row = fitRow(model);
  const sim = ["inference", "LoRA", "full fine-tune"], onb = ["bf16", "4-bit"];
  const title =
    budgetLabel(computers.simulation) + " · " + row.simulation.map((f, i) => sim[i] + " " + fitWord[f]).join(", ") +
    " · " + budgetLabel(computers.onboard) + " · " + row.onboard.map((f, i) => onb[i] + " " + fitWord[f]).join(", ");
  return (
    <ChartMark className="ar-fit" reading={title}>
      {row.simulation.map((f, i) => <i key={"s" + i} className={f} />)}
      <span className="sep" />
      {row.onboard.map((f, i) => <i key={"o" + i} className={f} />)}
    </ChartMark>
  );
}
export function FitChip({ fit }: { fit: Fit }) {
  return <span className={"ar-chip fit-" + fit}>{fitLabel[fit]}</span>;
}

const inputDefs = [
  ["language", "language", "Language"],
  ["third_person", "camera", "Third-person camera"],
  ["wrist", "gripper", "Wrist camera"],
  ["proprio", "arm", "Proprioception"],
] as const;
export function InputIcons({ inputs }: { inputs: Model["inputs"] }) {
  if (!inputs) return <span className="ar-muted" title="Inputs not stated">—</span>;
  const label = inputDefs.filter(([k]) => inputs.includes(k)).map(([, , l]) => l).join(", ");
  return (
    <span className="ar-inputs" title={label} aria-label={"Inputs: " + label}>
      {inputDefs.map(([k, icon]) => <span key={k} className={inputs.includes(k) ? "on" : ""}><Icon name={icon} size={13} /></span>)}
    </span>
  );
}

const medals = ["gold", "silver", "bronze"];
export function RankBadge({ rank, tied, deviation, partial, medal, official, total, scope="Arena" }: { scope?: "Arena" | "Lab"; official?: boolean; total?: number; rank?: number; tied?: boolean; deviation?: string | null; partial?: boolean; medal?: boolean }) {
  if (deviation && (!rank || partial)) return <span className="ar-rank dev" title={"Not ranked: " + deviation}>≠</span>;
  if (!rank || partial) return <span className="ar-rank none" title="Not ranked">—</span>;
  const label = official ? "Publisher" : scope;
  const title = label + " rank " + rank + (total ? " of " + total : "") + (tied ? " · equal reported score" : "") + (deviation ? " · other protocol: " + deviation : "");
  return <span className="ar-rank-label" title={title}>
    <small>{label}</small>
    <span className={"ar-rank " + (deviation ? "dev" : medal && rank <= 3 ? medals[rank - 1] : "")}>
      {tied ? "=" : "#"}{rank}{total ? "/" + total : ""}{deviation && "≠"}
    </span>
  </span>;
}

export function Gap({ gap }: { gap: number | null }) {
  if (gap == null) return <span className="ar-gap" />;
  return <span className={"ar-gap " + gapTone(gap)}><i />{(gap >= 0 ? "+" : "−") + Math.abs(gap).toFixed(1)}</span>;
}

export function Prov({ value, kind, source, evidence_url, source_revision }: Model["params"]) {
  if (value == null) return <span className="label">Not stated</span>;
  const text = kind === "stated" ? "Stated" + (source ? " · " + source : "") : kind === "measured" ? "Measured" + (source ? " · " + source : "") : "Estimated";
  return evidence_url ? <a className={"ar-prov " + kind} href={evidence_url} target="_blank" rel="noreferrer" title={source_revision}>{text} ↗</a>
    : <span className={"ar-prov " + kind}>{text}</span>;
}

export function SourceId({ id }: { id: string }) {
  return <span className={"ar-srcid" + (id.startsWith("L") ? " ours" : "")}>{id}</span>;
}

const stateLabel: Record<SourceState | "recorded" | "conflict", string> = {
  current: "Current", changed: "Changed", unreachable: "Unreachable", reading: "Reading", waiting: "Waiting", unconfirmed: "To confirm", recorded: "Recorded", conflict: "Conflict",
};
export function StateChip({ state, children }: { state: SourceState | "recorded" | "conflict"; children?: ReactNode }) {
  return <span className={"ar-chip st-" + state}><i />{children ?? stateLabel[state]}</span>;
}

export function MemoryBar({ need, capacity, label }: { need: number | null; capacity: number; label: string }) {
  if (need == null) return <span className="ar-membar"><span className="text">{label}</span></span>;
  const fits = need <= capacity, ratio = need / capacity;
  return (
    <ChartMark className={"ar-membar" + (fits ? "" : " over")}
      reading={`${label} · reference capacity ${Number(capacity.toFixed(2))} GB`}>
      <i style={{ width: Math.min(100, ratio * 100) + "%" }} className={!fits ? "no" : ratio > 0.85 ? "tight" : "fits"} />
      <span className="text" style={{ color: fits && ratio > 0.2 ? "#151412" : undefined }}>{label}</span>
    </ChartMark>
  );
}
