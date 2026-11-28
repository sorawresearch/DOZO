import { useState } from "react";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import type { DeviceId } from "../hostTelemetry";
import { usePoll } from "../data";
import { site } from "../site";
import { Dialog, Icon } from "./index";
import { usePreferences } from "./preferences";

type Transition = { at: number; state: string; reason: "baseline" | "changed" | "resumed"; previous_observed_at: number | null };
export function DeviceHistory({id, label, close}: {id:DeviceId; label:string; close:()=>void}) {
  const [cursors, setCursors] = useState<number[]>([]);
  const [pref] = usePreferences();
  const {included} = useDeviceParticipation();
  const following = !cursors.length && (id === "research" || included(id));
  const role = id === "research" ? "research" : "workcell";
  const params = new URLSearchParams({device:id,limit:String(Math.min(site.ui.history_page_size, site.telemetry.page_size))});
  if (cursors.length) params.set("before", String(cursors.at(-1)));
  const url = (role === "research" ? "/api/sim/telemetry?" : "/api/telemetry?") + params;
  const {data,error,delayed} = usePoll<{transitions:Transition[];has_more:boolean}>(url,site.ui.telemetry_poll_ms,0,following);
  const time = (at: number) => new Date(at*1000).toLocaleString("en-GB", {timeZone:pref.clock === "utc" ? "UTC" : undefined,
    year:"numeric",month:"short",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",timeZoneName:"short"});
  return <Dialog open compact title={label + " history"} icon="clock" onClose={close}
    footer={<><button className="btn sm" disabled={!cursors.length} onClick={()=>setCursors(c=>c.slice(0,-1))}>Newer</button>
      <button className="btn sm" disabled={!data?.has_more} onClick={()=>{const at=data?.transitions.at(-1)?.at;if(at!=null)setCursors(c=>[...c,at]);}}>Older</button></>}>
    {(error || delayed) && <p role="status">{data ? "Showing the last verified device history." : error}</p>}
    {data?.transitions.length ? <ol className="device-events">{data.transitions.map(e=><li key={e.at}>
      <Icon name={e.reason==="resumed" ? "retry" : "dot"} size={14}/>
      <div><b>{e.state==="online" ? (id.startsWith("arm_") ? "Controller feedback" : "Online") : e.state==="offline" ? "No signal" : "Unknown"}</b>
        <time dateTime={new Date(e.at*1000).toISOString()}>{time(e.at)}</time>
        <small>{e.reason==="baseline" ? "First recorded state" : e.reason==="resumed" ? "Collection resumed" +
          (e.previous_observed_at != null ? " · Previous observation " + time(e.previous_observed_at) : "") : "State changed"}</small>
      </div></li>)}</ol> : !error && <p className="label">{data ? "No transitions recorded in this retention period." : "Loading device history…"}</p>}
  </Dialog>;
}
