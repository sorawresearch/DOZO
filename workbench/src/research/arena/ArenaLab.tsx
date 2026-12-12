import { useState } from "react";
import { navigateInApp } from "../../appNavigation";
import { Banner, Dialog, EmptyState, Icon } from "../../ui";
import { ResearchSettings, useResearchSettings } from "../ResearchSettings";
import { VlaLaunch } from "../VlaLaunch";
import { useVlaIndex } from "../eval/evalData";
import { timestamp } from "../api";
import type { Arena } from "./arenaApi";
import { labValue, metricLabel } from "./arenaModel";
import { RankBadge, ScoreCell } from "./parts";

import { labCohorts, rankLabCohort, runHref } from "./labResults";
import "./pages.css";

function taskMetric(key: string, value: number) {
  return metricLabel(key) + " " + (key === "success_rate" || key === "token_accuracy" ? labValue(value * 100, "%") : String(value));
}

function Launch({ checkpoint, suite, close }: { checkpoint: string; suite: string; close: () => void }) {
  const index = useVlaIndex();
  const settings = useResearchSettings();
  if (!index.data || !settings.revision)
    return <Dialog open title="Run task benchmark" onClose={close}>
      {index.error ? <Banner tone="danger">{index.error}</Banner> : "Loading compatible checkpoints and GPU allocation…"}
    </Dialog>;
  const scopedIndex = { ...index.data, suites: index.data.suites.filter(s => s.id === suite) };
  return <VlaLaunch kind="benchmark" index={scopedIndex} parent={checkpoint} suite={suite} revision={settings.revision}
    close={close} saved={job => { close(); navigateInApp(runHref(job.id)); }} />;
}

export default function ArenaLab({ arena, suiteId, q }: { arena: Arena; suiteId: string; q: string }) {
  const [launch, setLaunch] = useState("");
  const [picks, setPicks] = useState<string[]>([]);
  const suite = arena.lab_suites.find(s => s.id === suiteId);
  const ckpts = new Map(arena.checkpoints.map(c => [c.id, c]));
  const label = (id: string) => ckpts.get(id)?.label || id;
  const matches = (id: string) => [label(id), id, ckpts.get(id)?.base_model ?? ""].some(s => s.toLowerCase().includes(q));
  const results = arena.lab.filter(r => r.suite === suiteId).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const attempts = (arena.lab_attempts ?? []).filter(r => r.suite === suiteId && matches(r.checkpoint));
  const eligible = arena.checkpoints.filter(c => c.available && c.compatible_suites?.includes(suiteId));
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
    {launch && <ResearchSettings><Launch checkpoint={launch} suite={suiteId} close={() => setLaunch("")} /></ResearchSettings>}
    {!results.some(r => matches(r.checkpoint)) && <EmptyState icon="gauge" title={q ? "No matching scores" : "No measured score yet"}>{q ? "Change the checkpoint search." : "A completed evaluation with a measured outcome appears here."}</EmptyState>}
    {[...groups].map(([key, rows]) => {
      const visible = rows.filter(r => matches(r.checkpoint));
      if (!visible.length) return null;
      const matched = key !== "unmatched";
      const unit = rows[0].unit ?? "%";
      const ranks = rankLabCohort(rows);
      const ordered = matched ? [...visible].sort((a, b) => (ranks.get(a.run_id)?.rank ?? Infinity) - (ranks.get(b.run_id)?.rank ?? Infinity)) : visible;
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
              <td className="ab-lab-date">{r.at ? timestamp(r.at) : "—"}</td></tr>;
          })}
        </tbody></table></div>
        {matched && selected.length >= 2 && <div className="ar-local-compare" aria-label="Selected local runs"><h3>Selected runs · {metricLabel(rows[0].metric)}</h3>
          <span className="label">{unit !== "%" && unit + " · "}{direction} is better</span>
          {selected.map(r => <div key={r.run_id}>
            <a href={runHref(r.run_id)}>{label(r.checkpoint)} · {r.run_id.slice(-6)}</a>
            <b className="mono">{labValue(r.value,r.unit)}</b>
            {unit === "%" && direction === "higher" && <meter aria-label={r.run_id} min="0" max={100} value={r.value}/>}
          </div>)}</div>}
        {ordered.some(r => r.tasks?.length) && <div className="ab-scroll"><table className="ab-table" aria-label="Recorded task results">
          <thead><tr><th>Run</th><th>Task</th><th>Recorded metrics</th><th>Successes</th><th>Observed episodes</th><th>Samples</th><th>Errors</th></tr></thead><tbody>
          {ordered.flatMap(r => (r.tasks ?? []).map((task, i) => <tr key={r.run_id + i}><td><a href={runHref(r.run_id)}>{label(r.checkpoint)} · {r.run_id.slice(-6)}</a></td>
            <th scope="row">{task.label}</th><td>{[...Object.entries(task.metrics).map(([k,v]) => taskMetric(k,v)), ...Object.entries(task.base_metrics ?? {}).map(([k,v]) => "Base " + taskMetric(k,v))].join(" · ") || "—"}</td>
            <td data-label="Successes">{task.successes ?? "—"}</td><td data-label="Observed episodes">{task.episodes ?? "—"}</td>
            <td data-label="Samples">{task.samples ?? "—"}</td><td data-label="Errors">{task.errors ?? "—"}</td></tr>))}
          </tbody></table></div>}
      </section>;
    })}
    {!!attempts.length && <section className="arp-card ab-lab"><h3>Runs without a scored result</h3><div className="ab-scroll"><table className="ab-table"><thead><tr><th>Checkpoint</th><th>Status</th><th>Reason</th><th>Run</th></tr></thead>
      <tbody>{attempts.map(a => <tr key={a.run_id}>
        <td><span className="ab-ckpt"><span><b>{label(a.checkpoint)}</b><small>{a.checkpoint.slice(-8)}</small></span></span></td>
        <td data-label="Status">{a.state}</td><td>{a.reason || "Awaiting a measured result"}</td>
        <td><a href={runHref(a.run_id)}>Open run {a.run_id.slice(-6)}</a></td>
      </tr>)}</tbody></table></div></section>}
  </>;
}
