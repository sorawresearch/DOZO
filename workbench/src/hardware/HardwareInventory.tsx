import { useEffect, useState } from "react";
import { ActionDialog, Field } from "../access/ActionDialog";
import { errorText, postJson, readJson, unavailableRead, type Mutation } from "../access/api";
import { Banner, Dialog, useToast } from "../ui";
import { Select } from "../ui/Select";
import type { DeviceId } from "../hostTelemetry";
import { useLibraryStatus } from "./libraryApi";
import { ExternalReadings, useExternalReadings } from "./ExternalObservations";
import "../access/access.css";
import "./hardware.css";

type Model = { id: string; revision: string; name: string; manufacturer: string; category: string };
type Placement = { frame: "workcell"; position_m: number[]; quaternion_xyzw: number[] };
type Device = { placement?: Placement | null; id: string; revision: string; name: string; model_id: string; role: string; interface: string; identifier: string; observation: string | null };
type Inventory = { models: Model[]; devices: Device[]; categories: string[]; interfaces: string[] };
type Usb = { source: string; manufacturer: string; product: string; serial: string; port: string; vendor_id: string; product_id: string };
type Scan = { observed_at: number; usb: Usb[] };
type Editor = { kind: "model"; row?: Model } | { kind: "device"; row?: Device; usb?: Usb };
type Remove = { kind: "model" | "device"; row: Model | Device };
const streams: Record<DeviceId, string> = {
  research: "Simulation computer", workcell: "Onboard computer", arm_A: "Arm A feedback",
  arm_B: "Arm B feedback", camera: "Depth camera feedback",
};
const endpoint = "/api/admin/hardware";
const titleOf = (m: Model) => [m.manufacturer, m.name].filter(Boolean).join(" · ");
const usbName = (u: Usb) => u.product || [u.vendor_id, u.product_id].join(":");
const scanTime = (s: Scan) => new Date(s.observed_at * 1000).toLocaleTimeString();

function FormSelect({label, value, options, onChange}: {
  label: string; value: string; options: [string, string][]; onChange: (v: string) => void;
}) {
  return <div className="field"><span>{label}</span>
    <Select aria-label={label} value={value} onValueChange={onChange}>
      {options.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </Select></div>;
}

function InventoryEditor({editor, data, scan, close, save, readOnly}: {
  readOnly: boolean;
  editor: Editor; data: Inventory; scan: Scan | null; close: () => void; save: (change: Mutation) => Promise<void>;
}) {
  const model = editor.kind === "model" ? editor.row : undefined;
  const device = editor.kind === "device" ? editor.row : undefined;
  const usb = editor.kind === "device" ? editor.usb : undefined;
  const [category, setCategory] = useState(model?.category ?? data.categories[0]);
  const [modelId, setModelId] = useState(device?.model_id ?? data.models[0]?.id ?? "");
  const [protocol, setProtocol] = useState(device?.interface ?? data.interfaces[0]);
  const [placed, setPlaced] = useState(!!device?.placement);
  const [source, setSource] = useState(device?.observation?.startsWith("external:") ? "external" : device?.observation ?? usb?.source ?? "");
  const sources: [string, string][] = [["", "Registration only"], ["external", "External observation publisher"], ...Object.entries(streams) as [string, string][]];
  for (const u of scan?.usb ?? []) sources.push([u.source, usbName(u) + " · " + (u.serial || u.port)]);
  if (source && !sources.some(([id]) => id === source)) sources.push([source, "Previously linked USB device"]);
  const used = new Set(data.devices.filter(d => d.id !== device?.id).map(d => d.observation));
  return <ActionDialog readOnly={readOnly} title={(editor.row ? "Edit " : "Register ") + editor.kind} close={close}
    submit={async form => {
      const text = (key: string) => String(form.get(key) ?? "").trim();
      const vector = (key: string, count: number) => {
        const parts = text(key).split(/[\s,]+/);
        const values = parts.map(Number);
        if (parts.length !== count || !parts.every(Boolean) || !values.every(Number.isFinite)) throw Error("Enter " + count + " finite numbers for " + key + ".");
        return values;
      };
      await save({
        action: "save_" + editor.kind, id: editor.row?.id ?? text("id"), revision: editor.row?.revision ?? null,
        name: text("name"),
        ...(editor.kind === "model" ? { manufacturer: text("manufacturer"), category } :
          { model_id: modelId, role: text("role"), interface: protocol, identifier: text("identifier"), placement: placed ? {frame: "workcell", position_m: vector("position", 3), quaternion_xyzw: vector("orientation", 4)} : null, observation: source === "external" ? "external:" + text("externalSource") : source }),
      });
    }}>
    <Field label="Inventory ID"><input name="id" className="input" required readOnly={!!editor.row}
      defaultValue={editor.row?.id} pattern="[a-z][a-z0-9_\-]{0,47}" maxLength={48} placeholder={editor.kind === "model" ? "roarm-m3" : "table-wrist"}
      title="Start with a lowercase letter and use lowercase letters, digits, hyphens or underscores."/></Field>
    <Field label={editor.kind === "model" ? "Model name" : "Device name"}><input name="name" className="input"
      defaultValue={editor.row?.name ?? (usb && usbName(usb))} required maxLength={160}/></Field>
    {editor.kind === "model" ? <>
      <Field label="Manufacturer (optional)"><input className="input" name="manufacturer" defaultValue={model?.manufacturer} maxLength={160}/></Field>
      <FormSelect label="Category" value={category} options={data.categories.map(k => [k,k])} onChange={setCategory}/>
    </> : <>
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
        <Field label="Position x y z (metres)"><input className="input mono" name="position" required placeholder="0.15 0 0.2" defaultValue={device?.placement?.position_m.join(" ")}/></Field>
        <Field label="Orientation x y z w (unit quaternion)"><input className="input mono" name="orientation" required placeholder="0 0 0 1" defaultValue={device?.placement?.quaternion_xyzw.join(" ")}/></Field>
      </>}
      <p className="label">{source === "external" ? "Publish timestamped measurements to this device through the research gateway." : "Choose a source to monitor feedback or USB presence."}</p>
    </>}
  </ActionDialog>;
}

export default function HardwareInventory({ close }: { close: () => void }) {
  const toast = useToast();
  const [tab, setTab] = useState<"Devices" | "Models" | "USB discovery" | "Observations">("Devices");
  const [data, setData] = useState<Inventory | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const [error, setError] = useState(""), [scanError, setScanError] = useState("");
  const [reload, setReload] = useState(0), [rescan, setRescan] = useState(0);
  const external = useExternalReadings(tab === "Observations", reload);
  const status = useLibraryStatus(tab === "Devices" ? data?.devices ?? [] : []);
  const [editor, edit] = useState<Editor | null>(null), [remove, setRemove] = useState<Remove | null>(null);
  const [scanning, setScanning] = useState(false);
  useEffect(() => {
    const c = new AbortController();
    readJson<Inventory>(endpoint, { signal: c.signal })
      .then(v => { if (!c.signal.aborted) { setData(v); setError(""); } })
      .catch(e => { if (!c.signal.aborted) { if (unavailableRead(e)) { setData(null); edit(null); setRemove(null); } setError(errorText(e)); } });
    return () => c.abort();
  }, [reload]);
  useEffect(() => {
    const c = new AbortController();
    if (tab !== "USB discovery") return;
    setScanning(true);
    readJson<Scan>("/api/hardware/discovery", { signal: c.signal })
      .then(v => { if (!c.signal.aborted) { setScan(v); setScanError(""); } })
      .catch(e => { if (!c.signal.aborted) { setScanError("Workcell USB discovery is unavailable."); if (unavailableRead(e)) setScan(null); } })
      .finally(() => { if (!c.signal.aborted) setScanning(false); });
    return () => c.abort();
  }, [rescan, tab]);
  async function save(change: Mutation) {
    if (error || !data) throw new Error("Refresh the inventory before making changes.");
    try { setData(await postJson<Inventory>(endpoint, change)); }
    catch (e) { if (unavailableRead(e)) { setData(null); edit(null); setRemove(null); setError(errorText(e)); } throw e; }
    edit(null); setRemove(null);
    toast({ title: "Hardware inventory updated", tone: "success" });
  }
  if (editor && data) return <InventoryEditor readOnly={!!error || (editor.kind === "device" && !!editor.usb && !!scanError)} editor={editor} data={data} scan={scan} save={save} close={() => edit(null)}/>;
  if (remove && data) return <ActionDialog readOnly={!!error} title={"Remove " + remove.row.name} danger label="Remove record" close={() => setRemove(null)}
    submit={form => save({ action: "remove_" + remove.kind, id: remove.row.id, revision: remove.row.revision, confirmation: String(form.get("confirmation")) })}>
    <Field label={"Type " + remove.row.id + " to confirm"}><input className="input" name="confirmation" autoComplete="off" required/></Field>
  </ActionDialog>;
  function observed(d: Device) {
    if (!d.observation) return "Registered";
    return status(d).label;
  }
  const rows = tab === "Devices" ? data?.devices : data?.models;
  return <Dialog wide open title="Hardware inventory" icon="chip" onClose={close}>
    <div className="hardware-inventory">
      <div className="hardware-toolbar"><div className="seg" role="group" aria-label="Inventory views">
        {(["Devices","Models","Observations","USB discovery"] as const).map(t=><button key={t} aria-pressed={tab===t} onClick={()=>setTab(t)}>{t}</button>)}
      </div><button className="btn sm" onClick={()=>{setReload(n=>n+1);setRescan(n=>n+1);}}>Refresh</button></div>
      {error && <Banner tone="warn">{data ? "Showing the last verified inventory. " : ""}{error}</Banner>}
      {tab==="Observations" ? <ExternalReadings rows={external.data?.observations} error={external.error} delayed={external.delayed}/> : tab==="USB discovery" ? <>
        {scanError && <Banner tone="warn">{scan ? "Showing the previous USB scan. " : ""}{scanError}</Banner>}
        {scanning && <p role="status">Reading workcell USB descriptors…</p>}
        {scan && <p className="label">Workcell USB scan · {scanTime(scan)}</p>}
        {scan?.usb.map(u=><div key={u.source} className="hardware-row">
          <div><strong>{usbName(u)}</strong><small>{[u.manufacturer, u.vendor_id+":"+u.product_id, "Port "+u.port, u.serial].filter(Boolean).join(" · ")}</small>
            <small>USB presence follows this port. Relink the device after moving its cable.</small></div>
          {data?.devices.some(d=>d.observation===u.source) ? <span className="badge">Registered</span> :
            <button className="btn sm" disabled={!data?.models.length || !!error || !!scanError || scanning} onClick={()=>edit({kind:"device",usb:u})}>Register device</button>}
        </div>)}
        {scan && !scan.usb.length && <p>No USB devices reported by the workcell.</p>}
        {data && !data.models.length && <button className="btn" disabled={!!error} onClick={()=>edit({kind:"model"})}>Register a hardware model first</button>}
      </> : data ? <>
        <div className="hardware-toolbar"><span className="label">{rows?.length} {tab.toLowerCase()}</span>
          <button className="btn primary" disabled={!!error} onClick={()=>edit(tab==="Models" || !data.models.length ? {kind:"model"} : {kind:"device"})}>
            {tab==="Models" || !data.models.length ? "Register model" : "Register device"}</button></div>
        {tab==="Devices" && !data.devices.length && <p className="label">{data.models.length ? "Register a device and link an observation source when available." : "Register a hardware model, then add individual devices that use it."}</p>}
        {tab==="Devices" ? data.devices.map(d=><div key={d.id} className="hardware-row">
          <div><strong>{d.name}</strong><small>{[d.id, data.models.find(m=>m.id===d.model_id)?.name, d.role, d.interface, d.identifier].filter(Boolean).join(" · ")}</small></div>
          <span className="badge">{observed(d)}</span>
          <button className="btn sm" disabled={!!error} onClick={()=>edit({kind:"device",row:d})}>Edit</button>
          <button className="text-btn" disabled={!!error} aria-label={"Remove "+d.name} onClick={()=>setRemove({kind:"device",row:d})}>Remove</button></div>) :
          data.models.map(m=><div key={m.id} className="hardware-row">
            <div><strong>{titleOf(m)}</strong><small>{m.id} · {m.category} · {data.devices.filter(d=>d.model_id===m.id).length} devices</small></div>
            <button className="btn sm" disabled={!!error} onClick={()=>edit({kind:"model",row:m})}>Edit</button>
            <button className="text-btn" disabled={!!error} aria-label={"Remove "+m.name} onClick={()=>setRemove({kind:"model",row:m})}>Remove</button></div>)}
      </> : !error && <p role="status">Loading inventory…</p>}
    </div></Dialog>;
}
