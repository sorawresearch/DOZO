import { submitRun } from "../runSubmission";
import { useComputeAllocation } from "./ComputeAllocation";
import { Select } from "../ui/Select";
// Launch a training run as a page. Source: design/prototype/Launch.dc.html.
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Banner, Icon, PageHeader, useToast } from "../ui";
import {
  channelName,
  displayMetric,
  jobsPath,
  submit,
  type Dataset,
  type Job,
  type Recipe,
} from "./api";
import { usePoll } from "../data";
import { useResearchSettings } from "./ResearchSettings";
import { numberLabel } from "./TrainingMetrics";
import { utcLabel } from "./trainingMetricSeries";
import { submitVlaRun } from "./VlaLaunch";
import type { VlaIndex } from "./vlaApi";

type Choice = {
  id: string;
  label: string;
  description: string;
  device: string;
  gpu: boolean;
  available: boolean;
  channel: string | null;
};

function Section({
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
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const config = useResearchSettings();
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
      channel: null,
    })),
    ...recipes.map((r) => ({ ...r, gpu: false })),
  ];
  const [version, setVersion] = useState(
    () => parentJob?.version_id || initialVersion || versions[0]?.id || "",
  );
  function cpuDefault(versionId: string) {
    const channel = versions.find((v) => v.id === versionId)?.channel;
    const compatible = recipes.filter((r) => r.available && r.channel === channel);
    return (
      compatible.find((r) => r.id === config.training.default_recipe)?.id ||
      compatible[0]?.id ||
      ""
    );
  }
  const [recipe, setRecipe] = useState(
    () =>
      parentJob?.recipe ||
      (initialVersion ? cpuDefault(initialVersion) : "") ||
      index?.recipes[0]?.id ||
      cpuDefault(version),
  );
  const chosen = choices.find((c) => c.id === recipe);
  const gpu = !!chosen?.gpu;
  const selectedRecipe = index?.recipes.find(r => r.id === recipe);
  const compute = useComputeAllocation(index?.execution, selectedRecipe?.multi_gpu ?? true);
  const sceneRecipe = selectedRecipe?.input === "scene_demonstrations";
  const {data: sceneArchive, error: sceneError} = usePoll<{runs: {id:string; scene_id:string; state:string; mode:string; engine:string; demonstrations_sha256?:string}[]}>(
    sceneRecipe ? "/api/scenes/runs" : null, config.ui.jobs_poll_ms);
  const recordings = sceneArchive?.runs.filter(r => r.state === "completed" && r.mode === "demonstrate" && r.demonstrations_sha256) ?? [];
  const [requestedRecording, setRecording] = useState("");
  const recording = requestedRecording || recordings[0]?.id || "";
  const dataset = versions.find((v) => v.id === version);
  const [mode, setMode] = useState(parentJob ? "fine-tune" : "train");
  const [parent, setParent] = useState(parentJob?.id || "");
  const [epochs, setEpochs] = useState(String(config.training.default_epochs));
  const [rate, setRate] = useState(
    String(parentJob ? config.training.finetune_learning_rate : config.training.default_learning_rate),
  );
  const [touched, touch] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, fail] = useState("");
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
  if (!chosen) errors.recipe = "Choose a recipe.";
  else if (!gpu) {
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
  const numericalFineTune = !gpu && mode === "fine-tune";
  const supportsCuda = !!recipes.find(r => r.id === recipe)?.finetune_device;
  const allowed = gpu ? !!chosen?.available && compute.valid : canRun && (!numericalFineTune || (supportsCuda && !!numericalGpu?.ready && numericalCompute.valid));
  const activeGpu = index?.runs.find((r) => r.state === "running" || r.state === "starting");

  async function start(event: FormEvent) {
    event.preventDefault();
    touch(true);
    if (busy || problems.length || !allowed || !chosen) return;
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
      toast({
        tone: "accent",
        title: "Run submitted",
        body: `${chosen.label} · ${id.slice(-6)} is ${gpu ? "starting on the GPU runner" : numericalFineTune ? "queued for a CUDA GPU" : "queued for a CPU worker"}.`,
      });
      onSaved(id);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const show = (key: string) => (touched || key === "dataset" ? errors[key] : "");

  const summary: [string, string, boolean?][] = gpu
    ? [
        ["Recipe", chosen?.id ?? "—"],
        ["Training data", sceneRecipe ? recording || "Choose a scene recording" : "Registered with the recipe"],
        ["Initialization", "Published base weights"],
        ["Parameters", "Set by the recipe"],
        ["Device", compute.label],
        ["Catalog revision", vlaRevision.slice(0, 8) || "—"],
        ["Settings revision", config.revision.slice(0, 8)],
      ]
    : [
        ["Dataset", dataset ? dataset.name + " · v" + dataset.version : "—", !!errors.dataset],
        ["Recipe", chosen?.id ?? "—", !!errors.recipe],
        [
          "Parent",
          mode === "fine-tune" ? (selectedParent ? selectedParent.id.slice(-6) + " · epoch " + selectedParent.epoch : "—") : "From scratch",
          !!errors.parent,
        ],
        ["Epochs", epochs || "—", !!errors.epochs],
        ["Learning rate", rate || "—", !!errors.rate],
        ["Device", numericalFineTune ? numericalCompute.label : chosen ? chosen.device + " worker" : "—"],
        ["Settings revision", config.revision.slice(0, 8)],
      ];

  return (
    <div className="tl-launch-page">
      <PageHeader
        eyebrow="Training · Manage runs"
        title={gpu ? "Fine-tune OpenVLA" : numericalFineTune ? "Fine-tune numerical model" : "New training job"}
        back={{ onClick: onClose, label: "Back to Manage runs" }}
      >
        {index &&
          (index.readiness.ready ? (
            <span className="tl-ready t-success">
              <Icon name="ok" size={14} /> GPU runner ready
            </span>
          ) : (
            <span className="tl-ready t-warn" title={index.readiness.message}>
              <Icon name="warn" size={14} stroke={2} /> GPU runner unavailable
            </span>
          ))}
      </PageHeader>
      <div className="tl-launch">
        <form id="training-launch" className="tl-launch-form" onSubmit={start} noValidate>
          <Section n={1} title="Dataset version" done={gpu ? !errors.dataset : !!dataset && !errors.dataset}>
            {sceneRecipe ? (
              <label className="field">
                <span>Scene recording</span>
                <Select className="input" value={recording} onValueChange={value => setRecording(value)}>
                  {!recordings.length && <option value="">No completed demonstrations</option>}
                  {recordings.map(r => <option key={r.id} value={r.id}>{r.engine} · {r.scene_id.slice(0,14)} · {r.id.slice(-8)}</option>)}
                </Select>
                {errors.dataset && <span className="label">{errors.dataset}</span>}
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
                  aria-invalid={!!show("dataset")}
                  onValueChange={(next) => {
                    setVersion(next);
                    const channel = versions.find((v) => v.id === next)?.channel;
                    if (!recipes.some((r) => r.id === recipe && r.available && r.channel === channel)) {
                      setRecipe(cpuDefault(next) || recipe);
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
                {dataset && (
                  <span className="label">
                    {channelName(dataset.channel)} · {numberLabel(dataset.splits.train)} training ·{" "}
                    {numberLabel(dataset.splits.validation)} validation transitions
                    {dataset.run_count != null && ` · ${dataset.run_count} source runs`}
                  </span>
                )}
                {show("dataset") && (
                  <span className="field-error">
                    <Icon name="warn" size={12} stroke={2} /> {errors.dataset}
                  </span>
                )}
              </label>
            )}
          </Section>

          <Section n={2} title="Recipe" done={!!chosen && !errors.recipe}>
            <div className="tl-recipes" role="radiogroup" aria-label="Training recipe">
              {choices.map((c) => {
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
                  </label>
                );
              })}
            </div>
            {show("recipe") && <span className="field-error">{errors.recipe}</span>}
          </Section>

          <Section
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
                    {show("parent") && <span className="field-error">{errors.parent}</span>}
                  </fieldset>
                )}
              </>
            )}
          </Section>

          <Section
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
                    aria-invalid={!!show("epochs")}
                    onChange={(e) => setEpochs(e.target.value)}
                  />
                  {show("epochs") && (
                    <span className="field-error">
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
                    aria-invalid={!!show("rate")}
                    onChange={(e) => setRate(e.target.value)}
                  />
                  {show("rate") && (
                    <span className="field-error">
                      <Icon name="warn" size={12} stroke={2} /> {errors.rate}
                    </span>
                  )}
                </label>
              </div>
            )}
          </Section>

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
                <dd className={"mono" + (bad && touched ? " t-danger" : "")}>{v}</dd>
              </div>
            ))}
          </dl>
          {touched && problems.length > 0 && (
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
          {!allowed && !(numericalFineTune && canRun) &&
            (gpu && index?.operator && !index.readiness.ready ? (
              <Banner tone="warn">{index.readiness.message}</Banner>
            ) : (
              <Banner tone="info" icon="lock">
                Read-only access. A workspace editor can start training.
              </Banner>
            ))}
          {gpu && activeGpu && (
            <Banner tone="info">
              {activeGpu.label} · {activeGpu.id.slice(-6)} is using the GPU. The runner may decline
              this run until it finishes.
            </Banner>
          )}
          {!gpu && !numericalFineTune && queued != null && (
            <Banner tone="info">
              {queued} queued · {workers ?? "—"} CPU workers online. CPU jobs are processed in submission order.
            </Banner>
          )}
          {error && <Banner tone="danger">{error}</Banner>}
          <button
            type="submit"
            form="training-launch"
            className="btn primary lg"
            disabled={busy || !allowed || (touched && problems.length > 0)}
          >
            <Icon name={busy ? "running" : "play"} size={14} stroke={2} />
            {busy ? "Submitting…" : gpu ? "Start fine-tuning" : "Queue job"}
          </button>
          <button type="button" className="btn lg" onClick={onClose}>
            Cancel
          </button>
        </aside>
      </div>
    </div>
  );
}
