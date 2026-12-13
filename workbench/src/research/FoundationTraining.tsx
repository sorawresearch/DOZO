// Training → Foundation models (`?view=foundation&stage=pretrain|finetune&model=<id>`): pre-train or fine-tune a
// published foundation model with its official trainer on the Simulation Computer's GPUs.
//
// The model catalog comes from TrainingWorkspace (GET /api/training/vla: `foundation_models`, GPUs, the caller's
// editor flag and the catalog revision). For the chosen model and stage the page reads
// GET /api/training/foundation/preflight?model=&stage= for the registered datasets, the GPU bounds and the
// readiness checks, and the same URL with `dataset` (and changed `parameters`) for the chosen dataset.
//
// A workspace editor registers a Hugging Face dataset import (FoundationRegister), chooses a dataset, adjusts the
// recipe's job parameters and the GPU allocation, rechecks readiness and starts the run with
// POST /api/training/vla/runs (kind `foundation`). Viewers see the recipe and its checks; Start stays disabled.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, PanelPending, Time, useToast } from "../ui";
import { Select } from "../ui/Select";
import { useComputeAllocation } from "./ComputeAllocation";
import { recordHref } from "./api";
import { RegisterDataset } from "./FoundationRegister";
import { handbookHref } from "../handbookLinks";
import { useResearchSettings } from "./ResearchSettings";
import { submitVlaRun } from "./VlaLaunch";
import { stageLabels, type FoundationModel, type FoundationPreflight, type FoundationStage, type FoundationRecipe as Recipe, type TrainingParameters, type VlaIndex } from "./vlaApi";
import "./foundation.css";

/** External links of a model: its official code, each published weight repository and its references. */
function SourceLinks({ model }: { model: FoundationModel }) {
  return (
    <div className="foundation-links">
      {model.source && <a href={model.source.url} target="_blank" rel="noreferrer">
        Official code <Icon name="external" size={12} />
      </a>}
      {model.weights.map(weight => <a key={weight.id} href={weight.url} title={weight.description} target="_blank" rel="noreferrer">
        {weight.repo ?? weight.id} <Icon name="external" size={12} />
      </a>)}
      {model.references?.map(reference => <a key={reference.url} href={reference.url} target="_blank" rel="noreferrer">
        {reference.label} <Icon name="external" size={12} />
      </a>)}
    </div>
  );
}

/**
 * The recipe's adjustable settings for one run (`recipe.job_parameters`), in a disclosure.
 *
 * Each field shows the override, else the dataset's registered value. A setting named by `memory_by_setting`
 * offers only the values that have a memory requirement; the others are number inputs whose step follows the
 * recipe's sample value (whole or fractional).
 *
 * @param registered The chosen dataset's registered settings, from its preflight.
 * @param changes Overrides for this run only; an emptied field drops its override.
 * @param onChange Receives the next set of overrides; the parent rechecks the preflight with them.
 */
function JobParameters({ recipe, registered, changes, onChange }: {
  recipe: Recipe; registered: TrainingParameters; changes: TrainingParameters;
  onChange: (parameters: TrainingParameters) => void;
}) {
  // Store a number when the recipe's sample value is a number, so the preflight and the run get typed values.
  function update(name: string, raw: string) {
    const next = { ...changes };
    if (!raw) delete next[name];
    else next[name] = typeof recipe.sample_settings?.[name] === "number" ? Number(raw) : raw;
    onChange(next);
  }
  return <details className="foundation-sources">
    <summary>Training parameters</summary>
    <div className="foundation-parameters">
      {recipe.job_parameters!.map(name => {
        const choices = recipe.memory_by_setting?.key === name ? Object.keys(recipe.memory_by_setting.min_total_memory_gib) : [];
        const value = changes[name] ?? registered[name] ?? "";
        const label = name.charAt(0).toUpperCase() + name.slice(1).replaceAll("_", " ");
        return <div className="field" key={name}>
          <label htmlFor={"parameter-" + name}>{label}</label>
          {choices.length ? <Select id={"parameter-" + name} value={String(value)} onValueChange={v => update(name, v)}>
            <option value="">Recipe default</option>
            {choices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
          </Select> : <input id={"parameter-" + name} type="number"
            step={Number.isInteger(recipe.sample_settings?.[name]) ? 1 : "any"}
            className="input" placeholder={String(recipe.sample_settings?.[name] ?? "")} value={value}
            onChange={event => update(name, event.target.value)} />}
          <span className="label">{recipe.settings_help?.[name]}</span>
        </div>;
      })}
    </div>
    {Object.keys(changes).length > 0 && <button type="button" className="btn ghost sm" onClick={() => onChange({})}>Restore registered settings</button>}
  </details>;
}

/**
 * The recipe card and Run readiness aside for one model and stage. Mounted with a key of model, stage and catalog
 * revision, so a changed catalog starts the form afresh.
 *
 * @param index The GPU recipe catalog; its `revision` is sent with the submission and a changed one is rejected.
 * @param onSaved Receives the new run ID after the server accepted the submission.
 */
function FoundationRecipe({ model, stage, index, onSaved }: {
  model: FoundationModel; stage: FoundationStage; index: VlaIndex; onSaved: (id: string) => void;
}) {
  const settings = useResearchSettings();
  const toast = useToast();
  const [dataset, setDataset] = useState("");
  // Incremented by Recheck and after a registration; both preflight reads take it as their revision.
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [parameters, setParameters] = useState<TrainingParameters>({});
  const query = new URLSearchParams({ model: model.id, stage });
  const preflight = "/api/training/foundation/preflight?" + query;
  // The stage response supplies the authorized datasets. Readiness for one dataset
  // belongs to its own URL, so an old result cannot enable a different submission.
  const catalogCheck = usePoll<FoundationPreflight>(preflight, settings.ui.detail_poll_ms, refresh, false);
  query.set("dataset", dataset);
  const hasChanges = Object.keys(parameters).length > 0;
  if (hasChanges) query.set("parameters", JSON.stringify(parameters));
  const selectedCheck = usePoll<FoundationPreflight>(
    dataset ? "/api/training/foundation/preflight?" + query : null, settings.ui.detail_poll_ms, refresh, false,
  );
  const check = dataset ? selectedCheck : catalogCheck;
  const recipe = model.stages[stage]!;
  const initialWeights = model.weights.find(weight => weight.id === recipe.weight);
  // GPU count and memory bounds from the preflight, else the recipe's published minimums. Until a preflight
  // answers, the allocation stays on one GPU; a null `max_gpus` allows any number.
  const limits = check.data ?? catalogCheck.data;
  const bounds = {
    min: limits?.min_gpus ?? 1, max: limits ? limits.max_gpus : 1,
    memoryGiB: limits?.min_memory_gib ?? recipe.min_memory_gib,
    totalMemoryGiB: limits?.min_total_memory_gib ?? recipe.min_total_memory_gib,
  };
  const compute = useComputeAllocation(index.execution, bounds.max !== 1, true, bounds);
  const datasets = check.data?.datasets ?? catalogCheck.data?.datasets ?? [];
  // With one registered dataset there is nothing to choose, so the form opens with it selected once.
  const preselected = useRef(false);
  const only = datasets.length === 1 ? datasets[0].id : "";
  useEffect(() => {
    if (preselected.current || !only) return;
    preselected.current = true;
    setDataset(current => current || only);
  }, [only]);
  const allocationReady = !!index.execution && compute.valid;
  // A preflight read is failing while an earlier answer is still shown, so the checks on screen may be stale.
  const preflightDelayed = check.delayed || catalogCheck.delayed;
  // Both preflights answered for the latest Recheck without error. Only a current answer can enable Start, so
  // readiness from before a Recheck never authorizes a submission.
  const current = check.readRevision === refresh && catalogCheck.readRevision === refresh &&
    !preflightDelayed && !check.error && !catalogCheck.error;
  // After a Recheck, the time of the newer of the two reads (`lastRead` is in milliseconds), in seconds for <Time>.
  const rechecked = refresh && current && catalogCheck.lastRead && check.lastRead
    ? Math.max(catalogCheck.lastRead, check.lastRead) / 1000 : null;
  const inputReady = current && !!check.data?.ready && allocationReady;
  const canSubmit = !!(!catalogCheck.error && index.operator && index.execution && datasets.some(item => item.id === dataset)
    && inputReady && !check.error && !busy);
  const noGpu = !!index.execution && !index.execution.devices.length;
  // The first thing that keeps Start disabled, in the order an operator would fix it.
  // The notice above the form is the one place that names a missing GPU.
  const blocker = busy || canSubmit ? "" : !index.operator ? "" : noGpu ? "Training cannot start on this installation."
    : !datasets.some(item => item.id === dataset) ? "Choose a registered dataset."
    : check.data && !check.data.ready ? check.data.message : !allocationReady ? "Review the selected GPU allocation." : "";
  /**
   * Submit the run: POST /api/training/vla/runs with recipe `<model>.<stage>`, the dataset, the overrides and the
   * GPU allocation, under the settings and catalog revisions. On success a toast names the run and onSaved opens it.
   */
  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      const run = await submitVlaRun(
        { kind: "foundation", recipe: model.id + "." + stage, dataset_id: dataset, ...(hasChanges && { parameters }), ...compute.request },
        { settings: settings.revision, vla: index.revision },
      );
      toast({ tone: "success", title: "Training submitted", body: run.label });
      onSaved(run.id);
    } catch (err) {
      toast({ tone: "danger", title: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="foundation-recipe">
      <section className="card tl-step" aria-label="Foundation recipe">
        <header>
          <h2 className="h2">{model.label}</h2>
          <p className="tl-text">{recipe.description}</p>
        </header>
        {/* Say so before the form: without a CUDA GPU nothing on this page can start a run. */}
        {noGpu && <Banner tone="warn">The Simulation Computer reports no CUDA GPU,
          so foundation training cannot run on this installation. You can still register datasets and review their settings.</Banner>}
        <dl className="tl-kv foundation-facts">
          <div><dt>Training data</dt><dd>{recipe.inputs}</dd></div>
          {recipe.required_dataset_count && <div><dt>Published mixture</dt><dd>{recipe.required_dataset_count.toLocaleString()} dataset repositories</dd></div>}
          <div><dt>Compute</dt><dd>{recipe.hardware}</dd></div>
          {recipe.weight && <div><dt>Initialization</dt><dd className="mono">{initialWeights?.repo ?? recipe.weight}</dd></div>}
        </dl>
        <div className="field foundation-dataset">
          <label htmlFor="foundation-dataset">Dataset</label>
          <Select id="foundation-dataset" value={dataset} disabled={!datasets.length || busy} onValueChange={value => {
            // Overrides were made against the previous dataset's registered settings; start clean.
            setParameters({}); setDataset(value);
          }}>
            <option value="">{datasets.length ? "Choose a dataset" : catalogCheck.data ? "No registered datasets" : catalogCheck.error ? "Datasets unavailable" : "Loading datasets…"}</option>
            {datasets.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
          </Select>
          {index.operator && <RegisterDataset model={model} stage={stage} revision={settings.revision} taken={datasets.map(item => item.id)}
            onRegistered={id => { setRefresh(v => v + 1); setParameters({}); setDataset(id); }} />}
          {catalogCheck.data && !datasets.length && <p className="tl-text" role="note">
            No dataset is registered for {model.label} {stageLabels[stage].toLowerCase()} in this workspace yet.{" "}
            {index.operator ? <>Register a Hugging Face dataset import with Register a dataset, or download one first under{" "}
              <a href={location.pathname + "?tab=hub&import=dataset#integrations"}>Integrations → Hugging Face imports</a>.</> : "An editor of this workspace registers datasets."}{" "}
            Datasets built from runs on the Datasets page train in-app policies, not foundation models.
          </p>}
        </div>
        {dataset && !!recipe.job_parameters?.length && <JobParameters recipe={recipe}
          registered={check.data?.registered_parameters ?? {}} changes={parameters} onChange={setParameters} />}
        {!dataset && !!recipe.job_parameters?.length && <p className="label">Training parameters appear once you choose a dataset,
          because each registered dataset carries its own settings.</p>}
        {!noGpu && compute.controls}
        <details className="foundation-sources">
          <summary>Official code and weights</summary>
          <p className="tl-text">{model.description}</p>
          <SourceLinks model={model} />
          {model.source && <p className="mono label">{model.source.license} · {model.source.revision}</p>}
          {model.weights.map(weight => <div className="foundation-weight" key={weight.id}>
            <strong>{weight.repo ?? weight.id}</strong>
            <span className="label">{weight.description}</span>
            <span className="mono label">{weight.bytes ? (weight.bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: 3 }) + " GiB · " : ""}{weight.revision}</span>
          </div>)}
          {model.availability_note && <p className="tl-text">{model.availability_note}</p>}
        </details>
      </section>

      <aside className="card tl-summary" aria-label="Foundation run readiness">
        <header className="tl-panel-head"><h2 className="h2">Run readiness</h2><span className="spacer" />
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setRefresh(v => v + 1)}>
            <Icon name="retry" size={14} /> Recheck
          </button>
        </header>
        {rechecked && <span className="label" role="status">Rechecked at <Time at={rechecked} style="time-seconds" />.</span>}
        {preflightDelayed ? <Banner tone="warn">Showing the last recipe checks. Recheck compute availability before submitting.</Banner> :
          (check.error || catalogCheck.error) && <Banner tone="danger">{check.error || catalogCheck.error}</Banner>}
        {!check.data ? !check.error && <span role="status">Checking this training recipe…</span> : <>
            <span className={inputReady ? "tl-ready t-success" : "tl-ready t-warn"}>
              <Icon name={inputReady ? "ok" : "warn"} size={16} />
              {preflightDelayed ? "Current availability is unconfirmed." : noGpu ? "Not ready to start."
                : check.data.ready && !allocationReady ? "Review the selected GPU allocation." : check.data.message}
            </span>
            <ul className="foundation-checks">
              {check.data.checks.map(item => <li key={item.name}>
                <Icon name={item.ready ? "ok" : "warn"} className={item.ready ? "t-success" : "t-warn"} size={14} />
                <span><strong>{item.name}</strong><span className="label">{item.message}</span></span>
              </li>)}
            </ul>
            {check.data.checks.some(item => !item.ready) && <p className="label">
              An administrator installs the trainer source, runtime and weights on the Simulation Computer. An editor registers the
              dataset on this page. <a href={handbookHref("foundation", "en", "prepare-the-research-host")}>What each check needs</a>
            </p>}
          </>}
        {!index.operator && <span className="label">Workspace editor access is required to submit training.</span>}
        {blocker && <span className="label" id="foundation-blocker">{blocker}</span>}
        <button className="btn primary" type="button" disabled={!canSubmit} title={!canSubmit && blocker ? blocker : undefined} onClick={start} aria-describedby={blocker ? "foundation-blocker" : undefined}>
          <Icon name={busy ? "running" : "play"} size={15} /> {busy ? "Submitting…" : "Start " + stageLabels[stage].toLowerCase()}
        </button>
      </aside>
    </div>
  );
}

/**
 * The Foundation models view of the Training page.
 *
 * @param header Renders the Training page header and tabs with the stage switch and model picker as tools.
 * @param index The GPU recipe catalog; null while the first read is pending or after it failed.
 * @param error The catalog read error; with a catalog on screen it is shown as a stale-data warning.
 * @param stage The training stage from the URL.
 * @param selected Model ID from the URL; "" opens the first model that offers this stage.
 * @param onChoose Navigates to a stage and model. Switching stage keeps the model when it offers the new stage.
 * @param onSaved Opens the submitted run in Manage runs.
 */
export function FoundationTraining({ header, index, error, stage, selected, onChoose, onSaved }: {
  header: (tools?: ReactNode) => ReactNode;
  index: VlaIndex | null; error: string; stage: FoundationStage; selected: string;
  onChoose: (stage: FoundationStage, model: string) => void; onSaved: (id: string) => void;
}) {
  const models = index?.foundation_models ?? [];
  const available = models.filter(model => model.stages[stage]);
  // A linked model that lacks this stage leaves `current` empty and shows a warning instead of another model.
  const current = selected ? available.find(model => model.id === selected) : available[0];
  // Models in the catalog without any released training stage, listed at the end with their sources.
  const unlisted = models.filter(model => !model.stages.pretrain && !model.stages.finetune);
  return (
    <>
      {header(
        <div className="foundation-toolbar">
          <div className="seg" role="group" aria-label="Training stage">
            {(Object.keys(stageLabels) as FoundationStage[]).map(key => <button key={key} type="button"
              aria-pressed={stage === key} className={stage === key ? "on" : ""} onClick={() => onChoose(key, current?.stages[key] ? current.id : (models.find(model => model.stages[key])?.id ?? ""))}>{stageLabels[key]}</button>)}
          </div>
          {(!index || !!available.length) && <div className="foundation-picker">
            <label htmlFor="foundation-model">Model</label>
            <Select id="foundation-model" disabled={!index} value={current?.id ?? ""} onValueChange={model => onChoose(stage, model)}>
              {!current && <option value="" disabled>{index ? "Select a model" : error ? "Catalog unavailable" : "Loading models…"}</option>}
              {available.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
            </Select>
          </div>}
        </div>
      )}
      {index && error && <Banner tone="warn">Showing the last model catalog. {error}</Banner>}
      {index && selected && !current && <Banner tone="warn">The linked recipe is unavailable for this training stage. Choose an available model.</Banner>}
      {stage === "finetune" && !!index?.recipes.some(r => r.id.startsWith("openvla")) && <p className="label foundation-openvla">
        OpenVLA is fine-tuned with LoRA recipes, which start from{" "}
        <a href={recordHref("training", { view: "runs", launch: "new" })}>Manage runs → New training run</a>.
      </p>}
      {!index ? <div className="foundation-recipe">
        <section className="card tl-step" aria-label="Foundation recipe">
          <PanelPending label="Loading model catalog…" error={error} />
          <dl className="tl-kv foundation-facts">
            <div><dt>Training data</dt><dd>—</dd></div>
            <div><dt>Compute</dt><dd>—</dd></div>
          </dl>
          <div className="field">
            <label htmlFor="foundation-dataset">Dataset</label>
            <Select id="foundation-dataset" disabled onValueChange={() => {}}>
              <option value="">Choose a dataset</option>
            </Select>
          </div>
        </section>
        <aside className="card tl-summary" aria-label="Foundation run readiness">
          <header className="tl-panel-head"><h2 className="h2">Run readiness</h2><span className="spacer" />
            <button type="button" className="btn ghost sm" disabled><Icon name="retry" size={14} /> Recheck</button>
          </header>
          <button className="btn primary" type="button" disabled><Icon name="play" size={15} /> Start {stageLabels[stage].toLowerCase()}</button>
        </aside>
      </div> : current ? <FoundationRecipe key={[current.id, stage, index.revision].join("/")} index={index}
        model={current} stage={stage} onSaved={onSaved} /> : !available.length && <div className="card">
          <EmptyState icon="layers" title={"No " + stageLabels[stage].toLowerCase() + " recipes available"} />
        </div>}
      {!!unlisted.length && <section className="card tl-panel" aria-label="Models awaiting a training release">
        <h2 className="h2">Models awaiting a training release</h2>
        {unlisted.map(model => <div key={model.id} className="foundation-unavailable">
          <div>
            <strong>{model.label}</strong>
            <p className="tl-text">{model.availability_note || model.description}</p>
          </div>
          <SourceLinks model={model} />
          {!!model.related_releases?.length && <details className="foundation-sources">
            <summary>Related official releases</summary>
            {model.related_releases.map(release => <div key={release.url} className="foundation-weight">
              <a href={release.url} target="_blank" rel="noreferrer">{release.label} <Icon name="external" size={12} /></a>
              {release.description && <span className="label">{release.description}</span>}
            </div>)}
          </details>}
        </div>)}
      </section>}
    </>
  );
}
