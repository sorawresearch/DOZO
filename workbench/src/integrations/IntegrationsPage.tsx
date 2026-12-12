import { routeHref } from "../routes";
import { useState } from "react";
import {
  ExternalReadings,
  useExternalReadings,
} from "../hardware/ExternalObservations";
import { useWorkcellAccess } from "../auth";
import { PageHeader, Segmented } from "../ui";
import { AdapterList } from "./Adapters";
import { HubImports } from "./HubImports";
import "../access/access.css";
import "./integrations.css";
import { repository } from "../../package.json";

const guide = repository.url + "/blob/main/docs/integrations";
type Tab = "adapters" | "hub" | "hardware" | "contracts";

export default function IntegrationsPage() {
  const canViewHardware = useWorkcellAccess();
  const [tab, setTab] = useState<Tab>(() => {
      const value = new URLSearchParams(location.search).get("tab");
      return value === "hub" ||
        value === "contracts" ||
        (value === "hardware" && canViewHardware)
        ? value
        : "adapters";
    }),
    [revision, reload] = useState(0);
  const hardware = useExternalReadings(canViewHardware && tab === "hardware");
  function show(next: Tab) {
    const url = new URL(location.href);
    if (next === "adapters") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    history.replaceState(history.state, "", url);
    setTab(next);
  }
  return (
    <section className="int-page">
      <PageHeader title="Integrations" eyebrow="Platform" />
      <Segmented<Tab>
        value={tab}
        options={[
          ["adapters", "Registered adapters"],
          ["hub", "Hub imports"],
          ...(canViewHardware
            ? [["hardware", "Hardware telemetry"] as const]
            : []),
          ["contracts", "Integration guide"],
        ]}
        onChange={show}
        label="Integration view"
      />
      {tab === "adapters" && (
        <AdapterList revision={revision} refresh={() => reload((r) => r + 1)} />
      )}
      {tab === "hub" && (
        <HubImports
          registered={() => {
            reload((r) => r + 1);
            show("adapters");
          }}
        />
      )}
      {tab === "hardware" && canViewHardware && (
        <ExternalReadings
          rows={hardware.data?.observations}
          error={hardware.error}
          delayed={hardware.delayed}
        />
      )}
      {tab === "contracts" && (
        <div className="int-stack">
          <h2>Connect a research component</h2>
          <dl className="int-guide">
            <dt>Model or algorithm</dt>
            <dd>
              Register a versioned manifest with an installed inference runtime.
              Declare ordered features, shapes, units and coordinate frames. Run
              a numerical example from the version details. Scene Studio lists compatible workspace controllers and terminal scorers under MuJoCo → Adapters.
            </dd>
            <dt>Model weights or dataset</dt>
            <dd>
              Use Hub imports to pin a public repository revision and download
              verified files. Select a compatible model under <a href={routeHref("foundation")}>Foundation models</a>,
              then choose Register a dataset. <a href={routeHref("data")}>Datasets</a> builds numerical versions from recorded runs.
            </dd>
            <dt>Hardware</dt>
            <dd>
              Open Device connections → Hardware inventory to register a model
              and device. Select an existing observation source or bind an
              external publisher. Send timestamped measurements with units, a
              coordinate frame and an expiry interval. Open Hardware telemetry
              for the latest readings.
            </dd>
            <dt>Training checkpoints</dt>
            <dd>
              Open <a href="./#checkpoints">Checkpoints</a> for training
              metrics, evaluation records and saved weights.
            </dd>
          </dl>
          <div className="int-toolbar">
            <a
              className="btn"
              href={guide + ".en.md"}
              target="_blank"
              rel="noreferrer"
            >
              English guide ↗
            </a>
            <a
              className="btn"
              href={guide + ".zh-CN.md"}
              target="_blank"
              rel="noreferrer"
            >
              Chinese guide ↗
            </a>
          </div>
        </div>
      )}
    </section>
  );
}
