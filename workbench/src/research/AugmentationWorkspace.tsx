import { routeHref } from "../routes";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { Select } from "../ui/Select";
// Augmentation recipe for a dataset version. Source: design/prototype/Augment.dc.html.
import { useEffect, useMemo, useRef, useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, Segmented, Skeleton, useToast, type IconName } from "../ui";
import { ResearchSettings, useResearchSettings } from "./ResearchSettings";
import {
  cameraNames,
  displayMetric,
  frameUrl,
  put,
  recordHref,
  resource,
  runMedia,
  versionsPath,
  type AugmentInfo,
  type AugmentRecipe,
  type DatasetDetail,
  type Episode,
} from "./api";
import { caption, draw, paint } from "./data/augment";
import { frameKind, sampleAt, useEpisodeFacts, useEpisodeRows, useEpisodes, useVersionChoice, VersionPicker, DataHeader } from "./data/media";
import "./data/data.css";

const sameRecipe = (next: URL, current: URL) =>
  next.hash === current.hash && next.searchParams.get("version") === current.searchParams.get("version");

const defaults: AugmentRecipe = {
  image: {
    crop: { enabled: true, min_scale: 0.9 },
    color_jitter: { enabled: true, strength: 0.2, hue: 0.05 },
    camera_shift: { enabled: true, pixels: 8 },
    noise: { enabled: false, sigma: 0.01 },
    background: { enabled: false },
  },
  trajectory: {
    action_noise: { enabled: false, sigma: 0.02 },
    temporal_stride: { enabled: false, max_stride: 2 },
    mirror: { enabled: false },
  },
  language: { paraphrase: { enabled: false, variants: [] } },
  copies: 4,
  seed: 20261124,
};

type Group = keyof Pick<AugmentRecipe, "image" | "trajectory" | "language">;
type Spec = {
  group: Group;
  id: string;
  name: string;
  note: string;
  param?: { key: string; min: number; max: number; step: number; format: (v: number) => string };
  second?: { key: string; min: number; max: number; step: number; format: (v: number) => string };
};
const specs: Spec[] = [
  { group: "image", id: "crop", name: "Random crop and resize", note: "Keeps a random area of this scale range, resized back to the frame size.",
    param: { key: "min_scale", min: 0.5, max: 1, step: 0.01, format: (v) => v.toFixed(2) + "–1.00" } },
  { group: "image", id: "color_jitter", name: "Color jitter", note: "Brightness, contrast and saturation by ± strength; hue by ± a fraction of a turn.",
    param: { key: "strength", min: 0, max: 0.5, step: 0.01, format: (v) => "±" + v.toFixed(2) },
    second: { key: "hue", min: 0, max: 0.1, step: 0.005, format: (v) => "hue ±" + v.toFixed(3) } },
  { group: "image", id: "camera_shift", name: "Camera shift", note: "Translates the frame to mimic a nudged camera mount.",
    param: { key: "pixels", min: 0, max: 32, step: 1, format: (v) => "±" + v + " px" } },
  { group: "image", id: "noise", name: "Gaussian noise", note: "Per-pixel sensor noise, as a fraction of full scale.",
    param: { key: "sigma", min: 0, max: 0.1, step: 0.005, format: (v) => "σ " + v.toFixed(3) } },
  { group: "image", id: "background", name: "Background randomization", note: "Swaps table and wall textures." },
  { group: "trajectory", id: "action_noise", name: "Action noise", note: "Added to joint targets in their recorded units, never to the gripper.",
    param: { key: "sigma", min: 0, max: 0.1, step: 0.005, format: (v) => "σ " + v.toFixed(3) } },
  { group: "trajectory", id: "temporal_stride", name: "Temporal stride", note: "Skips frames to vary apparent speed.",
    param: { key: "max_stride", min: 1, max: 4, step: 1, format: (v) => "1–" + v } },
  { group: "trajectory", id: "mirror", name: "Mirror left / right", note: "Swaps the two arms and mirrors the frame." },
  { group: "language", id: "paraphrase", name: "Instruction paraphrase", note: "Uses one of your reviewed paraphrases with the same meaning instead of the instruction." },
];
const groups: [Group, string, IconName][] = [
  ["image", "Image", "image"],
  ["trajectory", "Trajectory", "joint"],
  ["language", "Language", "language"],
];

export default function AugmentationWorkspace() {
  return (
    <ResearchSettings>
      <Augmentation />
    </ResearchSettings>
  );
}

function Augmentation() {
  const choice = useVersionChoice("augmentation");
  return <RecipeEditor key={choice.id} choice={choice} />;
}

function RecipeEditor({ choice }: { choice: ReturnType<typeof useVersionChoice> }) {
  const config = useResearchSettings();
  const toast = useToast();
  const version = choice.version;
  const [refresh, setRefresh] = useState(0);
  const { data: detail, error: detailError } = usePoll<DatasetDetail>(choice.id ? resource(versionsPath, choice.id) + "/manifest" : null, config.ui.detail_poll_ms);
  const info = usePoll<AugmentInfo>(choice.id ? resource(versionsPath, choice.id) + "/augmentation" : null, config.ui.detail_poll_ms, refresh);
  const { episodes } = useEpisodes(detail, 0, choice.id);
  type Draft = { recipe: AugmentRecipe; base: string | null };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [receipt, setReceipt] = useState<AugmentInfo["saved"]>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState("");
  // A completed PUT can arrive before a GET that started earlier. Keep the acknowledged
  // value visible until polling catches up, independently of the current operator's draft.
  const polled = info.data?.saved;
  const saved = receipt && (!polled || receipt.updated_at > polled.updated_at) ? receipt : polled;
  const recipe = draft?.recipe ?? saved?.recipe ?? defaults;
  const dirty = draft !== null;
  useDraftNavigationGuard(dirty, "Discard unsaved recipe changes?", sameRecipe);
  const conflict = dirty && !!info.data && draft.base !== (saved?.revision ?? null);
  const hasAction = !!detail && typeof detail.schema === "object" && Array.isArray(detail.schema.action_features);
  const blocked: Record<string, string> = info.data?.unavailable ?? {
    background: "These runs record RGB frames only. Background randomization needs segmentation masks.",
    mirror: "Arm A and Arm B bases are not symmetric in this workcell, so a mirrored trajectory is not executable.",
    ...(hasAction ? {} : { action_noise: "This channel records measured states only; it has no commanded action to perturb." }),
  };
  const change = info.data ? (next: AugmentRecipe) =>
    setDraft(previous => ({ recipe: next, base: previous ? previous.base : saved?.revision ?? null })) : undefined;
  const operator = !!info.data?.operator;
  const canSave = !!version && config.ready && operator && dirty && !busy && !conflict;
  async function save() {
    if (!canSave) return;
    setBusy(true);
    setFailed("");
    try {
      const updated = await put<NonNullable<AugmentInfo["saved"]>>(resource(versionsPath, version.id) + "/augmentation",
        { recipe: draft.recipe, revision: draft.base }, config.revision);
      setReceipt(updated);
      setDraft(current => current && current !== draft ? { ...current, base: updated.revision } : null);
      toast({ tone: "success", title: "Recipe saved", body: version.name + " · v" + version.version });
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }
  const { ask, prompt } = useWorkbenchPrompt();
  const discard = () => ask({ title: "Discard unsaved recipe changes?", action: "Discard changes" });
  return (
    <div className="page ds-page">
      {prompt}
      <DataHeader
        title="Augmentation"
        sub={version ? `${version.name} · v${version.version} · training-split preview` : "Augmentation recipes"}
      >
        <VersionPicker
          versions={choice.versions}
          value={version?.id}
          onChange={async (id) => {
            if (!dirty || await discard()) {
              choice.select(id);
            }
          }}
        />
        <button className="btn" disabled={!canSave} onClick={save}>
          {busy ? "Saving…" : "Save recipe"}
        </button>
        {version && (
          <a className="btn primary lg" href={recordHref("training", { version: version.id })}>
            Train on source dataset
            <Icon name="arrow-right" size={14} stroke={2} />
          </a>
        )}
      </DataHeader>
      {conflict && <Banner tone="warn">
        Another editor saved a newer recipe. Your edits are still open.{" "}
        <button className="text-btn" onClick={() => { setDraft(null); setFailed(""); }}>Discard draft and load saved recipe</button>
      </Banner>}
      {choice.error && <Banner tone="danger">{choice.error}</Banner>}
      {choice.missing && <Banner tone="danger" role="alert">The linked dataset version is unavailable. Choose another version.</Banner>}
      {detailError && <Banner tone="danger">{detailError}</Banner>}
      {info.error && (
        <Banner tone="warn">
          Recipes are unavailable: {info.error}. This research host may not store augmentation recipes yet; the preview still works.
        </Banner>
      )}
      {info.data && !operator && (
        <Banner tone="neutral" icon="lock">
          Read-only access. Workspace editors can save a recipe.
        </Banner>
      )}
      {failed && <Banner tone="danger">{failed}</Banner>}
      {choice.data && !choice.versions.length && (
        <div className="card">
          <EmptyState icon="data" title="No dataset versions yet" action={<a className="btn primary" href={routeHref("data")}>Open Datasets</a>}>
            Create a dataset from recorded runs, then design its augmentation here.
          </EmptyState>
        </div>
      )}
      {(version || choice.pending) && (
        <div className="ds-augment">
          <aside className="card ds-transforms" aria-label="Transforms">
            {groups.map(([group, title, icon]) => (
              <div key={group} className="ds-tgroup">
                <span className="cap ds-inline">
                  <Icon name={icon} size={13} />
                  {title}
                </span>
                {specs
                  .filter((s) => s.group === group)
                  .map((s) => (
                    <Transform key={s.id} spec={s} recipe={recipe} change={change} reason={blocked[s.id]} maxParaphrases={info.data?.max_paraphrases ?? 8} />
                  ))}
              </div>
            ))}
          </aside>
          <div className="ds-augment-main">
            {detail && episodes ? (
              <Preview detail={detail} episodes={episodes} recipe={recipe} change={change} hasAction={hasAction} />
            ) : (
              <div className="card ds-pad" aria-busy="true">
                <span className="label" role="status">
                  Loading frames
                </span>
                <Skeleton height={200} />
              </div>
            )}
            {detail && <Output detail={detail} recipe={recipe} change={change} info={info.data} />}
          </div>
        </div>
      )}
    </div>
  );
}

function Transform({
  spec,
  recipe,
  change,
  reason,
  maxParaphrases,
}: {
  spec: Spec;
  recipe: AugmentRecipe;
  change?: (r: AugmentRecipe) => void;
  reason?: string;
  maxParaphrases: number;
}) {
  const settings = (recipe[spec.group] as Record<string, Record<string, unknown>>)[spec.id] as { enabled: boolean } & Record<string, number | string[] | boolean>;
  const set = (patch: Record<string, unknown>) =>
    change?.({ ...recipe, [spec.group]: { ...recipe[spec.group], [spec.id]: { ...settings, ...patch } } });
  const on = settings.enabled && !reason;
  const value = reason
    ? "unavailable"
    : spec.param
      ? spec.param.format(settings[spec.param.key] as number) + (spec.second ? " · " + spec.second.format(settings[spec.second.key] as number) : "")
      : spec.id === "paraphrase"
        ? (settings.variants as string[]).length + " variants"
        : "";
  const id = "t-" + spec.id;
  return (
    <div className={"ds-transform" + (reason ? " off" : "")}>
      <button
        role="switch"
        className="ds-switch"
        aria-checked={on}
        aria-labelledby={id}
        disabled={!change || !!reason}
        onClick={() => set({ enabled: !settings.enabled })}
      >
        <span />
      </button>
      <div className="ds-grow ds-col">
        <div className="ds-inline ds-between">
          <span id={id} className="ds-strong">
            {spec.name}
          </span>
          <span className="mono ds-small ds-muted">{value}</span>
        </div>
        <span className={"label" + (reason ? " ds-warn" : "")}>{reason ?? spec.note}</span>
        {on &&
          [spec.param, spec.second].map(
            (p) =>
              p && (
                <input
                  key={p.key}
                  disabled={!change}
                  type="range"
                  min={p.min}
                  max={p.max}
                  step={p.step}
                  value={settings[p.key] as number}
                  aria-label={spec.name + " " + p.key.replace("_", " ")}
                  onChange={(e) => set({ [p.key]: Number(e.target.value) })}
                />
              ),
          )}
        {on && spec.id === "paraphrase" && (
          <label className="field">
            <span className="label">Reviewed paraphrases, one per line (up to {maxParaphrases})</span>
            <textarea
              className="input"
              rows={3}
              disabled={!change}
              value={(settings.variants as string[]).join("\n")}
              onChange={(e) => set({ variants: e.target.value.split("\n").slice(0, maxParaphrases) })}
              onBlur={() => set({ variants: (settings.variants as string[]).map((v) => v.trim()).filter(Boolean) })}
            />
          </label>
        )}
      </div>
    </div>
  );
}

function Preview({
  detail,
  episodes,
  recipe,
  change,
  hasAction,
}: {
  detail: DatasetDetail;
  episodes: Episode[];
  recipe: AugmentRecipe;
  change?: (r: AugmentRecipe) => void;
  hasAction: boolean;
}) {
  const usable = episodes.filter((e) => ["steps", "still", "unknown"].includes(frameKind(e)));
  const [runId, setRunId] = useState<string | null>(null);
  const episode = useEpisodeFacts(detail.id, usable.find((e) => e.run_id === runId) ?? usable.find((e) => frameKind(e) === "steps") ?? usable[0]);
  const [index, setIndex] = useState(0);
  const [camera, setCamera] = useState("cam_high");
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [imageError, setImageError] = useState("");
  const steps = episode && frameKind(episode) === "steps";
  const k = episode ? Math.min(index, episode.sample_count - 1) : 0;
  const { rows } = useEpisodeRows(detail.id, episode?.run_id, episode?.sample_count ?? 0, k);
  const cam = episode?.media?.cameras.includes(camera) ? camera : episode?.media?.cameras[0] ?? "cam_high";
  const src = !episode ? "" : steps ? frameUrl(detail.id, episode.run_id, k, cam) : runMedia(episode.run_id, "frame");
  useEffect(() => {
    if (!src) return;
    const img = new Image();
    let active = true;
    img.onload = () => active && (setImage(img), setImageError(""));
    img.onerror = () => active && (setImage(null), setImageError("This frame could not be loaded."));
    img.src = src;
    return () => {
      active = false;
    };
  }, [src]);
  const draws = useMemo(() => Array.from({ length: recipe.copies }, (_, i) => draw(recipe, i + 1)), [recipe]);
  const first = draws[0];
  const sample = sampleAt(rows, k);
  const commands = (typeof detail.schema === "object" && Array.isArray(detail.schema.action_features) ? detail.schema.action_features : []) as string[];
  const gripper = commands.map((c) => c.includes("gripper"));
  const noisy = sample?.action ? first.actionNoise(sample.action, gripper) : null;
  const variant = first.paraphrase != null ? recipe.language.paraphrase.variants[first.paraphrase] : null;
  const fmt = (values: number[]) => values.slice(0, 3).map((v) => displayMetric(Number(v.toFixed(3)))).join("  ");
  return (
    <>
      <section className="card ds-pad ds-col" aria-label="Preview">
        <div className="ds-toolbar">
          <h2 className="h2">Preview</h2>
          <span className="label ds-grow">
            {episode ? `Episode ${episode.run_id} · ${steps ? "transition " + (k + 1) : "recorded image"} · ` : ""}the same draw is applied
            to every camera in a transition
          </span>
          {episode && (episode.media?.cameras.length ?? 0) > 1 && (
            <Segmented label="Camera" value={cam} onChange={setCamera} options={episode.media!.cameras.map((c) => [c, cameraNames[c] ?? c] as const)} />
          )}
          <button className="btn" disabled={!change} onClick={() => change?.({ ...recipe, seed: crypto.getRandomValues(new Uint32Array(1))[0] >>> 1 })}>
            <Icon name="retry" size={14} />
            New seed
          </button>
        </div>
        {usable.length > 0 && (
          <div className="ds-toolbar">
            <label className="ds-picker">
              <span className="label">Episode</span>
              <Select className="input" value={episode?.run_id} onValueChange={(value) => (setRunId(value), setIndex(0))}>
                {usable.map((e) => (
                  <option key={e.run_id} value={e.run_id}>
                    {e.run_id}
                  </option>
                ))}
              </Select>
            </label>
            {steps && (
              <input
                type="range"
                className="ds-grow"
                min={1}
                max={episode!.sample_count}
                value={k + 1}
                aria-label="Transition"
                onChange={(e) => setIndex(Number(e.target.value) - 1)}
              />
            )}
            <span className="mono label">seed {recipe.seed}</span>
          </div>
        )}
        {!usable.length ? (
          <EmptyState icon="image" title="No recorded frames to preview">
            None of the runs in this version has a frame in the archive.
          </EmptyState>
        ) : imageError ? (
          <Banner tone="warn">{imageError}</Banner>
        ) : (
          <div className="ds-tiles">
            <Tile image={image} draw={null} tag="Original" text={steps ? "frame " + k + " · no change" : "recorded image · no change"} />
            {draws.map((d, i) => (
              <Tile key={i} image={image} draw={d} tag={"#" + (i + 1)} text={caption(d, recipe)} />
            ))}
          </div>
        )}
        <Banner tone="info">
          Tiles apply the recipe in your browser to the recorded frame. Image changes never alter the action; only action noise and
          temporal stride touch the trajectory.
        </Banner>
      </section>
      <section className="card ds-pad ds-col" aria-labelledby="pair-check">
        <h2 className="h2" id="pair-check">
          Pair check · original ↔ augmented #1
        </h2>
        <div className="ds-paircheck mono">
          <span />
          <span className="label">Original</span>
          <span className="label ds-accent">Augmented</span>
          <span className="label ds-sans">Image</span>
          <span className="ds-muted">{image ? image.naturalWidth + " × " + image.naturalHeight + " · untouched" : "—"}</span>
          <span className="ds-accent">{caption(first, recipe)}</span>
          {hasAction && (
            <>
              <span className="label ds-sans">{commands.slice(0, 3).length ? "Targets 1–3" : "Action"}</span>
              <span className="ds-muted">{sample?.action ? fmt(sample.action) : "—"}</span>
              <span className={recipe.trajectory.action_noise.enabled ? "ds-accent" : "ds-muted"}>
                {noisy ? fmt(noisy) + (recipe.trajectory.action_noise.enabled ? "" : " · unchanged") : "—"}
              </span>
              <span className="label ds-sans">Gripper</span>
              <span className="ds-muted">
                {sample?.action ? sample.action.filter((_, i) => gripper[i]).map((v) => displayMetric(v)).join("  ") : "—"}
              </span>
              <span className="ds-muted">unchanged</span>
            </>
          )}
          <span className="label ds-sans">Stride</span>
          <span className="ds-muted">every transition</span>
          <span className={first.stride > 1 ? "ds-accent" : "ds-muted"}>{first.stride > 1 ? "every " + first.stride + " transitions" : "unchanged"}</span>
          <span className="label ds-sans">Instruction</span>
          <span className="ds-muted ds-sans">{episode?.instruction ?? "No instruction recorded"}</span>
          <span className={"ds-sans " + (variant ? "ds-accent" : "ds-muted")}>{variant ?? "unchanged"}</span>
        </div>
      </section>
    </>
  );
}

function Tile({ image, draw: d, tag, text }: { image: HTMLImageElement | null; draw: ReturnType<typeof draw> | null; tag: string; text: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (image && ref.current) paint(ref.current, image, d);
  }, [image, d]);
  return (
    <figure className={"ds-tile" + (d ? "" : " original")}>
      <div className="ds-tileframe">
        {image ? <canvas ref={ref} role="img" aria-label={tag + ": " + text} /> : <Skeleton height={120} />}
        <span className={"ds-pill ds-tl" + (d ? " ds-accent" : "")}>{tag}</span>
      </div>
      <figcaption className="mono label">{text}</figcaption>
    </figure>
  );
}

function Output({
  detail,
  recipe,
  change,
  info,
}: {
  detail: DatasetDetail;
  recipe: AugmentRecipe;
  change?: (r: AugmentRecipe) => void;
  info?: AugmentInfo | null;
}) {
  const train = detail.splits.train;
  return (
    <section className="card ds-pad ds-col" aria-labelledby="output-title">
      <h2 className="h2" id="output-title">
        Output
      </h2>
      <div className="ds-inline ds-bottom">
        <div className="ds-col">
          <span className="label">Source training samples</span>
          <span className="stat-value">
            {train.toLocaleString()}
          </span>
        </div>
        <span className="chip mono ds-chip-accent">× {recipe.copies}</span>
      </div>
      <label className="ds-inline ds-muted ds-small">
        Preview copies per sample
        <input
          type="range"
          className="ds-grow"
          min={1}
          max={8}
          value={recipe.copies}
          disabled={!change}
          onChange={(e) => change?.({ ...recipe, copies: Number(e.target.value) })}
        />
        <span className="mono">{recipe.copies}</span>
      </label>
      <div className="ds-col">
        <strong>Training input</strong>
        <span className="label">{info?.training.reason ?? "Loading training compatibility…"}</span>
        <strong>Dataset export</strong>
        <span className="label">{info?.save_as_version.reason ?? "Loading export compatibility…"}</span>
      </div>
      {info?.saved ? (
        <span className="label mono">
          Saved recipe {info.saved.revision.slice(0, 12)} · {new Date(info.saved.updated_at * 1000).toLocaleString()}
        </span>
      ) : (
        info && <span className="label">No recipe saved for this version yet.</span>
      )}
    </section>
  );
}
