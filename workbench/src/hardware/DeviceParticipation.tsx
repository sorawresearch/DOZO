import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useAuth, useWorkcellAccess } from "../auth";
import { readJson } from "../access/api";
import { usePoll } from "../data";
import { site } from "../site";

export const participationPath = "/api/workcell/admission";
export const workcellDevices = ["workcell", "camera", "arm_B", "arm_A"] as const;
export type WorkcellDevice = typeof workcellDevices[number];
export type DeviceSelection = Record<WorkcellDevice, boolean> & Record<string, boolean>;
export type Placement = {frame:"workcell"; position_m:[number,number,number]; quaternion_xyzw:[number,number,number,number]};
export type HardwareInstance = {id:string; name:string; model_id:string; observation:string|null; key:string; package:string|null; placement:Placement|null};
export type InstanceReading = HardwareInstance & {
  enabled:boolean; state:"excluded"|"awaiting"|"fresh"|"stale"|"absent"|"unbound"|"unavailable";
  sampled_at:number|null; last_seen:number|null;
  sample:{frame:string; sampled_at:number; ttl_s:number; measurements:Record<string,{value:number|number[]; unit:string}>}|null;
};
export const instanceStateLabel = (reading:InstanceReading) => ({
  excluded:"Not monitored", awaiting:"Awaiting feedback", fresh:"Online", stale:"Stale", absent:"No signal",
  unbound:"Not linked", unavailable:"Unavailable",
})[reading.state];
/** An instance reading can arrive on either side of the write that changed its binding. */
export function matchingReading(instance:HardwareInstance, row?:InstanceReading) {
  return row?.id === instance.id && row.key === instance.key && row.observation === instance.observation &&
    row.model_id === instance.model_id && row.package === instance.package ? row : undefined;
}

export function monitoredState(row:InstanceReading|undefined, included:boolean, delayed:boolean) {
  if (!included) return "Not monitored";
  if (!row) return "Waiting for status";
  if (delayed && !row.enabled) return "Awaiting feedback";
  return delayed ? "Last observed" : instanceStateLabel(row);
}
type Admission = {scope:"workcell"; revision:number; devices:DeviceSelection; instances?:HardwareInstance[]};
const emptyInstances:HardwareInstance[] = [];
type Readings = {revision:number; instances:InstanceReading[]};
const ReadingsContext = createContext<ReturnType<typeof usePoll<Readings>> | null>(null);
const SubscriptionContext = createContext<(delta:number) => void>(() => {});

/** Active screens share one subscription, even with the device settings open over the spatial map. */
export function useInstanceReadings(active:boolean) {
  const subscribe = useContext(SubscriptionContext);
  const readings = useContext(ReadingsContext);
  useEffect(() => {
    if (!active) return;
    subscribe(1);
    return () => subscribe(-1);
  }, [active, subscribe]);
  if (!readings) throw Error("Hardware readings require the signed-in workbench.");
  return readings;
}

function valid(value: Admission | null): value is Admission {
  return !!value && value.scope === "workcell" && Number.isSafeInteger(value.revision) && value.revision >= 0
    && workcellDevices.every(id => typeof value.devices?.[id] === "boolean")
    && (!value.instances || (Array.isArray(value.instances) && value.instances.every(row =>
      typeof row.id === "string" && typeof row.key === "string" && typeof value.devices[row.key] === "boolean")));
}

type Participation = {
  devices: DeviceSelection | null; instances:HardwareInstance[]; revision:number | null; ready:boolean; current:boolean; accessDenied:boolean; error:string;
  included: (id:string) => boolean;
  reload: () => void;
  save: (revision:number, changes:Record<string, boolean>) => Promise<void>;
};
const Context = createContext<Participation | null>(null);

export function DeviceParticipationProvider({children}: {children:ReactNode}) {
  const allowed = useWorkcellAccess();
  const {admin} = useAuth();
  const [attempt, retry] = useState(0);
  const [confirmed, setConfirmed] = useState<Admission | null>(null);
  const read = usePoll<Admission>(allowed ? participationPath : null, site.ui.catalog_poll_ms, attempt);
  const incoming = valid(read.data) ? read.data : null;
  useEffect(() => {
    if (!allowed || read.unavailable) setConfirmed(null);
    else if (incoming) setConfirmed(previous => previous && previous.revision > incoming.revision ? previous : incoming);
  }, [allowed, read.unavailable, incoming]);
  const snapshot = !allowed || read.unavailable ? null
    : confirmed && (!incoming || confirmed.revision >= incoming.revision) ? confirmed : incoming;
  const error = read.error || (read.delayed ? (snapshot ? "Showing the last saved device settings. The gateway is unavailable." : "The gateway could not load device settings.") : "") || (read.data && !valid(read.data) ? "The gateway returned invalid device settings." : "");
  const current = !!snapshot && !read.delayed && !error;
  const devices = snapshot?.devices ?? null;
  const revision = snapshot?.revision ?? null;
  const instances = snapshot?.instances ?? emptyInstances;
  const [readers, setReaders] = useState(0);
  const subscribe = useCallback((delta:number) => setReaders(count => count + delta), []);
  const observing = instances.some(instance => devices?.workcell && devices[instance.key]);
  const readings = usePoll<Readings>(allowed && instances.length && readers ? "/api/hardware/instances" : null,
    observing ? site.ui.telemetry_poll_ms : site.ui.catalog_poll_ms, revision ?? 0);
  const included = useCallback((id:string) => !!devices?.workcell && !!devices[id], [devices]);
  const reload = useCallback(() => retry(value => value + 1), []);
  useEffect(() => {
    if (revision !== null && readings.data && readings.data.revision > revision) reload();
  }, [readings.data, revision, reload]);
  const save = useCallback(async (base:number, changes:Record<string, boolean>) => {
    if (!admin || !current) throw Error("Current administrator access is required to save device participation.");
    try {
      const result = await readJson<Admission>(participationPath, {
        method:"POST", headers:{"Content-Type":"application/json", "X-Workcell-Action":"device-admission"},
        body:JSON.stringify({revision:base, changes}), signal:AbortSignal.timeout(site.ui.action_timeout_ms),
      });
      if (!valid(result)) throw Error("The gateway did not confirm the saved device settings.");
      setConfirmed(previous => previous && previous.revision > result.revision ? previous : result);
    } catch (error) {
      reload();
      throw error;
    }
  }, [admin, current, reload]);
  const accessDenied = !allowed || read.accessDenied;
  const state = useMemo(() => ({devices, instances, revision, ready:!!snapshot, current, accessDenied, error, included, reload, save}),
    [devices, instances, revision, snapshot, current, accessDenied, error, included, reload, save]);
  return <Context.Provider value={state}><SubscriptionContext.Provider value={subscribe}>
    <ReadingsContext.Provider value={readings}>{children}</ReadingsContext.Provider>
  </SubscriptionContext.Provider></Context.Provider>;
}

export function useDeviceParticipation() {
  const state = useContext(Context);
  if (!state) throw Error("Device participation requires the signed-in workbench.");
  return state;
}
