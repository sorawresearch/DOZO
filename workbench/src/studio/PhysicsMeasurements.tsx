import { useState } from "react";
import { usePoll } from "../data";
import { site } from "../site";
import { sceneRequest } from "./sceneApi";
import { examplePath, transferPath } from "./worldTransfer";

type Fit = {calibration_id:string;accepted:boolean;origin:string;source:string;schema:string};
type Pendulum = Fit & {effective_length_m:number;holdout_period_rmse_s:number};

export function PhysicsMeasurements({revision,operator}:{revision:string;operator:boolean}) {
  const [open,setOpen]=useState(false), [refresh,bump]=useState(0);
  const [result,setResult]=useState<Pendulum|null>(null), [busy,setBusy]=useState(false), [error,fail]=useState("");
  const list=usePoll<{calibrations:Fit[]}>(open?transferPath+"/physics-fits":null,site.ui.catalog_poll_ms,refresh);
  async function measure(file?: File) {
    setBusy(true);fail("");
    try {
      if(file && file.size>1024*1024) throw Error("Choose a trajectory file below 1 MiB.");
      const data=file?JSON.parse(await file.text()):await sceneRequest<object>(examplePath+"pendulum-tracks.json");
      setResult(await sceneRequest<Pendulum>(transferPath+"/pendulum-fit",revision,data));
      bump(n=>n+1);
    } catch(e){fail(e instanceof Error?e.message:String(e));}
    finally{setBusy(false);}
  }
  return <details className="world-evaluation" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>Physics measurements</summary>
    {open && <>
      <p className="label">Review saved calibration inputs and held-out errors. To apply a surface contact fit, choose Tabletop cousins when creating a world family.</p>
      {operator && <details><summary>Measure a pendulum</summary>
        <p className="label">The public example contains three measured rotary-sensor releases. Two estimate effective length and one checks the period. This measurement belongs to its own rig.</p>
        <input aria-label="Pendulum trajectories JSON" type="file" accept=".json" disabled={busy} onChange={e=>{const file=e.target.files?.[0];if(file)void measure(file);}}/>
        <button className="btn sm" disabled={busy} onClick={()=>void measure()}>Fit measured pendulum example</button>
        {result && <p role="status">Effective length {(1000*result.effective_length_m).toFixed(2)} mm · held-out period error {(1000*result.holdout_period_rmse_s).toFixed(2)} ms</p>}
      </details>}
      <ul>{list.data?.calibrations.map(f=><li key={f.calibration_id}><a href={transferPath+"/physics-fits/"+f.calibration_id} target="_blank" rel="noreferrer">{f.source}</a> · {f.origin} · {f.accepted?"Accepted":"Rejected"}</li>)}</ul>
      {(error||list.error)&&<p role="alert">{error||list.error}</p>}
    </>}
  </details>;
}
