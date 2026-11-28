import { Select } from "../ui/Select";
// Manage runs. Source: design/prototype/Job.dc.html.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { usePoll } from "../data";
import { Banner, Dialog, EmptyState, Icon, Skeleton, StatusBadge, useToast, type IconName } from "../ui";
import { jobsPath, versionsPath, type Dataset, type Job, type Recipe } from "./api";
import { useResearchSettings } from "./ResearchSettings";
import { JobInspector } from "./JobInspector";
import { TrainingForm } from "./TrainingForm";
import { PanelChooser, useTrainingPanels } from "./TrainingPanel";
import { VlaInspector, shortId } from "./VlaInspector";
import { VlaLaunch } from "./VlaLaunch";
import { utcLabel } from "./trainingMetricSeries";
import { isVla, suitesForRun, stageLabels, vlaPath, type VlaIndex, type VlaRun } from "./vlaApi";
import "./training.css";

const states = ["all", "starting", "queued", "running", "completed", "failed", "cancelled", "interrupted"];

export function TrainingOperations({
  job,
  version,
  launching,
  header,
  onSelect,
  onFoundation,
  onLaunch,
  onCloseLaunch,
}: {
  job: string;
  version: string;
  launching: boolean;
  header: (tools?: ReactNode) => ReactNode;
  onSelect: (id: string) => void;
  onFoundation: (stage: "pretrain" | "finetune", model: string) => void;
  onLaunch: (from?: { job?: string; version?: string }) => void;
  onCloseLaunch: (job: string) => void;
}) {
  const config = useResearchSettings();
  const toast = useToast();
  const panels = useTrainingPanels();
  const [query, search] = useState(""),
    [filter, filterBy] = useState("all"),
    [track, setTrack] = useState("all");
  const [benchmarkForm, setBenchmarkForm] = useState<{ parent?: string; suite?: string } | null>(null);
  const [catalog, showCatalog] = useState(false);
  const [revision, refresh] = useState(0);
  const { data, error } = usePoll<{
    operator: boolean;
    recipes: Recipe[];
    finetune_gpu?: { ready: boolean; message: string };
    jobs: Job[];
    health?: { online_workers: number; counts: Record<string, number> };
  }>(jobsPath, config.ui.jobs_poll_ms, revision);
  const { data: experiments, error: experimentError } = usePoll<VlaIndex>(
    vlaPath,
    config.ui.jobs_poll_ms,
    revision,
  );
  const { data: library, error: libraryError } = usePoll<{ versions: Dataset[] }>(
    versionsPath,
    config.ui.versions_poll_ms,
    revision,
  );
  const jobs = data?.jobs || [],
    recipes = data?.recipes || [],
    versions = library?.versions || [];
  const all = useMemo(
    () => [...(data?.jobs || []), ...(experiments?.runs || [])].sort((a, b) => b.created_at - a.created_at),
    [data, experiments],
  );
  // Delay initial selection until both registries reply. A saved URL always keeps its identity.
  const latest = all[0];
  const latestTraining = all.find((run) => !isVla(run) || run.kind !== "benchmark");
  const initialFocus =
    latest && isVla(latest) && latest.kind === "benchmark"
      ? all.find((r) => r.id === latest.parent_id && isVla(r) && r.kind === "finetune") || latestTraining || latest
      : latest;
  const [defaultId, setDefaultId] = useState("");
  const ready = !!((data || error) && (experiments || experimentError));
  useEffect(() => {
    if (!defaultId && ready && initialFocus) setDefaultId(initialFocus.id);
  }, [defaultId, ready, initialFocus?.id]);
  const id = job || defaultId;
  const linkError =
    version && library && !library.versions.some((v) => v.id === version)
      ? "The linked dataset version is unavailable. Choose a saved version in Datasets."
      : "";
  function changed(next: string) {
    onSelect(next);
    refresh((v) => v + 1);
  }
  const matches = all.filter((j) => {
    const vla = isVla(j);
    const fields = vla ? [j.id, j.label, j.suite, j.recipe, j.parent_id, j.model_id, j.stage, j.dataset_id] : [j.id, j.recipe, j.version_id, j.mode];
    return (
      (filter === "all" || filter === j.state) &&
      (track === "all" || track === (vla ? j.kind === "foundation" ? j.stage : j.kind : "numerical")) &&
      fields.some((x) => x?.toLowerCase().includes(query.toLowerCase()))
    );
  });
  const running = all.filter((j) => j.state === "running" || j.state === "starting").length;
  const trained =
    experiments?.runs.filter((r) => r.kind !== "benchmark" && r.state === "completed" && r.has_checkpoint && suitesForRun(experiments.suites, r).length > 0) || [];
  const suiteParent = trained.find((r) => r.id === id)?.id;
  const unsupported = experiments?.runs.some(run => run.id === id && run.kind === "foundation" && !suiteParent);
  const suiteLabel = (run: VlaRun) => experiments?.suites.find((s) => s.id === run.suite)?.label ?? run.label;

  if (launching || (version && !linkError)) {
    if (!data || !experiments || !library)
      return (
        <div className="card tr-loading" aria-busy="true">
          <span className="label" role="status">
            Loading recipes and datasets
          </span>
          <Skeleton width={260} height={20} />
          <Skeleton height={160} />
          {(error || experimentError || libraryError) && (
            <Banner tone="danger">{error || experimentError || libraryError}</Banner>
          )}
        </div>
      );
    const parentJob = jobs.find((j) => j.id === job && j.state === "completed" && j.has_checkpoint);
    return (
      <TrainingForm
        index={experiments}
        versions={versions}
        jobs={jobs}
        recipes={recipes}
        canRun={!!data.operator}
        numericalGpu={data.finetune_gpu}
        queued={data.health?.counts.queued ?? 0}
        workers={data.health?.online_workers}
        initialVersion={version || undefined}
        parentJob={parentJob}
        onClose={() => onCloseLaunch(job)}
        onSaved={(next) => {
          refresh((v) => v + 1);
          onCloseLaunch(next);
        }}
      />
    );
  }

  const track_ = (j: (typeof all)[number]): [string, IconName] =>
    !isVla(j) ? ["Numerical model", "bars"] : j.kind === "foundation"
      ? [j.stage ? stageLabels[j.stage] : "Foundation training", "layers"]
      : j.kind === "benchmark" ? ["Task benchmark", "gauge"] : ["VLA fine-tuning", "curve"];

  return (
    <>
      {header(
        <>
          <button type="button" className="btn" onClick={() => showCatalog(true)} disabled={!data && !experiments}>
            <Icon name="flow" size={14} />
            Recipes
          </button>
          <button
            type="button"
            className="btn"
            disabled={!experiments?.suites.length || !experiments.operator || unsupported}
            title={unsupported ? "No compatible benchmark is registered for this checkpoint and dataset." : undefined}
            onClick={() => setBenchmarkForm({ parent: suiteParent })}
          >
            <Icon name="gauge" size={14} />
            Run benchmark
          </button>
          <button
            type="button"
            className="btn primary lg"
            disabled={!experiments?.recipes.length}
            onClick={() => onLaunch()}
          >
            <Icon name="plus" size={16} stroke={2} />
            Fine-tune OpenVLA
          </button>
        </>,
      )}
      {(error || libraryError || linkError) && <Banner tone="danger">{error || libraryError || linkError}</Banner>}
      {experimentError && <Banner tone="danger">VLA service: {experimentError}</Banner>}
      <div className="tl-status" aria-label="Compute status" role="group">
        <span className={running ? "t-accent" : undefined}>
          <Icon name={running ? "running" : "dot"} size={14} stroke={2} />
          {data && experiments ? running : "—"} active
        </span>
        <span>
          <Icon name="queued" size={14} />
          {data?.health ? data.health.counts.queued || 0 : "—"} queued
        </span>
        <span>
          <Icon name="chip" size={14} />
          {data?.health?.online_workers ?? "—"} CPU workers online
        </span>
        {experiments &&
          (experiments.readiness.ready ? (
            <span className="t-success" title={experiments.readiness.message}>
              <Icon name="ok" size={14} />
              GPU runner ready
            </span>
          ) : (
            <span className="t-warn">
              <Icon name="warn" size={14} stroke={2} />
              {experiments.readiness.message}
            </span>
          ))}
        {data && !data.operator && (
          <span>
            <Icon name="lock" size={14} />
            Read-only access
          </span>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="btn ghost sm"
          title="Train a numerical recipe on a frozen dataset"
          disabled={!data?.operator || !versions.length}
          onClick={() => onLaunch({ version: versions[0]?.id })}
        >
          <Icon name="plus" size={14} />
          New numerical job
        </button>
        <PanelChooser panels={panels} />
      </div>
      <div className={"tl-columns" + (panels.visible("library") ? "" : " no-library")}>
        {panels.visible("library") && (
          <aside className="card tl-library" aria-label="Run library">
            <div className="tl-library-head">
              <h2 className="h2">Run library</h2>
              <span className="mono label">{all.length}</span>
            </div>
            <label className="search tl-search">
              <Icon name="search" size={16} />
              <input type="search" aria-label="Find a job" placeholder="Find a job" value={query} onChange={(e) => search(e.target.value)} />
            </label>
            <div className="tl-filters">
              <Select className="input" aria-label="Filter by run type" value={track} onValueChange={setTrack}>
                <option value="all">All run types</option>
                <option value="pretrain">Pre-training</option>
                <option value="finetune">VLA fine-tuning</option>
                <option value="benchmark">Task benchmarks</option>
                <option value="numerical">Numerical models</option>
              </Select>
              <Select className="input" aria-label="Filter by job state" value={filter} onValueChange={filterBy}>
                {states.map((x) => (
                  <option key={x} value={x}>
                    {x === "all" ? "All states" : x[0].toUpperCase() + x.slice(1)}
                  </option>
                ))}
              </Select>
            </div>
            <div className="tl-list">
              {matches.map((j) => {
                const [trackName, icon] = track_(j);
                return (
                  <button key={j.id} type="button" aria-pressed={id === j.id} className="tl-item" onClick={() => onSelect(j.id)}>
                    <span className="tl-item-top">
                      <span className="label">
                        <Icon name={icon} size={13} />
                        {trackName}
                      </span>
                      <StatusBadge status={j.state} />
                    </span>
                    <span className="mono tl-item-name">
                      {isVla(j)
                        ? j.kind === "benchmark"
                          ? `${suiteLabel(j)} · ${j.parent_id ? shortId(j.parent_id) : "—"}`
                          : `${j.label} · ${shortId(j.id)}`
                        : `${recipes.find((r) => r.id === j.recipe)?.label || j.recipe} · ${shortId(j.id)}`}
                    </span>
                    <span className="label">
                      {isVla(j)
                        ? `${utcLabel(j.created_at)} UTC${j.error ? " · " + j.error : ""}`
                        : `${versions.find((v) => v.id === j.version_id)?.name || j.version_id} · epoch ${j.epoch} / ${j.epochs}`}
                    </span>
                  </button>
                );
              })}
              {!ready && [0, 1, 2].map((i) => <Skeleton key={i} height={64} />)}
              {ready && !matches.length && (
                <EmptyState
                  icon={all.length ? "search" : "queue"}
                  title={all.length ? "No runs match these filters." : "No runs submitted"}
                  action={
                    all.length ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          search("");
                          filterBy("all");
                          setTrack("all");
                        }}
                      >
                        Clear filters
                      </button>
                    ) : undefined
                  }
                >
                  {all.length ? `Searched ${all.length} runs.` : "Select a training recipe to create your first run."}
                </EmptyState>
              )}
            </div>
          </aside>
        )}
        <div className="tl-main">
          {id ? (
            id.startsWith("vla-") ? (
              <VlaInspector
                key={id}
                id={id}
                index={experiments}
                panels={panels}
                select={onSelect}
                launch={(parent, suite) => setBenchmarkForm({ parent, suite })}
              />
            ) : (
              <JobInspector
                key={id}
                id={id}
                versions={versions}
                recipes={recipes}
                canRun={!!data?.operator}
                panels={panels}
                fineTune={(j) => onLaunch({ job: j.id })}
                changed={changed}
                select={onSelect}
              />
            )
          ) : (
            <div className="card">
              <EmptyState icon="queue" title={all.length || !ready ? "Loading run" : "No selected run"}>
                Choose a run in the library to inspect its measurements.
              </EmptyState>
            </div>
          )}
        </div>
      </div>
      <Dialog open={catalog} onClose={() => showCatalog(false)} title="Recipe catalog" icon="flow" wide>
        <span className="cap">Training recipes</span>
        <div className="tl-catalog">
          {experiments?.recipes.map((r) => (
            <div key={r.id} className="tl-catalog-item">
              <span className="tl-recipe-top">
                <b>{r.label}</b>
                <span className="chip mono">GPU</span>
              </span>
              <span className="mono label">{r.id}</span>
              <span className="label">{r.description}</span>
            </div>
          ))}
          {recipes.map((r) => (
            <div key={r.id} className={"tl-catalog-item" + (r.available ? "" : " off")}>
              <span className="tl-recipe-top">
                <b>{r.label}</b>
                <span className="chip mono">{r.available ? r.device : "Unavailable"}</span>
              </span>
              <span className="mono label">{r.id}</span>
              <span className="label">{r.description}</span>
            </div>
          ))}
        </div>
        {!!experiments?.foundation_models?.some(model => Object.keys(model.stages).length) && <>
          <span className="cap">Foundation models</span>
          <div className="tl-catalog">
            {experiments.foundation_models.filter(model => Object.keys(model.stages).length > 0).map(model =>
              <div key={model.id} className="tl-catalog-item">
                <b>{model.label}</b>
                <div className="foundation-links">
                  {(["pretrain", "finetune"] as const).filter(stage => model.stages[stage]).map(stage =>
                    <button className="btn sm" type="button" key={stage} onClick={() => onFoundation(stage, model.id)}>
                      {stageLabels[stage]} <Icon name="arrow-right" size={12} />
                    </button>)}
                </div>
              </div>)}
          </div>
        </>}
        {!!experiments?.suites.length && (
          <>
            <span className="cap">Benchmark suites</span>
            <div className="tl-catalog">
              {experiments.suites.map((s) => (
                <div key={s.id} className="tl-catalog-item">
                  <span className="tl-recipe-top">
                    <b>{s.label}</b>
                    <span className="chip mono">{s.kind}</span>
                  </span>
                  <span className="mono label">{s.id}</span>
                  <span className="label">{s.description}</span>
                </div>
              ))}
            </div>
          </>
        )}
      </Dialog>
      {benchmarkForm && experiments && (
        <VlaLaunch
          kind="benchmark"
          parent={benchmarkForm.parent}
          suite={benchmarkForm.suite}
          index={experiments}
          revision={config.revision}
          close={() => setBenchmarkForm(null)}
          saved={(run) => {
            toast({ tone: "accent", title: "Benchmark submitted", body: `${suiteLabel(run)} · ${shortId(run.id)}` });
            changed(run.id);
            setBenchmarkForm(null);
          }}
        />
      )}
    </>
  );
}
