import { useState, type FormEvent } from "react";
import { Banner, Dialog, Icon } from "../ui";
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
  const [prefill, setPrefill] = useState<Package | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const repo = catalog.sources[0]?.repository || "";
  const rev = "";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!catalog.can_manage_assets || busy) return;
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
    fail("");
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
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onClose={() => {
        if (!busy) close();
      }}
      title="Online asset library"
      icon="world"
      wide
    >
      <div className="studio-source-tabs">
        <button
          className="btn sm"
          aria-pressed={tab === "browse"}
          disabled={busy}
          onClick={() => {
            setTab("browse");
            fail("");
          }}
        >
          Browse dataset
        </button>
        {catalog.can_manage_assets && (
          <button
            className="btn sm"
            aria-pressed={tab === "manual"}
            disabled={busy}
            onClick={() => {
              setTab("manual");
              fail("");
            }}
          >
            Package details
          </button>
        )}
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      {tab === "browse" ? (
        <OnlineAssets
          catalog={catalog}
          onInstalled={registered}
          onBusy={setBusy}
          edit={(source) => {
            setPrefill(source);
            setTab("manual");
          }}
          close={close}
        />
      ) : (
        <form
          key={prefill?.package || "manual"}
          className="studio-sourceform"
          onSubmit={submit}
        >
          {fields.map(([key, label, placeholder]) => (
            <label className={"field studio-field-" + key} key={key}>
              <span>{label}</span>
              <input
                name={key}
                required
                placeholder={placeholder}
                defaultValue={
                  prefill?.[key] ??
                  (key === "repository" ? repo : key === "revision" ? rev : "")
                }
                pattern={key === "revision" ? "[a-f0-9]{40}" : undefined}
                disabled={busy}
              />
            </label>
          ))}
          <fieldset>
            <legend>Native dimensions in meters</legend>
            <div className="studio-triple">
              {["x", "y", "z"].map((axis, i) => (
                <label className="field" key={axis}>
                  <span>{axis.toUpperCase()}</span>
                  <input
                    type="number"
                    defaultValue={prefill?.size_m[i]}
                    step="any"
                    min=".000001"
                    required
                    name={axis}
                    disabled={busy}
                  />
                </label>
              ))}
            </div>
          </fieldset>
          <div className="studio-dialog-actions">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={close}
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
