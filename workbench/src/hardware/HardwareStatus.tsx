// Hardware → Status: every machine, GPU and device of the lab from the one status source the Hardware status popover reads.
// Platform administrators also switch device participation here; the draft is saved to /api/workcell/admission.
// HardwarePage renders it for the Status tab.
import { useState, type ReactNode } from "react";
import { useWorkcellAccess } from "../auth";
import { routeHref } from "../routes";
import { site, siteLabels, workcellConfigured } from "../site";
import { Banner, Icon, PanelPending, useToast } from "../ui";
import { DeviceHistory } from "../ui/DeviceHistory";
import { Stamp } from "../ui/ConnectedNav";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import type { DeviceId } from "../hostTelemetry";
import { useDeviceSelectionDraft } from "./DeviceParticipationSettings";
import { DeviceBadge, useLabStatus, type StatusRow } from "./labStatus";
import "../settings/settings.css";

// Navigation that stays on the Status tab keeps the unsaved participation draft without asking.
const staysInStatus = (url: URL) => url.hash === "#hardware" && url.searchParams.get("view") === "status" && !url.searchParams.has("model");
// Bytes as GiB with one decimal, or "—" when the machine did not report the value.
const gib = (bytes: number | null) => bytes == null ? "—" : (bytes / 1024 ** 3).toFixed(1);

/** One status row: name and detail, the state badge, when it was last seen, then optional actions and extra lines. */
function Row({ row, actions, extra }: { row: StatusRow; actions?: ReactNode; extra?: ReactNode }) {
  return <li className="lab-row">
    <div className="lab-name"><strong>{row.name}</strong>{row.detail && <span className="label">{row.detail}</span>}</div>
    <DeviceBadge state={row.state} />
    <div className="lab-times label">
      <Stamp label={row.kind === "machine" ? "Last report" : "Last seen"} at={row.lastSeen} />
      {row.since != null && <Stamp label="State since" at={row.since} />}
    </div>
    {actions && <div className="lab-actions">{actions}</div>}
    {extra}
  </li>;
}

/**
 * The Status tab. Machines come from each machine's compute report with its GPUs; devices come from the Onboard
 * Computer's telemetry and need workcell access. Each device row opens its connection history when the archive keeps
 * one. Administrators toggle participation switches into a local draft, guarded against navigation, and save it with
 * the participation revision it started from; a toast reports the result. A conflicting save keeps the draft and
 * offers a reload.
 */
export function HardwareStatus() {
  const status = useLabStatus();
  const allowed = useWorkcellAccess();
  const participation = useDeviceSelectionDraft();
  const { admission, values, admin, conflict } = participation;
  const [history, setHistory] = useState<{ id: DeviceId; label: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useDraftNavigationGuard(participation.dirty, "Discard your unsaved device participation changes?", staysInStatus);

  async function save() {
    setBusy(true);
    try {
      await participation.save();
      toast({ tone: "success", title: "Device participation saved. Spatial follows the new settings." });
    } catch (error) {
      toast({ tone: "danger", title: error instanceof Error ? error.message : "Device participation was not saved." });
    } finally { setBusy(false); }
  }

  // A row's monitoring switch. Every device pauses with the Onboard Computer, so its note says so when that is off.
  // The switch is disabled for non-administrators, during a save, while the settings are not current, and on a conflict.
  const switchFor = (row: StatusRow) => {
    if (!row.key || !values) return null;
    const on = !!values[row.key];
    const note = row.configurationRequired ? "Configure this stream in the site profile first" : row.key !== "workcell" && on && !values.workcell ? "Paused with " + siteLabels.workcell : on ? "Monitored" : "Not monitored";
    return <label className="lab-switch label">
      {note}
      <button type="button" role="switch" className="settings-switch" aria-label={"Monitor " + row.name} aria-checked={on}
        disabled={row.configurationRequired || !admin || busy || !admission.current || conflict} onClick={() => participation.edit(row.key!)}><span /></button>
    </label>;
  };

  return <div className="hw-status">
    <section className="card card-pad">
      <div className="card-head hw-head-flat">
        <h2>Machines</h2>
        <span className="label">Source: each machine's own compute report</span>
        <span className="spacer" />
        <a className="btn sm" href={routeHref("compute")}><Icon name="chip" size={15} />Open Compute</a>
      </div>
      {!status.machines.length ? <PanelPending label="Reading machine reports…" error={status.error} />
        : <ul className="lab-rows">{status.machines.map(row => {
          const gpus = row.machine?.sample?.gpus ?? [];
          const names = row.machine?.hardware.gpus ?? [];
          return <Row key={row.id} row={row} extra={<ul className="lab-gpus label">
            {!gpus.length ? <li>No GPU reported</li> : gpus.map((gpu, i) => <li key={gpu.index ?? i}>
              <Icon name="chip" size={13} />
              <span>GPU {gpu.index ?? i}{names.find(n => n.index === gpu.index)?.name ? " · " + names.find(n => n.index === gpu.index)!.name : ""}</span>
              <span className="mono">{gpu.util == null ? "Use not reported" : gpu.util.toFixed(0) + "% in use"}</span>
              <span className="mono">{gib(gpu.memory_used)} / {gib(gpu.memory_total)} GiB</span>
            </li>)}
          </ul>} />;
        })}</ul>}
    </section>
    <section className="card card-pad">
      <div className="card-head hw-head-flat">
        <h2>Devices</h2>
        <span className="label">Source: {siteLabels.workcell} telemetry, recorded every {site.telemetry.interval_s} s</span>
        <span className="spacer" />
        {workcellConfigured && allowed && <a className="btn sm" href={routeHref("spatial")}><Icon name="spatial" size={15} />Open Spatial</a>}
      </div>
      {!workcellConfigured ? <p className="label">No {siteLabels.workcell} is configured for this installation. <a href="#start">Getting started</a> shows how to connect one.</p>
        : !allowed ? <p className="label">Your role does not include the workcell. Ask an administrator for workcell access.</p>
        : <>
          <p className="label">Monitored devices take part in Spatial and experiments. Hardware power is managed on site.
            {!admin && " Platform administrators change what is monitored."}</p>
          {(admission.error || conflict) && <Banner tone="warn" action={<button className="btn sm" disabled={busy} onClick={participation.reset}>Reload device settings</button>}>
            {conflict ? "Another session changed device participation. Reload the saved settings to replace this draft." : admission.error}</Banner>}
          {!status.devices.length ? <PanelPending label="Reading device telemetry…" error={status.error} />
            : <ul className="lab-rows">{status.devices.map(row => <Row key={row.id} row={row} actions={<>
              {row.history && <button type="button" className="btn sm" onClick={() => setHistory({ id: row.history!, label: row.name })}>
                <Icon name="clock" size={14} />History</button>}
              {switchFor(row)}
            </>} />)}</ul>}
          {participation.dirty && <Banner tone="info" action={<>
            <button type="button" className="btn sm" disabled={busy} onClick={participation.reset}>Discard</button>
            <button type="button" className="btn sm primary" disabled={busy || conflict || !admission.current} onClick={save}>Save</button>
          </>}>Unsaved participation changes.</Banner>}
        </>}
    </section>
    {history && <DeviceHistory id={history.id} label={history.label} close={() => setHistory(null)} />}
  </div>;
}
