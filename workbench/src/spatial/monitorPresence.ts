// Device and monitor timestamps come from the Onboard Computer. Browser wall time can differ,
// even when a request over the lab network succeeds.
import { site } from "../site";
import type { Arm, Monitor } from "../data";

const sourceClocks = new WeakMap<object, { sourceSeconds: number; receivedMs: number }>();

export function rememberMonitorClock(packet: object, date: string | null) {
  const seconds = date ? Date.parse(date) / 1000 : NaN;
  sourceClocks.set(packet, {
    sourceSeconds: Number.isFinite(seconds) ? seconds : Date.now() / 1000,
    receivedMs: performance.now(),
  });
}

function sourceNow(packet: Monitor) {
  const clock = sourceClocks.get(packet);
  return clock ? clock.sourceSeconds + (performance.now() - clock.receivedMs) / 1000 : Date.now() / 1000;
}

// An old response must not move a value backwards. If the publisher's own
// clock moved behind our accepted timestamp, start a new observation sequence.
export function monitorClockReset(previous: Monitor, next: Monitor) {
  return previous.updated_unix_s > sourceNow(next) + 1 && monitorIsFresh(next);
}

export function monitorIsFresh(packet: Monitor | null) {
  if (!packet) return false;
  const age = sourceNow(packet) - packet.updated_unix_s;
  // The upstream HTTP Date header has one-second precision.
  return age >= -1 && age < site.ui.monitor_stale_s;
}

// Wake at the next status transition even when telemetry stops, using the source clock.
export function nextMonitorExpiryMs(packet: Monitor | null): number | null {
  if (!packet) return null;
  const now = sourceNow(packet);
  const deadlines = [packet.updated_unix_s - 1, packet.updated_unix_s + site.ui.monitor_stale_s];
  for (const arm of Object.values(packet.arms)) {
    const at = feedbackTime(arm, packet.updated_unix_s);
    if (arm.online && at <= packet.updated_unix_s + 0.001) {
      deadlines.push(at - 1, at + site.arm_feedback_stale_s);
    }
  }
  const next = Math.min(...deadlines.filter(t => t > now));
  return Number.isFinite(next) ? Math.max(1, Math.ceil((next - now) * 1000)) : null;
}

function feedbackTime(arm: Arm, stamp: number) {
  return typeof arm.received_at === "number" ? arm.received_at
    : typeof arm.age_s === "number" && arm.age_s >= 0 ? stamp - arm.age_s : NaN;
}

function feedbackIsFresh(arm: Arm, stamp: number, now: number) {
  if (!arm.online) return false;
  const at = feedbackTime(arm, stamp);
  return at <= stamp + 0.001 && now - at >= -1 && now - at < site.arm_feedback_stale_s;
}

// Waveshare specifies a 7–12.6 V supply for RoArm-M3. A USB-powered
// controller can reply to T=105 even with the servo supply disconnected.
export function armPowerState(volts: number | null | undefined) {
  if (volts == null || !Number.isFinite(volts) || volts < 0) return "Power unverified";
  if (volts === 0) return "Controller only";
  const [minimum, maximum] = site.arm_supply_voltage_range_v;
  if (volts < minimum || volts > maximum) return "Voltage out of range";
  return "Online";
}

export function packetVoltage(arm: Arm | undefined) {
  const value = arm?.sample?.v;
  return arm?.online && typeof value === "number" && Number.isFinite(value) ? value / 100 : null;
}

type Correction = { flags: number; monitor: Monitor };
const corrected = new WeakMap<Monitor, Correction>();

export function currentMonitor(packet: Monitor | null): Monitor | null {
  if (!packet || !monitorIsFresh(packet)) return null;
  const now = sourceNow(packet);
  const a = feedbackIsFresh(packet.arms.arm_A, packet.updated_unix_s, now);
  const b = feedbackIsFresh(packet.arms.arm_B, packet.updated_unix_s, now);
  if (packet.arms.arm_A.online === a && packet.arms.arm_B.online === b) return packet;
  const flags = Number(a) + 2 * Number(b);
  const previous = corrected.get(packet);
  if (previous?.flags === flags) return previous.monitor;
  const arms = {arm_A: {...packet.arms.arm_A, online: a}, arm_B: {...packet.arms.arm_B, online: b}};
  const monitor = {...packet, arms};
  const clock = sourceClocks.get(packet);
  if (clock) sourceClocks.set(monitor, clock);
  corrected.set(packet, {flags, monitor});
  return monitor;
}
