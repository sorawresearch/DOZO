import type { RtxRow } from "../chartSpecs";
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { arms, joints, type Metric, type Monitor, usePoll } from "../data";
import { useDeviceParticipation } from "../hardware/DeviceParticipation";
import { currentMonitor, monitorClockReset, nextMonitorExpiryMs } from "./monitorPresence";
import { useHostTelemetry, type DeviceHistory } from "../hostTelemetry";
import { site } from "../site";
import { mergeSceneObservation, type SpatialCloudMemory } from "./sceneObservation";

// A tab has one monitor reader. Panels request the cadence they need; hiding the
// last panel leaves only the slower device notices, if the operator enabled them.
const Source = createContext<((interval: number) => () => void) | null>(null);
const CloudMemory = createContext<SpatialCloudMemory | null>(null);
const Observation = createContext<Monitor | null>(null);
const LastObservation = createContext<Monitor | null>(null);
const CameraOnline = createContext(false);
const ReadStatus = createContext({pending: true, denied: false, error: ""});

// The live packet gates actions. This second projection contains display-only
// evidence from the same signed-in workspace and keeps the original pose timestamp.
function lastMeasurements(previous: Monitor | null, packet: Monitor): Monitor {
  const retained = {...packet.arms};
  for (const id of arms) {
    const arm = packet.arms[id];
    const at = arm.received_at ?? (typeof arm.age_s === "number" && arm.age_s >= 0
      ? packet.updated_unix_s - arm.age_s : undefined);
    const old = previous?.arms[id];
    const confirmedOfflinePose = typeof arm.received_at === "number" && arm.received_at > 0 &&
      arm.received_at <= packet.updated_unix_s + 0.001;
    if (joints.every(joint => Number.isFinite(arm.sample?.[joint])) && (arm.online || confirmedOfflinePose) &&
        (at == null || old?.received_at == null || at >= old.received_at)) {
      retained[id] = {...arm, received_at:at ?? packet.updated_unix_s};
    } else {
      retained[id] = {...arm, sample:old?.sample ?? null, received_at:old?.received_at ?? null};
    }
  }
  return {...packet, arms:retained, camera:{...previous?.camera, ...packet.camera}, metrics:packet.metrics ?? previous?.metrics,
    scene:mergeSceneObservation(previous?.scene, packet.scene)};
}

export function MonitorProvider({children}: {children: ReactNode}) {
  const admission = useDeviceParticipation();
  const hasSensors = admission.included("camera") || admission.included("arm_A") || admission.included("arm_B");
  const readers = useRef(new Map<symbol, number>());
  const cloud = useRef<SpatialCloudMemory["current"]>(null);
  const [interval, setIntervalMs] = useState(0);
  const subscribe = useCallback((cadence: number) => {
    const id = Symbol();
    const update = () => setIntervalMs(readers.current.size ? Math.min(...readers.current.values()) : 0);
    readers.current.set(id, cadence);
    update();
    return () => { readers.current.delete(id); update(); };
  }, []);
  const {data, error, accessDenied: monitorDenied} = usePoll<Monitor>("/api/monitor", interval, admission.revision ?? 0, true, {enabled: hasSensors && interval > 0, maxRetryMs: site.ui.tasks_poll_ms});
  const accessDenied = admission.accessDenied || monitorDenied;
  const {reload, revision} = admission;
  // Another computer can change the policy between our configuration reads.
  useEffect(() => {
    if (data?.admission_revision != null && revision != null && data.admission_revision > revision) reload();
  }, [data?.admission_revision, revision, reload]);
  const [observations, setObservations] = useState<{input: Monitor | null; accepted: Monitor | null; display: Monitor | null}>({input:null, accepted:null, display:null});
  const matchesRevision = (packet: Monitor | null) => packet?.admission_revision === undefined || packet.admission_revision === admission.revision;
  if (observations.input !== data && matchesRevision(data)) {
    if (!data) setObservations({input:null, accepted:null, display:null});
    else if (observations.accepted && data.updated_unix_s < observations.accepted.updated_unix_s) {
      if (monitorClockReset(observations.accepted, data)) {
        cloud.current = null;
        setObservations({input:data, accepted:data, display:lastMeasurements(null, data)});
      } else setObservations({...observations, input:data});
    }
    else setObservations({input:data, accepted:data, display:lastMeasurements(observations.display, data)});
  }
  if (accessDenied || (!data && error)) cloud.current = null;
  const accepted = hasSensors && matchesRevision(observations.accepted) ? observations.accepted : null;
  const [tick, expire] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const until = nextMonitorExpiryMs(accepted);
    if (until === null) return;
    const timer = window.setTimeout(expire, until);
    return () => window.clearTimeout(timer);
  }, [accepted, tick]);
  const monitor = currentMonitor(accepted);
  const pending = !admission.ready || (hasSensors && !accepted && !error);
  const status = useMemo(() => ({pending, denied: accessDenied, error}), [pending, accessDenied, error]);
  return <Source.Provider value={subscribe}><CloudMemory.Provider value={cloud}><ReadStatus.Provider value={status}>
    <LastObservation.Provider value={admission.ready ? observations.display : null}><Observation.Provider value={monitor}><CameraOnline.Provider value={admission.included("camera") && !!monitor?.camera.online}>
      {children}
    </CameraOnline.Provider></Observation.Provider></LastObservation.Provider>
  </ReadStatus.Provider></CloudMemory.Provider></Source.Provider>;
}

export function useMonitorInterest(interval: number | null) {
  const subscribe = useContext(Source);
  useEffect(() => interval ? subscribe?.(interval) : undefined, [subscribe, interval]);
}
export function useMonitorReading(interval: number | null = site.ui.monitor_poll_ms) {
  useMonitorInterest(interval);
  return useContext(Observation);
}
export function useCameraConnection() {
  const {included} = useDeviceParticipation();
  useMonitorInterest(included("camera") ? site.ui.monitor_poll_ms : null);
  return useContext(CameraOnline);
}
export const useSpatialCloudMemory = () => useContext(CloudMemory);
export const useLastObservation = () => useContext(LastObservation);
export const useMonitorReadStatus = () => useContext(ReadStatus);

const noSamples: Metric[] = [];
const Samples = createContext(noSamples);
const History = createContext<DeviceHistory | null>(null);
const HostLive = createContext(false);
const HistoryInterest = createContext<(() => () => void) | null>(null);
const noResearchSamples: RtxRow[] = [];
const ResearchSamples = createContext(noResearchSamples);
const ResearchLive = createContext(false);
const ResearchInterest = createContext<(() => () => void) | null>(null);
// A failed telemetry read, so a chart says the recorder is unavailable instead of waiting.
const ResearchError = createContext("");
const HostError = createContext("");

function ResearchHistoryProvider({children}: {children: ReactNode}) {
  const [readers, setReaders] = useState(0);
  const subscribe = useCallback(() => {
    setReaders(count => count + 1);
    return () => setReaders(count => count - 1);
  }, []);
  const {data, fresh, error} = useHostTelemetry<RtxRow>("research", false, undefined, readers > 0);
  return <ResearchInterest.Provider value={subscribe}><ResearchSamples.Provider value={data?.samples ?? noResearchSamples}>
    <ResearchError.Provider value={error}><ResearchLive.Provider value={fresh}>{children}</ResearchLive.Provider></ResearchError.Provider>
  </ResearchSamples.Provider></ResearchInterest.Provider>;
}

export function useResearchArchive() {
  const subscribe = useContext(ResearchInterest);
  useEffect(() => subscribe?.(), [subscribe]);
  return {rows:useContext(ResearchSamples), live:useContext(ResearchLive), error:useContext(ResearchError)};
}

export function HistoryProvider({children}: {children: ReactNode}) {
  const [readers, setReaders] = useState(0);
  const subscribe = useCallback(() => {
    setReaders(count => count + 1);
    return () => setReaders(count => count - 1);
  }, []);
  const {data, fresh, error} = useHostTelemetry<Metric>("workcell", false, undefined, readers > 0);
  return <HistoryInterest.Provider value={subscribe}><History.Provider value={data}>
    <Samples.Provider value={data?.samples ?? noSamples}><HostError.Provider value={error}>
      <HostLive.Provider value={fresh}><ResearchHistoryProvider>{children}</ResearchHistoryProvider></HostLive.Provider>
    </HostError.Provider></Samples.Provider>
  </History.Provider></HistoryInterest.Provider>;
}
function useArchive() {
  const subscribe = useContext(HistoryInterest);
  useEffect(() => subscribe?.(), [subscribe]);
}
export function useSamples() { useArchive(); return useContext(Samples); }
export function useDeviceHistory() { useArchive(); return useContext(History); }
export const useHostLive = () => useContext(HostLive);
export const useHostError = () => useContext(HostError);
