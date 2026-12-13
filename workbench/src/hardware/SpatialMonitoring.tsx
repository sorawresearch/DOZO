// The monitoring catalog: which telemetry charts exist for each computer and device, and their names. Sources come
// from the site profile's configured streams and the registered units in the device participation settings. The
// Monitoring page, Spatial's instruments and the dock panels in main.tsx share it, so a metric ID means the same
// chart everywhere.
import { configuredDevices, siteLabels, workcellConfigured } from "../site";
import { useMemo } from "react";
import { charts, rtxMetrics } from "../chartSpecs";
import { Select } from "../ui/Select";
import { Time } from "../ui";
import { useDeviceParticipation, useInstanceReadings, matchingReading, monitoredState } from "./DeviceParticipation";

/** The chart IDs of the Onboard Computer's own telemetry, in menu order. */
export const onboardMetrics = ["utilization", "cpu", "gpu", "memory", "network", "disk", "storage", "thermal", "clock", "capacity", "busy"];
const cameraMetrics = ["camera", "depth", "cloud", "gaps", "camera-age"];
const armMetrics = (arm:string) => [arm, arm + "-feedback", arm + "-voltage", arm + "-age"];
// Simulation Computer charts take an "rtx-" prefix and the computer's label, except Utilization, which keeps its name.
const archiveNames = Object.fromEntries(Object.entries(charts).map(([id,spec]) => [id, spec.name]));
for (const [id, spec] of Object.entries(rtxMetrics)) archiveNames["rtx-" + id] = id === "utilization" ? spec.name : siteLabels.research + " " + spec.name;
/** The display name of every archived metric ID, Onboard Computer and Simulation Computer alike. */
export const spatialMetricNames = archiveNames;
const researchMetrics = Object.keys(rtxMetrics).map(id => "rtx-" + id);
// Charts that plot the camera and arms together (sample age) or both arms together (feedback rate, supply voltage).
const combinedMetrics = ["age", "feedback", "voltage"];
// A registered unit's readings use the metric ID "device-<instance id>".
const devicePrefix = "device-";
/** Whether a dock panel ID ("plot-device-<id>") shows a registered unit's readings; the ID follows the inventory ID rule. */
export const isDevicePanel = (id:string) => /^plot-device-[a-z][a-z0-9_-]{0,47}$/.test(id);
/** The registered unit a "device-<id>" metric belongs to, or null for any other metric. */
export const instanceForMetric = (metric:string) => metric.startsWith(devicePrefix) ? metric.slice(devicePrefix.length) : null;

type Source = {id:string; label:string; metrics:string[]};
/**
 * The monitoring sources in menu order: the Simulation Computer, the built-in workcell streams the site profile
 * configures, then each registered unit. A unit on a built-in stream adds its readings to that stream; any other
 * unit becomes its own source "instance-<id>". Units are listed only when a workcell is configured. `names` maps every
 * metric ID, including "device-<id>", to its display name. Recomputed when the registered units change.
 */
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
        // A unit on a shared stream adds its readings. The stream keeps its own name.
        source.metrics = source.metrics.concat(metric);
      } else {
        sources.push({id:"instance-" + instance.id, label:instance.name, metrics:[metric]});
      }
    }
    return {sources, names};
  }, [instances]);
}
/** The sources and metric names `useMonitoringSources` returns. */
export type MonitoringCatalog = ReturnType<typeof useMonitoringSources>;

/**
 * The monitoring source picker: "all" or one source ID from the catalog.
 * @param props.label The accessible name, which tells the Monitoring page, instruments and panel pickers apart.
 */
export function DeviceSelect({catalog, value, label, onChange}: {
  catalog:MonitoringCatalog; value:string; label:string; onChange:(value:string) => void;
}) {
  return <Select aria-label={label} value={value} onValueChange={onChange}>
    <option value="all">All machines and devices</option>
    {catalog.sources.map(source => <option key={source.id} value={source.id}>{source.label}</option>)}
  </Select>;
}

/**
 * The menu and Instruments use the same inventory and source-specific chart IDs. A known source ID yields that
 * source's metrics as one group. Any other value, such as "all", yields every group: the Simulation Computer, the
 * Onboard Computer's telemetry, each configured camera or arm, their combined charts, then the registered units.
 */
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

/**
 * A registered unit's latest reading for its dock panel: monitoring state, last sample time and frame, and each
 * measurement with its unit. It subscribes to the shared /api/hardware/instances poll while the unit is registered.
 * @param props.id The registered unit's inventory ID.
 */
export function InstanceMeasurements({id}: {id:string}) {
  const policy = useDeviceParticipation();
  const instance = policy.instances.find(device => device.id === id);
  const readings = useInstanceReadings(!!instance);
  if (!instance) return <p className="monitor-message" role="status">{policy.ready ? "Device is no longer registered." : "Loading registered device…"}</p>;
  // Ignore a reading taken for another binding, and treat readings from other participation settings as delayed.
  const row = matchingReading(instance, readings.data?.instances.find(entry => entry.id === id));
  const delayed = readings.delayed || !!readings.error || readings.data?.revision !== policy.revision;
  const status = monitoredState(row,policy.included(instance.key),delayed);
  const sample = row?.sample;
  return <section className="health device-measurements" aria-label={instance.name + " readings"} data-device-reading={id}>
    <dl className="health-list">
      <div><dt>Device</dt><dd>{instance.name}</dd></div>
      <div><dt>Monitoring</dt><dd>{status}</dd></div>
      {!sample && row?.last_seen != null && <div><dt>Last seen</dt><dd><Time at={row.last_seen} style="seconds" /></dd></div>}
      {sample && <>
        <div><dt>Last sample</dt><dd><Time at={sample.sampled_at} style="seconds" /></dd></div>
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
