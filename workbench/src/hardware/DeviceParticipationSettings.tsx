// The administrator's unsaved device participation draft. Hardware → Status renders its switches.
import { useState, useEffect } from "react";
import { useAuth } from "../auth";
import { type DeviceSelection, useDeviceParticipation } from "./DeviceParticipation";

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
