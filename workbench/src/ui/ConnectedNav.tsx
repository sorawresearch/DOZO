import { configuredDevices, siteLabels, workcellConfigured } from "../site";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import { openSettings } from "../settings/SettingsHost";
import { useAuth, useWorkcellAccess } from "../auth";
import { lazy, Suspense, useEffect, useState } from "react";
import { DeviceHistory } from "./DeviceHistory";
import { AppNav, DeviceLine } from "./AppNav";
import { Icon, type IconName } from "./Icon";
import { usePreferences } from "./preferences";
import { useDeviceConnections, type DeviceId } from "../hostTelemetry";
import { type RouteId } from "../routes";

const ExternalObservationDialog = lazy(() => import("../hardware/ExternalObservations"));
const HardwareInventory = lazy(() => import("../hardware/HardwareInventory"));

type DeviceEntry = [DeviceId, string, IconName];
// Only devices the site profile configures are listed.
const configured = ([id]: DeviceEntry) => id === "research" || configuredDevices[id as keyof typeof configuredDevices];
const computers: DeviceEntry[] = ([
  ["workcell", siteLabels.workcell, "chip"], ["research", siteLabels.research, "chip"],
] as DeviceEntry[]).filter(configured);
const peripherals: DeviceEntry[] = ([
  ["camera", siteLabels.camera, "depth"],
  ["arm_B", siteLabels.arm_B, "arm"], ["arm_A", siteLabels.arm_A, "arm"],
] as DeviceEntry[]).filter(configured);
const devices = [...computers, ...peripherals];

export function Stamp({label, at, utc}: {label: string; at?: number | null; utc: boolean}) {
  const date = at != null ? new Date(at * 1000) : null;
  return <span>{label} {date
    ? <time dateTime={date.toISOString()}>{date.toLocaleString("en-GB", {
          timeZone: utc ? "UTC" : undefined, month:"short", day:"2-digit", hour:"2-digit", minute:"2-digit",
          second:"2-digit", hour12:false, timeZoneName:"short",
        })}</time>
    : "—"}</span>;
}

export function ConnectedNav({active}: {active: RouteId | null}) {
  const allowed = useWorkcellAccess();
  const { admin } = useAuth();
  const [externalOpen, showExternal] = useState(false);
  const [inventory, showInventory] = useState(false);
  const [open, setOpen] = useState(false);
  // The menu opens 8px above the button that opened it, wherever the sidebar footer sits.
  const [above, setAbove] = useState(0);
  const [footerVisible, setFooterVisible] = useState(false);
  const device = useDeviceConnections(footerVisible || open);
  const [history, setHistory] = useState<[DeviceId,string] | null>(null);
  const [preferences] = usePreferences();
  const participation = useDeviceParticipation();
  const stateOf = (id: DeviceId) => id === "research" ? device(id).state : !participation.ready ? "Unknown" :
    participation.included(id) ? device(id).state : "Not monitored";
  const states = peripherals.filter(([id]) => id !== "research" && participation.included(id)).map(([id]) => device(id).state);
  const online = states.filter(state => state === "Online").length;
  const noSignal = states.filter(state => state === "No signal").length;
  const hasFeedback = states.some(state => !["Unknown", "Stale"].includes(state));
  const tally = !participation.ready ? "Unknown" : !states.length ? "Not monitored" : hasFeedback ? `${online}/${states.length} online`
    : states.includes("Stale") ? "Stale" : "Unknown";
  useEffect(() => {
    if (!open || history) return;
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open, history]);
  if (!allowed) return <AppNav active={active}/>;
  const lines: [string, string, "ok" | "bad" | "warn" | "unknown"][] = [
    ...computers.map(([id, label]): [string, string, "ok" | "bad" | "unknown"] => {
      const state = stateOf(id);
      return [label, state, state === "Online" ? "ok" : state === "No signal" ? "bad" : "unknown"];
    }),
    ...(peripherals.length ? [["Camera & arms", tally, !states.length ? "unknown" : online === states.length ? "ok" : noSignal === states.length ? "bad" : hasFeedback ? "warn" : "unknown"] as [string, string, "ok" | "bad" | "warn" | "unknown"]] : []),
  ];
  // The desktop sidebar shows one line, the least healthy of the three; the button's accessible name carries every line.
  const worst = (["bad", "warn", "unknown", "ok"] as const).find((tone) => lines.some((line) => line[2] === tone)) ?? "unknown";
  const status = "Device connections: " + lines.map(([label, value]) => label + " " + value).join(", ");
  return <>
    <AppNav active={active} onFooterVisibility={setFooterVisible} footer={<button className="device-card" title="Device connections" aria-label={status}
      aria-expanded={open} aria-controls="devices" onClick={(event) => { setAbove(innerHeight - event.currentTarget.getBoundingClientRect().top + 8); setOpen(!open); }}>
      <span className="visually-hidden">Device connections</span>
      <Icon name="chip" size={18} className="device-shortcut" />
      {lines.map(([label, value, tone]) => <DeviceLine key={label} label={label} value={value} tone={tone} />)}
      <span className="device-summary" aria-hidden="true"><i className={worst} /><span>Devices</span></span>
    </button>} />
    {open && <>
      <div className="menu-scrim device-scrim" onClick={() => setOpen(false)} />
      <section className="device-popover" id="devices" aria-label="Devices" style={{ bottom: above, maxHeight: `calc(100dvh - ${above + 16}px)` }}>
        <header><h2>Device connections</h2><button className="icon-btn" aria-label="Close device menu" onClick={() => setOpen(false)}><Icon name="close" size={14}/></button></header>
        {devices.map(([id, label, icon]) => {
          const {stamp} = device(id);
          const state = stateOf(id);
          return <div className="device-row" key={id}>
            <Icon name={icon} size={16}/><div><b>{label}</b>
              {(id === "arm_A" || id === "arm_B") && stamp?.state === "online" && state !== "Stale" && state !== "Not monitored" && state !== "Unknown" &&
                <small>Controller feedback · {typeof stamp.voltage_v === "number" ? stamp.voltage_v.toFixed(2) + " V reported" : "No supply voltage reported"}</small>}
              <small><Stamp label="Last seen" at={stamp?.last_seen} utc={preferences.clock === "utc"}/></small>
              <small><Stamp label={state === "Stale" || state === "Not monitored" ? "Last observed" : id.startsWith("arm_") ? "Link state since" : "State since"} at={state === "Stale" || state === "Not monitored" ? stamp?.observed_at : stamp?.state_since} utc={preferences.clock === "utc"}/></small>
              {state === "Stale" && stamp && <small><Stamp label={"Previously " + (id.startsWith("arm_") ? "controller link " : "") + (stamp.last_observed_state ?? stamp.state) + " since"} at={stamp.last_observed_state_since ?? stamp.state_since} utc={preferences.clock === "utc"}/></small>}
            </div>
            <button type="button" className="icon-btn sm" aria-label={label + " connection history"} title="Connection history"
              onClick={()=>setHistory([id,label])}><Icon name="clock" size={14}/></button>
            <span className={"badge tone-" + (state === "Online" ? "success" : state === "No signal" ? "danger" : state === "Not monitored" ? "neutral" : "warn")}>{state}</span>
          </div>;
        })}
        {(workcellConfigured || admin) && <div className="device-actions">
          {workcellConfigured && <>
            <button type="button" onClick={() => { setOpen(false); openSettings("devices"); }}>Device participation</button>
            <button type="button" onClick={() => { setOpen(false); showExternal(true); }}>External sensors</button>
          </>}
          {admin && <button type="button" onClick={() => { setOpen(false); showInventory(true); }}>Hardware inventory</button>}
        </div>}
      </section>
      {history && <DeviceHistory id={history[0]} label={history[1]} close={()=>setHistory(null)}/>}
    </>}
    {externalOpen && <Suspense fallback={<p role="status">Loading observations…</p>}>
      <ExternalObservationDialog close={() => showExternal(false)} />
    </Suspense>}
    {admin && inventory && <Suspense fallback={<p role="status">Loading hardware inventory…</p>}>
      <HardwareInventory close={() => showInventory(false)}/>
    </Suspense>}
  </>;
}
