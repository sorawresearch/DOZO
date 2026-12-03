import { useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { checkpointPath, type Catalog } from "../research/eval/checkpointData";
import { sceneApi, sceneRequest, type SceneRun } from "./sceneApi";
import { transferPath, worldScene, type Transfer } from "./worldTransfer";

type Row = {index:number; world_id:string; scene_id:string; engine:string; checkpoint_id:string; checkpoint_digest:string;
  reset_seed:number; run_id:string | null; run_state:string; success:boolean | null};
type Report = {matrix:{station_budget:boolean}; rows:Row[]; planned:number; attempted:number; interrupted:number; scored:number; successes:number};
type Props = {family:Transfer; revision:string; writable:boolean; busy:boolean; updated:(f:Transfer)=>void;
  perform:(label:string, fn:(signal:AbortSignal)=>Promise<void>)=>Promise<void>};

export function EvaluationMatrix({family,revision,writable,busy,updated,perform}:Props) {
  const [worlds,setWorlds] = useState<string[]>([]);
  const [models,setModels] = useState<string[]>([]);
  const [seeds,setSeeds] = useState("1,2");
  const [threshold,setThreshold] = useState("1");
  const [station,setStation] = useState(false);
  const [selected,select] = useState("");
  const [refresh,bump] = useState(0);
  const weights = usePoll<Catalog>(checkpointPath,site.ui.catalog_poll_ms,refresh);
  const choices = weights.data?.checkpoints.filter(c => c.scene_policy?.compatible && c.digest) ?? [];
  const matrices = family.events.filter(e=>e.event==="matrix");
  const id = matrices.find(e=>e.receipt.matrix_id === selected)?.receipt.matrix_id || matrices.at(-1)?.receipt.matrix_id;
  const path = transferPath+"/"+family.id+"/matrix";
  const result = usePoll<Report>(id ? path+"/"+id : null,site.ui.run_poll_ms,refresh);
  const seedTokens = seeds.split(",").map(s=>s.trim());
  const read = (el:HTMLSelectElement)=>Array.from(el.selectedOptions,o=>o.value);
  return <details><summary>Paired native evaluations</summary>
    <label>Materialized worlds<select multiple value={worlds} onChange={e=>setWorlds(read(e.currentTarget))}>
      {family.worlds.filter(w=>w.accepted && worldScene(family,w)).map(w=><option key={w.id}>{w.id}</option>)}
    </select></label>
    <label>Frozen checkpoints<select multiple value={models} onChange={e=>setModels(read(e.currentTarget))}>
      {choices.map(c=><option value={c.id} key={c.id}>{c.label}</option>)}
    </select></label>
    <label>Reset seeds (comma-separated)<input value={seeds} onChange={e=>setSeeds(e.target.value)} /></label>
    <label>Required success fraction for handover<input type="number" min="0.01" max="1" step="0.01"
      value={threshold} onChange={e=>setThreshold(e.target.value)} /></label>
    <label><input type="checkbox" checked={station} onChange={e=>setStation(e.target.checked)} />Use station budget</label>
    <button className="btn" disabled={!writable || busy || !worlds.length || !models.length || !(Number(threshold)>0 && Number(threshold)<=1) || !seedTokens.every(s=>/^\d+$/.test(s))}
      onClick={()=>perform("Freezing matrix",async signal=>{
        const f = await sceneRequest<Transfer>(path,revision,{revision:family.revision, worlds, engines:["isaac","mujoco"],
          reset_seeds:seedTokens.map(Number),station_budget:station,required_success_fraction:Number(threshold),checkpoints:choices.filter(c=>models.includes(c.id)).map(c=>({checkpoint_id:c.id,checkpoint_digest:c.digest}))},signal);
        if(!signal.aborted) updated(f);
      })}>Freeze both engines and selected resets</button>
    {!!matrices.length && <label>Matrix<select value={id} onChange={e=>select(e.target.value)}>{matrices.map(e=>
      <option key={e.receipt.matrix_id} value={e.receipt.matrix_id}>{e.receipt.matrix_id?.slice(-12)}</option>)}</select></label>}
    {result.data && <><p>{result.data.planned} planned · {result.data.attempted} attempted · {result.data.interrupted} interrupted ·
      {" "}{result.data.successes} successes / {result.data.scored} scored</p>
      <a href={path+"/"+id} target="_blank" rel="noreferrer">Open matrix JSON</a>
      <ul>{result.data.rows.map(r=><li key={r.index}>{r.world_id} · {r.engine} · {r.checkpoint_id.slice(-8)} · seed {r.reset_seed} ·
        {" "}{r.success === null ? r.run_state : r.success ? "passed" : "failed"}
        {(!r.run_id || (r.run_state==="completed" && r.success===null)) && <button className="btn" disabled={!writable||busy} onClick={()=>
          perform("Updating matrix cell",async signal=>{
            if(r.run_id) {
              const f=await sceneRequest<Transfer>(transferPath+"/"+family.id+"/evaluation",revision,
                {revision:family.revision,run_id:r.run_id,world_id:r.world_id},signal);
              if(!signal.aborted) updated(f);
            } else {
              await sceneRequest<SceneRun>(sceneApi+"/runs",revision,{scene_id:r.scene_id,engine:r.engine,mode:"policy",
                robot_id:family.robot_id,task_id:family.task_id,family_id:family.id,world_id:r.world_id,checkpoint_id:r.checkpoint_id,
                checkpoint_digest:r.checkpoint_digest,sealed_evaluation:true,matrix_cell:{matrix_id:id,index:r.index},
                ...(result.data?.matrix.station_budget && {station_budget:true})},signal);
            }
            if(!signal.aborted) bump(v=>v+1);
          })}>{r.run_id ? "Record evaluation" : "Start cell"}</button>}</li>)}</ul></>}
  </details>;
}
