import { Select } from "../ui/Select";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorldTransferDialog } from "./WorldTransferDialog";
import { graspTask, rememberTransfer } from "./worldTransfer";
import { AssetThumbnail } from "./AssetThumbnail";
import { Banner, PanelPending, Icon, type IconName } from "../ui";
import { recordHref } from "../research/api";
import { AssetSourceDialog } from "./AssetSourceDialog";
import { usePoll } from "../data";
import { site } from "../site";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { useSceneNavigationGuard } from "./sceneNavigation";
import { SceneFilesDialog } from "./SceneFilesDialog";
import { SceneRuns, type SceneRunControls } from "./SceneRuns";
import { SceneViewport } from "./SceneViewport";
import {
  rememberStudio,
  rememberOnlineLibrary,
  sceneApi,
  sceneRequest,
  type Asset,
  type Catalog,
  type SceneObject,
  type SceneRecord,
  type SceneFile,
  type Vec3,
} from "./sceneApi";
import "./studio.css";

const assetIcon: Record<Asset["kind"], IconName> = {
  robot: "joint",
  box: "spatial",
  table: "layers",
  usd: "sim",
};
const kindLabel: Record<Asset["kind"], string> = {
  robot: "Robot",
  box: "Rigid body",
  table: "Static support",
  usd: "USD package",
};
const modes = [
  ["translate", "Move"],
  ["rotate", "Rotate"],
  ["scale", "Scale"],
] as const;
const fields = [
  ["position_m", "Position", "m"],
  ["rotation_deg", "Rotation", "°"],
  ["scale", "Scale", "×"],
] as const;
const axes = ["X", "Y", "Z"];
const initialName = "Untitled scene";
const displayedName = (record: SceneRecord) => record.id === record.file.head ? record.file.name : record.name;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Coordinate({
  value,
  disabled,
  label,
  min,
  max,
  step,
  change,
}: {
  value: number;
  disabled: boolean;
  label: string;
  min: number;
  max: number;
  step: number | string;
  change: (n: number) => void;
}) {
  const [editing, setEditing] = useState(false),
    [draft, setDraft] = useState("");
  // Keep partially typed negative/decimal values until blur. Enter commits the same validation.
  return (
    <input
      aria-label={label}
      type="number"
      step={step}
      min={min}
      max={max}
      disabled={disabled}
      value={editing ? draft : String(value)}
      onFocus={(e) => {
        setEditing(true);
        setDraft(e.target.value);
      }}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = e.currentTarget.valueAsNumber;
        if (Number.isFinite(n) && n >= min && n <= max) change(n);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
      onBlur={(e) => {
        const n = e.currentTarget.valueAsNumber;
        if (
          e.currentTarget.value !== "" &&
          Number.isFinite(n) &&
          n >= min &&
          n <= max
        )
          change(n);
        setEditing(false);
      }}
    />
  );
}

export default function SceneStudio() {
  const entry = useRef(new URLSearchParams(location.search));
  const [catalogRevision, refreshCatalog] = useState(0);
  const {data:catalog, error:catalogError} = usePoll<Catalog>(sceneApi + "/catalog", site.ui.catalog_poll_ms, catalogRevision);
  const [name, setName] = useState(initialName),
    [objects, setObjects] = useState<SceneObject[]>([]),
    [saved, setSaved] = useState<SceneRecord | null>(null);
  const [selected, select] = useState(""),
    [sceneRun, setSceneRun] = useState(""),
    [mode, setMode] = useState<(typeof modes)[number][0]>("translate");
  const [busy, setBusy] = useState(""),
    [error, fail] = useState(""),
    [notice, tell] = useState("");
  const [sourceOpen, setSourceOpen] = useState(() => entry.current.get("assets") === "online"),
    [openLibrary, setOpenLibrary] = useState(false);
  const [transferOpen, setTransferOpen] = useState(() => entry.current.get("transfer") === "open");
  const [runFormVersion, remountRunForm] = useState(0);
  const runControls = useRef<SceneRunControls>(null);
  const [query, search] = useState(""),
    [sourceFilter, filterSource] = useState("all"),
    [retry, refresh] = useState(0);
  const action = useRef(false);
  const {ask, prompt} = useWorkbenchPrompt();
  const dirty =
    JSON.stringify([name, objects]) !==
    JSON.stringify([saved ? displayedName(saved) : initialName, saved?.objects ?? []]);
  const {data: serverFile, unavailable: fileUnavailable} = usePoll<SceneFile>(
    saved ? sceneApi + "/files/" + saved.file.id + "/status" : null, site.ui.library_poll_ms,
  );
  const changedFile = saved && serverFile?.id === saved.file.id && serverFile.version > saved.file.version ? serverFile : null;
  const archived = !!(changedFile ?? saved?.file)?.trashed;
  useEffect(() => {
    // Refresh clean metadata on other tabs. Preserve the draft's optimistic
    // version while editing so a later Save cannot overwrite a concurrent change.
    if (!saved || !changedFile || dirty) return;
    const changed = {...saved, file: changedFile};
    setSaved(changed); setName(displayedName(changed));
  }, [changedFile, dirty, saved]);
  const applyScene = useCallback((s: SceneRecord | null, run = "") => {
    setName(s ? displayedName(s) : initialName);
    setObjects(s?.objects ?? []);
    setSaved(s);
    select("");
    setMode("translate");
    setSceneRun(run);
    tell("");
    fail("");
  }, []);
  useEffect(() => {
    if (fileUnavailable) {
      applyScene(null);
      rememberStudio();
      fail("This scene file is no longer available.");
    }
  }, [fileUnavailable, applyScene]);
  useEffect(() => {
    const ctrl = new AbortController();
    const id = entry.current.get("scene");
    if (!id) return;
    setBusy("Opening saved scene");
    fail("");
    sceneRequest<SceneRecord>(sceneApi + "/" + encodeURIComponent(id), undefined, undefined, ctrl.signal)
      .then(rec => { if (!ctrl.signal.aborted) applyScene(rec, entry.current.get("sceneRun") || ""); })
      .catch(e => { if (!ctrl.signal.aborted) fail(errorText(e)); })
      .finally(() => {
        if (!ctrl.signal.aborted) setBusy("");
      });
    return () => ctrl.abort();
  }, [retry, applyScene]);
  useSceneNavigationGuard(dirty);
  useEffect(() => {
    const onNavigate = () => setTransferOpen(new URLSearchParams(location.search).get("transfer") === "open");
    window.addEventListener("popstate", onNavigate);
    return () => window.removeEventListener("popstate", onNavigate);
  }, []);
  // Pinned records carry the simulator's sizes and origins. Library paths add previews to older snapshots.
  const assets = useMemo(() => {
    const byId = new Map((catalog?.assets || []).map((a) => [a.id, a]));
    for (const [id, pin] of Object.entries(saved?.assets || {})) {
      const current = byId.get(id);
      // Pinned media URLs follow the archived asset digest even after the library changes.
      byId.set(id, {
        ...current,
        ...pin,
        installed: true,
        material_url: pin.material_url,
        preview_url: pin.preview_url || current?.preview_url,
        thumbnail_url: pin.thumbnail_url || current?.thumbnail_url,
      });
    }
    return [...byId.values()];
  }, [catalog, saved]);
  const object = objects.find((item) => item.id === selected),
    asset = assets.find((a) => a.id === object?.asset_id);
  const matches = assets.filter(
    (a) =>
      (sourceFilter === "all" ||
        (sourceFilter === "builtins"
          ? !a.source
          : a.source?.repository === sourceFilter)) &&
      (a.label + " " + a.id + " " + kindLabel[a.kind])
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const readonly = !catalog?.operator,
    blocked = !!busy || readonly;
  const hasRobot = objects.some(o => assets.some(a => a.id === o.asset_id && a.kind === "robot"));
  const context = new URLSearchParams(location.search);
  const recordingSetup = context.get("sceneMode") === "demonstrate";
  const recordingStep = !hasRobot ? 1 : !saved || dirty ? 2 : 3;
  const saveLabel = saved && (saved.file.head !== saved.id || changedFile) ? "Save a copy" : "Save scene";
  async function discard() {
    return !dirty || !!await ask({title:"Discard unsaved scene changes?", action:"Discard changes"});
  }
  async function perform(label: string, f: () => Promise<void>) {
    if (action.current) return;
    action.current = true;
    setBusy(label);
    fail("");
    tell("");
    try {
      await f();
    } catch (e) {
      fail(errorText(e));
    } finally {
      action.current = false;
      setBusy("");
    }
  }
  async function save(copyName?: string) {
    if (!catalog || blocked) return;
    await perform("Saving scene", async () => {
      const rec = await sceneRequest<SceneRecord>(sceneApi, catalog.revision, {
        name: (copyName ?? name).trim(),
        objects,
        ...(saved && (copyName ? {copy_from: saved.id} : {base_scene: saved.id, file_version: saved.file.version})),
      });
      setName(rec.name);
      setSaved(rec);
      setObjects(rec.objects);
      setSceneRun("");
      rememberStudio(rec.id, undefined, runControls.current?.demonstrating);
      entry.current = new URLSearchParams(location.search);
      tell("Scene version saved.");
    });
  }
  function add(id: string, point: Vec3 = [0, 0, 0]) {
    if (blocked || !catalog) return;
    const a = assets.find((x) => x.id === id);
    if (!a?.installed) return;
    if (objects.length >= catalog.limits.max_objects) {
      fail("The scene has reached its object limit.");
      return;
    }
    const base = a.id.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 54);
    let i = 1;
    while (objects.some((o) => o.id === base + "-" + i)) i++;
    const instance: SceneObject = {
      id: base + "-" + i,
      asset_id: id,
      position_m: point,
      rotation_deg: [0, 0, 0],
      scale: [...(a.default_scale || [1, 1, 1])] as Vec3,
    };
    if (!allowed(instance)) return;
    setObjects((prev) => [...prev, instance]);
    select(instance.id);
    setMode("translate");
    tell("");
    fail("");
  }
  function allowed(o: SceneObject) {
    if (!catalog) return false;
    const l = catalog.limits;
    if (
      o.position_m.some(
        (n, i) =>
          !Number.isFinite(n) ||
          Math.abs(n) > l.max_position_m ||
          (i === 2 && n < 0),
      ) ||
      o.scale.some(
        (n) => !Number.isFinite(n) || n < l.min_scale || n > l.max_scale,
      ) ||
      o.rotation_deg.some(
        (n) => !Number.isFinite(n) || Math.abs(n) > l.max_rotation_deg,
      )
    ) {
      fail(
        "Transform outside scene limits. Check the coordinates in Transform.",
      );
      return false;
    }
    return true;
  }
  function transform(id: string, patch: Partial<SceneObject>) {
    if (blocked) return;
    const prev = objects.find((o) => o.id === id);
    if (!prev) return;
    const next = { ...prev, ...patch };
    if (assets.find((a) => a.id === prev.asset_id)?.kind === "robot")
      next.scale = [1, 1, 1];
    if (!allowed(next)) {
      setObjects([...objects]);
      return;
    }
    setObjects((items) => items.map((o) => (o.id === id ? next : o)));
    tell("");
    fail("");
  }
  function remove() {
    if (blocked || !selected) return;
    setObjects((prev) => prev.filter((o) => o.id !== selected));
    select("");
    tell("");
  }
  function pick(id: string) {
    select(id);
    if (
      mode === "scale" &&
      assets.find((a) => a.id === objects.find((o) => o.id === id)?.asset_id)
        ?.kind === "robot"
    )
      setMode("translate");
  }
  async function install(a: Asset) {
    if (!catalog?.can_manage_assets || blocked) return;
    await perform("Downloading " + a.label, async () => {
      await sceneRequest(
        sceneApi + "/assets/" + encodeURIComponent(a.id) + "/install",
        catalog.revision,
        {},
      );
      refreshCatalog(n => n + 1);
      tell(a.label + " is ready to place.");
    });
  }
  return (
    <div className="page scene-studio">
      <header className="page-header">
        <div className="page-title">
          <a
            href={recordHref("simulation")}
            target="_top"
            className="label studio-back"
          >
            <Icon name="left" size={12} />
            Simulation
          </a>
          <h1>Scene editor</h1>
        </div>
        <div className="page-tools">
          <button
            className="btn"
            disabled={!!busy}
            onClick={async () => {
              if (await discard()) {
                applyScene(null);
                rememberStudio();
              }
            }}
          >
            <Icon name="plus" />
            New scene
          </button>
          <button
            className="btn"
            disabled={!!busy || !catalog}
            onClick={() => setOpenLibrary(true)}
          >
            <Icon name="folder" />
            Open scene
          </button>
          <button className="btn" disabled={!!busy}
            onClick={() => {
              const query = new URLSearchParams(location.search);
              rememberTransfer(query.get("worldExperiment") || "", query.get("world") || "", true);
              setTransferOpen(true);
            }}><Icon name="world"/>World transfer</button>
          <button
            className="btn primary"
            disabled={blocked || !name.trim() || (!dirty && !!saved) || (archived || !!(saved && saved.file.head !== saved.id))}
            onClick={() => void save()}
          >
            <Icon name="check" />
            Save scene
          </button>
          {saved && !readonly && <button className="btn" disabled={blocked} onClick={async () => {
            const copyName = await ask({title:"Save a copy", action:"Save copy", initialName:name + " copy", limit:catalog?.limits.max_name_length});
            if (copyName) void save(copyName);
          }}>Save a copy</button>}
        </div>
      </header>
      {changedFile && dirty && !error && <Banner tone="warn">This file changed on the server. Save a copy to keep your draft, or open the current version from Scene files.</Banner>}
      {(error || (catalog && catalogError)) && (
        <Banner
          tone="danger"
          action={
            !catalog && (
              <button className="btn sm" onClick={() => { if (catalogError) refreshCatalog(n => n + 1); if (error) refresh(n => n + 1); }}>
                Retry
              </button>
            )
          }
        >
          {error || catalogError}
        </Banner>
      )}
      {busy && (
        <p className="studio-message" role="status">
          <Icon name="running" />
          {busy}…
        </p>
      )}
      {notice && (
        <p className="studio-message" role="status">
          <Icon name="ok" />
          {notice}
        </p>
      )}
      {readonly && catalog && (
        <Banner icon="lock" tone="info">
          Read-only access to the scene library.
        </Banner>
      )}
      {!blocked && !archived && !sceneRun && !error && !catalogError && !context.has("sceneFamily") && !context.has("templateRevision") && (
        <div className="studio-recording">
          <Icon name="video" size={16} />
          <span aria-live="polite" aria-atomic="true">
            {recordingSetup && <strong>Demonstration setup · Step {recordingStep} of 3</strong>}
            {recordingStep === 1 && (recordingSetup
              ? <>Use <b>+</b> beside a robot in the <b>Asset library</b> to enable Demonstrations. Select <b>{saveLabel}</b>, then review the recording settings.</>
              : <>To record a demonstration, place a robot from the Asset library and select <b>{saveLabel}</b>.</>)}
            {recordingStep === 2 && (recordingSetup
              ? <>Robot placed. Select <b>{saveLabel}</b> to continue to the recording settings.</>
              : <>Choose <b>{saveLabel}</b> before recording a demonstration.</>)}
            {recordingStep === 3 && <>Open <b>Demonstrations</b> in Scene simulation. Check the task, engine and robot, then select <b>Run simulation</b> to record.</>}
          </span>
          {recordingStep === 3 && (
            <button type="button" className="btn sm" aria-controls="scene-simulation-settings"
              onClick={() => runControls.current?.prepareDemonstration()}>
              Set up a demonstration <Icon name="arrow-down" size={14} />
            </button>
          )}
        </div>
      )}
      {!catalog && (
        // The asset catalog feeds the three panels. Each keeps its title and waits, or fails with a retry, in its own body.
        <div className="studio-layout">
          {([["studio-assets", "Asset library"], ["studio-editor", "Scene canvas"], ["studio-tree", "Objects"]] as const).map(([panel, title]) => (
            <section key={panel} className={"card " + panel} aria-label={title}>
              <header><h2 className="h2">{title}</h2></header>
              <PanelPending label="Loading the scene library…" error={catalogError} retry={() => refreshCatalog(n => n + 1)} />
            </section>
          ))}
        </div>
      )}
      {catalog && (
        <>
          <div className="studio-layout">
            <section className="card studio-assets" aria-label="Asset library">
              <header>
                <h2 className="h2">Asset library</h2>
              </header>
              <label className="studio-search">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  placeholder="Find an asset"
                  aria-label="Search assets"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Source</span>
                <Select
                  value={sourceFilter}
                  onValueChange={filterSource}
                >
                  <option value="all">All sources</option>
                  <option value="builtins">Built-in assets</option>
                  {[...new Set(catalog.sources.map((s) => s.repository))].map(
                    (repo) => (
                      <option key={repo} value={repo}>
                        {repo}
                      </option>
                    ),
                  )}
                </Select>
              </label>
              <div className="studio-assets-list">
                {matches.map((a) => (
                  <article
                    key={a.id}
                    className={
                      "studio-asset" + (a.installed ? " available" : "")
                    }
                    draggable={a.installed && !blocked}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/x-dozo-asset", a.id);
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    data-asset={a.id}
                  >
                    <AssetThumbnail className={"studio-swatch swatch-" + a.kind}
                      src={a.thumbnail_url} icon={assetIcon[a.kind]} />
                    <div>
                      <strong>{a.label}</strong>
                      <small>{kindLabel[a.kind]}</small>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={blocked || (!a.installed && !catalog.can_manage_assets)}
                      title={(a.installed ? "Place " : "Download ") + a.label}
                      aria-label={
                        (a.installed ? "Place " : "Download ") + a.label
                      }
                      onClick={() => (a.installed ? add(a.id) : install(a))}
                    >
                      <Icon
                        name={a.installed ? "plus" : "download"}
                        size={15}
                      />
                    </button>
                  </article>
                ))}
              </div>
              {!matches.length && <p className="label">No matching assets.</p>}
              <button
                className="btn sm"
                aria-label="Browse asset sources"
                disabled={!!busy}
                onClick={() => {setSourceOpen(true); rememberOnlineLibrary(true);}}
              >
                <Icon name="link" size={14} />
                Browse online library
              </button>
            </section>
            <section className="card studio-editor" aria-label="Scene canvas">
              <header className="studio-scenehead">
                <div>
                  <label className="cap" htmlFor="studio-name">
                    Scene name
                  </label>
                  <input
                    id="studio-name"
                    aria-label="Scene name"
                    value={name}
                    maxLength={catalog.limits.max_name_length}
                    onChange={(e) => {
                      setName(e.target.value);
                      tell("");
                    }}
                    disabled={blocked}
                  />
                </div>
                <span
                  className={"studio-save-state " + (dirty ? "unsaved" : "")}
                >
                  {dirty
                    ? "Unsaved changes"
                    : saved
                      ? (saved.file.trashed ? "In Trash" : saved.file.head === saved.id ? "Saved version" : "Historical version")
                      : "New scene"}
                </span>
              </header>
              <div className="studio-tools" aria-label="Transform tool">
                {modes.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={key === mode}
                    onClick={() => setMode(key)}
                    disabled={
                      blocked ||
                      (!object && key !== "translate") ||
                      (asset?.kind === "robot" && key === "scale")
                    }
                  >
                    {label}
                  </button>
                ))}
                <span className="label">Orbit · drag background</span>
              </div>
              <SceneViewport
                reconstructed={saved?.reconstructed_meshes}
                cacheBudget={catalog.limits.preview_browser_cache_bytes}
                objects={objects}
                assets={assets}
                selected={selected}
                mode={mode}
                disabled={blocked}
                onSelect={pick}
                onTransform={transform}
                onAdd={add}
              />
            </section>
            <aside className="studio-inspector">
              <section className="card studio-tree" aria-label="Scene objects">
                <header>
                  <h2 className="h2">Objects</h2>
                  <span className="mono label">{objects.length}</span>
                </header>
                {objects.length ? (
                  <ul>
                    {objects.map((o) => (
                      <li key={o.id}>
                        <button
                          type="button"
                          aria-pressed={o.id === selected}
                          onClick={() => pick(o.id)}
                        >
                          <Icon
                            name={
                              assetIcon[
                                assets.find((a) => a.id === o.asset_id)?.kind ||
                                  "box"
                              ]
                            }
                            size={15}
                          />
                          {o.id}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="label">Scene is empty.</p>
                )}
              </section>
              {object && asset && (
                <section
                  className="card studio-transform"
                  aria-label="Transform inspector"
                >
                  <header>
                    <h2 className="h2">Transform</h2>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={"Remove " + object.id}
                      title="Remove object"
                      disabled={blocked}
                      onClick={remove}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </header>
                  <code>{object.id}</code>
                  {fields.map(([key, label, unit]) => (
                    <fieldset key={key}>
                      <legend>
                        {label} <small>{unit}</small>
                      </legend>
                      <div className="studio-triple">
                        {axes.map((axis, i) => (
                          <label key={axis}>
                            <span>{axis}</span>
                            <Coordinate
                              value={object[key][i]}
                              label={label + " " + axis}
                              disabled={
                                blocked ||
                                (asset.kind === "robot" && key === "scale")
                              }
                              step="any"
                              min={
                                key === "scale"
                                  ? catalog.limits.min_scale
                                  : key === "rotation_deg"
                                    ? -catalog.limits.max_rotation_deg
                                    : i === 2
                                      ? 0
                                      : -catalog.limits.max_position_m
                              }
                              max={
                                key === "scale"
                                  ? catalog.limits.max_scale
                                  : key === "rotation_deg"
                                    ? catalog.limits.max_rotation_deg
                                    : catalog.limits.max_position_m
                              }
                              change={(v) => {
                                if (v === object[key][i]) return;
                                const vec = [...object[key]] as Vec3;
                                vec[i] = v;
                                transform(object.id, { [key]: vec });
                              }}
                            />
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ))}
                  {asset.kind === "usd" && !asset.preview_url && !asset.material_url && (
                    <p className="label">Editor preview shows source bounds.</p>
                  )}
                  {asset.source && (
                    <details>
                      <summary>Asset provenance</summary>
                      <p>
                        {asset.source.repository} · {asset.source.license}
                      </p>
                      <code>{asset.source.revision}</code>
                    </details>
                  )}
                </section>
              )}
            </aside>
          </div>
          <SceneRuns key={(saved?.id || "draft") + ":" + runFormVersion}
            controls={runControls}
            sceneId={saved?.id || ""}
            catalog={catalog}
            objects={objects}
            assets={assets}
            dirty={dirty}
            archived={archived}
            runId={sceneRun}
            openTransfer={(binding, tab) => {
              rememberTransfer(binding.family_id, binding.world_id, true, tab);
              setTransferOpen(true);
            }}
            selectRun={(id) => {
              setSceneRun(id);
              rememberStudio(saved?.id, id);
            }}
          />
        </>
      )}
      {transferOpen && <WorldTransferDialog scene={saved} catalog={catalog} clean={!dirty && !archived}
        catalogError={catalogError} retryCatalog={() => refreshCatalog(n => n + 1)}
        openExample={(layout) => {
          if (saved || dirty || blocked) return;
          if (!layout.objects.every(o => assets.some(a => a.id === o.asset_id && a.installed) && allowed(o))) {
            throw Error("Install the RoArm-M3 and Yellow cube assets before loading the example.");
          }
          setName(layout.name);
          setObjects(layout.objects);
          setTransferOpen(false);
          rememberTransfer("", "", false);
          tell("Example layout loaded. Save scene, then open World transfer and choose Use simulated capture.");
        }}
        close={() => {
          const query = new URLSearchParams(location.search);
          rememberTransfer(query.get("worldExperiment") || "",query.get("world") || "",false);
          setTransferOpen(false);
        }}
        openWorld={async (id, nextMode, family, worldId, run) => {
          if (!await discard()) return;
          const record = await sceneRequest<SceneRecord>(sceneApi + "/" + encodeURIComponent(id));
          applyScene(record,run);
          rememberStudio(record.id,run);
          rememberTransfer(family.id,worldId,false);
          const url = new URL(location.href);
          url.searchParams.set("sceneFamily",family.id);
          url.searchParams.set("sceneRobot",family.robot_id);
          url.searchParams.set("sceneTarget",family.target_id);
          url.searchParams.set("sceneWorld",worldId);
          url.searchParams.set("sceneTask",graspTask);
          url.searchParams.set("sceneMode",nextMode);
          history.replaceState(history.state,"",url);
          entry.current = new URLSearchParams(url.search);
          setTransferOpen(false);
          remountRunForm(i => i + 1);
          requestAnimationFrame(() => document.querySelector(".studio-runs")?.scrollIntoView({block:"start"}));
        }}/>}
      {sourceOpen && catalog && (
        <AssetSourceDialog
          catalog={catalog}
          close={() => {setSourceOpen(false); rememberOnlineLibrary(false);}}
          registered={async (id) => {
            refreshCatalog(n => n + 1);
            filterSource("all");
            search("");
            tell("Asset library updated: " + id + ".");
          }}
        />
      )}
      {prompt}
      {openLibrary && catalog && (
        <SceneFilesDialog catalog={catalog} close={() => setOpenLibrary(false)}
          updated={(file: SceneFile) => {
            if (!saved || saved.file.id !== file.id) return;
            if (saved.id === file.head && name === displayedName(saved)) setName(file.name);
            setSaved({...saved, file});
          }}
          openRevision={async (id) => {
            if (!await discard()) return;
            setOpenLibrary(false);
            void perform("Opening scene", async () => {
              const rec = await sceneRequest<SceneRecord>(sceneApi + "/" + encodeURIComponent(id));
              applyScene(rec);
              rememberStudio(rec.id, undefined, !saved && runControls.current?.demonstrating);
            });
          }}
        />
      )}
    </div>
  );
}
