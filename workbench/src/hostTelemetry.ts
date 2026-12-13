import { useDeviceParticipation } from "./hardware/DeviceParticipation";
import { useEffect, useMemo, useState } from "react";
import { site } from "./site";
import { armPowerState } from "./spatial/monitorPresence";
import type { Metric } from "./data";

export type HostRole = "workcell" | "research";
export type DeviceStamp = {
  state: "online" | "offline" | "unknown" | "stale" | "disabled";
  last_observed_state?: string;
  last_observed_state_since?: number;
  state_since: number | null;
  last_seen: number | null;
  voltage_v?: number | null;
  /** Camera frames per second in the archive row of this observation. */
  capture_hz?: number | null;
  observed_at: number | null;
};
export type DeviceHistory = {
  devices: Record<string, DeviceStamp>;
  now: number;
  receivedMs: number;
  stale_s: number;
};
type Snapshot<T> = DeviceHistory & {
  interval_s: number;
  samples: T[];
  has_more: boolean;
};

/** Start with archived samples, then fetch only new timestamps. Losing a
 * connection leaves the last accepted observations available for inspection. */
export function useHostTelemetry<T extends { time: number }>(role: HostRole, statusOnly = false, before?: number, requested = true) {
  const {included, revision} = useDeviceParticipation();
  const liveRevision = role === "workcell" && before == null ? revision : null;
  const enabled = requested && (role !== "workcell" || before != null || included("workcell"));
  // The auth boundary remounts this hook on account, workspace or grant changes.
  // Within that boundary pausing a reader keeps its window and cursor together.
  const archive = useMemo(() => ({cursor: 0}), [role, statusOnly, before]);
  const [selection, select] = useState(archive);
  const [data, setData] = useState<Snapshot<T> | null>(null);
  const [error, setError] = useState("");
  if (selection !== archive) {
    select(archive);
    setData(null);
    setError("");
  }
  useEffect(() => {
    if (!enabled) return;
    let active = true, reading = false, resume = false, failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;
    const path = (role === "research" ? "/api/sim/telemetry" : "/api/telemetry");
    async function poll() {
      clearTimeout(timer);
      if (!active || reading || (before == null && document.hidden)) return;
      reading = true;
      controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), site.ui.request_timeout_ms);
      let more = false, success = false;
      try {
        const params = new URLSearchParams();
        // Older Onboard Computer releases store power in the sample, but omit it from the status-only map.
        // Read only the last two archive intervals to retrieve the matching observation.
        if (statusOnly && role === "workcell") params.set("seconds", String(2 * site.telemetry.interval_s));
        else if (statusOnly) params.set("status_only", "1");
        if (archive.cursor && !statusOnly) params.set("after", String(archive.cursor));
        if (before != null) params.set("before", String(before));
        const query = params.size ? "?" + params : "";
        const response = await fetch(path + query, {cache:"no-store", signal:controller.signal, priority:statusOnly ? "low" : "auto"});
        if (!response.ok) {
          if (active && [401, 403, 404, 410].includes(response.status)) {
            archive.cursor = 0;
            setData(null);
          }
          throw Error("Telemetry unavailable");
        }
        const snapshot: Snapshot<T> = await response.json();
        if (!active || (before == null && document.hidden)) return;
        // Older Onboard Computer releases persisted the publisher's online flag without checking
        // the time of the last six-joint reply. Correct current status on read.
        const lastRow = snapshot.samples.at(-1) as (T & Partial<Metric>) | undefined;
        for (const id of ["arm_A", "arm_B"] as const) {
          const arm = snapshot.devices[id];
          if (arm?.state !== "online") continue;
          const age = arm.last_seen == null || arm.observed_at == null ? Infinity : arm.observed_at - arm.last_seen;
          if (!(age >= 0 && age < site.arm_feedback_stale_s))
            snapshot.devices[id] = {...arm, state: "offline", state_since: null};
          else if (lastRow?.time === arm.observed_at)
            arm.voltage_v = lastRow.arms?.[id]?.voltage_v ?? null;
        }
        const camera = snapshot.devices.camera;
        if (camera?.state === "online" && lastRow?.time === camera.observed_at) camera.capture_hz = lastRow.rates ? lastRow.rates.capture ?? null : undefined;
        const receivedMs = performance.now();
        const newest = snapshot.samples.at(-1)?.time;
        const previousCursor = archive.cursor;
        if (newest != null) archive.cursor = Math.max(archive.cursor, newest);
        more = snapshot.has_more && archive.cursor > previousCursor;
        const cutoff = (before ?? snapshot.now) - site.telemetry.chart_window_s;
        success = true;
        setData(previous => {
          // A delayed publisher can replay a device reading while its new
          // archive rows still need accepting. Keep the newer device evidence.
          for (const [id, stamp] of Object.entries(snapshot.devices)) {
            const old = previous?.devices[id];
            if (old?.observed_at != null && stamp.observed_at != null && old.observed_at > stamp.observed_at) snapshot.devices[id] = old;
          }
          // A successful incremental request can have no new row. Carry only
          // evidence from the identical archive observation into that response.
          for (const id of ["arm_A", "arm_B", "camera"]) {
            const stamp = snapshot.devices[id], old = previous?.devices[id];
            if (stamp && old && stamp.observed_at === old.observed_at && stamp.voltage_v === undefined)
              stamp.voltage_v = old.voltage_v;
            if (stamp && old && stamp.observed_at === old.observed_at && stamp.capture_hz === undefined)
              stamp.capture_hz = old.capture_hz;
          }
          // Preserve the last accepted window on an empty delta, including during an outage.
          // Each measured timestamp, even when its value stays flat, extends the timeline once.
          const lastTime = previous?.samples.at(-1)?.time ?? -Infinity;
          const added = statusOnly ? [] : snapshot.samples.filter(row => row.time > lastTime && row.time >= cutoff);
          const prior = previous?.samples ?? [];
          const samples = added.length ? prior.filter(row => row.time >= cutoff).concat(added) : prior;
          if (previous && previous.samples === samples && previous.stale_s === snapshot.stale_s
              && previous.interval_s === snapshot.interval_s && previous.has_more === snapshot.has_more
              && JSON.stringify(previous.devices) === JSON.stringify(snapshot.devices)) return previous;
          return {...snapshot, receivedMs, samples};
        });
        setError("");
        failures = 0;
      } catch {
        failures++;
        if (active && (before != null || !document.hidden)) setError("Telemetry unavailable");
      } finally {
        clearTimeout(deadline);
        reading = false;
        if (active && (before != null || !document.hidden) && (before == null || !success || more)) {
          // An unavailable recorder is asked again less often, up to the shared retry ceiling.
          // A failed read is retried at twice the previous interval, up to the insights interval.
          timer = setTimeout(poll, more || resume ? 0 : failures
            ? Math.min(site.ui.insights_poll_ms, site.ui.telemetry_poll_ms * 2 ** Math.min(failures - 1, 5)) : site.ui.telemetry_poll_ms);
          resume = false;
        }
      }
    }
    void poll();
    // Both computers keep recording while the tab is hidden. Resume from the archive cursor on return.
    const visibility = () => {
      if (document.hidden) {
        clearTimeout(timer);
        controller?.abort();
      } else if (reading) {
        resume = true;
      } else {
        void poll();
      }
    };
    if (before == null) document.addEventListener("visibilitychange", visibility);
    return () => {
      active = false;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [archive, role, statusOnly, before, enabled, liveRevision]);
  // Freshness can expire without a new archive row or even a successful poll.
  // Wake just for a real deadline instead of republishing the snapshot on every failed read.
  useEffect(() => {
    if (!data || before != null || !enabled) return;
    const observed = Object.values(data.devices).flatMap(device => device.observed_at == null ? [] : [device.observed_at]);
    const lastSample = data.samples.at(-1)?.time;
    if (lastSample != null) observed.push(lastSample);
    const deadlines = observed.map(stamp => stamp + data.stale_s).filter(end => end >= data.now);
    if (!deadlines.length) return;
    const due = data.receivedMs + (Math.min(...deadlines) - data.now) * 1000;
    const timer = window.setTimeout(() => {
      const receivedMs = performance.now();
      setData(current => current !== data ? current : {
        ...data, now: data.now + (receivedMs - data.receivedMs) / 1000, receivedMs,
      });
    }, Math.max(0, Math.ceil(due - performance.now()) + 1));
    return () => window.clearTimeout(timer);
  }, [data, before, enabled]);
  const latest = data?.samples.at(-1);
  const age = data && latest ? data.now + (performance.now() - data.receivedMs) / 1000 - latest.time : Infinity;
  const fresh = enabled && !!data && !error && age >= 0 && age < data.stale_s && deviceState(data, role) === "Online";
  return {data, error, fresh};
}

export const NO_DATA = "Connected · no data";

/** The one rule every surface uses to name a device's state from its latest archive observation. */
export function deviceState(snapshot: DeviceHistory | null, id: string) {
  const stamp = snapshot?.devices[id];
  if (!snapshot || !stamp) return "Unknown";
  if (stamp.state === "disabled") return "Not monitored";
  if (stamp.observed_at == null) return "Unknown";
  const age = snapshot.now - stamp.observed_at + (performance.now() - snapshot.receivedMs) / 1000;
  if (stamp.state === "stale" || !(age >= 0 && age <= snapshot.stale_s)) return "Stale";
  if ((id === "arm_A" || id === "arm_B") && stamp.state === "online") return armPowerState(stamp.voltage_v);
  // The camera service answers, but this observation measured no capture: the Onboard Computer records empty
  // rates when the monitor's metrics are missing or stale, and a zero rate when no frame arrived.
  if (id === "camera" && stamp.state === "online" && stamp.capture_hz !== undefined && !((stamp.capture_hz ?? 0) > 0)) return NO_DATA;
  return stamp.state === "online" ? "Online" : stamp.state === "offline" ? "No signal" : "Unknown";
}

/** One color per state name, wherever it is shown. */
export function deviceTone(state: string): "success" | "warn" | "danger" | "neutral" {
  if (state === "Online") return "success";
  if (["No signal", "Not answering", "Voltage out of range", "Unavailable"].includes(state)) return "danger";
  if (["Not monitored", "Unknown", "Waiting for status", "Not linked", "Checking settings…", "Awaiting first report"].includes(state)) return "neutral";
  return "warn";
}

export type DeviceId = HostRole | "camera" | "arm_A" | "arm_B";
