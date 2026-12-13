// Monitoring: every telemetry chart of the lab's computers and devices, grouped by what measures it.
// Spatial keeps the 3D view and its instruments. Hardware → Status lists connection state.
// The source list comes from the site profile and the registered device instances (useMonitoringSources);
// main.tsx renders this page for the "monitoring" route and supplies the chart renderer.
import { useState, type ReactNode } from "react";
import { DeviceSelect, metricGroups, spatialMetricNames, useMonitoringSources } from "../hardware/SpatialMonitoring";
import { statusHref } from "../hardware/libraryApi";
import { PageHeader } from "../ui";
import { loadSetting, saveSetting } from "../data";
import "./monitoring.css";

// The Utilization chart already plots CPU, GPU and memory of each computer.
const folded = new Set(["cpu", "gpu", "memory", "rtx-cpu", "rtx-gpu", "rtx-memory"]);

/**
 * The Monitoring page: a header with a source filter and a link to Hardware status, then one card per metric,
 * grouped by the computer or device that measures it.
 *
 * @param props.chart Renders the history chart for one metric ID (the same IDs Spatial's instruments use, such
 *   as `rtx-utilization` or `device-<instance id>`). The page wraps each result in a card tagged
 *   `data-panel="plot-<id>"`.
 *
 * The chosen source ("all" or a source ID) is kept in browser storage under `dozo.monitoring.source`. A saved
 * source that the catalog no longer lists shows every group instead.
 */
export function MonitoringPage({ chart }: { chart: (id: string) => ReactNode }) {
  const catalog = useMonitoringSources();
  const [source, setSource] = useState(() => loadSetting("dozo.monitoring.source", "all"));
  // Folded metrics are dropped per group, then groups left without a chart disappear.
  const groups = metricGroups(catalog, catalog.sources.some(row => row.id === source) ? source : "all")
    .map(group => ({ ...group, metrics: group.metrics.filter(id => !folded.has(id)) }))
    .filter(group => group.metrics.length);
  return <div className="page monitoring-page">
    <PageHeader title="Monitoring">
      <DeviceSelect catalog={catalog} value={source} label="Monitoring source" onChange={value => {
        setSource(value);
        saveSetting("dozo.monitoring.source", value);
      }} />
      <a className="btn" href={statusHref()}>Hardware status</a>
    </PageHeader>
    {groups.map(group => <section key={group.name} className="monitoring-group" aria-label={group.name}>
      <h2 className="label">{group.name}</h2>
      <div className="monitoring-grid">
        {group.metrics.map(id => <section key={id} className="card monitoring-card" data-panel={"plot-" + id}
          aria-label={spatialMetricNames[id] ?? catalog.names[id] ?? id}>{chart(id)}</section>)}
      </div>
    </section>)}
  </div>;
}
