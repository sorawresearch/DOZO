// Sweeps of the selected study: progress, the runs in queue order, and pause, resume and cancel.
// Design: design/prototype/StudySweep.dc.html.
// Polls GET /api/studies/sweeps?study={id}, at the run cadence while a sweep is running or paused. Editors pause or
// resume the sweep's queue, cancel its waiting runs, or stop it (POST /api/studies/sweeps/{id}/{action}, carrying the
// catalog revision). Each run row opens the run once it has left the waiting state.
import { useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, Icon, StatusBadge, Time } from "../../ui";
import { ConfirmButton } from "../../ui/ConfirmAction";
import { controlSweep, sweepsPath, type Sweep } from "./api";

/** Sweep states that still admit or hold runs, so their controls stay available. */
const LIVE = new Set(["running", "paused"]);
/** How many ended sweeps stay listed below the live ones, newest first. */
const ENDED_SHOWN = 2;

/**
 * One sweep: title with the varied parameters, state counts, a stacked progress meter and the table of its runs.
 *
 * - `revision`: the catalog revision that control writes send.
 * - `writable`: the operator can edit and the sweep list is current. Controls show only while the sweep is live.
 * - `phaseTitle`, `machineName`: display names of a phase and a registered machine.
 * - `open(run)`: opens a run in the page's work panel.
 * - `changed()`: asks the page to read again after a successful control write.
 *
 * The meter stacks completed (--success), queued or running (--accent) and failed or canceled (--danger) runs as
 * shares of all runs in the sweep; the chips beside the state give the running, completed, waiting and failed
 * counts as text.
 */
function SweepCard({ sweep, revision, writable, phaseTitle, machineName, open, changed }: {
  sweep: Sweep; revision: string; writable: boolean; phaseTitle: (id: string) => string;
  machineName: (id: string) => string; open: (run: string) => void; changed: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const total = sweep.run_rows.length;
  const c = sweep.counts;
  // Queued runs have been admitted and wait only for the supervisor, so they count as running here.
  const started = (c.queued ?? 0) + (c.running ?? 0);
  const varied = Object.keys(sweep.vary);
  const live = LIVE.has(sweep.state);
  // pause/resume hold or release the queue; cancel drops waiting runs; stop also stops running ones. Completed results
  // are kept in every case.
  async function act(action: "pause" | "resume" | "cancel" | "stop") {
    if (busy || !writable || !live) return;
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
          <span className="label">started <Time at={sweep.created_at} /> by {sweep.actor} · {varied.map((k) => `${k} ${sweep.vary[k].join(", ")}`).join(" × ")}</span>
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
            {/* Keyed by the catalog revision so a confirmation opened against an older catalog closes when it changes. */}
            <ConfirmButton key={revision} className="btn sm danger-outline" disabled={busy}
              question="Stop all runs in this sweep?" detail="This cancels waiting runs and stops running ones. Completed results are kept."
              action="Stop all" onConfirm={() => void act("stop")}>Stop all</ConfirmButton>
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

/**
 * Live sweeps of the study, then the most recent ended ones (at most ENDED_SHOWN). Renders nothing when the study
 * has no sweep. `studyId` selects the sweeps; `refresh` bumps re-read them; the other props pass to each SweepCard.
 * A failed or delayed read keeps the last sweeps on screen with a warning and disables their controls.
 */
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
      {shown.map((sweep) => <SweepCard key={sweep.id} sweep={sweep} {...card} writable={card.writable && !listing.error && !listing.delayed} />)}
    </div>
  );
}
