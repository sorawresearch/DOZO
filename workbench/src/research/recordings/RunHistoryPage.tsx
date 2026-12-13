// Run history page (#runs). Source: design/prototype/Runs.dc.html.
import { site } from "../../site";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigateInApp } from "../../appNavigation";
import { usePoll } from "../../data";
import { RunHistory, indexCatalog, type HistoryFilters, type SimulationCatalog } from "./RunHistory";
import type { AnalysisTab } from "./RunInsights";
import { LoadingState } from "../../ui/LoadingState";
import { SceneRecordings } from "../../studio/SceneRecordings";
import "../../simulation/simulation.css";

const RunInsights = lazy(() => import("./RunInsights").then(module => ({default:module.RunInsights})));

export default function RunHistoryPage({ viewQuery }: { viewQuery: string }) {
  const params = new URLSearchParams(viewQuery);
  const scene = params.get("scope") === "scene";
  const linked = !scene && params.get("analysis") === "open";
  // Keep controls on the shared route while the inactive view releases its records and readers.
  const [selection, setSelection] = useState<HistoryFilters>({ query: "", simFilter: "", trash: "runs", page: 0 });
  const [opened, setOpened] = useState(false);
  const [tab, setTab] = useState<AnalysisTab>("outcomes");
  const analysisOpen = linked || opened;
  const lastLinked = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const reveal = useCallback(() => panel.current?.scrollIntoView({ block: "start" }), []);
  useEffect(() => {
    // The scene's return link points to plain #runs. Carry a linked panel across this detour.
    if (scene && lastLinked.current) setOpened(true);
    lastLinked.current = linked;
  }, [linked, scene]);

  function toggleAnalysis() {
    if (linked) {
      const url = new URL(location.href);
      url.searchParams.delete("analysis");
      void navigateInApp(url, () => setOpened(false));
    } else {
      if (!opened) setTab("outcomes");
      setOpened(!opened);
    }
  }

  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const { data: catalog } = usePoll<SimulationCatalog>(scene ? null : "/api/sim/catalog", site.ui.catalog_poll_ms);
  const simulators = useMemo(() => catalog ? [...catalog.simulators, ...catalog.archive_simulators ?? []] : [], [catalog]);
  const index = useMemo(() => indexCatalog(simulators), [simulators]);
  if (scene) return <SceneRecordings />;
  return (
    <div className="page run-history">
      <RunHistory
        revision={revision}
        simulators={simulators}
        catalog={index}
        selection={selection}
        onChange={setSelection}
        refresh={refresh}
        onReady={linked ? reveal : undefined}
      />
      <section ref={panel} className="card analysis-card" aria-label="Archive analysis">
        <div className="card-head">
          <h2>Archive analysis</h2>
          <button className="btn" aria-expanded={analysisOpen} aria-controls="archive-analysis-details"
            onClick={toggleAnalysis}>{analysisOpen ? "Close analysis" : "Open analysis"}</button>
        </div>
        <div id="archive-analysis-details">
          {analysisOpen && <Suspense fallback={<LoadingState label="Opening analysis…" />}>
            <RunInsights simulators={simulators} simulator={selection.simFilter} revision={revision} tab={tab} setTab={setTab} />
          </Suspense>}
        </div>
      </section>
    </div>
  );
}
