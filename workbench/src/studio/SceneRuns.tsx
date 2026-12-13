// Scene simulation panel of the Scene editor: launch settings, the selected run's frames, replay and scores,
// the list of this scene's recorded runs, workspace task templates and the hand-off to training.
// Reads GET /api/scenes/runs and /api/scenes/runs/{id} (polled at site.ui.run_poll_ms), GET /api/launch for
// the GPU state, GET /api/scenes/templates, the checkpoint catalog for policy tests and the adapter registry
// for adapter runs. Writes POST /api/scenes/runs (through submitRun, so a retried launch reuses its request
// ID) and POST /api/scenes/templates. Runs and templates are scoped to the active workspace by the server.
// SceneStudio mounts it below the viewport and drives it through SceneRunControls.
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Banner, Icon, PanelPending, Segmented, StatusBadge, Time } from "../ui";
import { usePoll } from "../data";
import { site } from "../site";
import { Select } from "../ui/Select";
import { VideoPlayer } from "../ui/VideoPlayer";
import {
  checkpointPath,
  type Catalog as Checkpoints,
} from "../research/eval/checkpointData";
import { SceneCheckpoint, PolicyResult } from "./SceneCheckpoint";
import { GraspScore, OpenJawComparison } from "./SceneGraspScore";
import { graspTask, sweepTask, type TransferTab } from "./worldTransfer";
import { adapterForm, adapterInputs, SceneAdapterFields } from "./SceneAdapterFields";
import { adaptersPath } from "../integrations/api";
import { SceneTraining } from "./SceneTraining";
import {
  experimentNames,
  gpuReason,
  liveRun,
  sceneApi,
  sceneRequest,
  type AdapterChoice,
  type Asset,
  type Catalog,
  type Engine,
  type GraspMetrics,
  type SceneObject,
  type SceneRun,
  type TaskTemplate,
} from "./sceneApi";
import { plural } from "../ui/plural";

// Run types in the Run control, as [mode, label]. Source: design/prototype/SceneSim.dc.html.
const runTypes = [
  ["preview", "Preview"],
  ["demonstrate", "Demonstrations"],
  ["policy", "Policy test"],
  ["control", "Open-jaw"],
  ["adapter", "Adapters"],
] as const;
const engineNames: Record<Engine, string> = { isaac: "Isaac Sim", mujoco: "MuJoCo" };

/**
 * Imperative handle SceneStudio holds on the panel. `demonstrating` is true when Demonstrations is the chosen
 * run type on a scene not bound to a transfer world or saved template, so saving the scene keeps that mode in
 * the page address. `prepareDemonstration` selects Demonstrations and moves focus to the launch settings.
 */
export type SceneRunControls = { demonstrating: boolean; prepareDemonstration: () => void };

/**
 * Scene simulation panel for one saved scene revision.
 *
 * Initial choices come from the page address: `sceneMode`, `sceneTask`, `sceneRobot`, `sceneTarget`, a
 * transfer world (`sceneFamily` and `sceneWorld`, honored only for the grasp or sweep task on this scene) and
 * a saved template (`templateRevision` and `templateName`). A world binding fixes the task, robot and target
 * to the world's values.
 *
 * @param props.controls Receives the SceneRunControls handle.
 * @param props.sceneId The saved scene revision ID, or "" for an unsaved draft or while the scene opens.
 * @param props.objects The placed objects of the open scene.
 * @param props.assets The assets the objects refer to; their kinds and supported engines drive the choices.
 * @param props.catalog The scene catalog (operator access and config revision), or null while pending.
 * @param props.pending A placeholder shown instead of the run result while the scene opens.
 * @param props.dirty True when the editor holds unsaved changes; runs need a saved revision.
 * @param props.archived True when the scene file is in Trash; launching is disabled.
 * @param props.runId The selected run ID from the page address, or "".
 * @param props.selectRun Selects a run and records it in the page address.
 * @param props.openTransfer Opens a World transfer tab for the run's or address's world binding.
 */
export function SceneRuns({
  controls,
  sceneId,
  objects,
  assets,
  catalog,
  pending,
  dirty,
  archived = false,
  runId,
  selectRun,
  openTransfer,
}: {
  controls: Ref<SceneRunControls>;
  sceneId: string;
  objects: SceneObject[];
  assets: Asset[];
  catalog: Catalog | null;
  pending: ReactNode;
  dirty: boolean;
  archived?: boolean;
  runId: string;
  selectRun: (id: string) => void;
  openTransfer: (binding: NonNullable<SceneRun["world_binding"]>, tab: TransferTab) => void;
}) {
  const [engine, setEngine] = useState<Engine>("isaac"),
    [mode, setMode] = useState<SceneRun["mode"]>(() => {
      const requested = new URLSearchParams(location.search).get("sceneMode");
      return runTypes.some(([key]) => key === requested) ? requested as SceneRun["mode"] : "preview";
    });
  const [taskId, setTask] = useState(() => new URLSearchParams(location.search).get("sceneTask") === graspTask ? graspTask : sweepTask);
  const [sealed, setSealed] = useState(false);
  const [stationBudget, setStationBudget] = useState(false);
  const context = new URLSearchParams(location.search);
  // A transfer world from the address applies only when it names a world task and this scene.
  const family = context.get("sceneFamily"), world = context.get("sceneWorld");
  const familyBinding = family && world && [graspTask, sweepTask].includes(context.get("sceneTask") || "") && context.get("scene") === sceneId
    ? { family_id: family, world_id: world } : undefined;
  const usesFamily = Boolean(familyBinding);
  const [target, setTarget] = useState(context.get("sceneTarget") || "");
  const [robot, setRobot] = useState(context.get("sceneRobot") || ""),
    [busy, setBusy] = useState(""),
    [error, fail] = useState(""),
    [revision, refresh] = useState(0);
  const [model, setModel] = useState("");
  const launchForm = useRef<HTMLDivElement>(null);
  const [submitted, setSubmitted] = useState<SceneRun | null>(null);
  const focusResult = useRef("");
  const viewer = useRef<HTMLDivElement>(null);
  const list = usePoll<{ runs: SceneRun[] }>(
    sceneId ? sceneApi + "/runs" : null,
    site.ui.run_poll_ms,
    revision,
  );
  const detail = usePoll<SceneRun>(
    sceneId && runId ? sceneApi + "/runs/" + encodeURIComponent(runId) : null,
    site.ui.run_poll_ms,
    revision,
  );
  // The run list covers the workspace; keep this scene's runs.
  const sceneRuns = (list.data?.runs || []).filter(
    (run) => run.scene_id === sceneId,
  );
  // A denied or missing list or run (401, 403, 404, 410) drops the locally held submission with the other
  // protected data.
  useEffect(() => {
    if (list.unavailable || detail.unavailable) setSubmitted(null);
  }, [list.unavailable, detail.unavailable]);
  // Let submitRun acknowledge the original request even if the operator has
  // since left this scene or chosen a different replay. The launch is never aborted;
  // this version only decides whether its result still updates the panel.
  const selectionVersion = useRef(0);
  useLayoutEffect(() => () => {
    selectionVersion.current++;
  }, [sceneId, runId, catalog?.operator, list.unavailable, detail.unavailable]);
  // Show a just-submitted run at the top until the polled list includes it.
  if (
    !list.unavailable && !detail.unavailable && submitted?.scene_id === sceneId &&
    !sceneRuns.some((r) => r.id === submitted.id)
  )
    sceneRuns.unshift(submitted);
  const requested = list.unavailable || detail.unavailable ? null : detail.data || sceneRuns.find((r) => r.id === runId);
  // A run from another scene (a stale or edited address) is reported below, never shown as this scene's run.
  const run = requested?.scene_id === sceneId ? requested : null;
  const waitingForList = !!sceneId && !list.data && !sceneRuns.length;
  const waitingForRun = !!sceneId && !!runId && !requested && !detail.data;
  const refreshError = (!waitingForRun && detail.error) || (!waitingForList && list.error);
  const transferBinding = run?.world_binding ?? familyBinding;
  const robots = objects.filter(
    (o) => assets.find((a) => a.id === o.asset_id)?.kind === "robot",
  );
  // Grasp targets are the placed cubes; the first one is the default.
  const targets = objects.filter(o => o.asset_id === "cube");
  const activeTarget = targets.find(o => o.id === target)?.id ?? targets[0]?.id;
  // Without a robot only a physics preview runs. The open-jaw control needs a cube to grasp.
  const effectiveMode = !robots.length ? "preview" : mode === "control" && !activeTarget ? "demonstrate" : mode;
  // Engines that support every placed asset, Isaac Sim first.
  const engines = (["isaac", "mujoco"] as const).filter(e =>
    objects.every(o => assets.find(a => a.id === o.asset_id)?.engines.includes(e)));
  const activeEngine = engines.includes(engine) ? engine : engines[0];
  // Workspace adapters run only in MuJoCo on an authored scene, not on a transfer world.
  const allowAdapters = activeEngine === "mujoco" && !usesFamily;
  const currentMode = effectiveMode === "adapter" && !allowAdapters ? "preview" : effectiveMode;
  const isAdapter = currentMode === "adapter";
  const builtInTask = currentMode !== "preview" && !isAdapter;
  const [form, setForm] = useState(() => adapterForm());
  const registry = usePoll<{adapters: AdapterChoice[]}>(isAdapter ? adaptersPath + "?view=scene" : null, site.ui.catalog_poll_ms, revision);
  const choices = registry.data?.adapters ?? [];
  const boxes = objects.filter(o => assets.find(a => a.id === o.asset_id)?.kind === "box").map(o => o.id);
  const pair = isAdapter ? adapterInputs(form, choices, boxes) : null;
  // The open-jaw control always runs the grasp task.
  const activeTask = currentMode === "control" ? graspTask : taskId;
  const models = usePoll<Checkpoints>(
    currentMode === "policy" ? checkpointPath : null,
    site.ui.catalog_poll_ms,
    revision,
  );
  // The chosen checkpoint counts only while it is still a compatible, live scene policy for the task.
  const checkpoint = models.data?.checkpoints.find(
    (c) =>
      c.id === model &&
      c.scene_policy?.compatible && (!c.scene_policy.task_id || c.scene_policy.task_id === activeTask) &&
      !c.card.trashed &&
      !c.card.purged,
  );
  const activeRobot = robots.some((r) => r.id === robot)
    ? robot
    : robots[0]?.id;
  const hasActive = sceneRuns.some(liveRun);
  // After a launch, move focus to the result once the new run is shown.
  useEffect(() => {
    if (run && run.id === focusResult.current && viewer.current) {
      focusResult.current = "";
      viewer.current.focus({ preventScroll: true });
      viewer.current.scrollIntoView({ block: "nearest" });
    }
  }, [run]);
  useEffect(() => {
    fail("");
  }, [sceneId, runId]);
  // The site profile can turn off the MuJoCo scene runtime on this Simulation Computer.
  const studio = site.research_components?.studio !== false;
  const disabledEngine = !studio && activeEngine === "mujoco";
  const linkedRevision = context.get("scene") === sceneId ? context.get("templateRevision") : null;
  const linkedName = context.get("templateName") ?? "";
  const [templateRead, setTemplateRead] = useState<{name:string; revision:string; error?:string} | null>(null);
  const [templateAttempt, retryTemplate] = useState(0);
  const matchingTemplate = templateRead?.revision === linkedRevision && templateRead.name === linkedName ? templateRead : null;
  // Default form values are not the saved composition. Keep the original replay independent.
  const templatePending = !!linkedRevision && (!matchingTemplate || !!matchingTemplate.error);
  // launchLocked covers both a new run and repeating a template revision; compositionLocked adds the
  // current form's own requirements and also guards Save template; runLocked adds the engine and GPU checks.
  const launchLocked =
    archived ||
    !sceneId ||
    dirty ||
    !!busy ||
    !activeEngine ||
    !catalog?.operator ||
    !list.data || Boolean(list.error) || list.delayed ||
    hasActive;
  const compositionLocked = templatePending || launchLocked || (isAdapter && (!pair || Boolean(registry.error) || registry.delayed)) ||
    (builtInTask && activeTask === graspTask && !activeTarget) ||
    (currentMode === "policy" &&
      (!checkpoint || !activeRobot || Boolean(models.error) || models.delayed));
  // Saving a template validates the composition without starting its simulator.
  // The simulator reserves a CUDA GPU unless MuJoCo renders on the CPU (dozo.scenes.runtime).
  const launchState = usePoll<{ gpu: { ready: boolean; message: string }; mujoco_cpu_render?: boolean }>(
    sceneId ? "/api/launch" : null, site.ui.launch_poll_ms).data;
  const gpu = launchState?.gpu;
  // Whether a run of this engine and mode needs the GPU the Simulation Computer reports as unavailable.
  const withoutGpu = (engine?: Engine, mode?: SceneRun["mode"]) =>
    !!gpu && !gpu.ready && (engine === "isaac" || mode === "policy" || !launchState?.mujoco_cpu_render);
  const gpuBlocked = withoutGpu(activeEngine, currentMode);
  const runLocked = compositionLocked || disabledEngine || gpuBlocked;
  // The first thing that keeps Run disabled, shown as its title.
  const runReason = !runLocked ? undefined
    : archived ? "This scene is archived."
    : !sceneId || dirty ? "Save the scene before running this layout."
    : busy ? "Waiting for the last action to finish."
    : !catalog?.operator ? "Requires workspace edit access."
    : hasActive ? "A run of this scene is already in progress."
    : !activeEngine ? "No engine supports every placed asset."
    : disabledEngine ? "MuJoCo is disabled on this host."
    : gpuBlocked ? "This run needs a free CUDA GPU."
    : templatePending ? "Opening the saved composition."
    : builtInTask && activeTask === graspTask && !activeTarget ? "Choose a grasp target."
    : currentMode === "policy" && !checkpoint ? "Choose a checkpoint to test."
    : currentMode === "policy" && !activeRobot ? "Choose the robot that runs the policy."
    : "Waiting for the run settings to load.";
  // Repeating a template revision uses the selected run's engine and mode, not the current form.
  const repeatLocked = launchLocked || (!studio && run?.engine === "mujoco") || withoutGpu(run?.engine, run?.mode);
  const [templateName, nameTemplate] = useState("");
  const [goalObject, setGoalObject] = useState("");
  const [axis, setAxis] = useState("z");
  const [lower, setLower] = useState("");
  const maximum = useRef<HTMLInputElement>(null);
  const [upper, setUpper] = useState("");
  // A position goal applies to a preview: the chosen box's center must end between the bounds on the world
  // axis (meters).
  const needsBounds = currentMode === "preview" && !!goalObject;
  const reversed = needsBounds && lower !== "" && upper !== "" && Number(lower) > Number(upper);
  const templates = usePoll<{templates: Record<string,string>}>(sceneId ? sceneApi + "/templates" : null, site.ui.catalog_poll_ms, revision);
  useImperativeHandle(controls, () => ({
    demonstrating: mode === "demonstrate" && !usesFamily && !linkedRevision,
    prepareDemonstration() {
      setMode("demonstrate");
      launchForm.current?.focus({ preventScroll: true });
      launchForm.current?.scrollIntoView({ block: "start" });
    },
  }), [mode, usesFamily, linkedRevision]);
  // The template name and revision last opened or saved, sent as the expected revision on the next save.
  const [loaded, setLoaded] = useState<{name:string;revision:string} | null>(null);
  // Open the template named in the address and fill the form from its saved inputs. A template for another
  // scene is rejected; Run stays disabled until the read succeeds (templatePending).
  useEffect(() => {
    setTemplateRead(null);
    if (!linkedRevision) return;
    const ctrl = new AbortController();
    sceneRequest<TaskTemplate>(sceneApi + "/templates/" + encodeURIComponent(linkedRevision), undefined, undefined, ctrl.signal)
      .then(({inputs, goal}) => {
        if (ctrl.signal.aborted) return;
        if (inputs?.scene_id !== sceneId) throw Error("The template belongs to a different scene.");
        setForm(adapterForm(inputs.adapter_pair));
        setEngine(inputs.engine); setMode(inputs.mode); setTask(inputs.task_id ?? sweepTask);
        setRobot(inputs.robot_id ?? ""); setTarget(inputs.target_id ?? ""); setModel(inputs.checkpoint_id ?? "");
        nameTemplate(linkedName); setLoaded({name:linkedName,revision:linkedRevision});
        setGoalObject(goal?.object ?? ""); setAxis(goal?.axis ?? "z");
        setLower(goal ? String(goal.min_m) : ""); setUpper(goal ? String(goal.max_m) : "");
        setTemplateRead({name:linkedName, revision:linkedRevision});
      }).catch(e => {
        if (!ctrl.signal.aborted) setTemplateRead({name:linkedName, revision:linkedRevision, error:String(e)});
      });
    return () => ctrl.abort();
  }, [linkedRevision, linkedName, sceneId, templateAttempt]);
  // The POST /api/scenes/runs body. Optional fields appear only for the modes that use them; a world-bound
  // policy test may also request the station limits or one sealed trial.
  const inputs = {
    scene_id: sceneId, engine: activeEngine, mode: currentMode,
    ...(currentMode !== "preview" && {robot_id: activeRobot}),
    ...(builtInTask && {task_id: activeTask}),
    ...(isAdapter && pair && {adapter_pair: pair}),
    ...(builtInTask && activeTask === graspTask && {target_id: activeTarget}),
    ...(usesFamily && {family_id: family, world_id: world}),
    ...(usesFamily && currentMode === "policy" && stationBudget && {station_budget: true}),
    ...(usesFamily && currentMode === "policy" && sealed && {sealed_evaluation: true}),
    ...(currentMode === "policy" && checkpoint && {checkpoint_id: checkpoint.id, checkpoint_digest: checkpoint.digest}),
  };
  // Save the current composition as a workspace task template. `expected` is the revision this save replaces
  // (null for a new name), so the server rejects a save over a revision written elsewhere.
  async function saveTemplate() {
    if (!catalog?.operator || compositionLocked) return;
    if (reversed) { maximum.current?.focus(); return; }
    setBusy("save"); fail("");
    try {
      const name = templateName.trim();
      const saved = await sceneRequest<{revision:string}>(sceneApi + "/templates", catalog.revision, {
        name, expected: loaded?.name === name ? loaded.revision : templates.data?.templates[name] ?? null, inputs,
        goal: currentMode === "preview" && goalObject ? {object: goalObject, axis, min_m: Number(lower), max_m: Number(upper)} : null,
      });
      setLoaded({name,revision:saved.revision});
      refresh(v => v + 1);
    } catch (e) { fail(String(e)); } finally { setBusy(""); }
  }
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Launch a run from the form, or repeat a saved template revision when `saved` is given.
  async function launch(saved?: string) {
    if (!catalog || (saved ? repeatLocked : runLocked)) return;
    // Dialogs rewrite the editor's address without changing these inputs, so only a scene or run switch, a change
    // of edit access or run availability, or leaving the editor drops the result.
    const version = selectionVersion.current;
    const current = () => selectionVersion.current === version && mounted.current;
    setBusy("run");
    fail("");
    try {
      const record = await sceneRequest<SceneRun>(sceneApi + "/runs", catalog.revision,
        saved ? {template_revision: saved} : inputs);
      if (!current()) return;
      if (record.scene_id !== sceneId) throw Error("The submitted run belongs to another scene.");
      focusResult.current = record.id;
      setSubmitted(record);
      selectRun(record.id);
      refresh((v) => v + 1);
    } catch (e) {
      // Another job can take the GPU between the status read and the launch.
      const message = e instanceof Error ? e.message : String(e);
      const race = (e as { httpStatus?: number }).httpStatus === 409 && /GPU/i.test(message);
      if (current()) fail(race ? gpuReason(message) + " Try again when it is free." : message);
    } finally {
      setBusy("");
    }
  }
  const robotLabel = isAdapter ? "Controlled robot" : currentMode === "policy" ? "Policy robot" : currentMode === "control" ? "Control robot" : "Demonstration robot";
  const grasping = run && (run.mode === "policy" || run.mode === "control") && run.task_id === graspTask;
  return (
    <section className="card studio-runs" aria-label="Scene simulation">
      <div className="sr-grid">
        <div className="sr-main">
          <div className="studio-run-result" ref={viewer} tabIndex={-1}>
            {pending || (run ? (
              <>
                <div className="studio-runfacts">
                  <StatusBadge status={run.state} />
                  <strong>{run.stage || run.state}</strong>
                  <span className="label">{experimentNames[run.mode]} · {engineNames[run.engine]}</span>
                  <code>{run.id}</code>
                  {liveRun(run) && <progress value={run.progress} max={1} />}
                </div>
                {run.adapter_versions && <p>Controller {run.adapter_versions.controller.id} v{run.adapter_versions.controller.version}
                  {" · "}Scorer {run.adapter_versions.scorer.id} v{run.adapter_versions.scorer.version}</p>}
                {run.adapter_result && <p>Terminal score {run.adapter_result.score.toPrecision(6)} · Passing score ≥ {run.adapter_result.pass_at} · {run.adapter_result.passed ? "Passed" : "Failed"}</p>}
                {run.goal_result && <p>Position goal {run.goal_result.passed ? "passed" : "failed"} · {run.goal_result.position_m.toPrecision(5)} m</p>}
                {run.template_revision && <button className="btn" disabled={repeatLocked} onClick={() => launch(run.template_revision)}>Repeat original template revision</button>}
                {run.error && <Banner tone="danger">{run.error}</Banner>}
                {run.replay ? (
                  <VideoPlayer
                    poster={run.latest_frame || undefined}
                    src={run.replay}
                    aria-label="Scene simulation replay"
                  />
                ) : (
                  run.latest_frame && (
                    <img
                      src={
                        run.latest_frame +
                        "?frame=" +
                        encodeURIComponent(run.frame_revision ?? String(run.progress))
                      }
                      alt="Latest native simulation frame"
                    />
                  )
                )}
                {run.task_id && <p className="label">Task <code>{run.task_id}</code>
                  {run.mode === "demonstrate" && run.instruction && <> · {run.instruction}</>}
                </p>}
                {(run.mode === "policy" || run.mode === "control") && <PolicyResult run={run} />}
                {run.mode === "demonstrate" && run.task_id === graspTask && run.state === "completed" &&
                  !!run.episodes?.length && <GraspDemonstrationResult episodes={run.episodes} manifest={run.demonstrations} />}
                {!!run.episodes?.length && (
                  <details className="studio-episodes">
                    <summary>
                      Recorded episodes{" "}
                      <span className="mono">{run.episodes.length}</span>
                    </summary>
                    <div className="studio-episode-list">
                      {run.episodes.map((episode) => (
                        <a
                          href={episode.url}
                          key={episode.id}
                          download={episode.id + ".npz"}
                          aria-label={"Download " + episode.id + " NPZ"}
                          title={"SHA-256 " + episode.sha256}
                        >
                          <Icon name="download" size={15} />
                          <strong>{episode.id}</strong>
                          <span>
                            {episode.split} · {plural(episode.frames, "frame")}
                          </span>
                          <span className="mono">NPZ</span>
                        </a>
                      ))}
                    </div>
                  </details>
                )}
                <div className="studio-runlinks">
                  {[
                    [run.inspection, "Inspect objects"],
                    [run.visibility, "Object visibility"],
                    [run.native_scene, "Native scene"],
                    ...(run.mode === "adapter" ? [[run.plan, "Pinned plan"], [run.trace, "Controller trace"]] : []),
                  ].map(
                    ([file, label]) =>
                      file && (
                        <a key={label} className="btn sm" href={file} target="_blank" rel="noreferrer">
                          <Icon name={label === "Inspect objects" ? "image" : "file"} />
                          {label}
                        </a>
                      ),
                  )}
                  {run.report && (
                    <a className="btn sm" href={run.report} target="_blank" rel="noreferrer">
                      <Icon name="file" />
                      Physics report
                    </a>
                  )}
                  {run.log && (
                    <a className="btn sm" href={run.log} target="_blank" rel="noreferrer">
                      <Icon name="terminal" />
                      Run log
                    </a>
                  )}
                  {run.demonstrations && (
                    <a className="btn sm" href={run.demonstrations} target="_blank" rel="noreferrer">
                      <Icon name="data" />
                      Demonstration manifest
                    </a>
                  )}
                </div>
              </>
            ) : waitingForRun ? (
              <PanelPending label="Opening scene run…" error={detail.error} retry={() => refresh(n => n + 1)} />
            ) : !waitingForList && (
              <p className="label sr-empty">{sceneRuns.length ? "Choose a recorded run to see its native frames, replay and scores." : "Run a simulation to see its native frames, replay and scores here."}</p>
            ))}
          </div>
          {runId && requested && requested.scene_id !== sceneId && (
            <Banner tone="danger">This run belongs to another scene.</Banner>
          )}
          {(waitingForList || !!sceneRuns.length) && <RecordedRuns runs={sceneRuns} selected={run?.id ?? ""} select={selectRun}
            pending={waitingForList && <PanelPending label="Loading scene runs…" error={list.error} retry={() => refresh(n => n + 1)} />} />}
        </div>
        <div className="sr-side">
          <div className="sr-launch" id="scene-simulation-settings" ref={launchForm}
            role="group" aria-label="Scene simulation settings" tabIndex={-1}>
            <header className="sr-row">
              <h2 className="h2">Scene simulation</h2>
              <span className="spacer" />
              {catalog && (sceneId && !dirty && !archived
                ? <span className="sr-chip v-pass"><Icon name="ok" size={12} />Revision saved</span>
                : <span className="sr-chip">{archived ? "In Trash" : "Not saved"}</span>)}
            </header>
            {templatePending && <PanelPending label="Opening saved composition…" error={matchingTemplate?.error}
              retry={() => retryTemplate(n => n + 1)} />}
            {builtInTask && <label className="field"><span>Task</span>
              <Select aria-label="Simulation task" value={activeTask} onValueChange={setTask} disabled={usesFamily || currentMode === "control"}>
                <option value={sweepTask}>Sweep left and return</option>
                <option value={graspTask} disabled={!activeTarget}>Grasp and hold the yellow cube</option>
              </Select></label>}
            {builtInTask && activeTask === graspTask && <label className="field">
              <span>Grasp target</span><Select aria-label="Simulation grasp target" value={activeTarget || ""} disabled={usesFamily} onValueChange={setTarget}>
                {targets.map(t => <option key={t.id}>{t.id}</option>)}
              </Select></label>}
            <div className="field">
              <span>Physics engine</span>
              {engines.length
                ? <Segmented label="Physics engine" className="sr-seg" value={activeEngine!} onChange={next => { setEngine(next); if (mode === "adapter" && next !== "mujoco") setMode("preview"); }}
                    options={engines.map((e) => [e, engineNames[e]] as const)} disabled={catalog ? [] : engines} />
                : <span className="label">No engine supports every placed asset.</span>}
            </div>
            <div className="field">
              <span>Run</span>
              <Segmented label="Run type" className="sr-seg" value={currentMode} onChange={setMode} options={runTypes.filter(([key]) => key !== "adapter" || allowAdapters)}
                disabled={!catalog ? runTypes.map(([key]) => key) : !robots.length ? ["demonstrate", "policy", "control", "adapter"] : !activeTarget ? ["control"] : []}
                reasons={!catalog ? undefined : !robots.length
                  ? { demonstrate: "Place a robot in the scene first.", policy: "Place a robot in the scene first.", control: "Place a robot in the scene first.", adapter: "Place a robot in the scene first." }
                  : { control: "Choose a grasp target first." }} />
              {!robots.length && catalog?.operator && !archived &&
                <span className="label">Only Preview is available until you place a robot in the scene.</span>}
            </div>
            {currentMode !== "preview" && (
              <label className="field">
                <span>{robotLabel}</span>
                <Select aria-label={robotLabel} disabled={usesFamily} value={activeRobot} onValueChange={setRobot}>
                  {robots.map((r) => (
                    <option key={r.id}>{r.id}</option>
                  ))}
                </Select>
              </label>
            )}
            {isAdapter && <SceneAdapterFields form={form} set={setForm} boxes={boxes} choices={choices}
              error={registry.error || ""} loaded={!!registry.data} />}
            {currentMode === "policy" && (
              <SceneCheckpoint
                taskId={activeTask}
                catalog={models.data}
                error={models.error}
                sceneId={sceneId}
                checkpoint={checkpoint}
                selectedId={model}
                select={setModel}
              />
            )}
            {currentMode === "policy" && usesFamily && <label className="sr-seal">
              <input type="checkbox" checked={stationBudget} onChange={e => setStationBudget(e.target.checked)} />
              Apply station action, timing and step limits
            </label>}
            {currentMode === "policy" && usesFamily && <label className={"sr-seal" + (sealed ? " on" : "")}>
              <input type="checkbox" checked={sealed} onChange={e => setSealed(e.target.checked)} />
              <span>
                <b>Reserve one sealed trial for this checkpoint and world</b>
                <span className="label">Before launch the server checks that world {world} was not used to train or validate this
                  checkpoint, then pins the run, plan, checkpoint and layout. Each checkpoint gets one sealed trial per world; a
                  failure keeps its slot.</span>
              </span>
            </label>}
            {currentMode === "control" && (
              <p className="label">The expert path runs with the fingers left open. A pass would show the score does not need a closed grasp.</p>
            )}
            {/* The server reports whether MuJoCo renders on the CPU (mujoco_cpu_render); then a MuJoCo run that is not a policy test needs no GPU and Run stays enabled. */}
            {disabledEngine && <Banner tone="warn">MuJoCo is disabled on this Simulation Computer.</Banner>}
            {!disabledEngine && gpu && !gpu.ready && <p className="label t-warn" role="note" id="scene-run-gpu">
              {gpuReason(gpu.message)} {gpuBlocked
                ? (launchState?.mujoco_cpu_render ? "Isaac Sim and policy tests need a free CUDA GPU." : "Every scene simulation on this computer needs a free CUDA GPU.")
                : "MuJoCo runs here render on the CPU. Isaac Sim and policy tests need a free CUDA GPU."}</p>}
            {catalog?.operator && !archived && (!sceneId || dirty) && (
              <p className="label">Use Save scene before running this layout.</p>
            )}
            <button className="btn primary sr-run" disabled={runLocked} title={runReason} aria-describedby={gpuBlocked ? "scene-run-gpu" : undefined}
              onClick={() => launch()}>
              <Icon name={busy === "run" ? "running" : "play"} />
              {currentMode === "policy" ? "Run policy test" : currentMode === "control" ? "Run open-jaw control" : "Run simulation"}
            </button>
            {catalog && !usesFamily && <details className="sr-template" open={linkedRevision ? true : undefined}>
              <summary>Save as a workspace task template</summary>
              <label className="field"><span>Template name</span>
                <input className="input" value={templateName} maxLength={80} onChange={e => nameTemplate(e.target.value)} />
              </label>
              {currentMode === "preview" && <label className="field"><span>Evaluate final position</span>
                <Select aria-label="Evaluate final position" value={goalObject} onValueChange={setGoalObject}>
                  <option value="">No position goal</option>
                  {boxes.map(id => <option key={id}>{id}</option>)}
                </Select>
              </label>}
              {needsBounds && <>
                <label className="field"><span>World axis</span>
                  <Select aria-label="World axis" value={axis} onValueChange={setAxis}>
                    {["x","y","z"].map(a => <option key={a} value={a}>{a.toUpperCase()}</option>)}
                  </Select>
                </label>
                <div className="sr-bounds">
                  <label className="field"><span>Minimum (m)</span>
                    <input className="input" type="number" step="any" value={lower} aria-invalid={reversed}
                      aria-describedby={reversed ? "bounds-error" : undefined} onChange={e => setLower(e.target.value)} />
                  </label>
                  <label className="field"><span>Maximum (m)</span>
                    <input className="input" type="number" step="any" ref={maximum} value={upper} aria-invalid={reversed}
                      aria-describedby={reversed ? "bounds-error" : undefined} onChange={e => setUpper(e.target.value)} />
                  </label>
                </div>
                {reversed && <span className="field-error" id="bounds-error">The maximum must be at least the minimum.</span>}
              </>}
              {(templates.error || templates.delayed) && <Banner tone="warn">Unable to check template revisions. {templates.error}</Banner>}
              <button className="btn" disabled={compositionLocked || !templates.data || !!templates.error || templates.delayed || !templateName.trim() ||
                (needsBounds && (!lower || !upper))} onClick={saveTemplate}>
                {templates.data?.templates[templateName.trim()] ? "Save new revision" : "Save template"}</button>
              {templates.data?.templates[templateName.trim()] && <p>Saved revision <code>{templates.data.templates[templateName.trim()].slice(0,12)}</code>. Launch it from Simulation.</p>}
            </details>}
            {archived && (
              <p className="label">
                Restore this file from Trash to run a new simulation.
              </p>
            )}
            {engines.length === 1 && (
              <p className="label">
                The selected assets support {engineNames[engines[0]]}.
              </p>
            )}
            {hasActive && (
              <p className="label">A simulation is active for this scene.</p>
            )}
            {error && <Banner tone="danger">{error}</Banner>}
            {refreshError && <Banner tone="warn">{refreshError}</Banner>}
          </div>
          {grasping && <GraspScore run={run} />}
          <OpenJawComparison runs={sceneRuns} />
        </div>
      </div>
      {catalog && (transferBinding ? (
        <section className="studio-training" aria-label="Continue world transfer">
          <h3>Continue world transfer</h3>
          <p className="label">World {transferBinding.world_id} · Use separate layouts for training, validation and the checkpoint test.</p>
          {studio && <div className="studio-runlinks">
            <button className="btn sm" onClick={() => openTransfer(transferBinding, "worlds")}>Choose another world</button>
            <button className="btn primary" onClick={() => openTransfer(transferBinding, "training")}>Open world training</button>
            {run?.mode === "policy" && run.state === "completed" &&
              <button className="btn sm" onClick={() => openTransfer(transferBinding, "transfer")}>Review world evaluation</button>}
          </div>}
        </section>
      ) : <SceneTraining
        key={sceneId}
        sceneId={sceneId}
        runs={list.data?.runs ?? []}
        selected={run}
        archived={archived}
        draft={dirty}
        operator={catalog.operator}
        selectRun={selectRun}
        testCheckpoint={(id) => {
          setModel(id);
          setMode("policy");
          launchForm.current?.scrollIntoView({ block: "center" });
        }}
      />)}
    </section>
  );
}

// This scene's runs, newest first as the server lists them. The verdict is the task score for policy and
// control runs, the adapter pass for adapter runs, otherwise the run state.
function RecordedRuns({ runs, selected, select, pending }: { runs: SceneRun[]; selected: string; select: (id: string) => void; pending: ReactNode }) {
  return (
    <section className="sr-runs" aria-label="Recorded runs">
      <div className="sr-row"><b>Recorded runs</b><span className="mono label">this scene · {pending ? "—" : runs.length}</span></div>
      <div className="sr-tr head" aria-hidden="true"><span>Run</span><span>World</span><span>Verdict</span><span className="num">Lift · contact</span></div>
      {pending}
      <ul>
        {runs.map((r) => {
          const m = r.metrics, scored = (r.mode === "policy" || r.mode === "control") ? m?.task_success : r.adapter_result?.passed;
          return (
            <li key={r.id}>
              <button type="button" className="sr-tr" aria-pressed={r.id === selected} onClick={() => select(r.id)}>
                <span className="sr-cell">
                  <b className="mono">{r.id.slice(-8)}</b>
                  <span className="label">
                    {experimentNames[r.mode]}{r.mode === "policy" ? (r.evaluation_protocol ? " · sealed" : r.world_binding ? " · development" : "") : ""} ·{" "}
                    {engineNames[r.engine]} · <Time at={r.created_at} />
                  </span>
                </span>
                <span className="mono label">{r.world_binding?.world_id ?? "—"}</span>
                <span>{typeof scored === "boolean"
                  ? <span className={"sr-chip v-" + (scored ? "pass" : "fail")}>{scored ? "Pass" : "Fail"}</span>
                  : <StatusBadge status={r.state} />}</span>
                <span className="sr-cell num">
                  <span className="mono">{typeof m?.minimum_hold_lift_mm === "number" ? m.minimum_hold_lift_mm.toFixed(1) + " mm" : "—"}</span>
                  <span className="mono label">{typeof m?.bilateral_hold_fraction === "number" ? (100 * m.bilateral_hold_fraction).toFixed(1) + "%" : ""}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// Summary of a grasp demonstration recording: how many scored episodes passed and the worst value of each
// grasp metric across episodes. A metric is shown only when every episode measured it.
function GraspDemonstrationResult({ episodes, manifest }: {
  episodes: NonNullable<SceneRun["episodes"]>; manifest: string | null;
}) {
  const scored = episodes.filter((episode) => typeof episode.grasp?.task_success === "boolean");
  const passed = scored.filter((episode) => episode.grasp?.task_success).length;
  const metrics: [keyof Omit<GraspMetrics, "task_success">, string, (values: number[]) => string][] = [
    ["minimum_hold_lift_mm", "Lowest held lift", (values) => Math.min(...values).toFixed(1) + " mm"],
    ["bilateral_hold_fraction", "Lowest two-finger contact", (values) => (100 * Math.min(...values)).toFixed(1) + "%"],
    ["table_contact_steps", "Most support-contact steps", (values) => String(Math.max(...values))],
    ["hold_seconds", "Shortest measured hold", (values) => Math.min(...values).toFixed(2) + " s"],
  ];
  return (
    <section className="studio-policy-result" aria-label="Expert demonstration results">
      <h3>Expert demonstrations</h3>
      <p>{scored.length > 0 ? <strong>{passed} of {scored.length} scored grasps passed.</strong> : "No recorded grasp score."}
        {scored.length < episodes.length && ` ${episodes.length - scored.length} unscored.`}</p>
      <dl className="studio-facts">
        {metrics.map(([key, label, format]) => {
          const values = episodes.map((episode) => episode.grasp?.[key]);
          if (!values.every((value): value is number => typeof value === "number" && Number.isFinite(value))) return null;
          return <div key={key}><dt>{label}</dt><dd>{format(values)}</dd></div>;
        })}
      </dl>
      {manifest && <a href={manifest} target="_blank" rel="noreferrer">Open episode measurements (JSON)</a>}
    </section>
  );
}
