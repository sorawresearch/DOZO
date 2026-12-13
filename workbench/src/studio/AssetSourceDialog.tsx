import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { askToDiscard } from "../navigationDecision";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useToast, Dialog, FieldError, invalidProps, Icon } from "../ui";
import { sceneApi, sceneRequest, type Catalog, type Vec3 } from "./sceneApi";
import { OnlineAssets } from "./OnlineAssets";
import "./onlineAssets.css";

const fields = [
  ["id", "Asset ID", "my-carton"],
  ["label", "Display name", "Workshop carton"],
  ["repository", "Hugging Face dataset", "organization/dataset"],
  ["revision", "Dataset commit", "40-character commit SHA"],
  ["package", "Package directory", "Props/Workshop/Carton"],
  ["entrypoint", "USD file inside package", "carton.usd"],
  ["license", "License", "CC-BY-4.0"],
] as const;
type Package = { [K in (typeof fields)[number][0]]: string } & {
  size_m: Vec3;
  thumbnail?: string;
};
export type SourceForm = Package;

const formKey = (source: Package | null) => source
  ? JSON.stringify([source.repository, source.revision, source.package, source.entrypoint]) : "manual";
const discardQuestion = "Discard unsaved package details?";

export function AssetSourceDialog({
  catalog,
  close,
  registered,
}: {
  catalog: Catalog;
  close: () => void;
  registered: (id: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<"browse" | "manual">("browse");
  const manual = catalog.can_manage_assets && tab === "manual";
  const tabs = useRef<HTMLDivElement>(null);
  const browseOffset = useRef(0);
  const [selection, setSelection] = useState<Package | null | undefined>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  function validate(inputs: HTMLInputElement[]) {
    const found: Record<string, string> = {};
    for (const input of inputs) {
      if (!input.value.trim()) found[input.name] = "This field is required.";
      else if (!input.validity.valid) found[input.name] = input.name === "revision"
        ? "Enter the 40 lowercase hexadecimal characters of the commit." : "Enter a dimension of at least 0.000001 m.";
    }
    setErrors(found);
    return inputs.find(input => found[input.name]);
  }
  const [prefill, setPrefill] = useState<Package | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const [edited, setEdited] = useState(false);
  const dirty = catalog.can_manage_assets && edited;
  const waiting = !dirty && selection === undefined;
  useDraftNavigationGuard(dirty, discardQuestion, undefined, busy);
  async function requestClose() {
    if (!busy && (!dirty || await askToDiscard(discardQuestion))) close();
  }
  async function openDetails(source: Package | null) {
    if (formKey(source) !== formKey(prefill)) {
      if (dirty && !await askToDiscard(discardQuestion)) {
        setTab("manual");
        return;
      }
      setEdited(false);
      setPrefill(source);
    }
    if (!manual) browseOffset.current = tabs.current?.parentElement?.scrollTop ?? 0;
    setTab("manual");
  }
  useLayoutEffect(() => {
    const body = tabs.current?.parentElement;
    if (!body) return;
    body.scrollTop = manual ? 0 : browseOffset.current;
    if (manual) {
      setErrors({});
      body.querySelector<HTMLElement>(".source-heading")?.focus({preventScroll: true});
    }
  }, [manual, prefill]);
  const repo = catalog.sources[0]?.repository || "";
  const rev = "";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!catalog.can_manage_assets || busy) return;
    const invalid = validate(Array.from(event.currentTarget.querySelectorAll("input")));
    if (invalid) { invalid.focus(); return; }
    const data = new FormData(event.currentTarget);
    const model = Object.fromEntries(
      fields.map(([key]) => [key, String(data.get(key) || "").trim()]),
    );
    const samePreview =
      prefill &&
      ["repository", "revision", "package", "entrypoint"].every(
        (key) => model[key] === prefill[key as keyof Package],
      );
    setBusy(true);
    try {
      await sceneRequest(sceneApi + "/assets/register", catalog.revision, {
        ...model,
        size_m: ["x", "y", "z"].map((axis) => Number(data.get(axis))),
        ...(samePreview &&
          prefill.thumbnail && { thumbnail: prefill.thumbnail }),
      });
      await registered(model.id);
      close();
    } catch (e) {
      toast({ tone: "danger", title: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={requestClose}
      title="Online asset library"
      icon="world"
      wide
    >
      <div ref={tabs} className="studio-source-tabs">
        <button
          className="btn sm"
          aria-pressed={!manual}
          disabled={busy}
          onClick={() => {
            setTab("browse");
          }}
        >
          Browse dataset
        </button>
        {catalog.can_manage_assets && (
          <button
            className="btn sm"
            aria-pressed={manual}
            disabled={busy || waiting}
            aria-busy={waiting}
            onClick={() => { if (!manual && !waiting) void openDetails(dirty ? prefill : selection ?? null); }}
          >
            Package details
          </button>
        )}
        {!manual && dirty && <span className="label">Draft · {prefill?.label ?? "Manual entry"}</span>}
      </div>
      <OnlineAssets
        hidden={manual}
        catalog={catalog}
        onInstalled={registered}
        onBusy={setBusy}
        onSelection={setSelection}
        edit={openDetails}
        close={requestClose}
      />
      {catalog.can_manage_assets && (
        <form
          hidden={!manual}
          key={formKey(prefill)}
          noValidate
          onChange={e => {
            const inputs = Array.from(e.currentTarget.querySelectorAll("input"));
            setEdited(inputs.some(input => input.value !== input.defaultValue));
            if (Object.keys(errors).length) validate(inputs);
          }}
          className="studio-sourceform"
          onSubmit={submit}
        >
          <div className="source-heading" tabIndex={-1}>
            <h3>{prefill?.label ?? "Manual entry"}</h3>
            {selection && formKey(selection) !== formKey(prefill) && (
              <button type="button" disabled={busy} className="btn sm" onClick={() => void openDetails(selection)}>
                Use selected package
              </button>
            )}
            {prefill && <button type="button" disabled={busy} className="btn sm" onClick={() => void openDetails(null)}>Start blank</button>}
          </div>
          {fields.map(([key, label, placeholder]) => (
            <label className={"field studio-field-" + key} key={key}>
              <span>{label}</span>
              <input
                className="input"
                name={key} {...invalidProps("asset-" + key, errors[key])}
                required
                placeholder={placeholder}
                defaultValue={
                  prefill?.[key] ??
                  (key === "repository" ? repo : key === "revision" ? rev : "")
                }
                pattern={key === "revision" ? "[a-f0-9]{40}" : undefined}
                disabled={busy}
              />
              <FieldError id={"asset-" + key}>{errors[key]}</FieldError>
            </label>
          ))}
          <fieldset>
            <legend>Initial dimensions in meters</legend>
            {prefill && <p className="label">These are placeholder dimensions. Installation reads the bounds from the USD model.</p>}
            <div className="studio-triple">
              {["x", "y", "z"].map((axis, i) => (
                <label className="field" key={axis}>
                  <span>{axis.toUpperCase()}</span>
                  <input
                    className="input"
                    type="number"
                    defaultValue={prefill?.size_m[i]}
                    step="any"
                    min=".000001"
                    required
                    name={axis} {...invalidProps("asset-" + axis, errors[axis])}
                    disabled={busy}
                  />
                  <FieldError id={"asset-" + axis}>{errors[axis]}</FieldError>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="studio-dialog-actions">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={requestClose}
            >
              Cancel
            </button>
            <button className="btn primary" disabled={busy}>
              <Icon name={busy ? "running" : "plus"} />
              {busy ? "Registering…" : "Register source"}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
