// The sidebar with its hardware status footer and the Hardware status popover. Machine and device rows come from the
// shared lab status (hardware/labStatus.tsx: each machine's compute report and the Onboard Computer's telemetry
// archive), read only while the footer is visible or the popover is open. main.tsx renders it as the navigation of
// the signed-in shell; for an account that may not see the workcell it is the plain AppNav.
import { useWorkcellAccess } from "../auth";
import { useEffect, useState } from "react";
import { AppNav, DeviceLine } from "./AppNav";
import { Icon, type IconName } from "./Icon";
import { Time } from "./time";
import { usePhone } from "./usePhone";
import { deviceTone } from "../hostTelemetry";
import { DeviceBadge, useLabStatus, type StatusRow } from "../hardware/labStatus";
import { statusHref } from "../hardware/libraryApi";
import { type RouteId } from "../routes";

/** A device time with its label: "Last seen 2026-12-13 10:24:07 UTC".
 *  `at` is in seconds since the epoch; a missing time reads "Last seen —". The time follows Settings → Time zone.
 *  Used here, on Hardware → Status and in the Instruments Status tab (Health in main.tsx). */
export function Stamp({label, at}: {label: string; at?: number | null}) {
  return <span>{label} <Time at={at} style="seconds" /></span>;
}

// The status dot classes of the sidebar lines (shell.css), mapped from the same state tones as DeviceBadge.
type Tone = "ok" | "bad" | "warn" | "unknown";
const lineTone = (state: string): Tone => ({ success: "ok", danger: "bad", warn: "warn", neutral: "unknown" } as const)[deviceTone(state)];
const rowIcon = (row: StatusRow): IconName => row.kind === "machine" || row.id === "workcell" ? "chip" : row.id === "camera" ? "depth" : row.id.startsWith("arm_") ? "arm" : "signal";

/**
 * The sidebar's hardware status summary and its short popover. Hardware → Status lists the same rows in full.
 *
 * The footer has one line per machine and for the workcell, then, when the site has devices besides the workcell,
 * "Camera & arms" with the count of monitored devices online ("2/3 online"), or why there is no count: Not
 * monitored, Stale or Unknown. On a phone every line
 * shows; the expanded desktop sidebar shows only a dot in the least healthy line's color with "Hardware", and the
 * collapsed sidebar only the chip icon. The footer's accessible name always reads every line.
 *
 * On a desktop the footer is a button that opens the popover above it (aria-expanded, aria-controls). Escape, the
 * scrim, the Close button and the "Open Hardware status" link close it, and so does a switch to the phone layout.
 * On a phone, where there is no room above the menu, the footer is a link to Hardware → Status.
 *
 * @param active The current page, for the sidebar's current row.
 */
export function ConnectedNav({active}: {active: RouteId | null}) {
  const allowed = useWorkcellAccess();
  const phone = usePhone();
  const [open, setOpen] = useState(false);
  // The menu opens 8px above the button that opened it, wherever the sidebar footer sits.
  const [above, setAbove] = useState(0);
  const [footerVisible, setFooterVisible] = useState(false);
  const status = useLabStatus(allowed && (footerVisible || open));
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);
  useEffect(() => { if (phone) setOpen(false); }, [phone]);
  if (!allowed) return <AppNav active={active}/>;
  const rows = [...status.machines, ...status.devices];
  // The devices counted on the "Camera & arms" line: everything but the workcell itself, and only those monitored.
  const peripherals = status.devices.filter(row => row.id !== "workcell" && row.state !== "Not monitored");
  const online = peripherals.filter(row => row.state === "Online").length;
  // A count needs current observations. Without any, the line says why there is none.
  const observed = peripherals.some(row => !["Unknown", "Stale", "Waiting for status"].includes(row.state));
  const tally = !peripherals.length ? "Not monitored" : observed ? `${online}/${peripherals.length} online`
    : peripherals.some(row => row.state === "Stale") ? "Stale" : "Unknown";
  const lines: [string, string, Tone, string][] = [
    ...[...status.machines, ...status.devices.filter(row => row.id === "workcell")].map((row): [string, string, Tone, string] => [row.name, row.state, lineTone(row.state), row.id]),
    ...(status.devices.length > 1 ? [["Camera & arms", tally,
      !peripherals.length || !observed ? "unknown" : online === peripherals.length ? "ok" : peripherals.some(row => lineTone(row.state) === "bad") ? "bad" : "warn", "peripherals"] as [string, string, Tone, string]] : []),
  ];
  // The desktop sidebar shows one line, the least healthy of them; the button's accessible name carries every line.
  const worst = (["bad", "warn", "unknown", "ok"] as const).find((tone) => lines.some((line) => line[2] === tone)) ?? "unknown";
  const label = "Hardware status: " + lines.map(([name, value]) => name + " " + value).join(", ");
  const summary = <>
    <span className="visually-hidden">Hardware status</span>
    <Icon name="chip" size={18} className="device-shortcut" />
    {lines.map(([name, value, tone, id]) => <DeviceLine key={id} label={name} value={value} tone={tone} />)}
    <span className="device-summary" aria-hidden="true"><i className={worst} /><span>Hardware</span></span>
  </>;
  // A phone has no room for a popover above the menu. Its summary opens Hardware status directly.
  const footer = phone ? <a className="device-card" href={statusHref()} aria-label={label}>{summary}</a>
    : <button className="device-card" title="Hardware status" aria-label={label} aria-expanded={open} aria-controls="devices"
      // Anchor the popover's bottom 8px above the button's top edge, measured from the bottom of the window.
      onClick={(event) => { setAbove(innerHeight - event.currentTarget.getBoundingClientRect().top + 8); setOpen(!open); }}>{summary}</button>;
  return <>
    <AppNav active={active} onFooterVisibility={setFooterVisible} footer={footer} />
    {open && <>
      <div className="menu-scrim device-scrim" onClick={() => setOpen(false)} />
      <section className="device-popover" id="devices" aria-label="Hardware status" style={{ bottom: above, maxHeight: `calc(100dvh - ${above + 16}px)` }}>
        <header><h2>Hardware status</h2><button className="icon-btn" aria-label="Close hardware status" onClick={() => setOpen(false)}><Icon name="close" size={14}/></button></header>
        {status.error && !rows.length && <p className="label device-note">{status.error}</p>}
        {rows.map(row => <div className="device-row" key={row.id}>
          <Icon name={rowIcon(row)} size={16}/>
          <div><b>{row.name}</b>
            <small><Stamp label={row.kind === "machine" ? "Last report" : "Last seen"} at={row.lastSeen}/></small>
          </div>
          <DeviceBadge state={row.state} />
        </div>)}
        <div className="device-actions">
          <a href={statusHref()} onClick={() => setOpen(false)}>Open Hardware status</a>
        </div>
      </section>
    </>}
  </>;
}
