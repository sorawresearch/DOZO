// Training → Manage runs (`?view=runs`): the run library beside the selected run's inspector, and a run's own
// page (`?view=runs&run=<id>`) without the library. Source: design/prototype/Job.dc.html.
//
// Reads, all workspace-scoped and polled through the shared response cache:
// - GET /api/training/jobs: numerical runs, numerical recipes, the caller's `operator` flag, CUDA fine-tune
//   readiness (`finetune_gpu`) and CPU queue health;
// - GET /api/training/vla: the GPU recipe catalog with its runs (fine-tunes, benchmarks, foundation training),
//   benchmark suites, foundation models, GPUs and runner readiness;
// - GET /api/data/versions: saved dataset versions, the inputs of numerical recipes;
// - GET /api/training/jobs/<id>: a parent checkpoint linked from the URL, read once before a fine-tune opens.
//
// The operator filters and searches the library, inspects a run (VlaInspector for `vla-` IDs, JobInspector for
// numerical ones), opens the recipe catalog, submits a benchmark of a policy checkpoint (VlaLaunch) and starts a
// new training run. With `launch` or `version` in the URL, the same component renders the New training run page
// (TrainingForm) instead of the library.
import { routeHref } from "../routes";
import { handbookHref } from "../handbookLinks";
import type { TrainingRoute } from "./trainingRoute";
import { usePhone } from "../ui/usePhone";
import { Select } from "../ui/Select";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePoll } from "../data";
import { Banner, Dialog, EmptyState, Icon, PageHeader, PanelPending, Skeleton, StatusBadge, Time, useToast, type IconName } from "../ui";
import { channelName, initialParam, jobsPath, recordHref, resource, versionsPath, type Dataset, type Job, type Recipe } from "./api";
import { useResearchSettings } from "./ResearchSettings";
import { JobInspector } from "./JobInspector";
import { recipeBlocker, Section, TrainingForm, TrainingSetup } from "./TrainingForm";
import { LoadingState } from "../ui/LoadingState";
import { PanelChooser, useTrainingPanels } from "./TrainingPanel";
import { VlaInspector, shortId } from "./VlaInspector";
import { VlaLaunch } from "./VlaLaunch";
import { isVla, suitesForRun, stageLabels, vlaPath, type VlaIndex, type VlaRun } from "./vlaApi";
import "./training.css";
import { plural } from "../ui/plural";

// Library state filter options. The list spans both registries: `starting` and `interrupted` occur only on GPU
// runs, `queued` only on numerical runs.
const states = ["all", "starting", "queued", "running", "completed", "failed", "cancelled", "interrupted"];

/**
 * Manage runs, or the New training run page when the route asks to launch. Mounted by TrainingWorkspace with a
 * key of `launch:version`, so opening or closing the launch page starts from fresh state.
 *
 * @param job Run ID from the URL (`job` or `run`). Empty selects the newest run once both registries answer; a
 *   benchmark selects its parent checkpoint first. With `launch === "new"` it names the parent checkpoint instead.
 * @param focus Show only the inspector, as the run's own page.
 * @param version Dataset version ID from the URL; with or without `launch` it opens the launch page for it.
 * @param launch "new" or "scene" to show the launch page; "" for the library.
 * @param header Renders the Training page header and tabs with the given page tools on the right.
 * @param onSelect Navigates to a run in the library (`?view=runs&job=<id>`).
 * @param onFoundation Opens the Foundation models view for a stage and model, from the recipe catalog.
 * @param onLaunch Opens the launch page: `from.job` preselects a parent checkpoint to fine-tune, `from.version` a
 *   dataset version; no argument opens it without either.
 * @param onCloseLaunch Leaves the launch page and selects `job` ("" for no run): the new run after a submission.
 */
export function TrainingOperations({
  job,
  focus,
  version,
  launch,
  header,
  onSelect,
  onFoundation,
  onLaunch,
  onCloseLaunch,
}: {
  job: string;
  /** Show only the run, as its own page. */
  focus?: boolean;
  version: string;
  launch: TrainingRoute["launch"];
  header: (tools?: ReactNode) => ReactNode;
  onSelect: (id: string) => void;
  onFoundation: (stage: "pretrain" | "finetune", model: string) => void;
  onLaunch: (from?: { job?: string; version?: string }) => void;
  onCloseLaunch: (job: string) => void;
}) {
  const config = useResearchSettings();
  const toast = useToast();
  const panels = useTrainingPanels();
  // On a phone with a run in the URL, the inspector comes before the library so the linked run is on screen.
  const detailFirst = usePhone() && !!job;
  const showLibrary = panels.visible("library") && !focus;
  const details = useRef<HTMLDivElement>(null);
  /**
   * Select a run from the library. When the library and inspector stack in one column, focus and scroll to the
   * inspector after the selection renders; side by side, focus stays in the list.
   */
  function selectFromLibrary(runId: string) {
    onSelect(runId);
    // Only follow an explicit selection when the two panels stack. The frame lets the inspector render the new
    // run first; `data-run` skips a stale callback when another run was chosen in the meantime.
    requestAnimationFrame(() => {
      const panel = details.current;
      const library = panel?.parentElement?.querySelector(".tl-library");
      if (!panel || !library || panel.dataset.run !== runId) return;
      if (panel.getBoundingClientRect().left === library.getBoundingClientRect().left) {
        panel.focus({ preventScroll: true });
        panel.scrollIntoView({ block: "start" });
      }
    });
  }
  const [query, search] = useState(""),
    [filter, filterBy] = useState("all"),
    [track, setTrack] = useState("all");
  // The open Run benchmark dialog with its preselected checkpoint and suite; null when closed.
  const [benchmarkForm, setBenchmarkForm] = useState<{ parent?: string; suite?: string } | null>(null);
  // `?catalog=recipes` deep-links to the open recipe catalog.
  const [catalog, showCatalog] = useState(() => initialParam("catalog") === "recipes");
  /** Close the recipe catalog and drop its deep-link parameter in place, so a reload does not reopen it. */
  function closeCatalog() {
    if (initialParam("catalog") === "recipes") {
      const url = new URL(location.href);
      url.searchParams.delete("catalog");
      history.replaceState(history.state, "", url);
    }
    showCatalog(false);
  }
  // Bumped after a write (submit, cancel, retry) to read every registry again at once instead of at the next poll.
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
  // A linked checkpoint can be older than the recent jobs page. Resolve it before initializing the form.
  // Read until it answers once (`live` false), and again on each refresh.
  const parentId = launch === "new" ? job : "";
  const parent = usePoll<Job>(parentId ? resource(jobsPath, parentId) : null, config.ui.jobs_poll_ms, revision, false);
  const parentJob = parent.data;
  // Numerical and GPU runs in one list, newest first.
  const all = useMemo(
    () => [...(data?.jobs || []), ...(experiments?.runs || [])].sort((a, b) => b.created_at - a.created_at),
    [data, experiments],
  );
  // Delay initial selection until both registries reply. A saved URL always keeps its identity.
  // When the newest run is a benchmark, open the fine-tune it scored (else the newest training run) instead.
  const latest = all[0];
  const latestTraining = all.find((run) => !isVla(run) || run.kind !== "benchmark");
  const initialFocus =
    latest && isVla(latest) && latest.kind === "benchmark"
      ? all.find((r) => r.id === latest.parent_id && isVla(r) && r.kind === "finetune") || latestTraining || latest
      : latest;
  // Chosen once: later polls that bring newer runs do not move the selection away from what is on screen.
  const [defaultId, setDefaultId] = useState("");
  // Both registries answered, with data or an error.
  const ready = !!((data || error) && (experiments || experimentError));
  useEffect(() => {
    if (!defaultId && ready && initialFocus) setDefaultId(initialFocus.id);
  }, [defaultId, ready, initialFocus?.id]);
  const id = job || defaultId;
  // A launch link whose dataset version is gone, or whose parent is not a completed run with a checkpoint, shows
  // this error with the library instead of opening the form with the wrong input.
  const linkError =
    version && library && !library.versions.some((v) => v.id === version)
      ? "The linked dataset version is unavailable. Choose a saved version in Datasets."
      : parent.unavailable || (parentJob && (parentJob.id !== parentId || parentJob.state !== "completed" || !parentJob.has_checkpoint))
        ? "The linked checkpoint is unavailable. Choose a completed run with a saved checkpoint."
        : "";
  /** After a write that created or changed run `next`: select it and read the registries again. */
  function changed(next: string) {
    onSelect(next);
    refresh((v) => v + 1);
  }
  // Library rows that pass the state and run type filters and contain the search text in one of their IDs,
  // labels, recipe, suite, model, stage or dataset. Run type is the foundation stage, the GPU run kind, or
  // "numerical".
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
  // Completed GPU checkpoints that at least one benchmark suite can score; Run benchmark needs one.
  const trained =
    experiments?.runs.filter((r) => r.kind !== "benchmark" && r.state === "completed" && r.has_checkpoint && suitesForRun(experiments.suites, r).length > 0) || [];
  // The selected run, when it is such a checkpoint: Run benchmark preselects it.
  const suiteParent = trained.find((r) => r.id === id)?.id;
  // A selected foundation run with no compatible suite disables Run benchmark with its reason.
  const unsupported = experiments?.runs.some(run => run.id === id && run.kind === "foundation" && !suiteParent);
  const suiteLabel = (run: VlaRun) => experiments?.suites.find((s) => s.id === run.suite)?.label ?? run.label;

  // The launch page. It waits for every catalog and the workspace defaults: the form seeds its fields from them
  // once and does not reseed on later polls, and it requires loaded defaults to mount.
  if (!linkError && (launch || version)) {
    if (!data || !experiments || !library || !config.ready || (parentId && !parentJob))
      // The form's frame is on screen while its recipes, datasets and runs load.
      return (
        <div className="tl-launch-page">
          <PageHeader title="New training run" back={{ onClick: () => onCloseLaunch(""), label: "Back to Manage runs" }} />
          <div className="tl-launch">
            <div className="tl-launch-form">
              {["Dataset version", "Recipe"].map((title, i) => (
                <Section key={title} n={i + 1} title={title} done={false}>
                  <PanelPending label={parentId && !parentJob ? "Loading the parent checkpoint…" : "Loading recipes and datasets…"}
                    error={parent.error || error || experimentError || libraryError} retry={() => refresh((v) => v + 1)} />
                </Section>
              ))}
            </div>
            <aside className="card tl-summary" aria-label="Summary">
              <h2 className="h2">Summary</h2>
              <LoadingState label="Loading the summary…" />
            </aside>
          </div>
        </div>
      );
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
        fromScene={launch === "scene"}
        parentJob={parentJob ?? undefined}
        onClose={() => onCloseLaunch(job)}
        onSaved={(next) => {
          refresh((v) => v + 1);
          onCloseLaunch(next);
        }}
      />
    );
  }

  // The newest dataset version that some available numerical recipe can train on.
  const numerical = versions.find(v => recipes.some(r => r.available && r.channel === v.channel));
  // The caller can start a GPU run now: editor access, a ready runner and at least one recipe with its runtime.
  const gpuReady = !!experiments?.operator && experiments.readiness.ready &&
    experiments.recipes.some(r => r.readiness?.ready ?? true);
  // When no GPU run can start but numerical training can, the primary action becomes New numerical job.
  const preferNumerical = !!data?.operator && !!numerical && !gpuReady;
  const hasSceneRecipe = experiments?.recipes.some(r => r.input === "scene_demonstrations");
  /** The run type label and icon on a library row. */
  const track_ = (j: (typeof all)[number]): [string, IconName] =>
    !isVla(j) ? ["Numerical model", "bars"] : j.kind === "foundation"
      ? [j.stage ? stageLabels[j.stage] : "Foundation training", "layers"]
      : j.kind === "benchmark" ? ["Task benchmark", "gauge"] : ["VLA fine-tuning", "curve"];

  // The inspector column. Each inspector is keyed by run ID, so switching runs starts its reads and dialogs
  // afresh. GPU run IDs start with "vla-"; every other ID is a numerical run. `tabIndex` lets
  // selectFromLibrary focus the column.
  const inspector = (
    <div className="tl-main" key="inspector" ref={details} tabIndex={-1} data-run={id}>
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
      ) : data && experiments && !all.length ? (
        <div className="card">
          <EmptyState icon="data" title="Where to start training">
            Numerical models use saved versions in <a href={routeHref("data")}>Datasets</a>.{" "}
            {data.operator && <>Open a version and choose <b>Train on this version</b>. </>}
            {hasSceneRecipe && <>Scene editor demonstrations go directly to{" "}
              {experiments.operator
                ? <a href={recordHref("training", { view: "runs", launch: "scene" })}>scene training</a>
                : "scene training"}. </>}
            Check registered datasets and model requirements in <a href={routeHref("foundation")}>Foundation models</a>.
          </EmptyState>
        </div>
      ) : (
        <div className="card">
          <EmptyState icon="queue" title={all.length || !ready ? "Loading run" : "No selected run"}>
            Choose a run in the library to inspect its measurements.
          </EmptyState>
        </div>
      )}
    </div>
  );
  return (
    <>
      {header(
        <div className="page-tools">
          {focus && (
            <a className="btn" href={recordHref("training", { view: "runs", job: id })}>
              <Icon name="left" size={14} />
              All runs
            </a>
          )}
          <button type="button" className="btn" onClick={() => showCatalog(true)} disabled={!data && !experiments}>
            <Icon name="flow" size={14} />
            Recipes
          </button>
          {/* A numerical run compares in Metrics. Otherwise Run benchmark, disabled for a viewer or when no */}
          {/* completed checkpoint has a compatible suite; the title names only the checkpoint requirement. */}
          {jobs.some((run) => run.id === id) ? (
            <a className="btn" href={recordHref("training", { view: "metrics", job: id })}>
              <Icon name="curve" size={14} />
              Compare in Metrics
            </a>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={!trained.length || !experiments?.operator || unsupported}
              title={unsupported || !trained.length ? "A completed policy checkpoint with a compatible benchmark is required." : undefined}
              onClick={() => setBenchmarkForm({ parent: suiteParent })}
            >
              <Icon name="gauge" size={14} />
              Run benchmark
            </button>
          )}
          {/* The primary action: New training run, disabled with the runner's readiness message or the access */}
          {/* reason, unless only numerical training can start now. */}
          {preferNumerical ? (
            <button type="button" className="btn primary lg" onClick={() => onLaunch({ version: numerical.id })}>
              <Icon name="plus" size={16} stroke={2} /> New numerical job
            </button>
          ) : (
            <button type="button" className="btn primary lg" disabled={!gpuReady}
              title={!experiments?.operator ? "Workspace editor access is required." : !gpuReady ? experiments.readiness.message : undefined} onClick={() => onLaunch()}>
              <Icon name="plus" size={16} stroke={2} /> New training run
            </button>
          )}
        </div>,
      )}
      {(error || libraryError || linkError) && <Banner tone="danger">{error || libraryError || linkError}</Banner>}
      {experimentError && <Banner tone="danger">VLA service: {experimentError}</Banner>}
      {/* Compute status: active runs in both registries, the CPU queue and workers, and GPU runner readiness. */}
      {/* A runner problem is muted while a numerical run is selected, because it does not affect that run. */}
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
          {data?.health?.online_workers ?? "—"} CPU {data?.health?.online_workers === 1 ? "worker" : "workers"} online
        </span>
        {experiments &&
          (experiments.readiness.ready ? (
            <span className="t-success" title={experiments.readiness.message}>
              <Icon name="ok" size={14} />
              GPU runner ready
            </span>
          ) : (
            <span className={id && !id.startsWith("vla-") ? "label" : "t-warn"}>
              <Icon name="chip" size={14} />
              {experiments.execution?.devices.some(d => d.ready) && "CUDA GPU available. "}
              {experiments.readiness.message}
            </span>
          ))}
        {data && !data.operator && (
          <span>
            <Icon name="lock" size={14} />
            Read-only access
          </span>
        )}
        <a className="btn ghost sm" href={handbookHref("openvla-finetune", "en", "reproduce-the-runtime")}>
          <Icon name="book" size={14} /> OpenVLA setup guide
        </a>
        <span className="spacer" />
        {/* The secondary numerical launch, hidden when it is already the primary action. */}
        {preferNumerical ? null : library && !versions.length ? (
          <a className="btn ghost sm" href={routeHref("data")}>Open Datasets for numerical training</a>
        ) : (
          <button type="button" className="btn ghost sm" title="Train a numerical recipe on a frozen dataset"
            disabled={!data?.operator || !versions.length} onClick={() => onLaunch({ version: numerical?.id ?? versions[0]?.id })}>
            <Icon name="plus" size={14} />
            New numerical job
          </button>
        )}
        <PanelChooser panels={panels} />
      </div>
      <div className={"tl-columns" + (showLibrary ? "" : " no-library")}>
        {detailFirst && inspector}
        {showLibrary && (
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
            {/* One row per run: type and state, a name (a benchmark names its suite, evaluation and checkpoint), */}
            {/* then the submission time of a GPU run or the dataset and epoch progress of a numerical run. */}
            <div className="tl-list">
              {matches.map((j) => {
                const [trackName, icon] = track_(j);
                return (
                  <button key={j.id} type="button" aria-pressed={id === j.id} className="tl-item" onClick={() => selectFromLibrary(j.id)}>
                    <span className="tl-item-top">
                      <span className="label">
                        <Icon name={icon} size={13} />
                        {trackName}
                      </span>
                      <StatusBadge status={j.state} />
                      {!isVla(j) && j.archive_error && <span className="chip tone-warn" title={j.archive_error}>Archive unavailable</span>}
                    </span>
                    <span className="tl-item-name">
                      {isVla(j)
                        ? j.kind === "benchmark"
                          ? `${suiteLabel(j)} · Eval ${shortId(j.id)} · Checkpoint ${j.parent_id ? shortId(j.parent_id) : "—"}`
                          : `${j.label} · ${shortId(j.id)}`
                        : `${recipes.find((r) => r.id === j.recipe)?.label || j.recipe} · ${shortId(j.id)}`}
                    </span>
                    <span className="label">
                      {isVla(j)
                        ? <><Time at={j.created_at} />{j.error ? " · " + j.error : ""}</>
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
                    ) : (
                      !gpuReady && !preferNumerical
                        ? <a className="btn primary" href={routeHref("data")}>Open Datasets</a>
                        : <button type="button" className="btn primary"
                            onClick={() => onLaunch(gpuReady ? undefined : { version: numerical?.id })}>
                            New training run
                          </button>
                    )
                  }
                >
                  {all.length ? `Searched ${plural(all.length, "run")}.`
                    : !data?.operator && !experiments?.operator ? "A workspace editor can start the first run."
                    : gpuReady || preferNumerical ? "Review the training data and recipe before submitting."
                    : "Open or create a dataset version to train a numerical model."}
                </EmptyState>
              )}
            </div>
          </aside>
        )}
        {!detailFirst && inspector}
      </div>
      {/* Recipe catalog: GPU recipes with their blocker, numerical recipes with their dataset channel and a link */}
      {/* to Datasets, foundation models with a button per training stage, and the benchmark suites. */}
      <Dialog open={catalog} onClose={closeCatalog} title="Recipe catalog" icon="flow" wide>
        <span className="cap">Training recipes</span>
        {(!ready || error || experimentError) && <PanelPending label="Checking recipes…" error={error || experimentError}
          retry={() => refresh(v => v + 1)} />}
        {experiments && <TrainingSetup index={experiments} />}
        <div className="tl-catalog">
          {experiments?.recipes.map((r) => {
            const reason = recipeBlocker(experiments, r);
            return (
              <div key={r.id} className={"tl-catalog-item" + (reason ? " off" : "")}>
                <span className="tl-recipe-top">
                  <b>{r.label}</b>
                  <span className="chip mono">{reason ? "Unavailable" : "GPU"}</span>
                </span>
                <span className="mono label">{r.id}</span>
                <span className="label">{r.description}</span>
                {reason && <span className="label t-warn">{reason}</span>}
              </div>
            );
          })}
          {recipes.map((r) => (
            <div key={r.id} className={"tl-catalog-item" + (r.available ? "" : " off")}>
              <span className="tl-recipe-top">
                <b>{r.label}</b>
                <span className="chip mono">{r.available ? r.device : "Unavailable"}</span>
              </span>
              <span className="mono label">{r.id}</span>
              <span className="label">{r.description}</span>
              {r.channel && <span className="label">Dataset channel · {channelName(r.channel)}</span>}
              {r.available && (
                <a className="btn sm" href={r.channel ? recordHref("data", { channel: r.channel }) : routeHref("data")}>
                  Open Datasets <Icon name="arrow-right" size={12} />
                </a>
              )}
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
