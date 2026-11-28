import { useState } from "react";
import { Select } from "../ui/Select";
import { sceneRequest } from "./sceneApi";
import { examplePath, transferPath } from "./worldTransfer";

export type Variations = { profile: string; observations?: Record<string,unknown> };
type Fit = {accepted:boolean; sliding_friction:number; holdout_rmse_m:number; bounce?:{restitution:number;holdout_apex_rmse_m:number;native?:{holdout_apex_rmse_m:number}}};
export function WorldVariationFields({value,update,revision}:{value:Variations;update:(v:Variations)=>void;revision:string}) {
  const [fit, setFit] = useState<Fit|null>(null), [error, fail] = useState(""), [busy, setBusy] = useState(false);
  async function measure(file?:File) {
    setBusy(true);fail("");setFit(null);update({profile:value.profile});
    try {
      if (file && file.size>1024*1024) throw Error("Choose a compact trajectory JSON file below 1 MiB.");
      const body:Record<string,unknown> = file ? JSON.parse(await file.text()) : await sceneRequest(examplePath+"contact-tracks.json");
      const result=await sceneRequest<Fit>(transferPath+"/physics-fit",revision,body);
      setFit(result);
      if(result.accepted)update({profile:value.profile,observations:body});
    } catch(e){fail(e instanceof Error ? e.message : String(e));}
    finally{setBusy(false);}
  }
  return <>
    <label className="field">Variation profile<Select aria-label="Variation profile" value={value.profile} disabled={busy} onValueChange={profile=>{setFit(null);fail("");update({profile});}}>
      <option value="layout">Target position only</option><option value="tabletop-cousins-v1">Tabletop cousins · shape, pose, appearance and contact</option>
    </Select></label>
    {value.profile!=="layout" && <details><summary>Calibrate surface contact</summary>
      <p className="label">Upload separate fitting and held-out sliding tracks. Include drop heights to calibrate rebound. An accepted fit sets the material in generated scenes.</p>
      <input aria-label="Contact trajectories JSON" type="file" accept=".json" disabled={busy} onChange={e=>{if(e.target.files?.[0]) void measure(e.target.files[0]);}}/>
      <button type="button" className="btn sm" disabled={busy} onClick={()=>void measure()}>Fit simulator example</button>
      {busy && <p role="status">Fitting trajectories…</p>}
      {fit && <p role="status">{fit.accepted?"Fit accepted":"Fit rejected"} · friction {fit.sliding_friction.toFixed(3)} · held-out RMSE {(fit.holdout_rmse_m*1000).toFixed(2)} mm{fit.bounce && <> · restitution {fit.bounce.restitution.toFixed(3)} · held-out rebound apex error {(1000*fit.bounce.holdout_apex_rmse_m).toFixed(2)} mm</>}</p>}
      {error && <p role="alert">{error}</p>}
    </details>}
  </>;
}
