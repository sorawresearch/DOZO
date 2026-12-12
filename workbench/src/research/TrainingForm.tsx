import { submitRun } from "../runSubmission";
import { navigateInApp } from "../appNavigation";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useComputeAllocation } from "./ComputeAllocation";
import { Select } from "../ui/Select";
// Launch a training run as a page. Source: design/prototype/Launch.dc.html.
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Banner, Icon, PageHeader, useToast } from "../ui";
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
import { utcLabel } from "./trainingMetricSeries";
import { submitVlaRun } from "./VlaLaunch";
import type { VlaIndex } from "./vlaApi";

export function recipeBlocker(index: VlaIndex, recipe: VlaIndex["recipes"][number]) {
  if (recipe.readiness?.ready === false) return recipe.readiness.message;
  if (!index.readiness.ready) return index.readiness.message;
}

export function TrainingSetup({ index }: { index: VlaIndex }) {
  const devices = index.execution?.devices;
  const missingRuntime = index.recipes.some(r => r.readiness?.ready === false);
  if (!devices || (index.readiness.ready && !missingRuntime)) return null;
  const available = devices.some(d => d.ready);
  return (
    <p className="label">
      {!devices.length ? "No CUDA GPU detected." : available ? "CUDA GPU available." : "All GPUs are busy or reserved. Wait for a free GPU."}
      {(!devices.length || missingRuntime) && <> Ask the research host administrator to check the missing requirements.{" "}
        <a href="/docs/en/training.html#select-training-hardware-and-a-time-limit" target="_blank" rel="noreferrer">Training setup guide</a>
      </>}
    </p>
  );
}

type Choice = {
  id: string;
  label: string;
  description: string;
  device: string;
  gpu: boolean;
  available: boolean;
  /** Why the recipe cannot run now, shown on its card. */
  reason?: string;
  channel: string | null;
};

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
  const numericalCompute = useComputeAllocation(index?.execution, false, false);
  const toast = useToast();
  // Freeze the GPU catalog revision while the form is open; the service rejects a stale one.
  const [vlaRevision] = useState(() => index?.revision ?? "");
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
  function configuredRecipe(versionId: string) {
    const channel = versions.find((v) => v.id === versionId)?.channel;
    if (!channel) return "";
    return recipes.find(r => r.id === config.training.default_recipe && r.available && r.channel === channel)?.id ?? "";
  }
  const [recipe, setRecipe] = useState(() => {
    if (parentJob) return parentJob.recipe;
    if (fromScene) return index?.recipes.find(r => r.input === "scene_demonstrations")?.id ?? "";
    return configuredRecipe(version);
  });
  const chosen = choices.find((c) => c.id === recipe);
  const gpu = !!chosen?.gpu;
  const selectedRecipe = index?.recipes.find(r => r.id === recipe);
  const compute = useComputeAllocation(index?.execution, selectedRecipe?.multi_gpu ?? true);
  const sceneRecipe = selectedRecipe?.input === "scene_demonstrations";
  const {data: sceneArchive, error: sceneError} = usePoll<{runs: SceneRun[]}>(
    sceneRecipe ? "/api/scenes/runs" : null, config.ui.jobs_poll_ms);
  const recordings = sceneArchive?.runs.filter(isTrainingRecording) ?? [];
  const [recording, setRecording] = useState("");
  const firstRecording = recordings[0]?.id;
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
  const [busy, setBusy] = useState(false),
    [error, fail] = useState("");
  const numericalFineTune = !!chosen && !gpu && mode === "fine-tune";
  const [initial] = useState({ version, recipe, mode, parent, epochs, rate });
  const dirty = version !== initial.version || (recipe !== initial.recipe && !!(gpu || dataset)) ||
    mode !== initial.mode || parent !== initial.parent || epochs !== initial.epochs || rate !== initial.rate ||
    (sceneRecipe && !!recording && recording !== firstRecording) || (gpu ? compute.edited : numericalFineTune && numericalCompute.edited);
  useDraftNavigationGuard(dirty && !busy, "Discard unsaved training changes?");
  const datasetTab = initialParam("datasetTab");
  const returnToDataset = initialVersion && datasetTab && !parentJob && !fromScene
    ? () => navigateInApp(recordHref("data", { version: initialVersion, tab: datasetTab }))
    : null;
  const candidates =
    parentJob && !jobs.some((j) => j.id === parentJob.id) ? [parentJob, ...jobs] : jobs;
  const eligible = candidates.filter(
    (j) => j.recipe === recipe && j.has_checkpoint && j.state === "completed",
  );
  const selectedParent = eligible.find((j) => j.id === parent);
  const compatible = !!dataset && chosen?.channel === dataset.channel;

  // Field errors: shown inline and counted in the summary.
  const epochValue = Number(epochs),
    rateValue = Number(rate);
  const errors: Record<string, string> = {};
  if (!chosen) {
    if (recipe) errors.recipe = "The selected recipe is no longer registered. Choose another recipe.";
    else if (fromScene) errors.recipe = "This catalog has no Scene Studio recipe. Choose another recipe.";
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
    errors.dataset = sceneError || "Choose a completed demonstration from Scene Studio.";
  const problems = Object.values(errors);
  const supportsCuda = !!recipes.find(r => r.id === recipe)?.finetune_device;
  const allowed = !!chosen?.available && (gpu
    ? compute.valid
    : canRun && (!numericalFineTune || (supportsCuda && !!numericalGpu?.ready && numericalCompute.valid)));
  const activeGpu = index?.runs.find((r) => r.state === "running" || r.state === "starting");

  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy || problems.length || !allowed || !chosen) return;
    const form = event.currentTarget;
    setBusy(true);
    fail("");
    try {
      const numericalBody = {
        version_id: version, workspace_revision: config.workspace_revision ?? null,
        ...(recipe !== (mode === "fine-tune" ? selectedParent?.recipe : config.training.default_recipe) && {recipe}),
        ...(epochValue !== config.training.default_epochs && {epochs: epochValue}),
        ...(rateValue !== (mode === "fine-tune" ? config.training.finetune_learning_rate : config.training.default_learning_rate) &&
          {learning_rate: rateValue}),
        ...(mode === "fine-tune" ? { parent_job_id: parent, ...numericalCompute.request } : {}),
      };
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
      if (!form.isConnected) return;
      toast({
        // A submitted run is a finished action; its progress lives on the run, not in a spinning notice.
        tone: "success",
        title: "Run submitted",
        body: `${chosen.label} · ${id.slice(-6)} · ${gpu ? "GPU runner" : numericalFineTune ? "CUDA GPU" : "CPU worker"}`,
      });
      onSaved(id);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const [showOther, setShowOther] = useState(false);
  const offered = choices.filter(c => c.id === recipe ||
    (c.available && (c.gpu || !dataset || c.channel === dataset.channel)));
  const canCollapse = !!dataset && !gpu && (!chosen || chosen.available) && offered.length > 0 && offered.length < choices.length;
  const recipeHint = !choices.length
    ? "No training recipes are registered. Ask the research host administrator to check the catalog."
    : !dataset && !offered.some(c => c.gpu)
      ? "Save a dataset version to train a numerical model."
      : !offered.length
        ? "No available recipe matches this dataset. Choose another version or check the requirements below."
        : "Choose a recipe to review its training data and parameters.";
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
        eyebrow="Training · Manage runs"
        title={gpu ? "Fine-tune OpenVLA" : numericalFineTune ? "Fine-tune numerical model" : "New training job"}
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
                  <a href={demonstrationHref()}>Record a demonstration in Scene Studio</a>}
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
                              {v ? v.name + " v" + v.version : j.version_id} · {utcLabel(j.created_at)}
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
          {error && <Banner tone="danger">{error}</Banner>}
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
