import { useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { Select } from "../ui/Select";
import { VideoPlayer } from "../ui/VideoPlayer";
import { sceneApi, sceneRequest, type SceneRun } from "./sceneApi";
import { transferPath } from "./worldTransfer";

const path = transferPath + "/studies";
type Trial = { partition: string; model: string; world: string; repetition: number; replay: string; trace:string; native_scene:string;
  metrics: { task_success: boolean; minimum_hold_lift_mm?: number; bilateral_hold_fraction?: number } };
type Study = { id: string; title: string; manifest: string; models: Record<string,string>; trials: Trial[];
  supporting:Record<string,string>; card?:{status:string}; scores: Record<string,Record<string,{passed:number;total:number}>> };
const title = (s: string) => s.replaceAll("_", " ");

type Campaign = {id:string;state:string;stage:string;study?:string;message?:string};
const running = (job:Campaign) => ["starting","running"].includes(job.state);

export function ResearchStudies({revision,operator}:{revision:string;operator:boolean}) {
  const requested = new URLSearchParams(location.search).get("worldStudy") || "";
  const [open, toggle] = useState(Boolean(requested)), [selected, select] = useState(requested);
  const [comparison,setComparison] = useState("");
  const [trial, pick] = useState<number|null>(null);
  const [launchOpen, setLaunchOpen] = useState(false), [recording,setRecording] = useState("");
  const [prior,setPrior] = useState(false), [busy,setBusy] = useState(false), [error,setError] = useState("");
  const [transferScene,setScene] = useState(""), [contact,setContact]=useState("");
  const transfer=usePoll<{scenes:{id:string;name:string}[];calibrations:{calibration_id:string;source:string}[]}>(launchOpen&&operator?path+"/transfer-inputs":null,site.ui.catalog_poll_ms);
  const [refresh,bump] = useState(0);
  const list = usePoll<{studies:{id:string;title:string}[]; jobs:Campaign[]}>(open ? path : null, launchOpen ? site.ui.run_poll_ms : site.ui.catalog_poll_ms, refresh);
  const sources=usePoll<{runs:SceneRun[]}>(launchOpen && operator ? sceneApi+"/runs" : null,site.ui.catalog_poll_ms);
  const demos=(sources.data?.runs??[]).filter(r=>r.mode==="demonstrate"&&r.engine==="mujoco"&&r.state==="completed"&&r.task_id==="roarm.grasp-yellow-cube-hold.v1");
  async function send(url:string, data:Record<string,unknown>) {
    if(busy) return;
    setBusy(true);setError("");
    try { await sceneRequest(url,revision,data);bump(x=>x+1); }
    catch(e){setError(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  const id = selected || list.data?.studies[0]?.id || "";
  const base = path + "/" + encodeURIComponent(id);
  const result = usePoll<Study>(open && id ? base : null, site.ui.catalog_poll_ms);
  const study = result.data?.id === id ? result.data : null;
  const row = trial !== null ? study?.trials[trial] : null;
  return <details open={open} onToggle={e => toggle(e.currentTarget.open)} className="world-evaluation">
    <summary>Policy improvement studies</summary>
    {open && <>
      <p className="label">Compare frozen policies on the same layouts. Choose a trial to see the native replay and contact measurements.</p>
      {operator && <details open={launchOpen} onToggle={e=>setLaunchOpen(e.currentTarget.open)}>
        <summary>Run a new policy study</summary>
        {launchOpen && <>
          <label className="field">Reference demonstration<Select aria-label="Reference demonstration" value={recording} onValueChange={setRecording}>
            <option value="">Choose a completed MuJoCo grasp demonstration</option>
            {demos.map(r=><option key={r.id} value={r.id}>{r.scene_id} · {r.id}</option>)}</Select></label>
          {sources.error && <p role="alert">{sources.error}</p>}
          <label className="field">Reconstructed test scene<Select aria-label="Reconstructed test scene" value={transferScene} onValueChange={v=>{setScene(v);setContact("");}}>
            <option value="">Use the reference layout family only</option>
            {transfer.data?.scenes.map(s=><option value={s.id} key={s.id}>{s.name}</option>)}</Select></label>
          {transferScene && <label className="field">Contact calibration<Select aria-label="Contact calibration" value={contact} onValueChange={setContact}>
            <option value="">Choose an accepted material fit</option>
            {transfer.data?.calibrations.map(c=><option value={c.calibration_id} key={c.calibration_id}>{c.source} · {c.calibration_id.slice(0,8)}</option>)}</Select></label>}
          {transfer.error && <p role="alert">{transfer.error}</p>}
          <label><input type="checkbox" disabled={!study?.card||study.card.status!=="verified"||busy} checked={prior && study?.card?.status==="verified"} onChange={e=>setPrior(e.target.checked)}/> Reuse the selected study’s validated procedure</label>
          <p className="label">Reserve unseen layouts, train on GPU, review development failures and compare against equal-budget random demonstrations. You can close this window during training.</p>
          <button className="btn sm" disabled={!recording||Boolean(transferScene&&!contact)||busy||list.data?.jobs.some(running)} onClick={()=>void send(path+"/jobs",{run_id:recording,...(transferScene&&{transfer:{scene_id:transferScene,calibration_id:contact}}),...(prior&&study?.card?.status==="verified"&&{skill_study:id})})}>Start policy study</button>
          {list.data?.jobs.map(job=><p key={job.id}>{job.id.slice(-8)} · {job.state} · {job.stage} {job.message}
            {running(job)&&<button className="btn sm" disabled={busy} onClick={()=>void send(path+"/jobs/"+job.id+"/cancel",{})}>Cancel study</button>}
            {job.study && <button className="btn sm" onClick={()=>{select(job.study!);pick(null);}}>View result</button>}</p>)}
          {error && <p role="alert">{error}</p>}
        </>}
      </details>}
      {!list.data && !list.error && <p role="status">Loading studies…</p>}
      {list.data && !list.data.studies.length && <p>No completed study has been published in this workspace.</p>}
      {list.data && list.data.studies.length > 0 && <label className="field">Study
        <Select aria-label="Policy improvement study" value={id} onValueChange={v => {
          select(v); pick(null); const url=new URL(location.href);url.searchParams.set("worldStudy",v);history.replaceState(history.state,"",url);
        }}>{list.data.studies.map(s=><option key={s.id} value={s.id}>{s.title}</option>)}</Select></label>}
      {(list.error || result.error) && <p role="status">{list.error || result.error}</p>}
      {study && <>
        <table className="world-score-table"><thead><tr><th>Partition</th><th>Policy</th><th>Grasps passed</th></tr></thead>
          <tbody>{Object.entries(study.scores).flatMap(([partition,models])=>Object.entries(models).map(([model,m])=>
            <tr key={partition+":"+model}><td>{title(partition)}</td><td>{title(model)}</td><td>{m.passed} / {m.total}</td></tr>))}</tbody>
        </table>
        <label className="field">Native trial
          <Select aria-label="Study trial" value={trial === null ? "" : String(trial)} onValueChange={v=>pick(Number(v))}>
            <option value="" disabled>Select a replay</option>
            {study.trials.map((t,i)=><option key={i} value={String(i)}>{title(t.partition)} · {title(t.model)} · {t.world} · {t.repetition} · {t.metrics.task_success ? "Passed" : "Failed"}</option>)}
          </Select></label>
        {row && <div><VideoPlayer key={row.replay} src={base+"/"+row.replay} aria-label="Study trial replay"/>
          <p>{row.metrics.minimum_hold_lift_mm?.toFixed(1) ?? "—"} mm minimum lift · {row.metrics.bilateral_hold_fraction == null ? "—" : (100*row.metrics.bilateral_hold_fraction).toFixed(1)+"%"} two-finger contact</p><a href={base+"/"+row.trace} download>Joint and contact trace</a> · <a href={base+"/"+row.native_scene} download>Native scene XML</a></div>}
        {study.card && <p>Development qualification: {study.card.status === "verified" ? "passed" : "candidate"}</p>}
        <label>Matched no-card control
          <Select value={comparison} onValueChange={setComparison}>
            <option value="">Choose a comparison study</option>
            {list.data?.studies.filter(s=>s.id!==study.id).map(s=><option value={s.id} key={s.id}>{s.title}</option>)}
          </Select>
        </label>
          {/^(study-[0-9a-f]{64})$/.test(comparison) && <a href={base+"/compare/"+comparison} target="_blank" rel="noreferrer">Inspect matched held-out card effect</a>}
        <div className="studio-runlinks"><a href={base+"/"+study.manifest} target="_blank" rel="noreferrer">Study evidence and skill record</a>
          {Object.entries(study.supporting??{}).map(([label,file])=><a key={label} href={base+"/"+file} download>{label}</a>)}
          {Object.entries(study.models).map(([label,file])=><a key={label} href={base+"/"+file} download>{title(label)} weights</a>)}</div>
      </>}
    </>}
  </details>;
}
