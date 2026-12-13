// The connection history of one device, or of the Simulation Computer, in a dialog: each change between online,
// no signal and unknown, newest first, with a gap row wherever no observation reached the recorder. Reads the
// transitions of the telemetry archives: GET /api/telemetry?device=… (the Onboard Computer's archive) for the
// workcell and its devices, GET /api/sim/telemetry?device=research for the Simulation Computer, paged back with
// `before`. Opened from Hardware → Status.
import { useState } from "react";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import type { DeviceId } from "../hostTelemetry";
import { usePoll } from "../data";
import { site } from "../site";
import { Dialog, Icon } from "./index";
import { Time, isoAt, useTimeFormat } from "./time";

// A duration in seconds, rounded to the nearest unit: seconds below 2 min, minutes below 2 h, hours below 2 days,
// then days.
const span = (s: number) => s < 120 ? Math.round(s) + " s" : s < 7200 ? Math.round(s / 60) + " min" : s < 172800 ? Math.round(s / 3600) + " h" : Math.round(s / 86400) + " d";
// One recorded change; times are seconds since the epoch. `baseline` is the first state kept in the retention
// period, `changed` a new state, and `resumed` the first observation after a stretch with none, whose last
// observation before the stretch is `previous_observed_at`.
type Transition = { at: number; state: string; reason: "baseline" | "changed" | "resumed"; previous_observed_at: number | null };
/**
 * The history dialog for one device.
 * @param id The device ("workcell", "camera", "arm_A", "arm_B") or "research" for the Simulation Computer.
 * @param label The device's display name; the dialog is titled "<label> history".
 * @param close Called when the dialog is dismissed.
 *
 * The newest page is polled every site.ui.telemetry_poll_ms while the device takes part in monitoring (always for
 * the Simulation Computer); otherwise it and the older pages are read once. Older and Newer step through pages of
 * at most min(site.ui.history_page_size, site.telemetry.page_size) transitions. After a failed or delayed read the
 * last verified page stays with a status line.
 */
export function DeviceHistory({id, label, close}: {id:DeviceId; label:string; close:()=>void}) {
  const [cursors, setCursors] = useState<number[]>([]);
  const {included} = useDeviceParticipation();
  const time = useTimeFormat();
  // Only the newest page of a monitored device can change, so only it keeps polling.
  const following = !cursors.length && (id === "research" || included(id));
  const role = id === "research" ? "research" : "workcell";
  const params = new URLSearchParams({device:id,limit:String(Math.min(site.ui.history_page_size, site.telemetry.page_size))});
  if (cursors.length) params.set("before", String(cursors.at(-1)));
  const url = (role === "research" ? "/api/sim/telemetry?" : "/api/telemetry?") + params;
  const {data,error,delayed} = usePoll<{transitions:Transition[];has_more:boolean}>(url,site.ui.telemetry_poll_ms,0,following);
  return <Dialog open compact title={label + " history"} icon="clock" onClose={close}
    footer={<><button className="btn sm" disabled={!cursors.length} onClick={()=>setCursors(c=>c.slice(0,-1))}>Newer</button>
      <button className="btn sm" disabled={!data?.has_more} onClick={()=>{const at=data?.transitions.at(-1)?.at;if(at!=null)setCursors(c=>[...c,at]);}}>Older</button></>}>
    {(error || delayed) && <p role="status">{data ? "Showing the last verified device history." : error}</p>}
    {data?.transitions.length ? <ol className="device-events">{data.transitions.flatMap(e=>[<li key={e.at}>
      <Icon name={e.reason==="resumed" ? "retry" : "dot"} size={14}/>
      <div><b>{e.state==="online" ? (id.startsWith("arm_") ? "Controller feedback" : "Online") : e.state==="offline" ? "No signal" : "Unknown"}</b>
        <Time at={e.at} style="seconds"/>
        <small>{e.reason==="baseline" ? "First recorded state" : e.reason==="resumed" ? "Collection resumed" : "State changed"}</small>
      </div></li>,
      // A resumed row follows a stretch with no observations: the device or its recorder was unreachable.
      e.reason==="resumed" && e.previous_observed_at != null && <li key={e.at+":gap"} className="device-gap">
        <Icon name="warn" size={14}/>
        <div><b>Observation gap · {span(e.at - e.previous_observed_at)} without observations</b>
          <time dateTime={isoAt(e.previous_observed_at)}>From {time(e.previous_observed_at, "seconds")}</time>
          <small>No sample reached the recorder until the row above</small>
        </div></li>])}</ol> : !error && <p className="label">{data ? "No transitions recorded in this retention period." : "Loading device history…"}</p>}
  </Dialog>;
}
