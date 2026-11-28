// Run history page (#runs). Source: design/prototype/Runs.dc.html.
import { site } from "../../site";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { usePoll } from "../../data";
import { RunHistory, indexCatalog, type SimulationCatalog } from "./RunHistory";
import { LoadingState } from "../../ui/LoadingState";
import { SceneRecordings } from "../../studio/SceneRecordings";
import "../../simulation/simulation.css";

const RunInsights = lazy(() => import("./RunInsights").then(module => ({default:module.RunInsights})));

export default function RunHistoryPage() {
  return new URLSearchParams(location.search).get("scope") === "scene" ? <SceneRecordings /> : <PresetHistory />;
}

function PresetHistory() {
  const [revision, setRevision] = useState(0);
  const [simFilter, setSimFilter] = useState("");
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const { data: catalog } = usePoll<SimulationCatalog>("/api/sim/catalog", site.ui.catalog_poll_ms);
  const simulators = useMemo(() => catalog ? [...catalog.simulators, ...catalog.archive_simulators ?? []] : [], [catalog]);
  const index = useMemo(() => indexCatalog(simulators), [simulators]);
  const [analysisOpen, setAnalysisOpen] = useState(false);
  return (
    <div className="page run-history">
      <RunHistory
        revision={revision}
        simulators={simulators}
        catalog={index}
        simFilter={simFilter}
        setSimFilter={setSimFilter}
        refresh={refresh}
      />
      <section className="card analysis-card" aria-label="Archive analysis">
        <div className="card-head">
          <h2>Archive analysis</h2>
          <button className="btn" aria-expanded={analysisOpen} aria-controls="archive-analysis-details"
            onClick={() => setAnalysisOpen(open => !open)}>{analysisOpen ? "Close analysis" : "Open analysis"}</button>
        </div>
        <div id="archive-analysis-details">
          {analysisOpen && <Suspense fallback={<LoadingState label="Opening analysis…" />}>
            <RunInsights simulators={simulators} simulator={simFilter} revision={revision} />
          </Suspense>}
        </div>
      </section>
    </div>
  );
}
