import { usePoll } from "../data";
import { site } from "../site";
import { Banner, Dialog } from "../ui";
import "./hardware.css";

export const observationsPath = "/api/hardware/observations";
type Reading = {
  device: string; name: string; source: string; state: "fresh" | "stale" | "awaiting" | "excluded";
  age_s: number | null; expires_at: number | null; received_at: number | null; publisher: string | null;
  sample: {sampled_at: number; frame: string; ttl_s: number; measurements: Record<string, {unit: string; value: number | number[]}>} | null;
};
export function useExternalReadings(enabled: boolean, revision = 0) {
  return usePoll<{observations: Reading[]}>(enabled ? observationsPath : null, site.ui.telemetry_poll_ms, revision);
}

export function ExternalReadings({rows, error, delayed}: {rows: Reading[] | undefined; error: string | null; delayed?: boolean}) {
  return <section aria-label="External observations">
    {(error || delayed) && <Banner tone="warn">{rows ? "Showing the last observed samples." : error}</Banner>}
    {!rows?.length && !error && <p className="label">{rows ? "No external devices are bound in this workcell." : "Loading external observations…"}</p>}
    {rows?.map(row => <details className="hardware-observation" key={row.device}>
      <summary><strong>{row.name}</strong> · {(error || delayed) ? "Last observed" : row.state === "excluded" ? "Not monitored" : row.state === "fresh" ? "Receiving samples" : row.state === "stale" ? "Expired" : "Awaiting sample"}</summary>
      <code>{observationsPath}/{row.device}</code>
      <p>Source <code>{row.source}</code></p>
      {row.sample && <>
        <p>Sampled {new Date(row.sample.sampled_at * 1000).toLocaleString()} · {row.age_s?.toFixed(1)} s old · Frame {row.sample.frame}</p>
        <p>Expires {new Date(row.expires_at! * 1000).toLocaleTimeString()} · TTL {row.sample.ttl_s} s</p>
        <dl>{Object.entries(row.sample.measurements).map(([name, reading]) => <div key={name}>
          <dt>{name}</dt><dd>{Array.isArray(reading.value) ? "[" + reading.value.join(", ") + "]" : reading.value} {reading.unit}</dd>
        </div>)}</dl>
      </>}
    </details>)}
  </section>;
}

export default function ExternalObservationDialog({close}: {close: () => void}) {
  const {data, error, delayed} = useExternalReadings(true);
  return <Dialog open wide title="External sensors" icon="chip" onClose={close}>
    <ExternalReadings rows={data?.observations} error={error} delayed={delayed}/>
  </Dialog>;
}
