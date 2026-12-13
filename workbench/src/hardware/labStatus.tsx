// One status source for machines and devices: each machine's compute report (/api/compute/state?part=machines),
// the Onboard Computer's telemetry archive (/api/telemetry) and registered units' readings (/api/hardware/instances),
// named by one rule. The Hardware status popover in the sidebar, Hardware → Status and the library's device states
// read it here; the Compute page lends its own machine read while it is open. Polling runs only while a reader is
// mounted and active.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useWorkcellAccess } from "../auth";
import { kindLabel, machineState, useMachines, type Machine, type MachinesPart } from "../compute/computeApi";
import { deviceState, deviceTone, useHostTelemetry, type DeviceHistory, type DeviceId } from "../hostTelemetry";
import { configuredDevices, siteLabels, workcellConfigured } from "../site";
import { StatusBadge } from "../ui";
import { matchingReading, monitoredState, useDeviceParticipation, useInstanceReadings, workcellDevices, type HardwareInstance } from "./DeviceParticipation";

/** One machine or device as every status surface lists it. Times are seconds since the epoch. */
export type StatusRow = {
  /** "machine:<id>" for a machine, the stream ID for a built-in device, "instance:<id>" for another registered unit. */
  id: string;
  kind: "machine" | "device";
  name: string;
  /** What else identifies the row, such as the registered unit that uses a shared stream. */
  detail: string;
  /** The state name `DeviceBadge` shows, such as "Online", "Stale" or "Not monitored". */
  state: string;
  /** When the observation behind `state` was made, in seconds. */
  at: number | null;
  /** The machine's last report or the device's last sighting, or null when it was never seen. */
  lastSeen: number | null;
  /** When a built-in device entered its archived state; null for machines and registered units. */
  since: number | null;
  /** The device whose connection history the archive keeps. */
  history: DeviceId | null;
  /** The participation switch of a device. */
  key: string | null;
  machine?: Machine;
  instance?: HardwareInstance;
};
/**
 * The shared status. `machines` lists each reported machine once a machine report has answered. `devices` lists
 * the configured built-in streams, then every registered unit with its own participation switch; it is empty
 * without workcell access. `pending` is true until the machine report, and the workcell telemetry when allowed,
 * has answered or failed; `error` carries the first failure message.
 */
export type LabStatus = {
  machines: StatusRow[]; devices: StatusRow[];
  /** The state of a registered unit: a unit on a shared stream has the stream's state. */
  forDevice: (device: { id: string; model_id: string; observation: string | null }) => StatusRow | null;
  pending: boolean; error: string;
};

/** Display names of the built-in observation streams, from the site profile's labels. */
export const sourceLabels: Record<string, string> = {
  research: siteLabels.research, workcell: siteLabels.workcell, camera: siteLabels.camera, arm_A: siteLabels.arm_A, arm_B: siteLabels.arm_B,
};
/** How a device's `observation` value reads in a table: a built-in stream's name, USB presence or an external publisher. */
export function sourceLabel(observation: string | null) {
  if (!observation) return "No observation source";
  if (observation.startsWith("usb:")) return "USB presence";
  if (observation.startsWith("external:")) return "External publisher " + observation.slice(9);
  return sourceLabels[observation] ?? observation;
}

type MachinesRead = { data: MachinesPart | null; error: string; delayed: boolean; unavailable: boolean };
// Readers counts the active subscribers, Share takes a page's own machine read, Context carries the derived status.
const Readers = createContext<(delta: number) => void>(() => {});
const Share = createContext<(read: MachinesRead | null) => void>(() => {});
const Context = createContext<LabStatus | null>(null);

/**
 * Hold the shared status for the signed-in workbench. main.tsx mounts it inside `DeviceParticipationProvider`,
 * whose settings decide which devices are monitored. The sources are polled only while `useLabStatus` has at least
 * one active reader; workcell telemetry and unit readings also need workcell access and a configured workcell.
 */
export function LabStatusProvider({ children }: { children: ReactNode }) {
  const [readers, setReaders] = useState(0);
  const subscribe = useCallback((delta: number) => setReaders(count => count + delta), []);
  const reading = readers > 0;
  const allowed = useWorkcellAccess() && workcellConfigured;
  const participation = useDeviceParticipation();
  const workcell = useHostTelemetry("workcell", true, undefined, reading && allowed);
  // The Compute page reads the same machine reports. While it is open the status reads its copy.
  const [shared, share] = useState<MachinesRead | null>(null);
  const own = useMachines(reading && !shared);
  const machines = shared ?? own;
  const readings = useInstanceReadings(reading && allowed && participation.instances.length > 0);
  const value = useMemo<LabStatus>(() => {
    // While the gateway's machine report cannot be read, the last one shown is not current.
    const unread = !!machines.data && (machines.delayed || machines.unavailable || !!machines.error);
    const machineRows = (machines.data?.machines ?? []).map((m): StatusRow => ({
      id: "machine:" + m.id, kind: "machine", name: m.name, machine: m,
      detail: [kindLabel[m.kind], m.builtin ? "runs this gateway" : null, m.hardware.hostname].filter(Boolean).join(" · "),
      state: unread ? "Stale" : machineState(m), at: m.sample?.time ?? null, lastSeen: m.last_seen, since: null, history: null, key: null,
    }));
    const snapshot: DeviceHistory | null = allowed ? workcell.data : null;
    // The saved participation settings win over the archive: an excluded device reads "Not monitored".
    const named = (id: string) => participation.ready && !participation.included(id) ? "Not monitored" : deviceState(snapshot, id);
    const devices: StatusRow[] = !allowed ? [] : workcellDevices.filter(id => configuredDevices[id]).map(id => {
      const stamp = snapshot?.devices[id];
      // A registered unit bound to this built-in stream shares its row instead of getting one of its own.
      const unit = participation.instances.find(instance => instance.key === id);
      const state = named(id);
      const arm = id === "arm_A" || id === "arm_B";
      // A live, monitored arm also reports its supply voltage from the controller feedback.
      const feedback = arm && stamp?.state === "online" && participation.included(id) && state !== "Stale"
        ? "Controller feedback · " + (typeof stamp.voltage_v === "number" ? stamp.voltage_v.toFixed(2) + " V reported" : "No supply voltage reported") : "";
      return {
        id, kind: "device", name: siteLabels[id], detail: [unit && "Registered as " + unit.name, feedback].filter(Boolean).join(" · "),
        state, at: stamp?.observed_at ?? null, lastSeen: stamp?.last_seen ?? null, since: stamp?.state_since ?? null,
        history: id, key: id, instance: unit,
      };
    });
    // Readings taken under older participation settings, or a delayed or failed read, are shown as last observed.
    const older = !!readings.data && participation.revision !== null && readings.data.revision < participation.revision;
    const delayed = older || readings.delayed || !!readings.error;
    // Units with their own participation key (USB, external, the Simulation Computer stream or none) get their own rows.
    const units = !allowed ? [] : participation.instances.filter(instance => !workcellDevices.some(slot => slot === instance.key)).map((instance): StatusRow => {
      const row = matchingReading(instance, readings.data?.instances.find(reading => reading.id === instance.id));
      return {
        id: "instance:" + instance.id, kind: "device", name: instance.name, detail: sourceLabel(instance.observation),
        state: monitoredState(row, participation.included(instance.key), delayed),
        at: row?.sampled_at ?? null, lastSeen: row?.last_seen ?? null, since: null, history: null, key: instance.key, instance,
      };
    });
    const all = [...devices, ...units];
    const forDevice = (device: { id: string; model_id: string; observation: string | null }) => {
      const binding = participation.instances.find(instance => instance.id === device.id);
      // The library and the participation settings are separate reads. Show nothing that mixes two revisions.
      if (!binding || binding.model_id !== device.model_id || binding.observation !== device.observation) return null;
      return all.find(row => row.key === binding.key) ?? null;
    };
    return {
      machines: machineRows, devices: all, forDevice,
      pending: (!machines.data && !machines.error) || (allowed && !workcell.data && !workcell.error),
      error: machines.error || (allowed ? workcell.error : ""),
    };
  }, [machines.data, machines.error, machines.delayed, machines.unavailable, workcell.data, workcell.error, allowed, participation, readings.data, readings.delayed, readings.error]);
  return <Readers.Provider value={subscribe}><Share.Provider value={share}><Context.Provider value={value}>{children}</Context.Provider></Share.Provider></Readers.Provider>;
}

/**
 * Lend a page's own machine read to the status while the page is open, so one poll serves both. The Compute page
 * calls it with its compute state read; unmounting hands polling back to the status.
 */
export function useShareMachines({ data, error, delayed, unavailable }: MachinesRead) {
  const share = useContext(Share);
  useEffect(() => { share({ data, error, delayed, unavailable }); }, [share, data, error, delayed, unavailable]);
  useEffect(() => () => share(null), [share]);
}

/**
 * Read the shared status while `active`. Every reader shares one poll of each source: an active reader counts as a
 * subscriber, and the provider stops polling when the last one leaves. Throws outside `LabStatusProvider`.
 */
export function useLabStatus(active = true) {
  const subscribe = useContext(Readers);
  useEffect(() => {
    if (!active) return;
    subscribe(1);
    return () => subscribe(-1);
  }, [active, subscribe]);
  const value = useContext(Context);
  if (!value) throw Error("Lab status requires the signed-in workbench.");
  return value;
}

/** A status badge for a state name, colored by the shared `deviceTone` rule; only "Online" uses the online style. */
export function DeviceBadge({ state }: { state: string }) {
  return <StatusBadge status={state === "Online" ? "online" : "device"} label={state} tone={deviceTone(state)} />;
}
