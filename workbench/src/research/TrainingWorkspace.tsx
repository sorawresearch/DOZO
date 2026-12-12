// Training reader, run registry and foundation recipe catalog. Source: design/prototype/Training.dc.html,
// Metrics.dc.html, Job.dc.html and Launch.dc.html.
import { routeHref } from "../routes";
import { LoadingState } from "../ui/LoadingState";
import { useEffect, useMemo, type ReactNode } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Skeleton } from "../ui";
import { jobsPath, recordHref, versionsPath, type Dataset, type Job, type Recipe } from "./api";
import { ResearchSettings, useResearchSettings } from "./ResearchSettings";
import { isVla, vlaPath, type MetricDefinition, type VlaIndex } from "./vlaApi";
import { TrainingMetricBrowser } from "./TrainingMetricBrowser";
import { FoundationTraining } from "./FoundationTraining";
import { TrainingOperations } from "./TrainingOperations";
import { TrainingOverview } from "./TrainingOverview";
import { routeSearch, useTrainingRoute, type TrainingRoute, type TrainingView } from "./trainingRoute";
import { useBenchmarkReports, useMetricRun } from "./trainingReaderData";
import {
  AboutTraining,
  Counters,
  Notices,
  RunCard,
  RunPicker,
  TrainingHeader,
  UtcClock,
} from "./TrainingReaderPanels";
import "./training-reader.css";

const noMetrics: MetricDefinition[] = [];
const noRecipes: Recipe[] = [];
const noSuites: VlaIndex["suites"] = [];

function TrainingReader() {
  const { route, navigate } = useTrainingRoute();
  const settings = useResearchSettings();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.view, route.launch]);
  const reading = route.view === "overview" || route.view === "metrics";
  const vla = usePoll<VlaIndex>(route.view === "runs" ? null : reading ? vlaPath + "?view=registry" : vlaPath, settings.ui.jobs_poll_ms);
  const cpu = usePoll<{ jobs: Job[]; recipes: Recipe[] }>(
    route.view === "runs" || route.view === "foundation" ? null : jobsPath + "?view=registry",
    settings.ui.jobs_poll_ms,
  );
  const gpuRuns = vla.data?.runs || [];
  const recipes = cpu.data?.recipes || noRecipes;
  const suites = vla.data?.suites || noSuites;
  const all = [...gpuRuns, ...(cpu.data?.jobs || [])];
  const fits = all
    .filter((r) => !isVla(r) || r.kind !== "benchmark")
    .sort((a, b) => b.created_at - a.created_at);
  const linked = all.find((r) => r.id === route.job);
  const parent = linked && isVla(linked) && linked.kind === "benchmark" ? linked.parent_id : route.job;
  const primary = route.job ? fits.find((r) => r.id === parent) : fits.find(isVla) || fits[0];
  const compatible = primary
    ? fits.filter(
        (r) =>
          r.id !== primary.id &&
          isVla(r) === isVla(primary) &&
          r.recipe === primary.recipe &&
          (isVla(r) && isVla(primary) ? r.kind !== "foundation" || r.dataset_id === primary.dataset_id :
            !isVla(r) && !isVla(primary) && r.dataset_digest === primary.dataset_digest),
      )
    : [];
  const comparison = route.compare ? compatible.find((r) => r.id === route.compare) : compatible[0];
  const metrics = vla.data?.metrics || noMetrics;
  const first = useMetricRun(reading ? primary : undefined, recipes, metrics, settings.ui.detail_poll_ms);
  const second = useMetricRun(reading ? comparison : undefined, recipes, metrics, settings.ui.detail_poll_ms);
  const series = useMemo(() => first.series ? [first.series, ...(second.series ? [second.series] : [])] : [],
    [first.series, second.series]);
  const benchmark = useBenchmarkReports(
    gpuRuns,
    [primary?.id || "", comparison?.id || ""],
    route.view === "overview",
    settings.ui.detail_poll_ms,
  );
  const versions = usePoll<{ versions: Dataset[] }>(
    route.view === "overview" && primary && !isVla(primary) ? versionsPath : null,
    settings.ui.versions_poll_ms,
  );
  const ready = (vla.data || vla.error) && (cpu.data || cpu.error);
  const absent = ready && route.job && !primary;
  const invalidCompare = ready && route.compare && route.compare !== "none" && !comparison;
  const active = all.filter((r) => ["starting", "queued", "running"].includes(r.state)).length;

  const openRun = (id: string) =>
    navigate({ ...route, view: "runs", job: id, group: "", chart: "", version: "", compare: "", launch: "" });
  const chooseMetric = (group: string, chart: string) =>
    navigate({
      ...route,
      view: "metrics",
      job: primary?.id || route.job,
      compare: comparison?.id || route.compare || "none",
      group,
      chart,
      version: "",
      launch: "",
    });
  const choosePrimary = (job: string) => navigate({ ...route, job, compare: "", chart: "", group: route.group });
  const chooseCompare = (id: string) => navigate({ ...route, job: primary?.id || route.job, compare: id || "none" });

  function tabRoute(view: TrainingView): TrainingRoute {
    const job =
      linked && isVla(linked) && linked.kind === "benchmark" && view !== "runs"
        ? linked.parent_id || ""
        : route.job;
    return { ...route, view, job, version: "", group: "", chart: "", launch: "" };
  }
  const header = (tools?: ReactNode) => (
    <TrainingHeader
      current={route.view}
      href={(view) => recordHref("training", Object.fromEntries(new URLSearchParams(routeSearch(tabRoute(view)))))}
      open={(view) => navigate(tabRoute(view))}
    >
      {tools}
    </TrainingHeader>
  );
  const chooseFoundation = (stage: "pretrain" | "finetune", model: string) =>
    navigate({ ...tabRoute("foundation"), stage, model, job: "", compare: "" });

  if (route.view === "foundation")
    return (
      <div className="page training">
        {header()}
        <FoundationTraining index={vla.data} error={vla.error} stage={route.stage ?? "finetune"}
          selected={route.model ?? ""} onChoose={chooseFoundation} onSaved={openRun} />
      </div>
    );

  if (route.view === "runs")
    return (
      <div className="page training">
        <TrainingOperations
          key={route.launch + ":" + route.version}
          job={route.job}
          version={route.version}
          launch={route.launch}
          header={header}
          onSelect={openRun}
          onFoundation={chooseFoundation}
          onLaunch={(from) =>
            navigate({
              ...route,
              view: "runs",
              launch: "new",
              job: from?.job ?? "",
              version: from?.version ?? "",
              compare: "",
              group: "",
              chart: "",
            })
          }
          onCloseLaunch={(job) => navigate({ ...route, view: "runs", launch: "", job, version: "" })}
        />
      </div>
    );

  const bothIndexesLoaded = Boolean(vla.data && cpu.data);
  const counters = (
    <Counters
      items={[
        ["Training runs", bothIndexesLoaded ? fits.length : "—"],
        ["Benchmarks", vla.data ? gpuRuns.filter((r) => r.kind === "benchmark").length : "—"],
        ["Active", bothIndexesLoaded ? active : "—", bothIndexesLoaded && active > 0],
        ["UTC", <UtcClock />],
      ]}
    />
  );
  const pickers = fits.length > 0 && (
    <div className="tr-pickers">
      <span className="tr-picker-box">
        <i className="dot" style={{ background: "var(--series-1)" }} />
        <span className="label">Primary</span>
        <RunPicker label="Primary run" options={fits} selected={primary} recipes={recipes} onChange={choosePrimary} />
      </span>
      {compatible.length > 0 && (
        <span className="tr-picker-box">
          <i className="dot" style={{ background: "var(--series-2)" }} />
          <span className="label">Compare</span>
          <RunPicker
            label="Compare run"
            options={compatible}
            selected={comparison}
            recipes={recipes}
            allowNone
            onChange={chooseCompare}
          />
        </span>
      )}
    </div>
  );
  const errors = [vla.error, cpu.error, first.error, second.error, benchmark.error].filter(Boolean);
  // Overview always ends in the curves of the primary run: their section title is on screen while they load.
  const curves = (body: ReactNode) => route.view !== "overview" ? body : (
    <section aria-label="Training curves" className="to-section">
      <div className="to-section-head">
        <h2>Training curves</h2>
      </div>
      {body}
    </section>
  );
  const reportsFor = (id?: string) =>
    benchmark.reports
      .filter((b) => b.run.parent_id === id)
      .sort((a, b) => Number(a.result.kind === "offline") - Number(b.result.kind === "offline"));

  return (
    <div className={"page training view-" + route.view}>
      {header(
        route.view === "overview" ? (
          <>
            {counters}
            <button type="button" className="btn primary lg" onClick={() => openRun("")}>Manage training runs</button>
          </>
        ) : route.view === "metrics" ? (
          <>
            {primary && !isVla(primary) && (
              <button type="button" className="btn tr-manage" onClick={() => openRun(primary.id)}>Manage runs</button>
            )}
            {pickers}
          </>
        ) : undefined,
      )}
      {route.view === "about" ? (
        <AboutTraining />
      ) : (
        <>
          {benchmark.refreshing && <span className="label" role="status">Showing the last measured reports while newer results load.</span>}
          {errors.length > 0 && <Banner tone="danger">{errors.join(" · ")}</Banner>}
          {!ready ? (
            route.view === "metrics" ? (
              <section className="tm-browser" aria-label="Metrics explorer">
                <div className="tm-layout">
                  <nav className="card tm-tree" aria-label="Metric groups">
                    <LoadingState label="Loading training runs…" />
                  </nav>
                  <div className="card tr-loading" aria-busy="true">
                    <Skeleton height={140} />
                  </div>
                </div>
              </section>
            ) : (
              <>
                <div className="tr-runs" aria-label="Compared training runs" role="group">
                  <section className="card tr-run" aria-label="Primary run">
                    <div className="tr-run-head">
                      <span className="cap tr-role">Primary</span>
                      <i className="tr-run-dot" style={{ background: "var(--series-1)" }} aria-hidden="true" />
                    </div>
                    <LoadingState label="Loading training runs…" />
                  </section>
                </div>
                {curves(
                  <div className="card tr-loading" aria-busy="true">
                    <LoadingState label="Loading training records…" />
                    <Skeleton width={240} height={16} />
                    <Skeleton height={96} />
                  </div>,
                )}
              </>
            )
          ) : (
            <>
              {route.view === "overview" && (
                <Notices runs={all} recipes={recipes} suites={suites} openRun={openRun} />
              )}
              {absent && (
                <Banner tone="warn">
                  Training run unavailable: <span className="mono">{route.job}</span>. Select a run to continue.
                </Banner>
              )}
              {invalidCompare && (
                <Banner
                  tone="warn"
                  action={
                    <button type="button" className="text-btn tone-warn" onClick={() => chooseCompare("")}>
                      Choose another
                    </button>
                  }
                >
                  Comparison run unavailable or incompatible with this training run.
                </Banner>
              )}
              {!fits.length ? (
                <div className="card">
                  <EmptyState
                    icon="curve"
                    title="No training runs recorded"
                    action={<div className="empty-actions">
                      <a className="btn" href={routeHref("data")}>Open Datasets for numerical training</a>
                      <button type="button" className="btn" onClick={() => openRun("")}>Open Manage runs</button>
                    </div>}
                  >
                    For state prediction, train on a dataset version built from recordings. For a policy, fine-tune a model and benchmark its checkpoint.
                  </EmptyState>
                </div>
              ) : (
                <>
                  {route.view === "overview" && (
                    <div className="tr-runs" aria-label="Compared training runs" role="group">
                      <RunCard
                        role="Primary"
                        color="--series-1"
                        options={fits}
                        selected={primary}
                        series={first.series}
                        detail={first.detail}
                        recipes={recipes}
                        versions={versions.data?.versions}
                        reports={reportsFor(primary?.id)}
                        suites={suites}
                        choose={choosePrimary}
                        inspect={openRun}
                      />
                      {compatible.length > 0 && (
                        <RunCard
                          role="Compare"
                          color="--series-2"
                          options={compatible}
                          selected={comparison}
                          series={second.series}
                          detail={second.detail}
                          recipes={recipes}
                          versions={versions.data?.versions}
                          reports={reportsFor(comparison?.id)}
                          suites={suites}
                          allowNone
                          choose={chooseCompare}
                          inspect={openRun}
                        />
                      )}
                    </div>
                  )}
                  {route.view === "metrics" && primary && !isVla(primary) && !comparison && !cpu.error && (
                    <Banner>
                      {compatible.length ? (
                        <>Choose a second run in Compare to overlay its curves.</>
                      ) : (
                        <>To compare curves, train another run with the same recipe and dataset version.
                          The Compare selector appears when a matching run is available.</>
                      )}
                    </Banner>
                  )}
                  {primary && !first.series && !first.error ? curves(
                    <div className="card tr-loading" aria-busy="true">
                      <span className="label" role="status">
                        Loading recorded measurements
                      </span>
                      <div className="tr-skeleton-grid">
                        {[0, 1, 2].map((i) => (
                          <Skeleton key={i} height={140} />
                        ))}
                      </div>
                    </div>
                  ) : (
                    first.series &&
                    (route.view === "metrics" ? (
                      <TrainingMetricBrowser
                        series={series}
                        group={route.group}
                        chart={route.chart}
                        navigate={chooseMetric}
                      />
                    ) : (
                      <TrainingOverview
                        primary={primary}
                        compare={comparison}
                        showBenchmarks={!!primary && isVla(primary) && primary.kind === "finetune"}
                        series={series}
                        benchmarks={benchmark.reports}
                        suites={suites}
                        benchmarkRuns={gpuRuns.filter((r) => r.kind === "benchmark")}
                        loadingReports={benchmark.pending}
                        unscored={benchmark.unscored}
                        openRun={openRun}
                        openChart={(key) =>
                          chooseMetric(first.series?.metrics.find((m) => m.key === key)?.group || "", key)
                        }
                        openMetrics={(group) => chooseMetric(group, "")}
                      />
                    ))
                  )}
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

export default function TrainingWorkspace() {
  return (
    <ResearchSettings>
      <TrainingReader />
    </ResearchSettings>
  );
}
