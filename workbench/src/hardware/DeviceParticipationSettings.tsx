import { configuredDevices, siteLabels, workcellConfigured } from "../site";
import { useState, useEffect } from "react";
import { useAuth } from "../auth";
import { Banner, StatusBadge } from "../ui";
import { type DeviceSelection, type WorkcellDevice, useDeviceParticipation, workcellDevices, useInstanceReadings, matchingReading, monitoredState } from "./DeviceParticipation";

export const deviceLabels: Record<WorkcellDevice, string> = {
  workcell:siteLabels.workcell, camera:siteLabels.camera, arm_A:siteLabels.arm_A, arm_B:siteLabels.arm_B,
};

type Draft = {revision:number; original:DeviceSelection; values:DeviceSelection};
export function useDeviceSelectionDraft() {
  const admission = useDeviceParticipation();
  const {admin} = useAuth();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [rejected, reject] = useState(false);
  useEffect(() => {
    if (!admin || !admission.ready) { setDraft(null); reject(false); }
  }, [admin, admission.ready]);
  const dirty = admin && admission.ready && !!draft;
  const conflict = dirty && (rejected || draft.revision !== admission.revision);
  function edit(id: string) {
    if (!admin || !admission.current || !admission.devices || admission.revision == null || conflict) return;
    const original = draft?.original ?? admission.devices;
    const values = {...(draft?.values ?? original)};
    values[id] = !values[id];
    setDraft(Object.keys(original).every(device => original[device] === values[device]) ? null : {
      revision:draft?.revision ?? admission.revision, original, values,
    });
  }
  function reset() { setDraft(null); reject(false); admission.reload(); }
  async function save() {
    if (!dirty || conflict || !admission.current) throw Error("Reload the current device settings before saving.");
    try {
      const changes = Object.fromEntries(Object.entries(draft.values).filter(([key,value]) => draft.original[key] !== value));
      await admission.save(draft.revision, changes);
      setDraft(null); reject(false);
    } catch (error) {
      if (error && typeof error === "object" && "httpStatus" in error && error.httpStatus === 409) reject(true);
      throw error;
    }
  }
  return {admission, admin, values:dirty ? draft.values : admission.devices, dirty, conflict, edit, reset, save};
}

export function DeviceParticipationSettings({state, busy, measured}: {
  state: ReturnType<typeof useDeviceSelectionDraft>; busy:boolean; measured:(id: WorkcellDevice) => string;
}) {
  const { admission, values, admin, conflict } = state;
  const readings = useInstanceReadings(admission.instances.length > 0);
  const registered = new Map(admission.instances.map(instance => [instance.key, instance]));
  const keys = [...workcellDevices, ...admission.instances.map(row => row.key).filter(key => !workcellDevices.some(slot => slot === key))];
  if (!workcellConfigured) return <fieldset className="settings-fields">
    <legend>Device participation</legend>
    <p className="label">No Onboard Computer is configured for this installation. <a href="#start">Getting started</a> shows how to connect one.</p>
  </fieldset>;
  return <fieldset className="settings-fields">
    <legend>Device participation</legend>
    <p className="label">Choose which devices the platform monitors and uses for experiments. Hardware power is managed on site.</p>
    {!admin && <p className="label">Platform administrators manage these shared settings.</p>}
    {(admission.error || conflict) && <Banner tone="warn" action={<button className="btn sm" disabled={busy} onClick={state.reset}>
      Reload device settings
    </button>}>{conflict ? "Another session changed device participation. Reload the saved settings to replace this draft." : admission.error}</Banner>}
    {!values && !admission.error && <p role="status">Loading device settings…</p>}
    {values && <>{keys.map(id => {
      const instance = registered.get(id);
      const labelName = instance?.name ?? deviceLabels[id as WorkcellDevice];
      const legacy = workcellDevices.find(slot => slot === id);
      const row = instance && matchingReading(instance, readings.data?.instances.find(row => row.id === instance.id));
      const observing = admission.included(id);
      const older = !!readings.data && admission.revision !== null && readings.data.revision < admission.revision;
      const observation = instance ? monitoredState(row,observing,older || readings.delayed || !!readings.error)
        : legacy ? measured(legacy) : "Waiting for status";
      const unconfigured = !!legacy && !configuredDevices[legacy];
      const label = unconfigured ? "Not configured in the site profile"
        : id !== "workcell" && values[id] && !values.workcell ? "Paused with " + siteLabels.workcell : values[id] ? "Included" : "Not monitored";
      return <div className="settings-row" key={id}>
        <div className="settings-key"><strong>{labelName}</strong>
          <small className="label participation-state">{label}</small>
        </div>
        {observing && !unconfigured && <span title="Latest telemetry observation"><StatusBadge label={observation} status={observation === "No signal" ? "offline" : observation.toLowerCase()}/></span>}
        <button type="button" role="switch" className="settings-switch" aria-label={"Include " + labelName}
          disabled={unconfigured || !admin || busy || !admission.current || conflict} aria-checked={values[id] && !unconfigured} onClick={() => state.edit(id)}><span/></button>
      </div>;
    })}</>}
  </fieldset>;
}
