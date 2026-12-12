// The side panel of the Research assistant page, closed until asked for: one result shown large, or the
// conversation's details (its steps, its results, tokens and cost).
import { type ReactNode } from "react";
import { Icon } from "../ui";
import { steps } from "./Chat";
import { usageTotals, type RAEvent } from "./raApi";
import { PartView } from "./render";

export type PanelTarget = { kind: "details" } | { kind: "part"; seq: number };

export function ResultPanel({ target, events, liveFrom, onOpen, onClose }: {
  target: PanelTarget; events: RAEvent[]; liveFrom: number; onOpen: (target: PanelTarget) => void; onClose: () => void }): ReactNode {
  const part = target.kind === "part" ? events.find(e => e.type === "part" && e.seq === target.seq) : undefined;
  if (part?.type === "part") return <aside className="ra-panel" aria-label="Result"><PartView key={part.seq} part={part} panel={{ onClose }} /></aside>;
  const list = steps(events, liveFrom);
  const usage = usageTotals(events);
  const parts = events.filter(e => e.type === "part");
  return <aside className="ra-panel" aria-label="Details">
    <header className="ra-panel-head"><Icon name="activity" size={16} /><h2>Details</h2>
      <button type="button" className="icon-btn" title="Close · Esc" aria-label="Close" onClick={onClose}><Icon name="close" size={16} /></button></header>
    <div className="ra-panel-body ra-details">
      <h3>Steps</h3>
      {!list.length ? <p className="ra-empty-note">Steps appear here as RA works.</p> :
        <ol className="ra-steps">{list.map(s => <li key={s.key} className={s.tone}><i /><span><b>{s.label}</b><small>{s.detail}</small></span>
          <time className="mono">{new Date(s.at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time></li>)}</ol>}
      {parts.length > 0 && <><h3>Results</h3><ul className="ra-results">{parts.map(p => p.type === "part" &&
        <li key={p.seq}><button type="button" onClick={() => onOpen({ kind: "part", seq: p.seq })}>
          <Icon name={p.kind === "table" ? "table" : p.kind.startsWith("chart") ? "curve" : p.kind === "ref" ? "link" : "file"} size={15} /><span>{p.title || p.kind}</span>
          <Icon name="right" size={14} /></button></li>)}</ul></>}
      <div className="ra-usage-grid"><div><span>Tokens</span><b className="mono">{(usage.i + usage.o).toLocaleString()}</b></div>
        <div><span>Cost</span><b className="mono">{usage.cost}</b></div></div>
    </div>
  </aside>;
}
