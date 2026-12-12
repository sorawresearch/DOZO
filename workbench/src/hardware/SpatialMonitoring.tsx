import { configuredDevices, siteLabels, workcellConfigured } from "../site";
import { useMemo } from "react";
import { charts, rtxMetrics } from "../chartSpecs";
import { Select } from "../ui/Select";
import { useDeviceParticipation, useInstanceReadings, matchingReading, monitoredState } from "./DeviceParticipation";

export const onboardMetrics = ["utilization", "cpu", "gpu", "memory", "network", "disk", "storage", "thermal", "clock", "capacity", "busy"];
const cameraMetrics = ["camera", "depth", "cloud", "gaps", "camera-age"];
const armMetrics = (arm:string) => [arm, arm + "-feedback", arm + "-voltage", arm + "-age"];
const archiveNames = Object.fromEntries(Object.entries(charts).map(([id,spec]) => [id, spec.name]));
for (const [id, spec] of Object.entries(rtxMetrics)) archiveNames["rtx-" + id] = id === "utilization" ? spec.name : siteLabels.research + " " + spec.name;
export const spatialMetricNames = archiveNames;
const researchMetrics = Object.keys(rtxMetrics).map(id => "rtx-" + id);
const combinedMetrics = ["age", "feedback", "voltage"];
const devicePrefix = "device-";
export const isDevicePanel = (id:string) => /^plot-device-[a-z][a-z0-9_-]{0,47}$/.test(id);
export const instanceForMetric = (metric:string) => metric.startsWith(devicePrefix) ? metric.slice(devicePrefix.length) : null;

type Source = {id:string; label:string; metrics:string[]};
export function useMonitoringSources() {
  const {instances} = useDeviceParticipation();
  return useMemo(() => {
    // The Simulation Computer comes first; workcell sources exist only when the site profile configures them.
    const sources: Source[] = [
      {id:"research", label:siteLabels.research, metrics:researchMetrics},
      ...([
        {id:"workcell", label:siteLabels.workcell, metrics:onboardMetrics},
        {id:"camera", label:siteLabels.camera, metrics:cameraMetrics},
        {id:"arm_A", label:siteLabels.arm_A, metrics:armMetrics("arm_A")},
        {id:"arm_B", label:siteLabels.arm_B, metrics:armMetrics("arm_B")},
      ] as Source[]).filter(source => configuredDevices[source.id as keyof typeof configuredDevices]),
    ];
    const names = {...archiveNames};
    for (const instance of workcellConfigured ? instances : []) {
      const metric = devicePrefix + instance.id;
      names[metric] = instance.name + " readings";
      const source = sources.find(item => item.id === instance.observation);
      if (source) {
        if (source.id !== "research" && source.id !== "workcell") source.label = instance.name;
        source.metrics = source.metrics.concat(metric);
      } else {
        sources.push({id:"instance-" + instance.id, label:instance.name, metrics:[metric]});
      }
    }
    return {sources, names};
  }, [instances]);
}
export type MonitoringCatalog = ReturnType<typeof useMonitoringSources>;

export function DeviceSelect({catalog, value, label, onChange}: {
  catalog:MonitoringCatalog; value:string; label:string; onChange:(value:string) => void;
}) {
  return <Select aria-label={label} value={value} onValueChange={onChange}>
    <option value="all">All devices</option>
    {catalog.sources.map(source => <option key={source.id} value={source.id}>{source.label}</option>)}
  </Select>;
}

/** The menu and Instruments use the same inventory and source-specific chart IDs. */
export function metricGroups(catalog:MonitoringCatalog, sourceId:string) {
  const source = catalog.sources.find(row => row.id === sourceId);
  if (source) return [{name:source.label, metrics:source.metrics}];
  const instanceMetrics = Object.keys(catalog.names).filter(id => instanceForMetric(id) !== null);
  const has = (id:string) => catalog.sources.some(row => row.id === id);
  const peripherals = catalog.sources.filter(row => row.id === "camera" || row.id === "arm_A" || row.id === "arm_B");
  return [
    {name:siteLabels.research, metrics:researchMetrics},
    ...(has("workcell") ? [{name:siteLabels.workcell + " telemetry", metrics:onboardMetrics}] : []),
    ...peripherals.map(row => ({name:row.label, metrics:row.id === "camera" ? cameraMetrics : armMetrics(row.id)})),
    ...(peripherals.length ? [{name:"Sensors & motion", metrics:combinedMetrics}] : []),
    ...(instanceMetrics.length ? [{name:"Registered hardware", metrics:instanceMetrics}] : []),
  ];
}

export function InstanceMeasurements({id}: {id:string}) {
  const policy = useDeviceParticipation();
  const instance = policy.instances.find(device => device.id === id);
  const readings = useInstanceReadings(!!instance);
  if (!instance) return <p className="monitor-message" role="status">{policy.ready ? "Device is no longer registered." : "Loading registered device…"}</p>;
  const row = matchingReading(instance, readings.data?.instances.find(entry => entry.id === id));
  const delayed = readings.delayed || !!readings.error || readings.data?.revision !== policy.revision;
  const status = monitoredState(row,policy.included(instance.key),delayed);
  const sample = row?.sample;
  return <section className="health device-measurements" aria-label={instance.name + " readings"} data-device-reading={id}>
    <dl className="health-list">
      <div><dt>Device</dt><dd>{instance.name}</dd></div>
      <div><dt>Monitoring</dt><dd>{status}</dd></div>
      {!sample && row?.last_seen != null && <div><dt>Last seen</dt><dd><time dateTime={new Date(row.last_seen*1000).toISOString()}>{new Date(row.last_seen*1000).toLocaleString()}</time></dd></div>}
      {sample && <>
        <div><dt>Last sample</dt><dd><time dateTime={new Date(sample.sampled_at*1000).toISOString()}>{new Date(sample.sampled_at*1000).toLocaleString()}</time></dd></div>
        <div><dt>Frame</dt><dd>{sample.frame}</dd></div>
      </>}
      {Object.entries(sample?.measurements ?? {}).map(([key, channel]) =>
        <div key={key}><dt>{key}</dt><dd>{Array.isArray(channel.value) ? channel.value.join(", ") : channel.value} {channel.unit}</dd></div>)}
    </dl>
    {!sample && <p className="monitor-message">{instance.observation?.startsWith("usb:")
      ? "USB discovery reports presence only."
      : instance.observation?.startsWith("external:") ? "No published measurements yet."
      : instance.observation ? "Connection status from the bound source." : "No observation source is bound."}</p>}
  </section>;
}
