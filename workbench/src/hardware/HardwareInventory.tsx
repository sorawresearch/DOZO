// The administrator's device registration form. It reads and writes the hardware inventory at /api/admin/hardware
// (web/hardware_registry.py, platform administrators only) and offers the Onboard Computer's latest USB scan from
// /api/hardware/discovery as observation sources. Hardware → Devices loads it on demand for Register, Edit and Remove.
import { useEffect, useState } from "react";
import { ActionDialog, Field } from "../access/ActionDialog";
import { errorText, postJson, readJson, unavailableRead, type Mutation } from "../access/api";
import { Banner, Dialog, PanelPending, useToast } from "../ui";
import { Select } from "../ui/Select";
import { siteLabels } from "../site";
import { hardwareHref } from "./libraryApi";
import "../access/access.css";
import "./hardware.css";

type Model = { id: string; revision: string; name: string; manufacturer: string; category: string };
// A pose in the workcell frame: position in meters and a unit quaternion in x, y, z, w order.
type Placement = { frame: "workcell"; position_m: number[]; quaternion_xyzw: number[] };
type Device = { placement?: Placement | null; id: string; revision: string; name: string; model_id: string; role: string; interface: string; identifier: string; observation: string | null };
type Inventory = { models: Model[]; devices: Device[]; categories: string[]; interfaces: string[] };
// One USB device from the scan. `source` is the `usb:<digest>` observation value that identifies it.
type Usb = { source: string; manufacturer: string; product: string; serial: string; port: string; vendor_id: string; product_id: string };
// `observed_at` is seconds since the epoch.
type Scan = { observed_at: number; usb: Usb[] };
type Editor = { kind: "device"; row?: Device; usb?: Usb };
// A built-in stream is shared: a unit bound to it has the stream's monitoring switch and state.
const streams: Record<string, string> = {
  research: siteLabels.research + " telemetry", workcell: siteLabels.workcell + " telemetry", arm_A: siteLabels.arm_A + " feedback",
  arm_B: siteLabels.arm_B + " feedback", camera: siteLabels.camera + " feedback",
};
const endpoint = "/api/admin/hardware";
const titleOf = (m: Model) => [m.manufacturer, m.name].filter(Boolean).join(" · ");
const usbName = (u: Usb) => u.product || [u.vendor_id, u.product_id].join(":");

/** A labeled shared Select inside a form field; `options` are [value, label] pairs. */
function FormSelect({label, value, options, onChange}: {
  label: string; value: string; options: [string, string][]; onChange: (v: string) => void;
}) {
  return <div className="field"><span>{label}</span>
    <Select aria-label={label} value={value} onValueChange={onChange}>
      {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </Select></div>;
}

/**
 * The registration form for a new device (`editor.row` absent) or an existing one. The ID is fixed once registered.
 * Changing an existing unit's observation source turns its monitoring off on the server until an administrator
 * includes it again.
 */
function InventoryEditor({editor, data, scan, close, save, readOnly}: {
  readOnly: boolean;
  editor: Editor; data: Inventory; scan: Scan | null; close: () => void; save: (change: Mutation) => Promise<void>;
}) {
  const device = editor.row;
  const usb = editor.usb;
  const [modelId, setModelId] = useState(device?.model_id ?? data.models[0]?.id ?? "");
  const [protocol, setProtocol] = useState(device?.interface ?? data.interfaces[0]);
  const [placed, setPlaced] = useState(!!device?.placement);
  // "external" stands for every `external:<source>` value; the publisher source ID has its own field.
  const [source, setSource] = useState(device?.observation?.startsWith("external:") ? "external" : device?.observation ?? usb?.source ?? "");
  const sources: [string, string][] = [["", "Registration only"], ["external", "External observation publisher"], ...Object.entries(streams) as [string, string][]];
  for (const u of scan?.usb ?? []) sources.push([u.source, usbName(u) + " · " + (u.serial || u.port)]);
  // Keep a saved USB binding selectable while the scan has not answered or no longer sees the device.
  if (source && !sources.some(([id]) => id === source)) sources.push([source, "Previously linked USB device"]);
  // A source bound to another device is left out of the list: one observation source has one registered unit.
  const used = new Set(data.devices.filter(d => d.id !== device?.id).map(d => d.observation));
  const shared = source in streams && source !== "research" && source !== "workcell" ? streams[source] : "";
  return <ActionDialog readOnly={readOnly} title={editor.row ? "Edit " + editor.row.name : "Register device"} close={close}
    label={editor.row ? "Save" : "Register"} icon={editor.row ? "ok" : "plus"}
    submit={async form => {
      const text = (key: string) => String(form.get(key) ?? "").trim();
      // Space- or comma-separated finite numbers; the server also checks that the quaternion has unit length.
      const vector = (key: string, count: number) => {
        const parts = text(key).split(/[\s,]+/);
        const values = parts.map(Number);
        if (parts.length !== count || !parts.every(Boolean) || !values.every(Number.isFinite)) throw Error("Enter " + count + " finite numbers for " + key + ".");
        return values;
      };
      // A new device sends a null revision; an edit names the revision it read so a concurrent change conflicts (409).
      await save({
        action: "save_device", id: editor.row?.id ?? text("id"), revision: editor.row?.revision ?? null, name: text("name"),
        model_id: modelId, role: text("role"), interface: protocol, identifier: text("identifier"),
        placement: placed ? {frame: "workcell", position_m: vector("position", 3), quaternion_xyzw: vector("orientation", 4)} : null,
        observation: source === "external" ? "external:" + text("externalSource") : source,
      });
    }}>
    <Field label="Inventory ID"><input name="id" className="input" required readOnly={!!editor.row}
      defaultValue={editor.row?.id} pattern="[a-z][a-z0-9_\-]{0,47}" maxLength={48} placeholder="table-wrist"
      title="Start with a lowercase letter and use lowercase letters, digits, hyphens or underscores."/></Field>
    <Field label="Device name"><input name="name" className="input"
      defaultValue={editor.row?.name ?? (usb && usbName(usb))} required maxLength={160}/></Field>
    <>
      <FormSelect label="Hardware model" value={modelId} options={data.models.map(m => [m.id,titleOf(m)])} onChange={setModelId}/>
      <Field label="Experiment role"><input className="input" name="role" defaultValue={device?.role} required maxLength={160} placeholder="Right manipulator"/></Field>
      <FormSelect label="Interface" value={protocol} options={data.interfaces.map(k => [k,k])} onChange={setProtocol}/>
      <Field label="Serial or asset tag (optional)"><input className="input" name="identifier" defaultValue={device?.identifier ?? usb?.serial} maxLength={160}/></Field>
      <FormSelect label="Observation source" value={source} options={sources.filter(([id]) => !id || !used.has(id))} onChange={setSource}/>
      {source === "external" && <Field label="Publisher source ID"><input className="input" name="externalSource" required
        defaultValue={device?.observation?.startsWith("external:") ? device.observation.slice(9) : ""} maxLength={48}
        pattern="[a-z][a-z0-9_\-]{0,47}" placeholder="bench-scale"/></Field>}
      <label className="field"><span><input type="checkbox" checked={placed} onChange={e => setPlaced(e.target.checked)}/> Known workcell placement</span></label>
      {placed && <>
        <Field label="Position x y z (meters)"><input className="input mono" name="position" required placeholder="0.15 0 0.2" defaultValue={device?.placement?.position_m.join(" ")}/></Field>
        <Field label="Orientation x y z w (unit quaternion)"><input className="input mono" name="orientation" required placeholder="0 0 0 1" defaultValue={device?.placement?.quaternion_xyzw.join(" ")}/></Field>
      </>}
      <p className="label">{source === "external" ? "Publish timestamped measurements to this device through the research gateway."
        : shared ? `This unit shares the ${shared} stream and its monitoring switch. Hardware → Status lists it under the stream's name. Removing this registration restores the stream's previous monitoring state.`
          + (device && device.observation !== source ? " Moving an existing unit onto it switches the stream's monitoring off until an administrator includes it again." : "")
        : scan ? "Choose a source to monitor feedback or USB presence. USB ports come from the workcell's latest scan."
        : "Choose a source to monitor feedback or USB presence."}</p>
    </>
  </ActionDialog>;
}

/**
 * One dialog registers or edits a device. The Onboard Computer's USB scan adds its ports to the source list when it
 * answers. It reads the inventory on open (Retry re-reads it); a model must exist in the library before a device can
 * be registered. A denied or vanished inventory read drops the form and shows the error.
 * @param props.id The device to edit; absent to register a new one.
 * @param props.close Closes the dialog; also called after a successful save.
 * @param props.saved Called after a successful save so the caller can re-read its device lists.
 */
export default function RegisterDevice({ id, close, saved }: { id?: string; close: () => void; saved: () => void }) {
  const toast = useToast();
  const [data, setData] = useState<Inventory | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const c = new AbortController();
    readJson<Inventory>(endpoint, { signal: c.signal })
      .then(v => { if (!c.signal.aborted) { setData(v); setError(""); } })
      .catch(e => { if (!c.signal.aborted) { if (unavailableRead(e)) setData(null); setError(errorText(e)); } });
    // USB discovery is optional: without it the dialog still offers every telemetry stream.
    readJson<Scan>("/api/hardware/discovery", { signal: c.signal }).then(v => { if (!c.signal.aborted) setScan(v); }).catch(() => {});
    return () => c.abort();
  }, [attempt]);
  const row = id ? data?.devices.find(d => d.id === id) : undefined;
  // Until the inventory answers, or when the edited device is gone or no model exists, show why instead of the form.
  if (!data || (id && !row) || !data.models.length) return <Dialog open compact icon="chip" title={id ? "Edit device" : "Register device"} onClose={close}>
    {!data ? <PanelPending label="Reading the inventory…" error={error} retry={() => retry(n => n + 1)} />
      : id ? <Banner tone="warn">This device is no longer registered.</Banner>
      : <p>Add the device's model to the library first. <a href={hardwareHref({ view: "library" })} onClick={close}>Open the library</a></p>}
  </Dialog>;
  // A rejected save rethrows so the dialog shows the message under its field or in a toast. Lost access (401, 403,
  // 404 or 410) also replaces the form with the error.
  async function save(change: Mutation) {
    try { await postJson<Inventory>(endpoint, change); }
    catch (e) { if (unavailableRead(e)) { setData(null); setError(errorText(e)); } throw e; }
    toast({ title: row ? "Device saved" : "Device registered", tone: "success" });
    saved(); close();
  }
  return <InventoryEditor readOnly={!!error} editor={{ kind: "device", row }} data={data} scan={scan} save={save} close={close} />;
}

/**
 * Remove a registered device after the shared confirmation prompt. The server requires the record `revision` and
 * the exact ID as confirmation, rejects a stale revision with 409, and restores a shared stream's earlier monitoring
 * state. Resolves with the updated inventory.
 */
export function removeDevice(device: { id: string; revision: string }) {
  return postJson(endpoint, { action: "remove_device", id: device.id, revision: device.revision, confirmation: device.id });
}
