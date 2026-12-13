import { Select } from "../ui/Select";
import { useState } from "react";

type Group = "dataset" | "training" | "loader" | "ui";
type SharedValue = string | number | boolean;
export type SettingsDocument = Record<Group, Record<string, SharedValue>> & { revision: string; schema_version: number };
export type SharedSnapshot = { config: SettingsDocument; operator: boolean; recipes: { id: string; label: string }[] };
export type Edits = Record<string, string>;
type Field = { key: string; label: string; step?: number | "any"; min?: number; max?: string | number; unit?: string };
const fields: Record<Group, Field[]> = {
  training: [
    { key: "default_recipe", label: "Default CPU recipe" },
    { key: "default_epochs", label: "Default epochs", max: "max_epochs" },
    { key: "default_learning_rate", label: "Training learning rate", step: "any", max: "max_learning_rate" },
    { key: "finetune_learning_rate", label: "Fine-tuning learning rate", step: "any", max: "max_learning_rate" },
    { key: "jobs_per_page", label: "Jobs per page", max: "max_jobs_per_page" },
  ],
  dataset: [
    { key: "validation_fraction", label: "Validation fraction", step: "any", max: 1 },
    { key: "preview_page_size", label: "Preview rows per page", max: "max_preview_page_size" },
  ],
  loader: [
    { key: "batch_size", label: "Default batch size", max: "max_batch_size" },
    { key: "workers", label: "Data loader workers", min: 0, max: "max_workers" },
    { key: "prefetch", label: "Prefetch batches", max: "max_prefetch" },
    { key: "pin_memory", label: "Pin loader memory" },
  ],
  ui: [
    { key: "versions_poll_ms", label: "Dataset list refresh" },
    { key: "sources_poll_ms", label: "Source list refresh" },
    { key: "jobs_poll_ms", label: "Job list refresh" },
    { key: "detail_poll_ms", label: "Job detail refresh" },
  ],
};
const sections: Record<Group, string> = {
  training: "Training defaults", dataset: "Dataset defaults", loader: "Data loader", ui: "Research refresh intervals (ms)",
};

function bounds(group: Group, spec: Field, config: SettingsDocument) {
  if (group === "ui") return { min: 100, max: 3600000 };
  const max = typeof spec.max === "string" ? Number(config[group][spec.max]) : spec.max;
  return { min: spec.min ?? (spec.step === "any" ? 0 : 1), max };
}

export function changes(config: SettingsDocument, draft: Edits) {
  const patch: Partial<Record<Group, Record<string, SharedValue>>> = {};
  for (const [group, specs] of Object.entries(fields) as [Group, Field[]][]) {
    for (const field of specs) {
      const value = draft[group + "." + field.key];
      if (value === undefined) continue;
      const stored = config[group][field.key];
      let parsed: SharedValue = value;
      if (typeof stored === "boolean") parsed = value === "true";
      if (typeof stored === "number") {
        parsed = Number(value);
        const { min, max } = bounds(group, field, config);
        if (!value.trim() || !Number.isFinite(parsed) || parsed < min || (max !== undefined && parsed > max)
          || (field.step !== "any" && !Number.isInteger(parsed)) || (field.step === "any" && parsed <= 0)
          || (field.key === "validation_fraction" && parsed >= 1)) throw Error("Review the value for " + field.label + ".");
      }
      if (parsed !== stored) (patch[group] ??= {})[field.key] = parsed;
    }
  }
  return patch;
}

export function SharedDefaults({ snapshot, draft, edit, disabled }: {
  snapshot: SharedSnapshot | null; draft: Edits; edit: (key: string, value: string, original: SharedValue) => void; disabled: boolean;
}) {
  const [advanced, setAdvanced] = useState(false);
  const config = snapshot?.config;
  return <>
    {(Object.keys(fields) as Group[]).map((group) => (
      <fieldset key={group} className="settings-fields" disabled={disabled}>
        <legend>{sections[group]}</legend>
        {fields[group].map((field) => {
          const key = group + "." + field.key, original = config?.[group][field.key];
          const value = original === undefined ? "" : draft[key] ?? String(original);
          const change = (v: string) => { if (original !== undefined) edit(key, v, original); };
          return <label key={key} className="settings-field">
            <span>{field.label}</span>
            {field.key === "default_recipe" ? (
              <Select className="input" value={value} onValueChange={change} disabled={disabled}>
                {snapshot ? snapshot.recipes.map((r) => <option key={r.id} value={r.id}>{r.label}</option>) : <option value="">—</option>}
              </Select>
            ) : field.key === "pin_memory" || typeof original === "boolean" ? (
              <input type="checkbox" checked={value === "true"} ref={input => { if (input) input.indeterminate = !config; }}
                onChange={(e) => change(String(e.target.checked))} />
            ) : (
              <input className="input" type="number" {...(config && bounds(group, field, config))} step={field.step ?? 1}
                value={value} onChange={(e) => change(e.target.value)} />
            )}
          </label>;
        })}
      </fieldset>
    ))}
    <details open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
      <summary>Effective configuration and deployment limits</summary>
      {config && <pre className="settings-json" tabIndex={0}>{JSON.stringify(config, null, 2)}</pre>}
    </details>
  </>;
}
