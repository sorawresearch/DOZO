// The New training run page of Training → Manage runs (`?view=runs&launch=new`, or `launch=scene` from a Scene
// editor demonstration). Source: design/prototype/Launch.dc.html.
//
// The page is a numbered form beside a sticky summary. TrainingOperations reads the catalogs before mounting it:
// the GPU recipe catalog (GET /api/training/vla), the numerical recipes, runs and CPU queue health
// (GET /api/training/jobs) and the saved dataset versions (GET /api/data/versions). The form itself reads only
// the Scene editor recordings (GET /api/scenes/runs), and only while a scene-demonstration recipe is chosen.
//
// An editor picks the training data, a recipe, the initialization (from scratch or a parent checkpoint), epochs and
// learning rate for a numerical recipe, and the GPUs for a GPU recipe or a CUDA fine-tune, then submits:
// - a GPU recipe goes to POST /api/training/vla/runs (submitVlaRun) with the settings and frozen catalog revisions;
// - a numerical recipe goes to POST /api/training/jobs, which queues it for a CPU worker, or for a CUDA GPU when it
//   fine-tunes a checkpoint.
// Both go through submitRun, which keeps a per-intent request ID until the server confirms a run ID, so a retry
// after a lost response returns the same run instead of queuing a duplicate.
import { submitRun } from "../runSubmission";
import { navigateInApp } from "../appNavigation";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useComputeAllocation } from "./ComputeAllocation";
import { Select } from "../ui/Select";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Banner, Icon, PageHeader, Time, useToast } from "../ui";
import {
  channelName,
  displayMetric,
  initialParam,
  jobsPath,
  recordHref,
  submit,
  type Dataset,
  type Job,
  type Recipe,
} from "./api";
import { routeHref } from "../routes";
import { site } from "../site";
import { demonstrationHref, isTrainingRecording, type SceneRun } from "../studio/sceneApi";
import { usePoll } from "../data";
import { useLoadedResearchSettings } from "./ResearchSettings";
import { numberLabel } from "./format";
import { submitVlaRun } from "./VlaLaunch";
import type { VlaIndex } from "./vlaApi";

/**
 * The first reason a GPU recipe cannot start now, for its card and the recipe catalog.
 *
 * @param index The GPU recipe catalog from GET /api/training/vla.
 * @param recipe One of `index.recipes`.
 * @returns The recipe's own readiness message when its runtime is missing, else the runtime-wide readiness
 *   message when the GPU runner is not ready, else `undefined` (the recipe can run). Workspace access is not
 *   checked here; callers add the editor requirement themselves.
 */
export function recipeBlocker(index: VlaIndex, recipe: VlaIndex["recipes"][number]) {
  if (recipe.readiness?.ready === false) return recipe.readiness.message;
  if (!index.readiness.ready) return index.readiness.message;
}

/**
 * A one-paragraph hardware note above the recipe cards and in the recipe catalog: whether the Simulation Computer
 * has a CUDA GPU and whether one is free, with a link to the training setup guide when the administrator has to
 * install something.
 *
 * @param index The GPU recipe catalog; `index.execution.devices` lists the GPUs the service sees.
 * @returns Nothing when the service publishes no device list, or when the runner is ready and every recipe has
 *   its runtime, so a healthy installation shows no note.
 */
export function TrainingSetup({ index }: { index: VlaIndex }) {
  const devices = index.execution?.devices;
  // A recipe whose runtime or weights are not installed is a setup problem even when the runner itself is ready.
  const missingRuntime = index.recipes.some(r => r.readiness?.ready === false);
  if (!devices || (index.readiness.ready && !missingRuntime)) return null;
  const available = devices.some(d => d.ready);
  return (
    <p className="label">
      {!devices.length ? "No CUDA GPU detected." : available ? "CUDA GPU available." : "All GPUs are busy or reserved. Wait for a free GPU."}
      {(!devices.length || missingRuntime) && <> Ask the Simulation Computer administrator to check the missing requirements.{" "}
        <a href="/docs/en/training.html#select-training-hardware-and-a-time-limit" target="_blank" rel="noreferrer">Training setup guide</a>
      </>}
    </p>
  );
}

/**
 * One recipe card of step 2. GPU recipes (from the VLA catalog) and numerical recipes (from the CPU queue) share
 * this shape so the form can list, validate and summarize them together.
 */
type Choice = {
  /** Recipe ID, recorded on the run; the radio value. */
  id: string;
  label: string;
  description: string;
  /** "GPU" for a GPU recipe; the numerical recipe's worker device, such as "CPU". Shown as the card's chip. */
  device: string;
  /** Whether the recipe runs on the GPU runner (VLA service) rather than the numerical queue. */
  gpu: boolean;
  /** Whether the recipe can be submitted now: runtime ready, and for a GPU recipe the caller is a workspace editor. */
  available: boolean;
  /** Why the recipe cannot run now, shown on its card. */
  reason?: string;
  /** Dataset channel a numerical recipe trains on; null for a GPU recipe, which brings its own data. */
  channel: string | null;
};

/**
 * A numbered step card of the launch form. The step number turns into a check mark once the step is complete.
 *
 * @param n Step number, from 1, shown in the badge and read as "Step n".
 * @param title Heading of the step; also labels the section for assistive technology.
 * @param done Whether the step's input is complete and valid; replaces the number with a check read as "Complete".
 * @param current Highlights the badge as the step to fill next; ignored once `done`.
 * @param caption Short summary beside the title, such as the chosen epochs and learning rate.
 */
export function Section({
  n,
  title,
  done,
  current,
  caption,
  children,
}: {
  n: number;
  title: string;
  done: boolean;
  current?: boolean;
  caption?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="card tl-step" aria-labelledby={id}>
      <div className="tl-step-head">
        <span
          className={"tl-step-n mono" + (done ? " done" : current ? " current" : "")}
          aria-label={done ? "Complete" : "Step " + n}
        >
          {done ? <Icon name="check" size={12} stroke={2.4} /> : n}
        </span>
        <h2 className="h2" id={id}>
          {title}
        </h2>
        {caption && <span className="label">{caption}</span>}
      </div>
      {children}
    </section>
  );
}

/**
 * The New training run page. Mount it only after the workspace defaults have loaded (it calls
 * useLoadedResearchSettings) and after its catalogs answered; TrainingOperations shows the loading frame until then.
 *
 * @param index GPU recipe catalog (GET /api/training/vla): recipes, suites, GPU devices, readiness, the caller's
 *   `operator` flag and the catalog `revision`. Null leaves only the numerical recipes.
 * @param versions Saved dataset versions (GET /api/data/versions), newest first; numerical recipes train on one.
 * @param jobs Numerical runs from GET /api/training/jobs, the candidates for a parent checkpoint.
 * @param recipes Numerical recipes from the same response, with availability on the current CPU workers.
 * @param canRun Whether the caller may queue numerical runs (the jobs response's `operator`, a workspace editor).
 * @param numericalGpu Readiness of the CUDA optimizer for a numerical fine-tune (`finetune_gpu`); its message is
 *   shown when it is not ready.
 * @param queued Numerical runs waiting in the CPU queue, for the queue notice.
 * @param workers CPU workers online; undefined shows "—".
 * @param parentJob A checkpoint linked from the URL. Preselects its recipe, dataset version and fine-tune mode,
 *   and is offered as a parent even when it is older than the jobs list.
 * @param initialVersion Dataset version from the URL (`?version=`); falls back to the newest saved version.
 * @param fromScene Opened from the Scene editor (`launch=scene`): preselects the scene-demonstration GPU recipe.
 * @param onClose Leaves the page without submitting (Back to Manage runs).
 * @param onSaved Receives the new run ID once the server has confirmed the submission.
 */
export function TrainingForm({
  index,
  versions,
  jobs,
  recipes,
  canRun,
  numericalGpu,
  queued,
  workers,
  parentJob,
  initialVersion,
  fromScene,
  onClose,
  onSaved,
}: {
  index: VlaIndex | null;
  versions: Dataset[];
  jobs: Job[];
  recipes: Recipe[];
  canRun: boolean;
  numericalGpu?: { ready: boolean; message: string };
  queued?: number;
  workers?: number;
  parentJob?: Job;
  initialVersion?: string;
  fromScene: boolean;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const config = useLoadedResearchSettings();
  // A numerical fine-tune takes exactly one CUDA GPU and has no wall time limit: no distributed mode, untimed.
  const numericalCompute = useComputeAllocation(index?.execution, false, false);
  const toast = useToast();
  // Freeze the GPU catalog revision while the form is open; the service rejects a stale one.
  const [vlaRevision] = useState(() => index?.revision ?? "");
  // GPU recipes first, then numerical ones. A GPU recipe needs editor access, a ready runner and its own runtime.
  const choices: Choice[] = [
    ...(index?.recipes ?? []).map((r) => ({
      ...r,
      device: "GPU",
      gpu: true,
      available: index!.operator && index!.readiness.ready && (r.readiness?.ready ?? true),
      reason: recipeBlocker(index!, r) ?? (!index!.operator ? "Workspace editor access is required." : undefined),
      channel: null,
    })),
    ...recipes.map((r) => ({ ...r, gpu: false })),
  ];
  const [version, setVersion] = useState(
    () => parentJob?.version_id || initialVersion || versions[0]?.id || "",
  );
  /**
   * The workspace's default numerical recipe (`training.default_recipe`) when it is available and trains on the
   * channel of dataset version `versionId`; otherwise "" so the operator chooses a recipe explicitly.
   */
  function configuredRecipe(versionId: string) {
    const channel = versions.find((v) => v.id === versionId)?.channel;
    if (!channel) return "";
    return recipes.find(r => r.id === config.training.default_recipe && r.available && r.channel === channel)?.id ?? "";
  }
  // A fine-tune keeps its parent's recipe; a Scene editor launch takes the scene-demonstration recipe.
  const [recipe, setRecipe] = useState(() => {
    if (parentJob) return parentJob.recipe;
    if (fromScene) return index?.recipes.find(r => r.input === "scene_demonstrations")?.id ?? "";
    return configuredRecipe(version);
  });
  const chosen = choices.find((c) => c.id === recipe);
  const gpu = !!chosen?.gpu;
  const selectedRecipe = index?.recipes.find(r => r.id === recipe);
  // GPU allocation and wall time for a GPU recipe. Multi-GPU is offered unless the recipe opts out.
  const compute = useComputeAllocation(index?.execution, selectedRecipe?.multi_gpu ?? true);
  const sceneRecipe = selectedRecipe?.input === "scene_demonstrations";
  // The Scene editor archive is read only while a scene recipe is chosen; a null URL stops the poll.
  const {data: sceneArchive, error: sceneError} = usePoll<{runs: SceneRun[]}>(
    sceneRecipe ? "/api/scenes/runs" : null, config.ui.jobs_poll_ms);
  // Only completed demonstration recordings with a demonstrations digest can train a policy.
  const recordings = sceneArchive?.runs.filter(isTrainingRecording) ?? [];
  const [recording, setRecording] = useState("");
  const firstRecording = recordings[0]?.id;
  // Select the first recording once the archive answers; an operator's later choice is left alone.
  useEffect(() => {
    if (firstRecording && !recording) setRecording(firstRecording);
  }, [firstRecording, recording]);
  const dataset = versions.find((v) => v.id === version);
  const [mode, setMode] = useState(parentJob ? "fine-tune" : "train");
  const [parent, setParent] = useState(parentJob?.id || "");
  const [epochs, setEpochs] = useState(String(config.training.default_epochs));
  const [rate, setRate] = useState(
    String(parentJob ? config.training.finetune_learning_rate : config.training.default_learning_rate),
  );
  const [busy, setBusy] = useState(false);
  // A numerical fine-tune runs on a CUDA GPU; numerical training from scratch runs on a CPU worker.
  const numericalFineTune = !!chosen && !gpu && mode === "fine-tune";
  // The values the page opened with. The navigation guard asks before discarding anything changed from them,
  // including the automatically selected recording and the default GPU allocation.
  const [initial] = useState({ version, recipe, mode, parent, epochs, rate });
  const dirty = version !== initial.version || (recipe !== initial.recipe && !!(gpu || dataset)) ||
    mode !== initial.mode || parent !== initial.parent || epochs !== initial.epochs || rate !== initial.rate ||
    (sceneRecipe && !!recording && recording !== firstRecording) || (gpu ? compute.edited : numericalFineTune && numericalCompute.edited);
  // While a submission is in flight the guard stays off, so onSaved can navigate to the new run.
  useDraftNavigationGuard(dirty && !busy, "Discard unsaved training changes?");
  // Opened from a dataset version's page (Train on this version adds `datasetTab`): Back and Cancel return to
  // that version and tab instead of Manage runs.
  const datasetTab = initialParam("datasetTab");
  const returnToDataset = initialVersion && datasetTab && !parentJob && !fromScene
    ? () => navigateInApp(recordHref("data", { version: initialVersion, tab: datasetTab }))
    : null;
  // The linked parent was read on its own and can be older than the jobs list; keep it selectable.
  const candidates =
    parentJob && !jobs.some((j) => j.id === parentJob.id) ? [parentJob, ...jobs] : jobs;
  // A parent must be a completed run of the same recipe with a saved checkpoint.
  const eligible = candidates.filter(
    (j) => j.recipe === recipe && j.has_checkpoint && j.state === "completed",
  );
  const selectedParent = eligible.find((j) => j.id === parent);
  // A numerical recipe trains only on dataset versions of its own channel.
  const compatible = !!dataset && chosen?.channel === dataset.channel;

  // Field errors: shown inline and counted in the summary. Every key is checked on each render, so a value that
  // becomes invalid after a catalog refresh (a recipe removed, a parent gone) is reported without a submit.
  // A GPU recipe fixes its own parameters, so only a numerical recipe validates epochs, rate and parent.
  const epochValue = Number(epochs),
    rateValue = Number(rate);
  const errors: Record<string, string> = {};
  if (!chosen) {
    if (recipe) errors.recipe = "The selected recipe is no longer registered. Choose another recipe.";
    else if (fromScene) errors.recipe = "This catalog has no Scene editor recipe. Choose another recipe.";
  } else if (!gpu) {
    if (!dataset) errors.dataset = "Choose a saved dataset version.";
    else if (!compatible)
      errors.dataset = `This recipe requires the ${channelName(chosen.channel || "matching")} channel.`;
    if (!chosen.available) errors.recipe = "This recipe is unavailable on the CPU workers.";
    if (!Number.isInteger(epochValue) || epochValue < 1 || epochValue > config.training.max_epochs)
      errors.epochs = `Epochs must be a whole number from 1 to ${config.training.max_epochs}.`;
    if (!(rateValue > 0)) errors.rate = "Learning rate must be greater than zero.";
    else if (rateValue > config.training.max_learning_rate)
      errors.rate = `Learning rate must be at most ${config.training.max_learning_rate}.`;
    if (mode === "fine-tune" && !selectedParent) errors.parent = "Choose a parent checkpoint.";
  }
  if (sceneRecipe && !recordings.some(r => r.id === recording))
    errors.dataset = sceneError || "Choose a completed demonstration from the Scene editor.";
  const problems = Object.values(errors);
  // A numerical recipe can fine-tune only when it declares a CUDA optimizer (`finetune_device`).
  const supportsCuda = !!recipes.find(r => r.id === recipe)?.finetune_device;
  // Submission rights and hardware, separate from field errors: a GPU recipe needs a valid GPU allocation; a
  // numerical one needs editor access, and a fine-tune also a ready CUDA GPU and a valid single-GPU choice.
  const allowed = !!chosen?.available && (gpu
    ? compute.valid
    : canRun && (!numericalFineTune || (supportsCuda && !!numericalGpu?.ready && numericalCompute.valid)));
  // A GPU run already in progress; the runner may decline another until it finishes, so the summary says so.
  const activeGpu = index?.runs.find((r) => r.state === "running" || r.state === "starting");

  /**
   * Submit the form. Writes POST /api/training/vla/runs for a GPU recipe or POST /api/training/jobs for a numerical
   * one, then toasts and calls onSaved with the confirmed run ID. A failure is toasted and the form stays as it was.
   */
  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy || problems.length || !allowed || !chosen) return;
    // Kept to detect, after the await, that the operator has already left this page.
    const form = event.currentTarget;
    setBusy(true);
    try {
      // Only the values that differ from the workspace defaults are sent, so the run records exactly what was
      // changed for it (shown as "changed for this run" in its inspector). `workspace_revision` names the defaults
      // the form was filled against; the X-Dozo-Config header carries the settings revision.
      const numericalBody = {
        version_id: version, workspace_revision: config.workspace_revision ?? null,
        ...(recipe !== (mode === "fine-tune" ? selectedParent?.recipe : config.training.default_recipe) && {recipe}),
        ...(epochValue !== config.training.default_epochs && {epochs: epochValue}),
        ...(rateValue !== (mode === "fine-tune" ? config.training.finetune_learning_rate : config.training.default_learning_rate) &&
          {learning_rate: rateValue}),
        ...(mode === "fine-tune" ? { parent_job_id: parent, ...numericalCompute.request } : {}),
      };
      // Both paths reuse the request ID of an earlier unconfirmed attempt with the same body and revisions.
      // The GPU path also sends the catalog revision frozen when the page opened; a changed catalog is rejected.
      const id = gpu
        ? (
            await submitVlaRun(
              { kind: "finetune", recipe: chosen.id, ...compute.request, ...(sceneRecipe ? {scene_run_id:recording} : {}) },
              { settings: config.revision, vla: vlaRevision },
            )
          ).id
        : (
            await submitRun("training", config.revision, numericalBody, key =>
              submit<Job>(jobsPath, "train", {...numericalBody, request_id: key}, config.revision))
          ).id;
      // The run exists either way; skip the toast and navigation when the page was left during the request.
      if (!form.isConnected) return;
      toast({
        // A submitted run is a finished action; its progress lives on the run, not in a spinning notice.
        tone: "success",
        title: "Run submitted",
        body: `${chosen.label} · ${id.slice(-6)} · ${gpu ? "GPU runner" : numericalFineTune ? "CUDA GPU" : "CPU worker"}`,
      });
      onSaved(id);
    } catch (e) {
      toast({ tone: "danger", title: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  // Step 2 lists the recipes that can train on the chosen data, plus the current selection. For a numerical
  // launch with a dataset version, the unavailable and incompatible ones collapse behind "Show unavailable or
  // incompatible recipes (n)" so the reason for each stays one click away.
  const [showOther, setShowOther] = useState(false);
  const offered = choices.filter(c => c.id === recipe ||
    (c.available && (c.gpu || !dataset || c.channel === dataset.channel)));
  const canCollapse = !!dataset && !gpu && (!chosen || chosen.available) && offered.length > 0 && offered.length < choices.length;
  // Shown under the step 2 title until a recipe is chosen: why none fits, or what choosing one does.
  const recipeHint = !choices.length
    ? "No training recipes are registered. Ask the Simulation Computer administrator to check the catalog."
    : !dataset && !offered.some(c => c.gpu)
      ? "Save a dataset version to train a numerical model."
      : !offered.length
        ? "No available recipe matches this dataset. Choose another version or check the requirements below."
        : "Choose a recipe to review its training data and parameters.";
  // Summary rows as [label, value, invalid]. An invalid row is drawn in the danger color next to its field error.
  // Revisions are shortened to 8 characters; the full values are recorded on the run.
  const summary: [string, string, boolean?][] = !chosen
    ? [["Recipe", "None selected"], ["Settings revision", config.revision.slice(0, 8)]]
    : gpu
    ? [
        ["Recipe", chosen.id],
        ["Training data", sceneRecipe ? recording || "Choose a scene recording" : "Registered with the recipe"],
        ["Initialization", "Published base weights"],
        ["Parameters", "Set by the recipe"],
        ["Device", compute.label],
        ["Catalog revision", vlaRevision.slice(0, 8) || "—"],
        ["Settings revision", config.revision.slice(0, 8)],
      ]
    : [
        ["Dataset", dataset ? dataset.name + " · v" + dataset.version : "—", !!errors.dataset],
        ["Recipe", chosen.id, !!errors.recipe],
        [
          "Parent",
          mode === "fine-tune" ? (selectedParent ? selectedParent.id.slice(-6) + " · epoch " + selectedParent.epoch : "—") : "From scratch",
          !!errors.parent,
        ],
        ["Epochs", epochs || "—", !!errors.epochs],
        ["Learning rate", rate || "—", !!errors.rate],
        ["Device", numericalFineTune ? numericalCompute.label : chosen.device + " worker"],
        ["Settings revision", config.revision.slice(0, 8)],
      ];

  return (
    <div className="tl-launch-page">
      <PageHeader
        title={gpu ? "Fine-tune OpenVLA" : numericalFineTune ? "Fine-tune numerical model" : "New training run"}
        back={{ onClick: returnToDataset ?? onClose, label: returnToDataset ? "Back to dataset version" : "Back to Manage runs" }}
      >
        {gpu && index &&
          (chosen?.available ? (
            <span className="tl-ready t-success">
              <Icon name="ok" size={14} /> Recipe ready
            </span>
          ) : (
            <span className="tl-ready t-warn" title={chosen?.reason}>
              <Icon name="warn" size={14} stroke={2} /> Recipe unavailable
            </span>
          ))}
      </PageHeader>
      <div className="tl-launch">
        <form id="training-launch" className="tl-launch-form" onSubmit={start} noValidate>
          <Section n={1} title="Dataset version" done={gpu ? !errors.dataset : !!dataset && !errors.dataset}>
            {sceneRecipe ? (
              <label className="field">
                <span>Scene recording</span>
                <Select className="input" disabled={!recordings.length} value={recording} onValueChange={value => setRecording(value)}>
                  {!recordings.length && <option value="">No completed demonstrations</option>}
                  {recordings.map(r => <option key={r.id} value={r.id}>{r.engine} · {r.scene_id.slice(0,14)} · {r.id.slice(-8)}</option>)}
                </Select>
                {errors.dataset && <span className="label">{errors.dataset}</span>}
                {!recordings.length && site.research_components?.studio !== false &&
                  <a href={demonstrationHref()}>Record a demonstration in the Scene editor</a>}
              </label>
            ) : gpu ? (
              <div className="field">
                <span>Training data</span>
                <div className="input tl-static">
                  <Icon name="data" size={16} />
                  Registered with the recipe
                </div>
                <span className="label">{chosen?.description}</span>
              </div>
            ) : (
              <label className="field">
                <span>Dataset version</span>
                <Select
                  className="input"
                  value={version}
                  disabled={!versions.length}
                  aria-invalid={!!errors.dataset}
                  onValueChange={(next) => {
                    setVersion(next);
                    // Keep a recipe that still trains on the new version's channel; otherwise fall back to the
                    // workspace default for that channel and drop the parent, which belonged to the old recipe.
                    const channel = versions.find((v) => v.id === next)?.channel;
                    if (!recipes.some((r) => r.id === recipe && r.available && r.channel === channel)) {
                      setRecipe(configuredRecipe(next));
                      setParent("");
                    }
                  }}
                >
                  <option value="" disabled>
                    {versions.length ? "Select a saved version" : "No saved dataset versions"}
                  </option>
                  {versions.map((v) => (
                    <option value={v.id} key={v.id}>
                      {v.name} · v{v.version}
                    </option>
                  ))}
                </Select>
                {!versions.length && <a href={routeHref("data")}>Create a dataset version</a>}
                {dataset && (
                  <span className="label">
                    {channelName(dataset.channel)} · {numberLabel(dataset.splits.train)} training ·{" "}
                    {numberLabel(dataset.splits.validation)} validation transitions
                    {dataset.run_count != null && ` · ${dataset.run_count} source runs`}
                  </span>
                )}
                {errors.dataset && (
                  <span className="field-error">
                    <Icon name="warn" size={12} stroke={2} /> {errors.dataset}
                  </span>
                )}
              </label>
            )}
          </Section>

          <Section n={2} title="Recipe" done={!!chosen?.available && !errors.recipe} current={!chosen}>
            {!chosen && !errors.recipe && <p className="label">{recipeHint}</p>}
            {index && (!canCollapse || showOther) && <TrainingSetup index={index} />}
            <div className="tl-recipes" role="radiogroup" aria-label="Training recipe">
              {(canCollapse && !showOther ? offered : choices).map((c) => {
                // An unavailable or incompatible recipe stays selectable so its reason can be read and the
                // summary shows the field error; the Submit button stays disabled for it.
                const mismatch = !c.gpu && !!dataset && c.channel !== dataset.channel;
                const off = !c.available || mismatch;
                return (
                  <label key={c.id} className={"tl-recipe" + (off ? " off" : "")}>
                    <input
                      type="radio"
                      name="recipe"
                      value={c.id}
                      checked={recipe === c.id}
                      onChange={() => {
                        setRecipe(c.id);
                        setParent("");
                      }}
                    />
                    <span className="tl-recipe-top">
                      <b>{c.label}</b>
                      <span className="chip mono">{c.available ? (!c.gpu && mode === "fine-tune" ? "CUDA" : c.device) : "Unavailable"}</span>
                    </span>
                    <span className="mono label">{c.id}</span>
                    <span className="label">
                      {mismatch
                        ? `Requires the ${channelName(c.channel || "matching")} channel.`
                        : c.description}
                    </span>
                    {!c.available && <span className="label t-warn">{c.reason || "No CPU worker offers this recipe now."}</span>}
                  </label>
                );
              })}
            </div>
            {canCollapse && <button type="button" className="text-btn" aria-expanded={showOther} onClick={() => setShowOther(!showOther)}>
              {showOther ? "Hide other recipes" : "Show unavailable or incompatible recipes (" + (choices.length - offered.length) + ")"}
            </button>}
            {errors.recipe && <span className="field-error">{errors.recipe}</span>}
            {chosen && !chosen.gpu && <p className="label">This recipe trains a state-dynamics model. Compare its runs in Training →
              Metrics and test its predictions from Checkpoints. Benchmarks and Compare score fine-tuned policies.</p>}
          </Section>

          {chosen && <Section
            n={3}
            title="Initialization"
            done={gpu || mode === "train" || !!selectedParent}
            current={!gpu && mode === "fine-tune" && !selectedParent}
          >
            {gpu ? (
              <p className="tl-text">
                Starts from the published base weights pinned by the recipe and trains LoRA
                adapters. Continue from a saved adapter is not offered by the GPU runner.
              </p>
            ) : (
              <>
                <div className="tl-radios" role="radiogroup" aria-label="Initialization">
                  {(
                    [
                      ["train", "Train from scratch"],
                      ["fine-tune", "Fine-tune checkpoint"],
                    ] as const
                  ).map(([value, label]) => (
                    <label key={value}>
                      <input
                        type="radio"
                        name="init"
                        checked={mode === value}
                        onChange={() => {
                          // Each mode has its own default learning rate. Switch the field to the new mode's
                          // default only while it still holds the old mode's default, so a typed rate survives.
                          const defaults = config.training;
                          const old = mode === "fine-tune" ? defaults.finetune_learning_rate : defaults.default_learning_rate;
                          if (Number(rate) === old)
                            setRate(
                              String(value === "fine-tune" ? defaults.finetune_learning_rate : defaults.default_learning_rate),
                            );
                          setMode(value);
                        }}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                {mode === "fine-tune" && (
                  <fieldset className="tl-checkpoints">
                    <legend>Parent checkpoint</legend>
                    {eligible.length ? (
                      eligible.map((j) => {
                        const v = versions.find((x) => x.id === j.version_id);
                        return (
                          <label key={j.id} className={parent === j.id ? "on" : ""}>
                            <input
                              type="radio"
                              name="parent"
                              value={j.id}
                              checked={parent === j.id}
                              onChange={() => setParent(j.id)}
                            />
                            <Icon name={parent === j.id ? "check" : "dot"} size={14} stroke={2.2} />
                            <span className="mono">
                              {j.id.slice(-6)} · epoch {j.epoch}
                            </span>
                            <span className="label">
                              {v ? v.name + " v" + v.version : j.version_id} · <Time at={j.created_at} />
                            </span>
                            <span className="mono label">
                              val {displayMetric(j.metrics?.validation_loss)}
                            </span>
                          </label>
                        );
                      })
                    ) : (
                      <p className="label">No completed checkpoints for this recipe.</p>
                    )}
                    {errors.parent && <span className="field-error">{errors.parent}</span>}
                  </fieldset>
                )}
              </>
            )}
          </Section>}

          {chosen && <Section
            n={4}
            title="Training parameters"
            done={gpu || (!errors.epochs && !errors.rate)}
            caption={gpu ? "Set by the recipe" : `${epochs || "—"} epochs · LR ${rate || "—"}`}
          >
            {gpu && compute.controls}
            {numericalFineTune && numericalCompute.controls}
            {gpu ? (
              <p className="tl-text">
                Steps, learning rate and adapter settings come from the registered recipe so every
                run of it stays comparable. Run details records the exact configuration.
              </p>
            ) : (
              <div className="tl-params">
                <p className="label">Edits apply to this run. Workspace defaults stay available for the next run.</p>
                <label className="field">
                  <span>Epochs</span>
                  <input
                    className="input mono"
                    type="number"
                    min="1"
                    max={config.training.max_epochs}
                    step="1"
                    value={epochs}
                    aria-label="Epochs"
                    aria-describedby={errors.epochs ? "epochs-error" : undefined}
                    aria-invalid={!!errors.epochs}
                    onChange={(e) => setEpochs(e.target.value)}
                  />
                  {errors.epochs && (
                    <span id="epochs-error" className="field-error">
                      <Icon name="warn" size={12} stroke={2} /> {errors.epochs}
                    </span>
                  )}
                </label>
                <label className="field">
                  <span>Learning rate</span>
                  <input
                    className="input mono"
                    type="number"
                    min="0"
                    max={config.training.max_learning_rate}
                    step="any"
                    value={rate}
                    aria-label="Learning rate"
                    aria-describedby={errors.rate ? "rate-error" : undefined}
                    aria-invalid={!!errors.rate}
                    onChange={(e) => setRate(e.target.value)}
                  />
                  {errors.rate && (
                    <span id="rate-error" className="field-error">
                      <Icon name="warn" size={12} stroke={2} /> {errors.rate}
                    </span>
                  )}
                </label>
              </div>
            )}
          </Section>}

          {/* Benchmark suites score OpenVLA checkpoints only. The list matches the recipe's input (scene */}
          {/* demonstrations or the registered dataset) and leaves out the foundation-model suites. */}
          {gpu && index && (selectedRecipe?.policy_id ?? "openvla") === "openvla" && (
            <Section n={5} title="Benchmarks after training" done={false}>
              <p className="tl-text">
                Score the saved checkpoint with these suites from Manage runs once training
                completes. The GPU runs one job at a time.
              </p>
              <ul className="tl-suites">
                {index.suites.filter((s) => !s.foundation_model && (s.input === "scene_demonstrations") === sceneRecipe).map((s) => (
                  <li key={s.id}>
                    <Icon name="gauge" size={14} />
                    <span>
                      {s.label}
                      <span className="label">
                        {s.kind === "offline" ? "Offline" : "Closed-loop simulation"} · {s.description}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </form>

        <aside className="card tl-summary" aria-label="Summary">
          <h2 className="h2">Summary</h2>
          <dl>
            {summary.map(([k, v, bad]) => (
              <div key={k}>
                <dt className="label">{k}</dt>
                <dd className={"mono" + (bad ? " t-danger" : "")}>{v}</dd>
              </div>
            ))}
          </dl>
          {/* The banners beside Submit say why it is disabled: field errors, a missing CUDA optimizer or GPU */}
          {/* for a numerical fine-tune, read-only access, or the GPU recipe's blocker. */}
          {problems.length > 0 && (
            <Banner tone="danger" icon="warn">
              <b>
                {problems.length} {problems.length === 1 ? "field needs" : "fields need"} attention.
              </b>{" "}
              {problems.join(" ")}
            </Banner>
          )}
          {numericalFineTune && canRun && (!supportsCuda || !numericalGpu?.ready) && (
            <Banner tone="warn">{supportsCuda ? numericalGpu?.message || "Checking CUDA GPU availability." : "This recipe has no CUDA optimizer."}</Banner>
          )}
          {(gpu ? !index?.operator : !canRun) ? (
            <Banner tone="info" icon="lock">Read-only access. A workspace editor can start training.</Banner>
          ) : gpu && chosen?.reason && <Banner tone="warn">{chosen.reason}</Banner>}
          {gpu && activeGpu && (
            <Banner tone="info">
              {activeGpu.label} · {activeGpu.id.slice(-6)} is using the GPU. The runner may decline
              this run until it finishes.
            </Banner>
          )}
          {chosen && !gpu && !numericalFineTune && queued != null && (
            <Banner tone="info">
              {queued} queued · {workers ?? "—"} CPU {workers === 1 ? "worker" : "workers"} online. CPU jobs are processed in submission order.
            </Banner>
          )}
          <button
            type="submit"
            form="training-launch"
            className="btn primary lg"
            disabled={busy || !allowed || problems.length > 0}
          >
            <Icon name={busy ? "running" : "play"} size={14} stroke={2} />
            {busy ? "Submitting…" : !chosen ? "Start training" : gpu ? "Start fine-tuning" : "Queue job"}
          </button>
          <button type="button" className="btn lg" onClick={returnToDataset ?? onClose}>
            Cancel
          </button>
        </aside>
      </div>
    </div>
  );
}
