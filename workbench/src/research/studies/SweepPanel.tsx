// Sweeps of the selected study: progress, the runs in queue order, and pause, resume and cancel.
// Design: design/prototype/StudySweep.dc.html.
import { useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, Icon, StatusBadge } from "../../ui";
import { timestamp } from "../api";
import { controlSweep, sweepsPath, type Sweep } from "./api";

const LIVE = new Set(["running", "paused"]);
const ENDED_SHOWN = 2;

function SweepCard({ sweep, revision, writable, phaseTitle, machineName, open, changed }: {
  sweep: Sweep; revision: string; writable: boolean; phaseTitle: (id: string) => string;
  machineName: (id: string) => string; open: (run: string) => void; changed: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const total = sweep.run_rows.length;
  const c = sweep.counts;
  const started = (c.queued ?? 0) + (c.running ?? 0);
  const varied = Object.keys(sweep.vary);
  const live = LIVE.has(sweep.state);
  async function act(action: "pause" | "resume" | "cancel" | "stop") {
    if (action === "stop" && !window.confirm("Cancel the runs that have not started and stop the running ones?")) return;
    setBusy(true);
    setProblem("");
    try {
      await controlSweep(revision, sweep.id, action);
      changed();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const share = (n: number | undefined) => (100 * (n ?? 0)) / Math.max(1, total) + "%";
  return (
    <section className="card study-sweep" aria-label={"Sweep " + sweep.id.slice(-8)} data-sweep={sweep.id} data-state={sweep.state}>
      <header className="study-row wrap">
        <div className="study-sweep-title">
          <h3>Sweep · {phaseTitle(sweep.phase)} × {total}</h3>
          <span className="label">started {timestamp(sweep.created_at)} by {sweep.actor} · {varied.map((k) => `${k} ${sweep.vary[k].join(", ")}`).join(" × ")}</span>
        </div>
        <span className="spacer" />
        <StatusBadge status={sweep.state} />
        {started > 0 && <span className="chip">{started} running</span>}
        {(c.completed ?? 0) > 0 && <span className="chip">{c.completed} completed</span>}
        {(c.waiting ?? 0) > 0 && <span className="chip">{c.waiting} waiting</span>}
        {(c.failed ?? 0) > 0 && <span className="chip tone-danger">{c.failed} failed</span>}
        {writable && live && (
          <>
            <button className="btn sm" disabled={busy} onClick={() => void act(sweep.state === "paused" ? "resume" : "pause")}>
              <Icon name={sweep.state === "paused" ? "play" : "pause"} size={14} />{sweep.state === "paused" ? "Resume queue" : "Pause queue"}</button>
            {(c.waiting ?? 0) > 0 && <button className="btn sm danger-outline" disabled={busy} onClick={() => void act("cancel")}>Cancel waiting</button>}
            <button className="btn sm danger-outline" disabled={busy} onClick={() => void act("stop")}>Stop all</button>
          </>
        )}
      </header>
      <span className="study-meter study-sweep-meter" aria-hidden="true">
        <i style={{ width: share(c.completed), background: "var(--success)" }} />
        <i style={{ width: share(started), background: "var(--accent)" }} />
        <i style={{ width: share((c.failed ?? 0) + (c.cancelled ?? 0)), background: "var(--danger)" }} />
      </span>
      {sweep.message && <span className="label">{sweep.message}</span>}
      {problem && <Banner tone="danger">{problem}</Banner>}
      <div className="table-scroll">
        <table className="data-table" aria-label="Sweep runs">
          <thead><tr><th>#</th>{varied.map((k) => <th key={k} className="mono">{k}</th>)}<th>Machine</th><th>State</th><th /></tr></thead>
          <tbody>
            {sweep.run_rows.map((row) => (
              <tr key={row.id} data-run={row.id}>
                <td className="mono">{String(row.position).padStart(2, "0")}</td>
                {varied.map((k) => <td key={k} className="mono">{String(row.params[k])}</td>)}
                <td className="label">{row.remote ? machineName(row.remote.machine) : row.state === "waiting" ? (row.message ?? "Waiting") : "Simulation Computer"}</td>
                <td><StatusBadge status={row.state} /></td>
                <td>{row.state !== "waiting" && <button className="btn sm" onClick={() => open(row.id)}>Open</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Live sweeps of the study, then the most recent ended ones. */
export function SweepPanel({ studyId, refresh, ...card }: {
  studyId: string; refresh: number; revision: string; writable: boolean; phaseTitle: (id: string) => string;
  machineName: (id: string) => string; open: (run: string) => void; changed: () => void;
}) {
  const [fast, setFast] = useState(false);
  const listing = usePoll<{ sweeps: Sweep[] }>(`${sweepsPath}?study=${encodeURIComponent(studyId)}`,
    fast ? site.ui.run_poll_ms : site.ui.library_poll_ms, refresh);
  const sweeps = listing.data?.sweeps ?? [];
  const live = sweeps.filter((s) => LIVE.has(s.state));
  if (fast !== live.length > 0) setFast(live.length > 0);
  const shown = [...live, ...sweeps.filter((s) => !LIVE.has(s.state)).slice(0, ENDED_SHOWN)];
  if (!shown.length) return null;
  return (
    <div className="study-sweeps">
      {listing.error && <Banner tone="warn">Showing the last verified sweeps. {listing.error}</Banner>}
      {shown.map((sweep) => <SweepCard key={sweep.id} sweep={sweep} {...card} />)}
    </div>
  );
}
