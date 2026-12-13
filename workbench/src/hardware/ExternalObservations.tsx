// External observations: the latest sample each external publisher posted for a device bound to `external:<source>`,
// read from /api/hardware/observations (web/hardware_observations.py, workcell view required). The Integrations
// page's Hardware telemetry tab shows them.
import { usePoll } from "../data";
import { site, siteLabels } from "../site";
import { Banner, Time } from "../ui";
import { statusHref } from "./libraryApi";
import "./hardware.css";

/** The observations endpoint. GET lists every external binding; a publisher POSTs a sample to `<path>/<device>`. */
export const observationsPath = "/api/hardware/observations";
// One external binding. Times are seconds since the epoch and `age_s` is the sample's age when the server answered.
// `state` is "excluded" when monitoring is off for the device or the Onboard Computer, "awaiting" before a sample
// newer than the current monitoring selection, then "fresh" until `expires_at` (sampled_at + ttl_s) and "stale" after.
type Reading = {
  device: string; name: string; source: string; state: "fresh" | "stale" | "awaiting" | "excluded";
  age_s: number | null; expires_at: number | null; received_at: number | null; publisher: string | null;
  sample: {sampled_at: number; frame: string; ttl_s: number; measurements: Record<string, {unit: string; value: number | number[]}>} | null;
};
/**
 * Poll the external observations at the telemetry cadence while `enabled`. A changed `revision` forces a re-read.
 */
export function useExternalReadings(enabled: boolean, revision = 0) {
  return usePoll<{observations: Reading[]}>(enabled ? observationsPath : null, site.ui.telemetry_poll_ms, revision);
}

/**
 * The list of external bindings, one disclosure per device with its endpoint, source, latest sample and measurements.
 * While the read fails or is delayed, the last rows stay and every state reads "Last observed".
 * @param props.rows The readings, or undefined before the first read answers.
 * @param props.error The read error, or null.
 * @param props.delayed The last read is late, so the rows may be out of date.
 */
export function ExternalReadings({rows, error, delayed}: {rows: Reading[] | undefined; error: string | null; delayed?: boolean}) {
  return <section aria-label="External observations">
    <p className="label">Devices bound to an external publisher. Devices observed through the {siteLabels.workcell}, its arms and camera, or USB presence
      are on <a href={statusHref()}>Hardware → Status</a>.</p>
    {(error || delayed) && <Banner tone="warn">{rows ? "Showing the last observed samples." : error}</Banner>}
    {!rows?.length && !error && <p className="label">{rows ? "No device is bound to an external publisher." : "Loading external observations…"}</p>}
    {rows?.map(row => <details className="hardware-observation" key={row.device}>
      <summary><strong>{row.name}</strong> · {(error || delayed) ? "Last observed" : row.state === "excluded" ? "Not monitored" : row.state === "fresh" ? "Receiving samples" : row.state === "stale" ? "Expired" : "Awaiting sample"}</summary>
      <code>{observationsPath}/{row.device}</code>
      <p>Source <code>{row.source}</code></p>
      {row.sample && <>
        <p>Sampled <Time at={row.sample.sampled_at} style="seconds" /> · {row.age_s?.toFixed(1)} s old · Frame {row.sample.frame}</p>
        <p>Expires <Time at={row.expires_at} style="time-seconds" /> · TTL {row.sample.ttl_s} s</p>
        <dl>{Object.entries(row.sample.measurements).map(([name, reading]) => <div key={name}>
          <dt>{name}</dt><dd>{Array.isArray(reading.value) ? "[" + reading.value.join(", ") + "]" : reading.value} {reading.unit}</dd>
        </div>)}</dl>
      </>}
    </details>)}
  </section>;
}
