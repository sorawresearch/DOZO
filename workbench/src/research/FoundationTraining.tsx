import { useEffect, useRef, useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, PanelPending, useToast } from "../ui";
import { Select } from "../ui/Select";
import { useComputeAllocation } from "./ComputeAllocation";
import { RegisterDataset } from "./FoundationRegister";
import { handbookHref } from "../handbookLinks";
import { useResearchSettings } from "./ResearchSettings";
import { submitVlaRun } from "./VlaLaunch";
import { stageLabels, type FoundationModel, type FoundationPreflight, type FoundationStage, type FoundationRecipe as Recipe, type TrainingParameters, type VlaIndex } from "./vlaApi";
import "./foundation.css";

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

function JobParameters({ recipe, registered, changes, onChange }: {
  recipe: Recipe; registered: TrainingParameters; changes: TrainingParameters;
  onChange: (parameters: TrainingParameters) => void;
}) {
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

function FoundationRecipe({ model, stage, index, onSaved }: {
  model: FoundationModel; stage: FoundationStage; index: VlaIndex; onSaved: (id: string) => void;
}) {
  const settings = useResearchSettings();
  const toast = useToast();
  const [dataset, setDataset] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [parameters, setParameters] = useState<TrainingParameters>({});
  const [failure, setFailure] = useState("");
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
  const preflightDelayed = check.delayed || catalogCheck.delayed;
  const current = check.readRevision === refresh && catalogCheck.readRevision === refresh &&
    !preflightDelayed && !check.error && !catalogCheck.error;
  const rechecked = refresh && current && catalogCheck.lastRead && check.lastRead
    ? new Date(Math.max(catalogCheck.lastRead, check.lastRead)) : null;
  const inputReady = current && !!check.data?.ready && allocationReady;
  const canSubmit = !!(!catalogCheck.error && index.operator && index.execution && datasets.some(item => item.id === dataset)
    && inputReady && !check.error && !busy);
  const noGpu = !!index.execution && !index.execution.devices.length;
  // The first thing that keeps Start disabled, in the order an operator would fix it.
  const blocker = busy || canSubmit ? "" : !index.operator ? "" : noGpu ? "No CUDA GPU on the Simulation Computer."
    : !datasets.some(item => item.id === dataset) ? "Choose a registered dataset."
    : check.data && !check.data.ready ? check.data.message : !allocationReady ? "Review the selected GPU allocation." : "";
  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setFailure("");
    try {
      const run = await submitVlaRun(
        { kind: "foundation", recipe: model.id + "." + stage, dataset_id: dataset, ...(hasChanges && { parameters }), ...compute.request },
        { settings: settings.revision, vla: index.revision },
      );
      toast({ tone: "success", title: "Training submitted", body: run.label });
      onSaved(run.id);
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tl-launch foundation-recipe">
      <section className="card tl-step tl-launch-form" aria-label="Foundation recipe">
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
        <div className="field">
          <label htmlFor="foundation-dataset">Dataset</label>
          <Select id="foundation-dataset" value={dataset} disabled={!datasets.length || busy} onValueChange={value => {
            setFailure(""); setParameters({}); setDataset(value);
          }}>
            <option value="">{datasets.length ? "Choose a dataset" : "No registered datasets"}</option>
            {datasets.map(item => <option value={item.id} key={item.id}>{item.label}</option>)}
          </Select>
          {catalogCheck.data && !datasets.length && <p className="tl-text" role="note">
            No dataset is registered for {model.label} {stageLabels[stage].toLowerCase()} in this workspace yet.{" "}
            {index.operator ? <>Register a Hugging Face dataset import with Register a dataset, or download one first under{" "}
              <a href={location.pathname + "?tab=hub&import=dataset#integrations"}>Integrations → Hub imports</a>.</> : "An editor of this workspace registers datasets."}{" "}
            Datasets built from runs on the Datasets page train in-app policies, not foundation models.
          </p>}
          {index.operator && <RegisterDataset model={model} stage={stage} revision={settings.revision} taken={datasets.map(item => item.id)}
            onRegistered={id => { setRefresh(v => v + 1); setFailure(""); setParameters({}); setDataset(id); }} />}
        </div>
        {dataset && !!recipe.job_parameters?.length && <JobParameters recipe={recipe}
          registered={check.data?.registered_parameters ?? {}} changes={parameters} onChange={setParameters} />}
        {!dataset && !!recipe.job_parameters?.length && <p className="label">Training parameters appear once you choose a dataset,
          because each registered dataset carries its own settings.</p>}
        {compute.controls}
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
        {rechecked && <span className="label" role="status">Rechecked at {rechecked.toISOString().slice(11, 19)} UTC.</span>}
        {preflightDelayed ? <Banner tone="warn">Showing the last recipe checks. Recheck compute availability before submitting.</Banner> :
          (check.error || catalogCheck.error) && <Banner tone="danger">{check.error || catalogCheck.error}</Banner>}
        {!check.data ? !check.error && <span role="status">Checking this training recipe…</span> : <>
            <span className={inputReady ? "tl-ready t-success" : "tl-ready t-warn"}>
              <Icon name={inputReady ? "ok" : "warn"} size={16} />
              {preflightDelayed ? "Current availability is unconfirmed." : noGpu ? "The Simulation Computer reports no CUDA GPU."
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
        {failure && <Banner tone="danger">{failure}</Banner>}
        {!index.operator && <span className="label">Workspace editor access is required to submit training.</span>}
        {blocker && <span className="label" id="foundation-blocker">{blocker}</span>}
        <button className="btn primary" type="button" disabled={!canSubmit} onClick={start} aria-describedby={blocker ? "foundation-blocker" : undefined}>
          <Icon name={busy ? "running" : "play"} size={15} /> {busy ? "Submitting…" : "Start " + stageLabels[stage].toLowerCase()}
        </button>
      </aside>
    </div>
  );
}

export function FoundationTraining({ index, error, stage, selected, onChoose, onSaved }: {
  index: VlaIndex | null; error: string; stage: FoundationStage; selected: string;
  onChoose: (stage: FoundationStage, model: string) => void; onSaved: (id: string) => void;
}) {
  // The stage switch needs no catalog: it is on screen while the models load.
  if (!index) return <div className="foundation-workspace">
    <div className="foundation-toolbar">
      <div className="seg" role="group" aria-label="Training stage">
        {(Object.keys(stageLabels) as FoundationStage[]).map(key => <button key={key} type="button" aria-pressed={stage === key}
          className={stage === key ? "on" : ""} onClick={() => onChoose(key, "")}>{stageLabels[key]}</button>)}
      </div>
    </div>
    <section className="card tl-step"><PanelPending label="Loading model catalog…" error={error} /></section>
  </div>;
  const models = index.foundation_models ?? [];
  const available = models.filter(model => model.stages[stage]);
  const current = selected ? available.find(model => model.id === selected) : available[0];
  const unlisted = models.filter(model => !model.stages.pretrain && !model.stages.finetune);
  return (
    <div className="foundation-workspace">
      {error && <Banner tone="warn">Showing the last model catalog. {error}</Banner>}
      <div className="foundation-toolbar">
        <div className="seg" role="group" aria-label="Training stage">
          {(Object.keys(stageLabels) as FoundationStage[]).map(key => <button key={key} type="button"
            aria-pressed={stage === key} className={stage === key ? "on" : ""} onClick={() => onChoose(key, current?.stages[key] ? current.id : (models.find(model => model.stages[key])?.id ?? ""))}>{stageLabels[key]}</button>)}
        </div>
        {!!available.length && <div className="foundation-picker">
          <label htmlFor="foundation-model">Model</label>
          <Select id="foundation-model" value={current?.id ?? ""} onValueChange={model => onChoose(stage, model)}>
            {!current && <option value="" disabled>Select a model</option>}
            {available.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
          </Select>
        </div>}
      </div>
      {selected && !current && <Banner tone="warn">The linked recipe is unavailable for this training stage. Choose an available model.</Banner>}
      {current ? <FoundationRecipe key={[current.id, stage, index.revision].join("/")} index={index}
        model={current} stage={stage} onSaved={onSaved} /> : !available.length && <div className="card">
          <EmptyState icon="layers" title={"No " + stageLabels[stage].toLowerCase() + " recipes available"} />
        </div>}
      {!!unlisted.length && <section className="card tl-panel" aria-label="Models awaiting a training release">
        <h2 className="h2">Models awaiting a training release</h2>
        {unlisted.map(model => <div key={model.id} className="foundation-unavailable">
          <strong>{model.label}</strong>
          <p className="tl-text">{model.availability_note || model.description}</p>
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
    </div>
  );
}
