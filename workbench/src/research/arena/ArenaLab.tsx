// One lab suite on the Model arena leaderboards ("Lab · ours" tabs): this workspace's evaluation runs on
// the suite, grouped into cohorts that share a sealed protocol, metric and direction, ranked by the latest
// run per checkpoint, with a side-by-side comparison of selected runs and the per-task results each run
// recorded. Everything comes from the arena read (`lab`, `lab_attempts`, `checkpoints`, `lab_suites` of
// GET /api/arena, already filtered by the server to runs the active workspace may read). Run benchmark
// opens the shared benchmark launch dialog; rows link to the run under Training → Manage runs.
import { useState } from "react";
import { Banner, EmptyState, Icon, Time } from "../../ui";
import { RunBenchmark } from "../eval/RunBenchmark";
import type { Arena } from "./arenaApi";
import { labValue, metricLabel } from "./arenaModel";
import { RankBadge, ScoreCell } from "./parts";

import { labCohorts, rankLabCohort, runHref } from "./labResults";
import "./pages.css";

/**
 * One recorded task metric as "Success rate 87.5%". Success rate and token accuracy arrive as fractions
 * (0–1) and are shown in percent; any other metric is shown as recorded.
 */
function taskMetric(key: string, value: number) {
  return metricLabel(key) + " " + (key === "success_rate" || key === "token_accuracy" ? labValue(value * 100, "%") : String(value));
}

/**
 * The lab results for one suite.
 *
 * @param arena The arena read; only its lab fields are used.
 * @param suiteId The lab suite ID (the leaderboard tab is "lab:" + this ID).
 * @param q The leaderboard search, already trimmed and lowercased; it matches a checkpoint's label, ID or
 *   base model. Ranks are computed before the search, so filtering never renumbers rows.
 *
 * Side effects: none until Run benchmark opens the launch dialog, which submits the evaluation and then
 * navigates to the new run's page.
 */
export default function ArenaLab({ arena, suiteId, q }: { arena: Arena; suiteId: string; q: string }) {
  // The checkpoint the launch dialog is open for; "" when closed.
  const [launch, setLaunch] = useState("");
  // Run IDs selected for the local comparison; always within one cohort (see the checkbox handler).
  const [picks, setPicks] = useState<string[]>([]);
  const suite = arena.lab_suites.find(s => s.id === suiteId);
  const ckpts = new Map(arena.checkpoints.map(c => [c.id, c]));
  const label = (id: string) => ckpts.get(id)?.label || id;
  const matches = (id: string) => [label(id), id, ckpts.get(id)?.base_model ?? ""].some(s => s.toLowerCase().includes(q));
  const results = arena.lab.filter(r => r.suite === suiteId).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const attempts = (arena.lab_attempts ?? []).filter(r => r.suite === suiteId && matches(r.checkpoint));
  // Checkpoints this workspace can launch on the suite: a usable saved checkpoint (not trashed) that the server lists as compatible.
  const eligible = arena.checkpoints.filter(c => c.available && c.compatible_suites?.includes(suiteId));
  // A link from Benchmarks or a model page names the checkpoint to launch; otherwise the first eligible one is used.
  const preferred = new URLSearchParams(location.search).get("checkpoint");
  const choice = preferred ? eligible.find(c => c.id === preferred) : eligible[0];
  const chooseAnother = new URL(location.href);
  chooseAnother.searchParams.delete("checkpoint");
  const groups = labCohorts(results);
  return <>
    <div className="ab-note">
      <span className="ar-chip st-recorded">Suite for new runs</span><span>{suite?.description ?? suite?.label} Archived runs use their recorded protocol. Select runs in one group to compare them here, separately from published scores.</span>
      <span className="spacer" />
      <button className="btn sm" type="button" disabled={!arena.operator || !choice} onClick={() => choice && setLaunch(choice.id)}
        title={!arena.operator ? "Requires workspace edit access" : !choice ? "No compatible checkpoint is selected in this workspace" : "Select a checkpoint and GPU"}>
        <Icon name="play" size={13}/>Run benchmark</button>
    </div>
    {preferred && !choice && <Banner tone="warn">The linked checkpoint is unavailable for this suite in this workspace. <a href={chooseAnother.href}>Clear checkpoint selection</a></Banner>}
    {launch && <RunBenchmark checkpoint={launch} suite={suiteId} close={() => setLaunch("")} />}
    {!results.some(r => matches(r.checkpoint)) && <EmptyState icon="gauge" title={q ? "No matching scores" : "No measured score yet"}>{q ? "Change the checkpoint search." : "A completed evaluation with a measured outcome appears here."}</EmptyState>}
    {[...groups].map(([key, rows]) => {
      // A cohort shares suite, protocol, metric, unit and direction; "unmatched" holds results without a
      // comparable protocol, which are listed but never ranked or selectable.
      const visible = rows.filter(r => matches(r.checkpoint));
      if (!visible.length) return null;
      const matched = key !== "unmatched";
      const unit = rows[0].unit ?? "%";
      // Ranks come from every row of the cohort, before the search; only each checkpoint's latest run has
      // a rank, so older runs sort after the ranked ones.
      const ranks = rankLabCohort(rows);
      const ordered = matched ? [...visible].sort((a, b) => (ranks.get(a.run_id)?.rank ?? Infinity) - (ranks.get(b.run_id)?.rank ?? Infinity)) : visible;
      // The checkbox handler rebuilds the picks from this cohort's visible selection, so ticking a run in
      // another cohort replaces the previous cohort's picks: a comparison never mixes protocols or metrics.
      const selected = ordered.filter(r => picks.includes(r.run_id));
      const direction = rows[0].higher_is_better === false ? "lower" : "higher";
      return <section key={key} className="arp-card ab-lab">
        <div className="arp-head"><h3 className="h3">{matched ? metricLabel(rows[0].metric) : "Unranked measurements"}</h3>
          {matched && <span className="label" title={rows[0].protocol_id!}>Protocol {rows[0].protocol_id!.slice(0, 12)}
            {rows[0].metric === "translation_rmse" && rows[0].samples != null && <> · {rows[0].samples} recorded frames</>} · {direction} is better · latest run per checkpoint ranked</span>}</div>
        <div className="ab-scroll"><table className="ab-table lab"><thead><tr><th>Rank</th><th>Checkpoint</th><th>Metric</th><th>Score</th><th>Observed</th><th>Evidence</th><th>Date</th></tr></thead><tbody>
          {ordered.map(r => {
            const rank = matched ? ranks.get(r.run_id) : undefined;
            return <tr key={r.run_id}><td className="ab-lab-rank"><RankBadge rank={rank?.rank} tied={rank?.tied} scope="Lab" total={matched ? ranks.size : undefined}/></td>
              <td className="ab-lab-name"><span className="ab-ckpt">{matched && <input type="checkbox" checked={picks.includes(r.run_id)} aria-label={"Compare run " + r.run_id}
                onChange={e => setPicks(e.target.checked ? [...selected.map(x => x.run_id), r.run_id] : selected.filter(x => x.run_id !== r.run_id).map(x => x.run_id))}/>}
                <span><b>{label(r.checkpoint)}</b><small>{r.checkpoint.slice(-8)}</small></span></span></td>
              <td>{metricLabel(r.metric)}{r.reason && <small className="label"> · {r.reason}</small>}</td>
              <td className="ab-lab-score">{r.unit && r.unit !== "%" ? <span className="mono">{labValue(r.value,r.unit)}</span> : <ScoreCell value={r.value} marks={{ours:true, title: String(r.value) + "%"}}/>}</td>
              <td>{r.metric === "success_rate" ? (r.successes ?? "—") + " / " + (r.episodes ?? "—") + " episodes" : (r.samples ?? "—") + " samples"}
                {!!r.errors && <small className="label"> · {r.errors} errors</small>}</td>
              <td><a className="arp-link" href={runHref(r.run_id)}>Run {r.run_id.slice(-6)}</a>{r.evidence_url && <> · <a href={r.evidence_url} target="_blank" rel="noreferrer">Report</a></>}</td>
              <td className="ab-lab-date"><Time at={r.at || null} /></td></tr>;
          })}
        </tbody></table></div>
        {/* Two or more picks show a side-by-side readout. The meter appears only for a higher-is-better percentage, where 0–100 is a meaningful scale. */}
        {matched && selected.length >= 2 && <div className="ar-local-compare" aria-label="Selected local runs"><h3>Selected runs · {metricLabel(rows[0].metric)}</h3>
          <span className="label">{unit !== "%" && unit + " · "}{direction} is better</span>
          {selected.map(r => <div key={r.run_id}>
            <a href={runHref(r.run_id)}>{label(r.checkpoint)} · {r.run_id.slice(-6)}</a>
            <b className="mono">{labValue(r.value,r.unit)}</b>
            {unit === "%" && direction === "higher" && <meter aria-label={r.run_id} min="0" max={100} value={r.value}/>}
          </div>)}</div>}
        {/* Per-task results as each run recorded them; metrics measured on the base model are prefixed "Base". */}
        {ordered.some(r => r.tasks?.length) && <div className="ab-scroll"><table className="ab-table" aria-label="Recorded task results">
          <thead><tr><th>Run</th><th>Task</th><th>Recorded metrics</th><th>Successes</th><th>Observed episodes</th><th>Samples</th><th>Errors</th></tr></thead><tbody>
          {ordered.flatMap(r => (r.tasks ?? []).map((task, i) => <tr key={r.run_id + i}><td><a href={runHref(r.run_id)}>{label(r.checkpoint)} · {r.run_id.slice(-6)}</a></td>
            <th scope="row">{task.label}</th><td>{[...Object.entries(task.metrics).map(([k,v]) => taskMetric(k,v)), ...Object.entries(task.base_metrics ?? {}).map(([k,v]) => "Base " + taskMetric(k,v))].join(" · ") || "—"}</td>
            <td data-label="Successes">{task.successes ?? "—"}</td><td data-label="Observed episodes">{task.episodes ?? "—"}</td>
            <td data-label="Samples">{task.samples ?? "—"}</td><td data-label="Errors">{task.errors ?? "—"}</td></tr>))}
          </tbody></table></div>}
      </section>;
    })}
    {/* Runs on this suite that produced no scored result, with the state and reason the server recorded. */}
    {!!attempts.length && <section className="arp-card ab-lab"><h3>Runs without a scored result</h3><div className="ab-scroll"><table className="ab-table"><thead><tr><th>Checkpoint</th><th>Status</th><th>Reason</th><th>Run</th></tr></thead>
      <tbody>{attempts.map(a => <tr key={a.run_id}>
        <td><span className="ab-ckpt"><span><b>{label(a.checkpoint)}</b><small>{a.checkpoint.slice(-8)}</small></span></span></td>
        <td data-label="Status">{a.state}</td><td>{a.reason || "Awaiting a measured result"}</td>
        <td><a href={runHref(a.run_id)}>Open run {a.run_id.slice(-6)}</a></td>
      </tr>)}</tbody></table></div></section>}
  </>;
}
