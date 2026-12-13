// Register a Hugging Face dataset import of this workspace for one foundation model stage.
//
// Used from Training → Foundation models. The dialog reads the workspace's Hugging Face imports
// (GET /api/hub/imports) and offers the completed dataset imports. Submitting writes
// POST /api/training/foundation/datasets with the import, an optional folder inside it, a new dataset ID, a label
// and the training settings as JSON; the server checks the files against the model's format for that stage before
// it registers the dataset. Shown only to workspace editors.
import { useState } from "react";
import { ActionDialog, Field } from "../access/ActionDialog";
import { usePoll } from "../data";
import { handbookHref } from "../handbookLinks";
import { importsPath, type Imports } from "../integrations/api";
import { site } from "../site";
import { useToast } from "../ui";
import { Select } from "../ui/Select";
import { submit } from "./api";
import { stageLabels, type FoundationModel, type FoundationStage } from "./vlaApi";
import "../access/access.css";

/** Registration endpoint for foundation datasets (POST, sent with the workbench's `train` action). */
export const foundationDatasetsPath = "/api/training/foundation/datasets";
/** Integrations → Hugging Face imports, preset to importing a dataset. */
const hubImports = () => location.pathname + "?tab=hub&import=dataset#integrations";
/**
 * A dataset ID candidate from a repository name such as "org/Name v2": the last path segment in lower case, other
 * characters collapsed to "-", leading punctuation removed, at most 80 characters. May be empty.
 */
const slug = (repository: string) => repository.split("/").pop()!.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 80);

/**
 * The Register a dataset button and its dialog.
 *
 * @param model The foundation model the dataset is for.
 * @param stage The training stage (pre-training or fine-tuning) whose format the server checks.
 * @param revision The workspace settings revision the write carries; a stale one is rejected.
 * @param taken Dataset IDs already registered for this model and stage, so the suggested ID is free.
 * @param onRegistered Receives the new dataset ID after the server accepted it; the dialog then closes.
 */
export function RegisterDataset({ model, stage, revision, taken, onRegistered }: {
  model: FoundationModel; stage: FoundationStage; revision: string; taken: string[]; onRegistered: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="btn sm" onClick={() => setOpen(true)}>Register a dataset</button>
    {open && <RegisterDialog model={model} stage={stage} revision={revision} taken={taken} close={() => setOpen(false)} onRegistered={onRegistered} />}
  </>;
}

/**
 * The registration form, mounted only while the dialog is open. Without a completed
 * dataset import the form is read-only and links to Hugging Face imports instead.
 */
function RegisterDialog({ model, stage, revision, taken, close, onRegistered }: {
  model: FoundationModel; stage: FoundationStage; revision: string; taken: string[]; close: () => void; onRegistered: (id: string) => void;
}) {
  // Read until it answers once rather than on a cadence: the list only seeds the choice.
  const imports = usePoll<Imports>(importsPath, site.ui.library_poll_ms, 0, false);
  const ready = (imports.data?.imports ?? []).filter(item => item.kind === "dataset" && item.state === "ready");
  const [chosen, setChosen] = useState("");
  // The first completed import until the operator picks another.
  const current = ready.find(item => item.id === chosen) ?? ready[0];
  const recipe = model.stages[stage]!;
  const help = Object.entries(recipe.settings_help ?? {});
  const toast = useToast();
  // A sample that names a Hugging Face repository names the chosen import instead of the sample's placeholder.
  const sample = (repository: string) => {
    const values = { ...(recipe.sample_settings ?? {}) } as Record<string, unknown>;
    if ("repo_id" in values) values.repo_id = repository;
    return JSON.stringify(values, null, 2);
  };
  // Suggest an ID that is still free, so a second registration of the same repository does not collide.
  const freeId = (repository: string) => {
    const base = slug(repository) || "dataset";
    let n = 1;
    while (taken.includes(n === 1 ? base : base + "-" + n)) n++;
    return n === 1 ? base : base + "-" + n;
  };
  return <ActionDialog title={"Register a dataset for " + model.label} label="Register dataset" icon="data" close={close}
    readOnly={!current}
    submit={async form => {
      // A thrown error is shown as a toast by ActionDialog and the draft stays open for correction.
      let settings: unknown;
      try {
        settings = JSON.parse(String(form.get("settings")));
      } catch {
        throw new Error("Training settings must be valid JSON, for example {\"steps\": 1000}.");
      }
      const result = await submit<{ id: string }>(foundationDatasetsPath, "train", {
        model: model.id, stage, import_id: current!.id, folder: String(form.get("folder")).trim(),
        id: String(form.get("id")).trim(), label: String(form.get("label")).trim(), settings,
      }, revision);
      toast({ tone: "success", title: "Dataset registered",
        body: `${result.id} passed the ${model.label} ${stageLabels[stage].toLowerCase()} format check and is selected below.` });
      onRegistered(result.id);
    }}>
    <p>Choose a dataset you downloaded from Hugging Face. The server checks its files against the {model.label}{" "}
      {stageLabels[stage].toLowerCase()} format before registering it. A registered dataset ID never changes meaning: register
      changed data or settings under a new ID.</p>
    {!imports.data ? <p role="status">{imports.error || "Loading this workspace's Hugging Face imports…"}</p>
      : !current ? <p role="note">This workspace has no completed Hugging Face dataset import yet.{" "}
        <a href={hubImports()}>Import one under Integrations → Hugging Face imports</a>, then come back.</p>
      : <>
        <Field label="Hugging Face dataset">
          <Select value={current.id} onValueChange={setChosen} aria-label="Hugging Face dataset">
            {ready.map(item => <option key={item.id} value={item.id}>{item.repository} · {item.commit.slice(0, 8)}</option>)}
          </Select>
        </Field>
        {/* The fields below are keyed by the chosen import, so picking another import resets their suggestions. */}
        <Field label="Folder inside the import (optional)">
          <input name="folder" className="input" placeholder="Leave empty when the dataset is at the top level" autoComplete="off" />
        </Field>
        <Field label="Dataset ID">
          <input key={current.id} name="id" className="input" required defaultValue={freeId(current.repository)} pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]{0,95}"
            title="Letters, digits, dot, dash and underscore; start with a letter or digit." autoComplete="off" />
        </Field>
        <Field label="Label">
          <input key={current.id} name="label" className="input" required defaultValue={current.repository} autoComplete="off" />
        </Field>
        <Field label="Training settings (JSON)">
          <textarea key={current.id} name="settings" rows={6} className="input mono" defaultValue={sample(current.repository)} />
        </Field>
        {!!help.length && <details>
          <summary>What each setting means</summary>
          <dl className="foundation-help">{help.map(([key, text]) => <div key={key}><dt className="mono">{key}</dt><dd>{text}</dd></div>)}</dl>
        </details>}
        <p className="label"><a href={handbookHref("foundation", "en", "register-a-dataset-and-tune-a-run")}>Data formats and settings for each model</a></p>
      </>}
  </ActionDialog>;
}
