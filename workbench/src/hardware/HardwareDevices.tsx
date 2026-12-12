// My devices: the lab's registered units, their live state and the switches that bring them into the system.
import { lazy, Suspense, useState, type ReactNode } from "react";
import { Banner, Icon, StatusBadge, useToast } from "../ui";
import { routeHref } from "../routes";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useDeviceConnections } from "../hostTelemetry";
import { DeviceParticipationSettings, useDeviceSelectionDraft } from "./DeviceParticipationSettings";
import { hardwareHref, type LibraryStatus, type DevicesPart } from "./libraryApi";
import "../settings/settings.css";

const Inventory = lazy(() => import("./HardwareInventory"));
const staysInDevices = (url: URL) => url.hash === "#hardware" && url.searchParams.get("view") === "devices" && !url.searchParams.has("model");

export function HardwareDevices({ library, live, pending }: { library: DevicesPart | null; live: LibraryStatus; pending: ReactNode }) {
  const participation = useDeviceSelectionDraft();
  const connection = useDeviceConnections();
  const [inventoryOpen, openInventory] = useState(false);
  useDraftNavigationGuard(participation.dirty, "Discard your unsaved device participation changes?", staysInDevices);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const models = new Map(library?.models.map(e => [e.id, e]));

  async function save() {
    setBusy(true);
    try {
      await participation.save();
      toast({ tone: "success", title: "Device participation saved. Spatial follows the new settings." });
    } catch (error) {
      toast({ tone: "danger", title: error instanceof Error ? error.message : "Device participation was not saved." });
    } finally { setBusy(false); }
  }

  return (
    <div className="hw-devices">
      <section className="card card-pad">
        <div className="card-head hw-head-flat">
          <h2>Registered devices</h2>
          <span className="spacer" />
          {library?.can_edit && <button className="btn sm" type="button" onClick={() => openInventory(true)}>Manage inventory</button>}
          <a className="btn sm" href={routeHref("spatial")}><Icon name="spatial" size={15} />Open Spatial</a>
        </div>
        {library && !library.devices.length ? (
          <p className="label">No devices are registered. An administrator can add a unit and bind its observation source in Manage inventory.</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>Device</th><th>Model</th><th>Interface</th>{library?.can_edit && <th>Identifier</th>}<th>Stream</th><th>Live state</th></tr></thead>
              <tbody>
                {!library && <tr><td colSpan={5}>{pending}</td></tr>}
                {library?.devices.map(d => {
                  const state = live(d);
                  const model = models.get(d.model_id);
                  return (
                    <tr key={d.id}>
                      <td><strong>{d.name}</strong><div className="label">{d.role}</div></td>
                      <td>{model ? <a href={hardwareHref({ model: model.id })}>{model.name}</a> : d.model_id}</td>
                      <td>{d.interface}</td>
                      {library.can_edit && <td className="mono">{d.identifier || "—"}</td>}
                      <td className="mono label">{d.observation ?? "—"}</td>
                      <td>{state.status ? <StatusBadge status={state.status} label={state.label} /> : <span className="label">{state.label}</span>}{state.at != null && <div className="label">Last seen <time dateTime={new Date(state.at * 1000).toISOString()}>{new Date(state.at * 1000).toLocaleString()}</time></div>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="card card-pad hw-live">
        <div className="card-head hw-head-flat">
          <h2>Live in system</h2>
          <span className="label">Include a device to monitor its bound source. Spatial shows its model once a placement is available.</span>
        </div>
        <DeviceParticipationSettings state={participation} busy={busy} measured={id => connection(id).state} />
        {participation.dirty && (
          <Banner tone="info" action={<>
            <button type="button" className="btn sm" disabled={busy} onClick={participation.reset}>Discard</button>
            <button type="button" className="btn sm primary" disabled={busy || participation.conflict || !participation.admission.current} onClick={save}>Save</button>
          </>}>Unsaved participation changes.</Banner>
        )}
      </section>
      {inventoryOpen && library?.can_edit && <Suspense fallback={<p role="status">Opening inventory…</p>}>
        <Inventory close={() => openInventory(false)}/>
      </Suspense>}
    </div>
  );
}
