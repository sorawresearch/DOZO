// Hardware → Devices: the lab's registered units, their models, observation sources and state. Hardware → Status monitors them.
// HardwarePage passes the library's devices part (/api/hardware/library?part=devices); registration and removal go
// through the administrator inventory form in HardwareInventory, loaded on first use.
import { lazy, Suspense, useState, type ReactNode } from "react";
import { Icon, Time, useToast } from "../ui";
import { ConfirmButton } from "../ui/ConfirmAction";
import { hardwareHref, type LibraryStatus, type DevicesPart } from "./libraryApi";
import { DeviceBadge, sourceLabel } from "./labStatus";
import { useDeviceParticipation } from "./DeviceParticipation";

const Register = lazy(() => import("./HardwareInventory"));

/**
 * The Devices tab: a table of registered devices with model, interface, observation source and current state.
 * Administrators (`library.can_edit`) also see each identifier and can register, edit or remove a device.
 * @param props.library The devices part, or null until its first read answers.
 * @param props.live The shared state lookup for each device.
 * @param props.pending What the table body shows while `library` is null.
 * @param props.retry Forces a re-read of the devices part after a change.
 */
export function HardwareDevices({ library, live, pending, retry }: { library: DevicesPart | null; live: LibraryStatus; pending: ReactNode; retry: () => void }) {
  const [editing, edit] = useState<{ id?: string } | null>(null);
  const [busy, setBusy] = useState("");
  const toast = useToast();
  const models = new Map(library?.models.map(e => [e.id, e]));
  const { reload } = useDeviceParticipation();
  // Both the library and the participation read list registered units.
  const refresh = () => { retry(); reload(); };

  // Removal names the device's record revision, so a stale row fails with a conflict instead of removing newer data.
  async function remove(device: DevicesPart["devices"][number]) {
    setBusy(device.id);
    try {
      const { removeDevice } = await import("./HardwareInventory");
      await removeDevice(device);
      toast({ tone: "success", title: device.name + " removed" });
      refresh();
    } catch (error) {
      toast({ tone: "danger", title: error instanceof Error ? error.message : "The device was not removed." });
    } finally { setBusy(""); }
  }

  // A unit on a shared built-in stream (camera or an arm) leaves the stream behind when removed, so its confirmation
  // says the stream returns to its earlier monitoring state; any other observation link goes with the registration.
  return (
    <div className="hw-devices">
      <section className="card card-pad">
        <div className="card-head hw-head-flat">
          <h2>Registered devices</h2>
          <span className="spacer" />
          <a className="btn sm" href={hardwareHref({ view: "status" })}><Icon name="signal" size={15} />Open status</a>
          {library?.can_edit && <button className="btn sm primary" type="button" onClick={() => edit({})}><Icon name="plus" size={15} />Register device</button>}
        </div>
        {library && !library.devices.length ? (
          <p className="label">No devices are registered. Register a unit to name it, link it to a library model and choose what observes it.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>Device</th><th>Model</th><th>Interface</th>{library?.can_edit && <th>Identifier</th>}<th>Observed by</th><th>State</th>{library?.can_edit && <th><span className="visually-hidden">Actions</span></th>}</tr></thead>
              <tbody>
                {!library && <tr><td colSpan={6}>{pending}</td></tr>}
                {library?.devices.map(d => {
                  const state = live(d);
                  const model = models.get(d.model_id);
                  return (
                    <tr key={d.id}>
                      <td><strong>{d.name}</strong><div className="label">{d.role}</div></td>
                      <td>{model ? <a href={hardwareHref({ model: model.id })}>{model.name}</a> : d.model_id}</td>
                      <td>{d.interface}</td>
                      {library.can_edit && <td className="mono">{d.identifier || "—"}</td>}
                      <td>{sourceLabel(d.observation)}</td>
                      <td>{d.observation ? <DeviceBadge state={state.label} /> : <span className="label">Registration only</span>}
                        {state.at != null && <div className="label">Last seen <Time at={state.at} style="seconds" /></div>}</td>
                      {library.can_edit && <td className="hw-row-actions">
                        <button type="button" className="btn sm" disabled={!!busy} onClick={() => edit({ id: d.id })}>Edit</button>
                        <ConfirmButton className="btn sm danger-outline" disabled={!!busy} aria-label={"Remove " + d.name}
                          question={"Remove " + d.name + "?"} action="Remove device" onConfirm={() => void remove(d)}
                          detail={d.observation && !d.observation.includes(":") && d.observation !== "research" && d.observation !== "workcell"
                            ? `Its registration and placement are deleted. The ${sourceLabel(d.observation)} stream stays and returns to the monitoring state it had before this unit was registered.`
                            : "Its registration, placement and observation link are deleted."}>Remove</ConfirmButton>
                      </td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {editing && library?.can_edit && <Suspense fallback={<p role="status">Opening the registration form…</p>}>
        <Register id={editing.id} close={() => edit(null)} saved={refresh} />
      </Suspense>}
    </div>
  );
}
