// Register a Hugging Face dataset import of this workspace for one foundation model stage.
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

export const foundationDatasetsPath = "/api/training/foundation/datasets";
const hubImports = () => location.pathname + "?tab=hub&import=dataset#integrations";
const slug = (repository: string) => repository.split("/").pop()!.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 80);

export function RegisterDataset({ model, stage, revision, taken, onRegistered }: {
  model: FoundationModel; stage: FoundationStage; revision: string; taken: string[]; onRegistered: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="btn sm" onClick={() => setOpen(true)}>Register a dataset</button>
    {open && <RegisterDialog model={model} stage={stage} revision={revision} taken={taken} close={() => setOpen(false)} onRegistered={onRegistered} />}
  </>;
}

function RegisterDialog({ model, stage, revision, taken, close, onRegistered }: {
  model: FoundationModel; stage: FoundationStage; revision: string; taken: string[]; close: () => void; onRegistered: (id: string) => void;
}) {
  const imports = usePoll<Imports>(importsPath, site.ui.library_poll_ms, 0, false);
  const ready = (imports.data?.imports ?? []).filter(item => item.kind === "dataset" && item.state === "ready");
  const [chosen, setChosen] = useState("");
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
        <a href={hubImports()}>Import one under Integrations → Hub imports</a>, then come back.</p>
      : <>
        <Field label="Hugging Face dataset">
          <Select value={current.id} onValueChange={setChosen} aria-label="Hugging Face dataset">
            {ready.map(item => <option key={item.id} value={item.id}>{item.repository} · {item.commit.slice(0, 8)}</option>)}
          </Select>
        </Field>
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
