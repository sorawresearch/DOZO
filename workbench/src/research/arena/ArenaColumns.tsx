// Which benchmarks the overview shows, and in what order. Members edit their own view; workspace
// editors also edit the lab default every member starts from. Source: design/prototype/ArenaColumns.dc.html.
import { useEffect, useRef, useState } from "react";
import { Banner, Icon, Segmented } from "../../ui";
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
import { useWorkbenchPrompt } from "../../ui/useWorkbenchPrompt";
import { arenaWrite, type Arena, type MatrixPreferences } from "./arenaApi";
import { arenaHref } from "./arenaModel";
import { BANDS, type Band, type Column } from "./matrixData";
import "./matrix.css";

const SECTIONS: Band[] = ["official", "papers", "lab", "imported"];
const remainsOutside = () => false;

export default function ArenaColumns({ arena, columns, preferences, close, saved }: {
  arena: Arena; columns: Column[]; preferences: MatrixPreferences; close: () => void; saved: (next: MatrixPreferences) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // Capture the revision once. A poll or another tab cannot silently rebase an unsaved draft.
  const [base, setBase] = useState(preferences);
  const [scope, setScope] = useState<"account" | "workspace">("account");
  const start = (s: typeof scope, p = base) => s === "workspace" ? p.default_benchmarks : p.visible_benchmarks;
  const [draft, setDraft] = useState(preferences.visible_benchmarks);
  const [reset, setReset] = useState(false);
  const [open, setOpen] = useState<string[]>(() => [...new Set(preferences.visible_benchmarks.filter(id => id.includes("/")).map(id => id.split("/")[0]))]);
  const [dragging, setDragging] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const { ask, prompt } = useWorkbenchPrompt();
  const dirty = reset || JSON.stringify(draft) !== JSON.stringify(start(scope));
  useDraftNavigationGuard(dirty && !saving, "Discard your unsaved benchmark columns?", remainsOutside);
  useEffect(() => { dialog.current?.showModal(); }, []);

  const byId = new Map(columns.map(c => [c.id, c]));
  const name = (c: Column) => c.label + (c.id.includes("/") ? " · " + c.metric.split(" · ")[0] : "");
  const toggle = (id: string) => { setReset(false); setDraft(d => d.includes(id) ? d.filter(x => x !== id) : [...d, id]); };
  const move = (id: string, to: number) => {
    setReset(false);
    setDraft(d => { const next = d.filter(x => x !== id); next.splice(Math.max(0, Math.min(to, next.length)), 0, id); return next; });
  };
  async function cancel() {
    if (saving) return;
    if (!dirty || await ask({ title: "Discard column changes?", action: "Discard changes" })) close();
  }
  async function switchScope(next: typeof scope) {
    if (next === scope || (dirty && !await ask({ title: "Discard column changes?", action: "Discard changes" }))) return;
    setScope(next); setDraft(start(next)); setReset(false); setError("");
  }
  async function done() {
    if (!dirty) return close();
    setSaving(true); setError("");
    try {
      const next = await arenaWrite<MatrixPreferences>("/api/arena/preferences", { scope, visible_benchmarks: reset ? null : draft, revision: base.revision });
      saved(next); close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Columns could not be saved."); setConflict(true);
    } finally { setSaving(false); }
  }
  async function reload() {
    setSaving(true);
    try {
      const response = await fetch("/api/arena", { cache: "no-store" });
      if (!response.ok) throw new Error("Could not reload saved columns.");
      const next = ((await response.json()) as Arena).matrix;
      setBase(next); setDraft(start(scope, next)); setReset(false); setError(""); setConflict(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not reload saved columns."); }
    finally { setSaving(false); }
  }
  const restore = () => { setDraft(base.default_benchmarks); setReset(true); };

  // One row per benchmark; its suites appear beneath when switched on.
  const mains = columns.filter(c => !c.id.includes("/"));
  const suitesOf = (id: string) => columns.filter(c => c.id.startsWith(id + "/"));
  const option = (c: Column, child = false) => {
    const on = draft.includes(c.id);
    const suites = child ? [] : suitesOf(c.id);
    const n = c.boardSize ?? c.entries.size;
    const count = n + " " + (c.boardSize ? "entries" : c.band === "lab" ? "checkpoints" : "results").replace(/s$/, n === 1 ? "" : "s").replace(/ie$/, "y");
    return <div key={c.id} className={"mxc-row" + (child ? " child" : "") + (on ? " on" : "")}>
      <label><input type="checkbox" checked={on} disabled={saving} onChange={() => toggle(c.id)} aria-label={name(c)} />
        <span className="mxc-name"><b>{child ? c.metric.split(" · ")[0] : c.label}{c.id.startsWith("robodojo") && c.band === "official" && c.id !== "robodojo-agent" && <span className="ar-chip gold">Featured</span>}</b>
          <small>{child ? c.unit : c.metric}</small></span></label>
      <span className="mono label">{count}</span>
      {suites.length > 0 ? <button type="button" className={"mxc-toggle" + (open.includes(c.id) ? " on" : "")} aria-pressed={open.includes(c.id)}
        onClick={() => setOpen(o => o.includes(c.id) ? o.filter(x => x !== c.id) : [...o, c.id])}><i />{suites.length} suites</button> : <span />}
    </div>;
  };

  return <dialog ref={dialog} className="mxc" aria-labelledby="mxc-title" onCancel={e => { e.preventDefault(); void cancel(); }}
    onClick={e => { if (e.target === dialog.current) void cancel(); }}>
    <div className="mxc-panel">
      <header className="mxc-head"><Icon name="sliders" size={22} />
        <div><h2 id="mxc-title">Columns</h2><span className="label">Which benchmarks the overview shows, and in what order</span></div>
        <button type="button" className="icon-btn bordered" aria-label="Close" onClick={() => void cancel()}><Icon name="close" size={18} /></button></header>
      <div className="mxc-scope">
        <span className="label">Editing</span>
        <Segmented label="Editing" value={scope} onChange={s => void switchScope(s)} options={[["account", "My view"], ...(arena.operator ? [["workspace", "Lab default"] as const] : [])] as const} />
        <span className="label">{scope === "workspace" ? "Everyone in this workspace without a view of their own starts from these columns."
          : "The lab default (" + base.default_benchmarks.map(id => byId.get(id)).filter(Boolean).map(c => name(c!)).join(", ") + ") is set by workspace editors."}</span>
      </div>
      {error && <Banner tone="danger">{error} {conflict && <button className="btn sm" onClick={() => void reload()}>Reload saved columns</button>}</Banner>}
      <div className="mxc-shown">
        <span className="label">Shown · drag or use arrow keys to reorder</span>
        <ol aria-label="Column order">
          {draft.map((id, i) => { const c = byId.get(id); if (!c) return null; return <li key={id} draggable tabIndex={0}
            className={"mxc-chip" + (dragging === id ? " dragging" : "")} style={{ borderColor: BANDS[c.band].color + "66" }}
            aria-label={name(c) + ", position " + (i + 1) + " of " + draft.length}
            onDragStart={() => setDragging(id)} onDragEnd={() => setDragging(null)}
            onDragOver={e => { e.preventDefault(); if (dragging && dragging !== id) move(dragging, i); }}
            onKeyDown={e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); move(id, i + (e.key === "ArrowLeft" ? -1 : 1)); } }}>
            <Icon name="grid" size={14} /><Icon name={BANDS[c.band].icon} size={16} />{name(c)}
            <button type="button" aria-label={"Hide " + name(c)} onClick={() => toggle(id)}><Icon name="close" size={13} /></button></li>; })}
        </ol>
      </div>
      <div className="mxc-sections">
        {SECTIONS.map(band => {
          const items = mains.filter(c => c.band === band);
          if (!items.length && band !== "imported") return null;
          return <fieldset key={band}><legend style={{ color: BANDS[band].color }}><Icon name={BANDS[band].icon} size={18} /><b>{band === "papers" ? "Benchmarks from papers" : BANDS[band].label}</b><span className="label">{BANDS[band].detail}</span></legend>
            {items.map(c => [option(c), ...(open.includes(c.id) ? suitesOf(c.id).map(s => option(s, true)) : [])])}
            {band === "imported" && <a className="mxc-row add" href={arenaHref("imports")}><span className="mxc-plus"><Icon name="plus" size={14} /></span>
              <span className="mxc-name"><b>Add a leaderboard or a paper…</b><small>A Hugging Face leaderboard, a CSV or JSON export, or a paper's results table</small></span></a>}
          </fieldset>;
        })}
      </div>
      <footer className="mxc-foot">
        <button type="button" className="btn" disabled={saving} onClick={restore}>{scope === "workspace" ? "Reset to configured default" : "Reset to lab default"}</button>
        <span className="label">{scope === "workspace" ? "Saved for this workspace" : "Saved in your view"} · {draft.length} of {columns.length} shown</span>
        <button type="button" className="btn primary" disabled={saving || !draft.length} onClick={() => void done()}><Icon name="check" size={16} />{saving ? "Saving…" : dirty ? "Save columns" : "Done"}</button>
      </footer>
    </div>
    {prompt}
  </dialog>;
}
