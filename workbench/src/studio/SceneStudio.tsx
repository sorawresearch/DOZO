// Scene editor page: place assets on a 3D stage, edit transforms, save revisioned scene files, and run the
// scene in simulation (SceneRuns). World transfer opens in place of the editor over the same draft.
// Reads GET /api/scenes/catalog, GET /api/scenes/{id} and GET /api/scenes/files/{id}/status; saves with
// POST /api/scenes and installs assets with POST /api/scenes/assets/{id}/install. SimulationPage renders it.
import { Select } from "../ui/Select";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { WorldTransferPage } from "./WorldTransferPage";
import { graspTask, rememberTransfer, transferUrl, type TransferTab } from "./worldTransfer";
import { navigateInApp } from "../appNavigation";
import { routeHref } from "../routes";
import { AssetThumbnail } from "./AssetThumbnail";
import { Banner, PanelPending, FieldError, invalidProps, Icon, useToast, type IconName } from "../ui";
import { AssetSourceDialog } from "./AssetSourceDialog";
import { usePoll } from "../data";
import { site } from "../site";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { useSceneNavigationGuard } from "./sceneNavigation";
import { SceneFilesDialog } from "./SceneFilesDialog";
import { SceneRuns, type SceneRunControls } from "./SceneRuns";
import { SceneStage } from "./SceneStage";
import {
  rememberStudio,
  rememberOnlineLibrary,
  replaceStudioLocation,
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
const openingScene = "Opening saved scene";
const displayedName = (record: SceneRecord) => record.id === record.file.head ? record.file.name : record.name;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const needsUsd = (asset: Asset) => !!asset.source && !asset.installed && site.research_components?.usd === false;
const historyLimit = 100;
const mergeMs = 1000;
const typing = "input, textarea, select, [contenteditable], [role=combobox], [role=listbox], dialog, [role=dialog]";

/**
 * The nearest free floor position for a new asset, searched on a 5 cm grid within `limit` meters of the
 * origin (at most 60 steps each way), keeping a 2 cm gap from placed objects. Returns [x, y, 0] in meters,
 * or the origin when nothing fits. XY bounding boxes ignore rotation; enough to keep a new asset out of
 * what is already placed.
 */
export function freeSpot(asset: Asset, placed: SceneObject[], assets: Asset[], limit: number): Vec3 {
  const half = (a: Asset | undefined, scale: Vec3) => a ? [a.size_m[0] * scale[0] / 2, a.size_m[1] * scale[1] / 2] : [0, 0];
  const [w, d] = half(asset, asset.default_scale ?? [1, 1, 1]);
  const boxes = placed.map(o => [o.position_m[0], o.position_m[1], ...half(assets.find(a => a.id === o.asset_id), o.scale)]);
  const step = 0.05, gap = 0.02, n = Math.min(60, Math.floor(limit / step));
  const spots: [number, number][] = [];
  for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) spots.push([i * step, j * step]);
  // Nearest first; in front of the arm (+X) before the sides and behind it.
  spots.sort((a, b) => Math.hypot(...a) - Math.hypot(...b) || b[0] - a[0] || b[1] - a[1]);
  const spot = spots.find(([x, y]) => boxes.every(([bx, by, bw, bd]) =>
    Math.abs(x - bx) >= w + bw + gap || Math.abs(y - by) >= d + bd + gap));
  return spot ? [Math.round(spot[0] * 1000) / 1000, Math.round(spot[1] * 1000) / 1000, 0] : [0, 0, 0];
}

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
  const nameField = useRef<HTMLInputElement>(null);
  const [nameSubmitted, setNameSubmitted] = useState(false);
  const [name, setName] = useState(initialName),
    [objects, setObjects] = useState<SceneObject[]>([]),
    [saved, setSaved] = useState<SceneRecord | null>(null);
  const [selected, select] = useState(""),
    [sceneRun, setSceneRun] = useState(""),
    [mode, setMode] = useState<(typeof modes)[number][0]>("translate");
  const [busy, setBusy] = useState<string>(() => entry.current.get("scene") ? openingScene : ""),
    [error, fail] = useState(""),
    [notice, tell] = useState("");
  const [sourceOpen, setSourceOpen] = useState(() => entry.current.get("assets") === "online"),
    [openLibrary, setOpenLibrary] = useState(false);
  const [transferOpen, setTransferOpen] = useState(() => entry.current.get("transfer") === "open");
  // Each switch between the editor and World transfer starts at the top of the page it shows,
  // except opening a world, which continues at its run settings.
  const arrival = useRef<"top" | "runs">("top");
  const switched = useRef(transferOpen);
  useEffect(() => {
    if (switched.current === transferOpen) return;
    switched.current = transferOpen;
    if (arrival.current === "runs" && !transferOpen) document.querySelector(".studio-runs")?.scrollIntoView({ block: "start" });
    else window.scrollTo(0, 0);
    arrival.current = "top";
  }, [transferOpen]);
  const [runFormVersion, remountRunForm] = useState(0);
  const runControls = useRef<SceneRunControls>(null);
  const [query, search] = useState(""),
    [sourceFilter, filterSource] = useState("all"),
    [retry, refresh] = useState(0);
  const toast = useToast();
  const action = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => action.current?.abort(), []);
  const {ask, prompt} = useWorkbenchPrompt();
  // Start the renderer and catalog together. An unavailable renderer leaves the coordinate editor usable.
  const [viewport, setViewport] = useState<typeof import("./SceneViewport")>();
  const [viewportError, setViewportError] = useState("");
  const [viewportAttempt, retryViewport] = useState(0);
  useEffect(() => {
    let active = true;
    setViewportError("");
    import("./SceneViewport").then(module => {
      if (active) setViewport(module);
    }, () => {
      if (active) setViewportError("The 3D viewer could not be loaded.");
    });
    return () => { active = false; };
  }, [viewportAttempt]);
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
  // Undo and redo cover the object list. The name field keeps the browser's own undo.
  const history = useRef({ past: [] as SceneObject[][], future: [] as SceneObject[][], key: "", at: 0 });
  const applyScene = useCallback((s: SceneRecord | null, run = "") => {
    history.current = { past: [], future: [], key: "", at: 0 };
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
    const current = () => !ctrl.signal.aborted && entry.current.get("scene") === id;
    setBusy(openingScene);
    fail("");
    sceneRequest<SceneRecord>(sceneApi + "/" + encodeURIComponent(id), undefined, undefined, ctrl.signal)
      .then(rec => { if (current()) applyScene(rec, entry.current.get("sceneRun") || ""); })
      .catch(e => { if (current()) fail(errorText(e)); })
      .finally(() => {
        if (current()) setBusy("");
      });
    return () => ctrl.abort();
  }, [retry, applyScene]);
  useSceneNavigationGuard(dirty);
  useEffect(() => {
    // Local saves and dialog changes already applied the record. Only fetch a
    // different scene when following a link or traversing browser history.
    const remember = () => { entry.current = new URLSearchParams(location.search); };
    const onNavigate = () => {
      const params = new URLSearchParams(location.search);
      if (params.get("studio") !== "scene" || !["#simulation", "#experiments"].includes(location.hash)) return;
      const prior = entry.current;
      entry.current = params;
      if (params.get("scene") !== prior.get("scene")) {
        action.current?.abort();
        action.current = null;
        applyScene(null);
        setOpenLibrary(false);
        setBusy(params.get("scene") ? openingScene : "");
        refresh(n => n + 1);
      } else if (params.get("sceneRun") !== prior.get("sceneRun")) {
        setSceneRun(params.get("sceneRun") || "");
      }
      setTransferOpen(params.get("transfer") === "open");
      setSourceOpen(params.get("assets") === "online");
    };
    window.addEventListener("popstate", onNavigate);
    window.addEventListener("dozo:studio-location", remember);
    return () => {
      window.removeEventListener("popstate", onNavigate);
      window.removeEventListener("dozo:studio-location", remember);
    };
  }, [applyScene]);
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
  const libraryPending = !catalog && (
    <PanelPending label="Loading the scene library…" error={catalogError} retry={() => refreshCatalog(n => n + 1)} />
  );
  const scenePending = libraryPending || (busy === openingScene && <PanelPending label="Opening saved scene…" />);
  const hasRobot = objects.some(o => assets.some(a => a.id === o.asset_id && a.kind === "robot"));
  const context = new URLSearchParams(location.search);
  const recordingSetup = context.get("sceneMode") === "demonstrate";
  const recordingStep = !hasRobot ? 1 : !saved || dirty ? 2 : 3;
  const saveLabel = saved && (saved.file.head !== saved.id || changedFile) ? "Save a copy" : "Save scene";
  const saveIssue = nameSubmitted && !scenePending && !readonly && !name.trim() ? "Name the scene to save it." : "";
  const saveDisabled = blocked || (!dirty && !!saved) || archived || !!(saved && saved.file.head !== saved.id);
  async function discard() {
    return !dirty || !!await ask({title:"Discard unsaved scene changes?",
      description:"The layout returns to its last saved version. Unsaved objects and transforms are lost.", action:"Discard changes"});
  }
  // A run of edits to the same field within a second is one undo step, so typing 0.25 is not three.
  function commit(next: SceneObject[], key = "") {
    const h = history.current, now = Date.now();
    if (!key || key !== h.key || now - h.at > mergeMs) h.past = [...h.past, objects].slice(-historyLimit);
    h.future = [];
    h.key = key;
    h.at = now;
    setObjects(next);
  }
  function travel(back: boolean) {
    const h = history.current;
    const from = back ? h.past : h.future;
    const target = from.at(-1);
    if (blocked || !target) return;
    from.pop();
    (back ? h.future : h.past).push(objects);
    h.key = "";
    setObjects(target);
    if (!target.some(o => o.id === selected)) select("");
    tell("");
    fail("");
  }
  const travelRef = useRef(travel);
  useLayoutEffect(() => { travelRef.current = travel; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || !(e.metaKey || e.ctrlKey)) return;
      const key = e.key.toLowerCase();
      const redo = (key === "z" && e.shiftKey) || (key === "y" && e.ctrlKey && !e.shiftKey);
      if ((key !== "z" && !redo) || new URLSearchParams(location.search).get("transfer") === "open") return;
      if (e.target instanceof Element && e.target.closest(typing)) return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      travelRef.current(!redo);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  async function perform(label: string, f: (signal: AbortSignal) => Promise<void>) {
    if (action.current) return;
    const ctrl = new AbortController();
    action.current = ctrl;
    setBusy(label);
    fail("");
    tell("");
    try {
      await f(ctrl.signal);
    } catch (e) {
      if (!ctrl.signal.aborted) toast({tone: "danger", title: errorText(e)});
    } finally {
      if (action.current === ctrl) {
        action.current = null;
        setBusy("");
      }
    }
  }
  async function save(copyName?: string) {
    if (!catalog || blocked) return;
    if (!(copyName ?? name).trim()) {
      setNameSubmitted(true);
      nameField.current?.focus();
      return;
    }
    setNameSubmitted(false);
    await perform("Saving scene", async signal => {
      const rec = await sceneRequest<SceneRecord>(sceneApi, catalog.revision, {
        name: (copyName ?? name).trim(),
        objects,
        ...(saved && (copyName ? {copy_from: saved.id} : {base_scene: saved.id, file_version: saved.file.version})),
      }, signal);
      if (signal.aborted) return;
      setName(rec.name);
      setSaved(rec);
      setObjects(rec.objects);
      setSceneRun("");
      rememberStudio(rec.id, undefined, runControls.current?.demonstrating);
      tell("Scene version saved.");
    });
  }
  function add(id: string, dropped?: Vec3) {
    if (blocked || !catalog) return;
    const a = assets.find((x) => x.id === id);
    if (!a?.installed) return;
    const point = dropped ?? freeSpot(a, objects, assets, catalog.limits.max_position_m);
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
    commit([...objects, instance]);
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
    const changed = Object.keys(patch);
    commit(objects.map((o) => (o.id === id ? next : o)), changed.length === 1 ? id + ":" + changed[0] : "");
    tell("");
    fail("");
  }
  function remove() {
    if (blocked || !selected) return;
    commit(objects.filter((o) => o.id !== selected));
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
    if (!catalog?.can_manage_assets || blocked || needsUsd(a)) return;
    await perform("Downloading " + a.label, async signal => {
      await sceneRequest(
        sceneApi + "/assets/" + encodeURIComponent(a.id) + "/install",
        catalog.revision,
        {}, signal,
      );
      if (signal.aborted) return;
      refreshCatalog(n => n + 1);
      tell(a.label + " is ready to place.");
    });
  }
  // World transfer is its own page over the same editor, so the scene draft stays in memory while it is open.
  const showTransfer = (experiment: string, world: string, tab?: TransferTab) =>
    void navigateInApp(transferUrl(experiment, world, true, tab));
  return (
    <div className="page scene-studio">
      {transferOpen && <WorldTransferPage scene={saved} catalog={catalog} clean={!dirty && !archived}
        catalogError={catalogError} retryCatalog={() => refreshCatalog(n => n + 1)}
        openExample={(layout) => {
          if (saved || dirty || blocked) return;
          if (!layout.objects.every(o => assets.some(a => a.id === o.asset_id && a.installed) && allowed(o))) {
            throw Error("Install the RoArm-M3 and Yellow cube assets before loading the example.");
          }
          setName(layout.name);
          commit(layout.objects);
          setTransferOpen(false);
          rememberTransfer("", "", false);
          tell("Example layout loaded. Save scene, then open World transfer and choose Use simulated capture.");
        }}
        close={() => void navigateInApp(routeHref("editor"))}
        openWorld={async (signal, id, nextMode, family, worldId, run) => {
          if (!await discard() || signal.aborted) return;
          const record = await sceneRequest<SceneRecord>(sceneApi + "/" + encodeURIComponent(id), undefined, undefined, signal);
          if (signal.aborted || entry.current.get("scene") !== context.get("scene")) return;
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
          replaceStudioLocation(url);
          arrival.current = "runs";
          setTransferOpen(false);
          remountRunForm(i => i + 1);
        }}/>}
      <div className="scene-studio-editor" hidden={transferOpen}>
      <header className="page-header">
        <h1>Scene editor</h1>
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
          {site.research_components?.studio !== false && <button className="btn" disabled={!!busy}
            onClick={() => {
              const query = new URLSearchParams(location.search);
              showTransfer(query.get("worldExperiment") || "", query.get("world") || "");
            }}><Icon name="world"/>World transfer</button>}
          <button
            className={"btn" + (saveDisabled ? "" : " primary")}
            disabled={saveDisabled}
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
      {busy && busy !== openingScene && (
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
      <div className="studio-layout card">
        <section className="card studio-editor" aria-label="Scene canvas">
          {catalog && !scenePending && viewport ? <viewport.SceneViewport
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
          /> : <SceneStage>
            <div className="studio-stage-pending">
              {scenePending || <PanelPending label="Loading the 3D viewer…" error={viewportError} retry={() => retryViewport(n => n + 1)} />}
            </div>
          </SceneStage>}
          <div className="studio-tools" role="group" aria-label="Transform tool">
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
            <span className="studio-history" role="group" aria-label="Edit history">
              {([["Undo", "undo", true, history.current.past], ["Redo", "redo", false, history.current.future]] as const).map(
                ([label, icon, back, steps]) => (
                  <button key={label} type="button" className="icon-btn" aria-label={label}
                    title={label + (back ? " (Ctrl+Z or ⌘Z)" : " (Shift+Ctrl+Z, Ctrl+Y or Shift+⌘Z)")}
                    disabled={blocked || !steps.length} onClick={() => travel(back)}>
                    <Icon name={icon} size={15} />
                  </button>
                ))}
            </span>
            <span className="label">Orbit · drag background</span>
          </div>
        </section>
        <aside className="studio-inspector">
          <header className="studio-scenehead">
            <h2 className="h2">Scene properties</h2>
            {!scenePending && <span
              className={"studio-save-state " + (dirty ? "unsaved" : "")}
            >
              {dirty
                ? "Unsaved changes"
                : saved
                  ? (saved.file.trashed ? "In Trash" : saved.file.head === saved.id ? "Saved version" : "Historical version")
                  : "New scene"}
            </span>}
          </header>
          <label className="field">
            <span>Scene name</span>
            <input
              id="studio-name"
              className="input"
              aria-label="Scene name"
              ref={nameField}
              {...invalidProps("studio-save-issue", saveIssue)}
              value={scenePending ? "" : name}
              maxLength={catalog?.limits.max_name_length}
              onChange={(e) => {
                setNameSubmitted(false);
                setName(e.target.value);
                tell("");
              }}
              disabled={blocked}
            />
          </label>
          <FieldError id="studio-save-issue">{saveIssue}</FieldError>
          <section className="card studio-tree" aria-label="Scene objects">
            <header>
              <h2 className="h2">Objects</h2>
              <span className="mono label">{scenePending ? "—" : objects.length}</span>
            </header>
            {scenePending || (objects.length ? (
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
            ))}
          </section>
          {catalog && object && asset && (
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
            <span className="visually-hidden">Source</span>
            <Select
              value={sourceFilter}
              onValueChange={filterSource}
            >
              <option value="all">All sources</option>
              <option value="builtins">Built-in assets</option>
              {[...new Set(catalog?.sources.map((s) => s.repository))].map(
                (repo) => (
                  <option key={repo} value={repo}>
                    {repo}
                  </option>
                ),
              )}
            </Select>
          </label>
          <button
            className="btn sm"
            disabled={!!busy || !catalog}
            onClick={() => {setSourceOpen(true); rememberOnlineLibrary(true);}}
          >
            <Icon name="link" size={14} />
            Browse online library
          </button>
          <div className="studio-assets-list">
            {libraryPending}
            {catalog && matches.map((a) => (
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
                  <small>{needsUsd(a) ? "USD runtime disabled" : kindLabel[a.kind]}</small>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={blocked || needsUsd(a) || (!a.installed && !catalog.can_manage_assets)}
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
          {catalog && !matches.length && <p className="label">No matching assets.</p>}
        </section>
      </div>
      <SceneRuns key={(saved?.id || "draft") + ":" + runFormVersion}
        controls={runControls}
        sceneId={scenePending ? "" : saved?.id || ""}
        catalog={scenePending ? null : catalog}
        pending={scenePending}
        objects={scenePending ? [] : objects}
        assets={scenePending ? [] : assets}
        dirty={dirty}
        archived={archived}
        runId={sceneRun}
        openTransfer={(binding, tab) => showTransfer(binding.family_id, binding.world_id, tab)}
        selectRun={(id) => {
          setSceneRun(id);
          rememberStudio(saved?.id, id);
        }}
      />
      </div>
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
            void perform("Opening scene", async signal => {
              const rec = await sceneRequest<SceneRecord>(sceneApi + "/" + encodeURIComponent(id), undefined, undefined, signal);
              if (signal.aborted) return;
              applyScene(rec);
              rememberStudio(rec.id, undefined, !saved && runControls.current?.demonstrating);
            });
          }}
        />
      )}
    </div>
  );
}
