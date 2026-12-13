// World transfer page: one experiment from a real or simulated camera capture, through generated worlds and
// multi-world training, to a simulation evaluation, a physical handover package and the imported station
// trial. SceneStudio renders it in place of the Scene editor while `transfer=open` is in the page address.
//
// Reads GET /api/scenes/worlds (experiments and the world profile), GET /api/scenes/worlds/{id} (one
// experiment with its worlds and evidence events), its capture image, GET /api/scenes/runs, the reference
// scene, the VLA index for training splits and, for handovers, the hardware library. A new experiment is
// POST /api/scenes/worlds; later writes are POSTs under /api/scenes/worlds/{id}/... that carry the
// experiment revision they were made from, so the server appends evidence only when that revision is
// current, and return the updated experiment. Every write also carries the scene catalog revision.
// Experiments belong to the active workspace; physical handover, station and trial actions also need
// workcell rights (an administrator, or an editor of the workcell workspace).
import { EvaluationMatrix } from "./EvaluationMatrix";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "../auth";
import { usePoll } from "../data";
import { libraryPath, type Library } from "../hardware/libraryApi";
import { type VlaIndex, vlaPath } from "../research/vlaApi";
import { site } from "../site";
import { Banner, Icon, PanelPending, Segmented, Time, secondsFromIso, useToast, type IconName } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { Select } from "../ui/Select";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { sceneApi, sceneRequest, type Catalog, type SceneRecord, type SceneRun } from "./sceneApi";
import { PhysicalEpisodes } from "./PhysicalEpisodes";
import { PhysicalAssessment } from "./PhysicalAssessment";
import { ObservationReconstruction } from "./ObservationReconstruction";
import { PhysicsMeasurements } from "./PhysicsMeasurements";
import { ResearchStudies } from "./ResearchStudies";
import { ArchivedTraining, ArchivedTrial } from "./WorldArchive";
import { WorldTraining } from "./WorldTraining";
import { WorldCaptureForm } from "./WorldCaptureForm";
import { WorldMap } from "./WorldMap";
import {
  eligibleEvaluation,
  handoverStatus,
  stationProtocol,
  examplePath,
  latestTraining,
  rememberTransfer,
  roleLabels,
  transferPath,
  worldRole,
  worldScene,
  type ExampleLayout,
  type Transfer,
  type World,
  type WorldRole,
  type WorldsCatalog,
} from "./worldTransfer";
import "./worldTransfer.css";
import { plural } from "../ui/plural";

// The capture draft guard treats every navigation as leaving the draft, including within the editor.
const leave = () => false;
// Steps in workflow order. The keys stay stable because they are kept in the page address.
const tabs = [
  ["evidence", "Capture"],
  ["worlds", "Worlds"],
  ["training", "Training"],
  ["transfer", "Evaluation & handover"],
] as const;
// What each step does, shown before an experiment exists.
const stepPlans: Record<(typeof tabs)[number][0], string> = {
  evidence: "Import a camera capture",
  worlds: "Generate and check layouts",
  training: "Train across worlds",
  transfer: "Test, then hand over",
};
// World list filters on the Worlds step.
const filters = [["all", "All"], ["accepted", "Accepted"], ["rejected", "Rejected"]] as const;
// Meters to millimeters with one decimal; `signed` adds "+" to nonnegative offsets.
const mm = (metres: number) => (metres * 1000).toFixed(1);
const signed = (metres: number) => (metres >= 0 ? "+" : "") + mm(metres);
const words = (key: string) => key.replaceAll("_", " ");
const checkCount = (w: World) => Object.values(w.checks).filter(Boolean).length + " of " + Object.keys(w.checks).length + " checks pass";
/**
 * Opens a world's scene in the Scene editor and closes World transfer. SceneStudio implements it: after the
 * discard decision for unsaved edits it reads the scene, binds the run panel to the experiment's world,
 * robot, target and grasp task through the page address, and selects `run` when given.
 *
 * @param signal Aborts the open when the page unmounts.
 * @param scene The scene revision ID of the world.
 * @param mode The run type to preselect: record demonstrations or test a checkpoint.
 * @param family The transfer experiment the world belongs to.
 * @param worldId The world ID ("reference" or a generated world).
 * @param run An optional run ID to show.
 */
export type OpenWorld = (
  signal: AbortSignal,
  scene: string,
  mode: "demonstrate" | "policy",
  family: Transfer,
  worldId: string,
  run?: string,
) => Promise<void>;

/**
 * World transfer workspace: an experiment picker, the four steps (Capture, Worlds, Training, Evaluation &
 * handover) and related tools. The experiment, world, step and selected run come from and are written back
 * to the page address (`worldExperiment`, `world`, `transferTab`, `sceneRun`).
 *
 * @param props.scene The scene open in the editor, used as the reference layout of a new experiment; null
 *   when none is saved.
 * @param props.catalogError The scene catalog read error, or "".
 * @param props.retryCatalog Retries the scene catalog read.
 * @param props.clean True when the editor has no unsaved changes and the scene is not in Trash; a new
 *   experiment needs a clean saved scene.
 * @param props.close Returns to the Scene editor.
 * @param props.openExample Loads the example layout into an empty editor; throws when its assets are missing.
 * @param props.openWorld Opens a world's scene in the editor's run panel.
 */
export function WorldTransferPage({
  scene,
  catalog,
  catalogError,
  retryCatalog,
  clean,
  close,
  openExample,
  openWorld,
}: {
  scene: SceneRecord | null;
  /** Null while the scene library loads: the dialog opens at once and every write waits for it. */
  catalog: Catalog | null;
  catalogError: string;
  retryCatalog: () => void;
  clean: boolean;
  close: () => void;
  openExample: (layout: ExampleLayout) => void;
  openWorld: OpenWorld;
}) {
  const entry = new URLSearchParams(location.search);
  const [id, setId] = useState(entry.get("worldExperiment") || "");
  const [worldId, setWorldId] = useState(entry.get("world") || "reference");
  const [filter, setFilter] = useState<(typeof filters)[number][0]>("all");
  const [tab, setTab] = useState<(typeof tabs)[number][0]>(
    () => tabs.find(([key]) => key === entry.get("transferTab"))?.[0] ?? "worlds",
  );
  const [rev, refresh] = useState(0),
    [busy, setBusy] = useState("");
  const toast = useToast();
  const [dirty, setDirty] = useState(false);
  const [checkFamily, setCheckFamily] = useState("");
  const [confirmedPixel, setConfirmedPixel] = useState(false);
  const [calibration, setCalibration] = useState("");
  const [trial, setTrial] = useState<File | null>(null);
  const [runId, setRun] = useState(entry.get("sceneRun") || ""),
    [device, setDevice] = useState("");
  // `lock` allows one action at a time; `scope` aborts in-flight actions when the page unmounts.
  const lock = useRef(false);
  const scope = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    scope.current = ctrl;
    return () => ctrl.abort();
  }, []);
  const operator = !!catalog?.operator, revision = catalog?.revision ?? "";
  const auth = useAuth();
  // Physical handover, station and trial controls need workcell edit rights; the server checks the same rule.
  const canPrepare = auth.status === "open" || auth.admin || Boolean(auth.access?.workcell_edit);
  const interval = site.ui.catalog_poll_ms;
  const all = usePoll<WorldsCatalog>(transferPath, interval, rev, false);
  const path = transferPath + "/" + encodeURIComponent(id);
  // The experiment a write returned, shown until a poll catches up with an equal or newer revision.
  const [confirmed, setConfirmed] = useState<Transfer | null>(null);
  // A world just saved as a scene, until the experiment's materialized event names that scene.
  const [savedWorld, setSavedWorld] = useState<{ family: string; world: string; scene: string } | null>(null);
  const selected = usePoll<Transfer>(id ? path : null, interval, rev, false);
  const observed = selected.data?.id === id ? selected.data : null;
  const newest =
    confirmed?.id === id && (!observed || confirmed.revision > observed.revision) ? confirmed : observed;
  // Access loss or a deleted experiment hides the record and drops the locally held write results.
  const detail = all.unavailable || selected.unavailable ? null : newest;
  useEffect(() => {
    if (selected.unavailable || all.unavailable) {
      setConfirmed(null);
      setSavedWorld(null);
    }
  }, [selected.unavailable, all.unavailable]);
  const world = detail?.worlds.find((w) => w.id === worldId) ?? detail?.worlds[0];
  const sceneId =
    detail && world
      ? (worldScene(detail, world) ??
        (savedWorld?.family === detail.id && savedWorld.world === world.id ? savedWorld.scene : undefined))
      : undefined;
  // Policy runs of the selected world, read only on the Evaluation & handover step.
  const runs = usePoll<{ runs: SceneRun[] }>(
    tab === "transfer" && detail && sceneId ? sceneApi + "/runs" : null,
    site.ui.run_poll_ms,
    rev,
  );
  const eligible =
    runs.data?.runs.filter((r) => detail && world && eligibleEvaluation(r, sceneId, detail, world)) ?? [];
  const run = eligible.find((r) => r.id === runId) ?? eligible[0];
  const devices = usePoll<Library>(
    tab === "transfer" && detail && canPrepare && operator ? libraryPath : null,
    interval,
    rev,
    false,
  );
  // Registered RoArm-M3 arms bound to an arm observation slot can receive a handover.
  const arms =
    devices.data?.devices.filter(
      (d) => d.model_id === "roarm-m3" && (d.observation === "arm_A" || d.observation === "arm_B"),
    ) ?? [];
  // Read-only context: training splits for the world roles, and the reference layout for the top views.
  const vla = usePoll<VlaIndex>(detail ? vlaPath : null, site.ui.tasks_poll_ms, rev, false);
  const layout = usePoll<SceneRecord>(detail ? sceneApi + "/" + encodeURIComponent(detail.scene_id) : null,
    site.ui.catalog_poll_ms, 0, false);
  const training = detail && vla.data && !vla.unavailable ? latestTraining(detail, vla.data.runs) : undefined;
  const reference = layout.data?.id === detail?.scene_id ? layout.data : undefined;
  const role = (w: World): WorldRole => worldRole(detail!, w, training);
  const events = detail?.events.filter((e) => e.receipt.world_id === world?.id) ?? [];
  const evaluated = Boolean(run && events.some((e) => e.event === "evaluation" && e.receipt.run_id === run.id));
  const prepared = events.filter((e) => e.event === "handover");
  // Writes need edit access and a current, error-free read of the list and the open experiment, since each
  // write carries the revision it was made from.
  const writable =
    !!catalog &&
    operator &&
    !all.error &&
    !all.delayed &&
    !!all.lastRead &&
    (!id || (!!detail && !!selected.lastRead && !selected.error && !selected.delayed));
  const { ask, prompt } = useWorkbenchPrompt();
  useDraftNavigationGuard(dirty, "Discard the capture import?", leave);
  async function discard() {
    return !dirty || Boolean(await ask({ title: "Discard the capture import?", action: "Discard import" }));
  }
  // Open another experiment (or "" for a new one) on its Worlds step and reset every per-world choice.
  function select(experiment: string, world = "reference") {
    setSavedWorld(null);
    setConfirmed(null);
    setId(experiment);
    setWorldId(world);
    setTab("worlds");
    setRun("");
    setDevice("");
    setTrial(null);
    setCalibration("");
    setDirty(false);
    setConfirmedPixel(false);
    rememberTransfer(experiment, world, true);
  }
  // Select a world within the experiment; run, arm, calibration and trial choices belong to the old world.
  function changeWorld(value: string) {
    setWorldId(value);
    setRun("");
    setDevice("");
    setTrial(null);
    setCalibration("");
    rememberTransfer(id, value, true, tab);
  }
  // Run one labeled action at a time. Errors go to a toast; afterwards every read refreshes. Nothing is
  // applied after the page unmounts.
  async function perform(label: string, work: (signal: AbortSignal) => Promise<void>) {
    if (lock.current || !scope.current) return;
    const { signal } = scope.current;
    lock.current = true;
    setBusy(label);
    try {
      await work(signal);
    } catch (reason) {
      if (!signal.aborted) toast({tone: "danger", title: reason instanceof Error ? reason.message : String(reason)});
    } finally {
      if (!signal.aborted) {
        setBusy("");
        refresh((r) => r + 1);
      }
      lock.current = false;
    }
  }
  // Record the selected policy run as this world's simulation evaluation, or prepare a handover package for
  // the chosen arm (with an optional calibration ID). The server verifies the run's plan and report.
  async function record(kind: "evaluation" | "handover") {
    if (!writable || !world || !detail || !run || !sceneId) return;
    await perform(kind === "evaluation" ? "Recording evaluation" : "Preparing handover", async (signal) => {
      const family = await sceneRequest<Transfer>(
        path + "/" + kind,
        revision,
        {
          revision: detail.revision,
          run_id: run.id,
          world_id: world.id,
          ...(kind === "handover" && {
            device_id: device,
            ...(calibration.trim() && { calibration_id: calibration.trim() }),
          }),
        },
        signal,
      );
      if (!signal.aborted) setConfirmed(family);
    });
  }
  const profile = all.data?.profile;
  const capture = detail?.capture;
  const pixel = capture?.target_pixel;
  // A measured reference needs a measured capture with aligned depth, camera serial and calibration, arm
  // registration and a marked target pixel, and is made only once from an experiment without a measured parent.
  const canPlaceTarget = operator && !detail?.measured_parent && capture?.origin === "measured" &&
    capture.depth && capture.camera_serial && capture.calibration_id && capture.robot_device_id &&
    capture.base_registration && capture.base_from_color && pixel;
  const roles = detail ? detail.worlds.map(role) : [];
  const tally = (r: WorldRole) => roles.filter((x) => x === r).length;
  // The furthest stage reached, for the Evaluation & handover step's status line.
  const progress =
    detail?.real_validation === "operator_reviewed" ? "Operator reviewed"
    : detail?.real_validation === "physical_trace_recorded" ? "Physical trial imported"
    : detail?.events.some((e) => e.event === "handover") ? "Handover prepared"
    : detail?.events.some((e) => e.event === "evaluation") ? "Evaluation recorded"
    : detail?.events.some((e) => e.event === "evaluation_reserved") ? "Sealed trial reserved"
    : "Not started";
  // Per step: [status line, done].
  const stepStatus: Record<(typeof tabs)[number][0], [string, boolean]> = detail ? {
    evidence: [detail.capture.device_id + " · " + (detail.grounding ? words(detail.grounding.status) : detail.capture.origin + " capture"), true],
    worlds: [`${detail.accepted_count} of ${detail.world_count} accepted`, detail.accepted_count > 0],
    training: [training ? `${tally("train")} train · ${tally("validation")} validation · ${tally("sealed")} sealed` : "No training run yet",
      Boolean(training?.has_checkpoint)],
    transfer: [progress, detail.real_validation === "operator_reviewed"],
  } : { evidence: ["", false], worlds: ["", false], training: ["", false], transfer: ["", false] };
  // The four steps are named before the experiment answers; their status lines fill in with it.
  // Without an experiment the capture import is the current step and the later steps say what they do.
  const steps = tabs.map(([key, label], i) => {
    const [line, done] = id ? stepStatus[key] : [stepPlans[key], false];
    const current = id ? tab === key : key === "evidence";
    const state = current ? "current" : done ? "done" : "todo";
    return (
      <button key={key} type="button" className={"wt-step " + state} aria-label={label}
        aria-describedby={"wt-step-" + key} aria-current={current ? "step" : undefined} disabled={!id}
        onClick={() => {
          setTab(key);
          rememberTransfer(id, worldId, true, key);
        }}>
        <span className="wt-step-mark" aria-hidden="true">
          {state === "done" ? <Icon name="check" size={13} stroke={2.6} /> : <span className="mono">{i + 1}</span>}
        </span>
        <span className="wt-step-text">
          <b>{label}</b>
          <span id={"wt-step-" + key} className="label">{line}</span>
        </span>
      </button>
    );
  });
  const shown = detail?.worlds.filter((w) => filter === "all" || w.accepted === (filter === "accepted")) ?? [];
  // Handover state for the selected world: a package counts only when handoverStatus finds nothing to
  // recheck, and station trials count only against the package handed over for the selected run.
  const reserved = run && events.some((e) => e.event === "evaluation_reserved" && e.receipt.run_id === run.id);
  const receiver = detail ? stationProtocol(detail, device || detail.capture.robot_device_id) : undefined;
  const executable = prepared.filter(e => detail && handoverStatus(detail, e) === null);
  const handedOver = run && executable.find(e => e.receipt.run_id === run.id);
  const trials = events.filter((e) => e.event === "physical_trial" && e.receipt.trial_id);
  const matchingTrials = trials.filter(e => handedOver && e.receipt.package_sha256 === handedOver.receipt.package_sha256);
  const assessed = events.some(e => e.event === "physical_assessment" && matchingTrials.some(t => t.receipt.trial_id === e.receipt.trial_id));
  // The evidence chain from capture to physical assessment, as [label, state].
  const chain: [string, "done" | "active" | "todo"][] = detail && world ? [
    ["Capture " + detail.capture.rgb.sha256.slice(0, 4), "done"],
    ["World " + world.id, "done"],
    [run?.checkpoint_id ? "Checkpoint " + run.checkpoint_id.slice(-6) : "Checkpoint", run ? "done" : "todo"],
    [run ? (reserved ? "Sealed trial " : "Development trial ") + run.id.slice(-6) : "Policy trial", run ? "done" : "todo"],
    ["Simulation evaluation", evaluated ? "done" : "todo"],
    [handedOver ? "Handover " + handedOver.receipt.device_id : "Handover", handedOver ? (matchingTrials.length ? "done" : "active") : "todo"],
    ["Physical assessment", assessed ? "done" : matchingTrials.length ? "active" : "todo"],
  ] : [];
  const chainIcon: Record<string, IconName> = { done: "ok", active: "running", todo: "clock" };
  // A qualified handover with no imported trial yet: the station has not reported back.
  const waiting = handedOver && !matchingTrials.length ? handedOver : null;
  const scored = run?.metrics?.task_success;
  return (
    <section className="world-transfer-view" aria-labelledby="world-transfer-title">
      <header className="page-header">
        <div className="page-title">
          <h1 id="world-transfer-title">World transfer</h1>
          <span className="label">From one real capture to generated worlds, a trained checkpoint, a sealed trial and a supervised run on the arm.</span>
        </div>
        <div className="page-tools">
          <button type="button" className="btn" onClick={() => { if (!lock.current) close(); }}>
            <Icon name="left" size={14} />Back to scene editor
          </button>
        </div>
      </header>
      <div className="world-transfer">
        <div className="wt-toolbar">
          <label className="field">
            Transfer experiment
            <Select
              value={id}
              aria-label="Transfer experiment"
              disabled={!!busy}
              onValueChange={async (v) => {
                if (await discard()) select(v);
              }}
            >
              <option value="">{operator ? "New experiment" : "Choose an experiment"}</option>
              {id && !all.data?.experiments.some((row) => row.id === id) && (
                <option value={id}>{detail?.name || "Selected experiment"}</option>
              )}
              {all.data?.experiments.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name} · {row.id.slice(-8)} · rev {row.revision}
                </option>
              ))}
            </Select>
          </label>
          {operator && id && (
            <button className="btn" disabled={!!busy} onClick={async () => {
              if (await discard()) select("");
            }}>
              <Icon name="plus" size={15} />New experiment
            </button>
          )}
        </div>
        <nav className="wt-steps" aria-label="Transfer steps">{steps}</nav>
        {!id && (
          <div className="world-intro">
            <p>Teach a RoArm-M3 to grasp the yellow cube. Record demonstrations on two layouts, train a policy and test it on a third. You can complete these steps in simulation with both arms disconnected.</p>
            <a href="/docs/en/world-transfer.html" target="_blank" rel="noreferrer">Experiment walkthrough <Icon name="right" size={13} /></a>
          </div>
        )}
        {(all.error || selected.error) && (
          <Banner
            tone="warn"
            action={
              <button
                className="btn sm"
                disabled={!!busy}
                onClick={() => refresh(r => r + 1)}
              >
                Refresh
              </button>
            }
          >
            {selected.error || all.error}
          </Banner>
        )}
        {busy && (
          <p role="status" className="label">
            {busy}…
          </p>
        )}
        {!catalog && (!id || catalogError) && <PanelPending label="Loading transfer settings…" error={catalogError} retry={retryCatalog} />}
        {catalog && catalogError && <Banner tone="warn" action={<button className="btn sm" onClick={retryCatalog}>Retry</button>}>{catalogError}</Banner>}
        {!id && catalog &&
          (operator ? (
            !scene || !clean ? (
              <div className="world-evaluation">
                <h3>{!scene ? "Set up a reference scene" : "Save the reference scene"}</h3>
                <p className="label">{!scene
                  ? "In the scene editor, place a RoArm-M3 and a Yellow cube on the ground or a table. Name the scene, save it, then reopen World transfer to import the camera capture."
                  : "Save the current layout as a scene revision, then reopen World transfer. The experiment will keep that exact layout."}</p>
                {!scene && clean && (
                  <button className="btn primary" disabled={!!busy || !writable} onClick={() =>
                    perform("Loading example layout", async (signal) => {
                      const layout = await sceneRequest<ExampleLayout>(examplePath + "scene.json", undefined, undefined, signal);
                      if (!signal.aborted) openExample(layout);
                    })}>Load example layout</button>
                )}
              </div>
            ) : profile ? (
              <WorldCaptureForm
                key={scene.id}
                scene={scene}
                profile={profile}
                revision={revision}
                disabled={!!busy || !writable}
                onDirty={setDirty}
                create={(build) =>
                  void perform("Creating transfer experiment", async (signal) => {
                    const payload = await build(signal);
                    const result = await sceneRequest<Transfer>(transferPath, revision, payload, signal);
                    if (!signal.aborted) {
                      select(result.id);
                      setConfirmed(result);
                    }
                  })
                }
              />
            ) : (
              !all.error && <LoadingState label="Loading transfer settings…" />
            )
          ) : (
            <p className="label">Select a saved experiment to inspect its evidence.</p>
          ))}
        {id && !detail && !selected.error && <LoadingState label="Opening transfer experiment…" />}
        {id && detail && world && (
          <>
            {tab === "training" ? (
              <section className="wt-section" aria-label="Training step">
                <div className="wt-stats">
                  {([["train", "Train", "recordings"], ["validation", "Validation", "recordings"]] as const).map(([key, label]) => {
                    const sources = training?.scene_input?.sources?.filter((s) => s.family_id === detail.id && s.split === key) ?? [];
                    return (
                      <div key={key} className="card wt-stat">
                        <span className="label">{label}</span>
                        <span className="wt-stat-v"><span className="mono">{training ? tally(key) : "—"}</span>{training && (tally(key) === 1 ? "world" : "worlds")}</span>
                        <span className="label">{training ? sources.length + (sources.length === 1 ? " recording" : " recordings") + " in the newest training run" : "No training run yet"}</span>
                      </div>
                    );
                  })}
                  <div className="card wt-stat">
                    <span className="label">Held out</span>
                    <span className="wt-stat-v"><span className="mono">{tally("sealed")}</span>{tally("sealed") === 1 ? "world · sealed" : "worlds · sealed"}</span>
                    <span className="label">{detail.events.filter((e) => e.event === "evaluation_reserved").length} sealed trial reservations</span>
                  </div>
                </div>
                <WorldTraining key={id} current={detail} families={all.data?.experiments ?? []} writable={writable} />
                {detail.archive && <ArchivedTraining archive={detail.archive} />}
              </section>
            ) : tab === "evidence" ? (
              <section className="wt-section world-evidence" aria-label="Capture step">
                <div className="wt-capture">
                  <figure className="world-capture-image">
                    <img src={path + "/capture/rgb.png"} alt="Archived reference capture" loading="lazy" />
                    {pixel && capture && (
                      <i aria-hidden="true" className="world-capture-marker" style={{
                        left: ((pixel[0] + 0.5) / capture.rgb.shape[1]) * 100 + "%",
                        top: ((pixel[1] + 0.5) / capture.rgb.shape[0]) * 100 + "%",
                      }} />
                    )}
                    <figcaption>
                      <span className="chip">RGB · {detail.capture.rgb.shape[1]} × {detail.capture.rgb.shape[0]}</span>
                      {pixel && <span className="chip mono">({pixel.join(", ")})</span>}
                    </figcaption>
                  </figure>
                  <dl className="wt-kv">
                    <div><dt>Capture origin</dt><dd>{detail.capture.origin}</dd></div>
                    <div><dt>Device instance</dt><dd>{detail.capture.device_id}</dd></div>
                    {capture?.camera_serial && <div><dt>Camera serial</dt><dd>{capture.camera_serial}</dd></div>}
                    <div><dt>Captured at</dt><dd><Time at={secondsFromIso(detail.capture.captured_at)} style="seconds" /></dd></div>
                    <div><dt>RGB shape</dt><dd>{detail.capture.rgb.shape.join(" × ")}</dd></div>
                    <div><dt>Aligned depth</dt><dd>{detail.capture.depth?.shape.join(" × ") || "Unavailable"}</dd></div>
                    {pixel && <div><dt>Marked pixel (column, row)</dt><dd>{pixel.join(", ")}</dd></div>}
                    {detail.measured_parent && <div><dt>Target placement</dt><dd>Measured top-face center</dd></div>}
                    {detail.grounding?.world_xyz_m?.length === 3 && (
                      <div><dt>Top-face center in the scene</dt>
                        <dd>{detail.grounding.world_xyz_m.map((v, i) => "xyz"[i] + " " + mm(v)).join(" · ")} mm</dd></div>
                    )}
                    {detail.grounding && <div><dt>Grounding</dt><dd>{words(detail.grounding.status)}</dd></div>}
                    {typeof detail.grounding?.surface_error_m === "number" && (
                      <div><dt>Surface error</dt><dd>{mm(detail.grounding.surface_error_m)} mm</dd></div>
                    )}
                    <div><dt>Capture integrity</dt><dd><code title={detail.capture.rgb.sha256}>sha256 {detail.capture.rgb.sha256.slice(0, 4)}…{detail.capture.rgb.sha256.slice(-4)}</code></dd></div>
                  </dl>
                </div>
                {capture?.origin === "measured" && detail.grounding?.status === "linked_only" && (
                  <p className="label">The RGB image is archived. You can simulate the authored layout. To locate the cube from the camera, import aligned depth, the top-face center pixel, accepted camera calibration and surveyed arm base registration with the capture.</p>
                )}
                {canPlaceTarget && (
                  <div className="world-evaluation">
                    <label>
                      <input type="checkbox" checked={confirmedPixel} disabled={!!busy || !writable}
                        onChange={(e) => setConfirmedPixel(e.target.checked)} />{" "}
                      I confirm the marked pixel is the center of the cube’s top face.
                    </label>
                    <button className="btn primary" disabled={!!busy || !writable || !confirmedPixel}
                      onClick={() => perform("Creating measured reference", async (signal) => {
                        const result = await sceneRequest<{ family: Transfer }>(
                          path + "/measured-reference", revision,
                          { annotation: "cube_top_face_center", expected_revision: detail.revision }, signal);
                        if (!signal.aborted) {
                          select(result.family.id);
                          setConfirmed(result.family);
                        }
                      })}><Icon name="target" size={15} />Create reference from measured position</button>
                  </div>
                )}
              </section>
            ) : tab === "worlds" ? (
              <section className="wt-section" aria-label="Worlds step">
                <div className="wt-head">
                  <b>Worlds</b>
                  <span className="label">
                    {detail.accepted_count} of {detail.world_count} worlds accepted by geometry checks · {detail.capture.origin} capture
                    {detail.variation_profile && <> · variation profile “{detail.variation_profile}”</>}
                    {detail.physics_calibration && <> · friction {detail.physics_calibration.sliding_friction.toFixed(3)} · held-out RMSE {(detail.physics_calibration.holdout_rmse_m * 1000).toFixed(2)} mm ({detail.physics_calibration.origin})</>}
                  </span>
                  <span className="spacer" />
                  <Segmented label="Show worlds" value={filter} options={filters} onChange={setFilter} />
                </div>
                <div className="wt-worlds">
                  <div className="wt-grid">
                    {shown.map((w) => (
                      <WorldCard key={w.id} world={w} role={role(w)} selected={w.id === world.id}
                        map={reference && <WorldMap scene={reference} family={detail} world={w} />}
                        onSelect={() => changeWorld(w.id)} />
                    ))}
                    {!shown.length && <p className="label">No {filter} worlds in this experiment.</p>}
                  </div>
                  <aside className="card wt-detail" aria-label={"World " + world.id + " details"}>
                    <div className="wt-row">
                      <b className="mono wt-detail-title">{world.id}</b>
                      <span className={"wt-chip r-" + role(world)}>{roleLabels[role(world)]}</span>
                      <span className="spacer" />
                      <span className={"wt-chip " + (world.accepted ? "r-ok" : "r-rejected")}>
                        <Icon name={world.accepted ? "ok" : "fail"} size={12} />{world.accepted ? "Accepted" : "Rejected"}
                      </span>
                    </div>
                    {reference && <div className="wt-detail-map"><WorldMap detail scene={reference} family={detail} world={world} width={300} height={190} /></div>}
                    <dl className="wt-kv">
                      <div><dt>Layout seed</dt><dd>{world.seed ?? (world.id === "reference" ? "Reference" : "Not archived")}</dd></div>
                      <div><dt>XY offset</dt><dd>{world.offset_xy_m.length === 2 ? world.offset_xy_m.map(signed).join(", ") + " mm" : "Not archived"}</dd></div>
                      <div><dt>Native physics at generation</dt><dd>{world.native_physics}</dd></div>
                      {typeof world.cousin?.support_friction === "number" && (
                        <div><dt>Friction{typeof world.cousin.restitution === "number" ? " · restitution" : ""}</dt>
                          <dd>{world.cousin.support_friction.toFixed(2)}{typeof world.cousin.restitution === "number" ? " · " + world.cousin.restitution.toFixed(2) : ""}</dd></div>
                      )}
                      {Object.entries(world.checks).map(([key, pass]) => (
                        <div key={key}>
                          <dt>{words(key)}</dt>
                          <dd className={"wt-check " + (pass ? "pass" : "fail")}><Icon name={pass ? "ok" : "fail"} size={14} />{pass ? "Pass" : "Fail"}</dd>
                        </div>
                      ))}
                    </dl>
                    {world.reasons.some((r) => !(r in world.checks)) && <Banner tone="warn">{world.reasons.map(words).join(" · ")}</Banner>}
                    <p className="label">
                      {!world.accepted ? "This layout failed geometric preflight and cannot be simulated."
                        : role(world) === "sealed" ? "Kept out of training. Each frozen checkpoint can reserve one sealed trial on this world."
                        : detail.archive?.scene_files_available === false
                        ? "The archive includes the recorded layouts, source IDs and scores. Editable scene files are unavailable in this publication."
                        : sceneId
                        ? "Open this scene to record demonstrations. Use a second layout for validation and keep a third layout out of training for the checkpoint test."
                        : "Save this layout as a scene revision to enable demonstrations and checkpoint testing."}
                    </p>
                    {world.accepted && detail.archive?.scene_files_available !== false &&
                      (sceneId ? (
                        <div className="world-actions">
                          <button className="btn primary" disabled={!!busy}
                            onClick={() => perform("Opening world", signal => openWorld(signal, sceneId, "policy", detail, world.id))}>
                            <Icon name="play" size={15} />Test a checkpoint
                          </button>
                          <button className="btn" disabled={!!busy}
                            onClick={() => perform("Opening world", signal => openWorld(signal, sceneId, "demonstrate", detail, world.id))}>
                            <Icon name="external" size={15} />Open scene
                          </button>
                        </div>
                      ) : (
                        <button
                          className="btn primary"
                          disabled={!!busy || !writable}
                          onClick={() =>
                            perform("Saving world as a scene", async (signal) => {
                              const record = await sceneRequest<SceneRecord>(
                                path + "/materialize",
                                revision,
                                { world_id: world.id, revision: detail.revision },
                                signal,
                              );
                              if (!signal.aborted)
                                setSavedWorld({ family: detail.id, world: world.id, scene: record.id });
                            })
                          }
                        >
                          Save as scene revision
                        </button>
                      ))}
                    {world.cousin && <details><summary>Native material and placement</summary><pre>{JSON.stringify(world.cousin, null, 2)}</pre></details>}
                  </aside>
                </div>
              </section>
            ) : (
              <section className="wt-section" aria-label="Evaluation and handover step">
                <EvaluationMatrix key={detail.id} family={detail} revision={revision} writable={writable} busy={!!busy} updated={setConfirmed} perform={perform} />
                {detail.capture.origin === "measured" && <div>
                  <label className="field">Independent measured capture
                    <select value={checkFamily} onChange={e => setCheckFamily(e.target.value)}>
                      <option value="">Select another top-face measurement</option>
                      {all.data?.experiments.filter(f => f.id !== detail.id && f.capture_origin === "measured")
                        .map(f => <option key={f.id} value={f.id}>{f.name} · {f.id.slice(-8)}</option>)}
                    </select>
                  </label>
                  <button className="btn" disabled={!writable || !checkFamily || !!busy} onClick={() => perform("position check", async signal => {
                    const updated = await sceneRequest<Transfer>(transferPath + "/" + detail.id + "/position-check", revision,
                      {revision: detail.revision, observation_family_id: checkFamily, annotation: "cube_top_face_center"}, signal);
                    if (!signal.aborted) setConfirmed(updated);
                  })}>Confirm top-face center and check position</button>
                  {detail.events.filter(e => e.event === "position_check").slice(-1).map(e =>
                    <p className="label" key={e.created_at}>Independent position {e.receipt.passed ? "passed" : "outside tolerance"} ·
                      XY {(e.receipt.xy_error_m == null ? "—" : (e.receipt.xy_error_m * 1000).toFixed(1))} mm · Z {(e.receipt.z_error_m == null ? "—" : (e.receipt.z_error_m * 1000).toFixed(1))} mm</p>)}
                </div>}
                <div className="wt-eval">
                  <div className="wt-eval-col">
                    <span className="cap">Simulation evaluation</span>
                    <label className="field">
                      World
                      <Select value={world.id} aria-label="World" disabled={!!busy} onValueChange={changeWorld}>
                        {detail.worlds.map((w) => (
                          <option key={w.id} value={w.id}>{w.id} · {roleLabels[role(w)]}</option>
                        ))}
                      </Select>
                    </label>
                    {sceneId ? (
                      <>
                        <label className="field">
                          Completed policy run
                          <Select
                            aria-label="Completed policy run"
                            value={run?.id ?? ""}
                            onValueChange={setRun}
                            disabled={!eligible.length || !!busy}
                          >
                            {!eligible.length && <option value="">No completed policy test</option>}
                            {eligible.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.id.slice(-8)} · {r.evaluation_protocol ? "sealed" : "development"} ·{" "}
                                {r.metrics?.task_success === true
                                  ? "Passed"
                                  : r.metrics?.task_success === false
                                    ? "Failed"
                                    : "Unscored"}
                              </option>
                            ))}
                          </Select>
                        </label>
                        {run && (
                          <div className="wt-tiles">
                            <div><span className="label">Verdict</span>
                              <span className={"mono " + (scored === true ? "tone-success" : scored === false ? "tone-danger" : "")}>{scored === true ? "Pass" : scored === false ? "Fail" : "Unscored"}</span></div>
                            <div><span className="label">Lowest held lift</span>
                              <span className="mono">{typeof run.metrics?.minimum_hold_lift_mm === "number" ? run.metrics.minimum_hold_lift_mm.toFixed(1) + " mm" : "—"}</span></div>
                            <div><span className="label">Two-finger contact</span>
                              <span className="mono">{typeof run.metrics?.bilateral_hold_fraction === "number" ? (100 * run.metrics.bilateral_hold_fraction).toFixed(1) + "%" : "—"}</span></div>
                          </div>
                        )}
                        {runs.error && <Banner tone="warn">{runs.error}</Banner>}
                        {!eligible.length && runs.lastRead && !runs.error && !runs.delayed && (
                          <p className="label">In Worlds, select this layout and open Test a checkpoint. A finished policy run will appear here with its replay.</p>
                        )}
                        <div className="world-actions">
                          {run && detail.archive?.scene_files_available !== false && (
                            <button
                              className="btn sm"
                              disabled={!!busy}
                              onClick={() =>
                                perform("Opening run", signal => openWorld(signal, sceneId, "policy", detail, world.id, run.id))
                              }
                            >
                              <Icon name="play" size={14} />View run and replay
                            </button>
                          )}
                          {!evaluated && (
                            <button
                              className="btn sm primary"
                              disabled={!writable || !!busy || !run || !runs.lastRead || runs.delayed || !!runs.error}
                              onClick={() => record("evaluation")}
                            >
                              <Icon name="check" size={14} />Record simulation evaluation
                            </button>
                          )}
                        </div>
                        {evaluated && <p className="label">Evaluation recorded.</p>}
                      </>
                    ) : (
                      <p className="label">
                        Save the accepted world as a scene revision before running an evaluation.
                      </p>
                    )}
                    {events
                      .filter((e) => e.event === "evaluation_reserved")
                      .map((e) => (
                        <p className="label" key={e.receipt.run_id}>
                          Sealed trial reserved · <code>{e.receipt.run_id}</code>
                        </p>
                      ))}
                    {evaluated && detail.archive && detail.archive.run_id === run?.id &&
                      detail.archive.world_id === world.id && detail.archive.checkpoint_id === run.checkpoint_id &&
                      detail.archive.checkpoint_digest === run.checkpoint_digest &&
                      <ArchivedTrial archive={detail.archive} />}
                  </div>
                  <div className="wt-eval-col">
                    <span className="cap">Physical handover</span>
                    <p className="label">
                      Real validation: {words(detail.real_validation)}. The handover pins the frozen checkpoint, world,
                      plan and recorded evaluation for supervised use. Physical execution requires a passing test on the
                      measured reference layout and accepted calibration for the selected arm and camera.
                    </p>
                    <p className="label">Station receiver · {receiver ? `v${receiver.max_handover_version} · ${receiver.supported_handover_versions.includes(2) ? "supports this handover" : "upgrade the receiver to support v2"}` : "Unknown · import a commissioning capability report to qualify a v2 handover."}</p>
                    {canPrepare && operator && (
                      <>
                        <label className="field">Commissioning capability report
                          <input type="file" accept=".json,application/json" disabled={!writable || !!busy}
                            onChange={e => {
                              const file = e.currentTarget.files?.[0];
                              e.currentTarget.value = "";
                              if (file) void perform("station capability report", async signal => {
                                if (file.size > 8192) throw new Error("Station capability reports must fit within 8 KiB.");
                                const protocol: unknown = JSON.parse(await file.text());
                                const result = await sceneRequest<Transfer>(path + "/station-protocol", revision,
                                  {revision: detail.revision, protocol}, signal);
                                if (!signal.aborted) setConfirmed(result);
                              });
                            }} />
                        </label>
                        <label className="field">
                          Physical arm
                          <Select
                            value={device}
                            aria-label="Physical arm"
                            onValueChange={setDevice}
                            disabled={!arms.length || !!busy}
                          >
                            <option value="">Choose an arm instance</option>
                            {arms.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name} · {a.id}
                              </option>
                            ))}
                          </Select>
                        </label>
                        <label className="field">
                          Calibration ID (optional)
                          <input
                            value={calibration}
                            onChange={(e) => setCalibration(e.target.value)}
                            disabled={!!busy}
                          />
                        </label>
                        {devices.error && <Banner tone="warn">{devices.error}</Banner>}
                        {evaluated && run && run.metrics?.task_success !== true && (
                          <p className="label">A handover requires a recorded pass. Review this run and its contact measurements, then test an updated checkpoint on a new held-out layout.</p>
                        )}
                        {!evaluated && <p className="label">Record a passing simulation evaluation before preparing a handover.</p>}
                        {evaluated && run?.metrics?.task_success === true && !device && devices.lastRead && !devices.error && (
                          <p className="label">{arms.length ? "Choose the registered arm that will receive the package." : "Register the physical arm in Hardware library to prepare its handover package."}</p>
                        )}
                        <div className="world-actions">
                          <button
                            className="btn sm"
                            disabled={
                              !writable ||
                              !!busy ||
                              !arms.some((arm) => arm.id === device) ||
                              !evaluated ||
                              !run?.metrics?.task_success ||
                              !devices.lastRead ||
                              devices.delayed ||
                              !!devices.error ||
                              runs.delayed ||
                              !!runs.error
                            }
                            onClick={() => record("handover")}
                          >
                            <Icon name="send" size={14} />Prepare handover package
                          </button>
                        </div>
                      </>
                    )}
                    {prepared.map((e) => (
                      <a
                        className="btn sm"
                        key={e.receipt.package_sha256}
                        href={
                          path +
                          "/handover?" +
                          new URLSearchParams({ package_sha256: e.receipt.package_sha256! })
                        }
                        download
                      >
                        <Icon name="download" size={14} /> Handover · {e.receipt.device_id} ·{" "}
                        {e.receipt.run_id?.slice(-8)} · {handoverStatus(detail, e) ?? "Qualified for trial"}
                      </a>
                    ))}
                    {waiting && (
                      <p className="wt-waiting" role="status">
                        <Icon name="clock" size={14} />Waiting for the station receipt · handover to {waiting.receipt.device_id}
                        {waiting.created_at ? <> prepared <Time at={waiting.created_at} /></> : ""}
                      </p>
                    )}
                    <PhysicalEpisodes key={detail.id} family={detail} path={path} revision={revision}
                      canEdit={writable && canPrepare} busy={!!busy} maxBytes={profile?.limits.max_capture_bytes ?? 0}
                      perform={perform} updated={setConfirmed} />
                    {trials.map((e) => (
                      <div key={e.receipt.trial_id} className="world-evaluation">
                        <p className="label">
                          Operator-imported trial · {e.receipt.trial_id} · {e.receipt.outcome} ·{" "}
                          {plural(e.receipt.steps_completed, "step")}
                        </p>
                        <PhysicalAssessment
                          path={path}
                          trialId={e.receipt.trial_id!}
                          maxBytes={profile?.limits.max_capture_bytes ?? 0}
                          assessment={
                            events.find(
                              (row) =>
                                row.event === "physical_assessment" &&
                                row.receipt.trial_id === e.receipt.trial_id,
                            )?.receipt
                          }
                          canReview={operator && canPrepare}
                          disabled={!writable || !!busy}
                          submit={(build) =>
                            perform("Recording physical assessment", async (signal) => {
                              const assessment = await build();
                              const family = await sceneRequest<Transfer>(
                                path + "/physical-assessment",
                                revision,
                                { revision: detail.revision, trial_id: e.receipt.trial_id, ...assessment },
                                signal,
                              );
                              if (!signal.aborted) setConfirmed(family);
                            })
                          }
                        />
                      </div>
                    ))}
                    {prepared.length > 0 && canPrepare && operator && (
                      <details>
                        <summary>Import operator trial</summary>
                        <p className="label">Select the JSON receipt written by the supervised station.</p>
                        <label className="field">
                          Operator trial JSON
                          <input
                            type="file"
                            accept=".json,application/json"
                            onChange={(e) => setTrial(e.target.files?.[0] || null)}
                          />
                        </label>
                        <button
                          className="btn sm"
                          disabled={!writable || !trial || !!busy}
                          onClick={() =>
                            perform("Importing operator trial", async (signal) => {
                              if (!trial) return;
                              if (trial.size > (profile?.limits.max_capture_bytes ?? 0))
                                throw Error("Trial JSON exceeds the upload limit.");
                              const report = JSON.parse(await trial.text());
                              const family = await sceneRequest<Transfer>(
                                path + "/physical-trial",
                                revision,
                                { revision: detail.revision, trial: report },
                                signal,
                              );
                              if (!signal.aborted) {
                                setConfirmed(family);
                                setTrial(null);
                              }
                            })
                          }
                        >
                          <Icon name="upload" size={14} />Import trial receipt
                        </button>
                      </details>
                    )}
                  </div>
                </div>
                <div className="wt-chain" role="list" aria-label="Evidence chain">
                  <span className="cap">Evidence chain</span>
                  {chain.map(([label, state], i) => (
                    <span key={label} className="wt-row" role="listitem">
                      {i > 0 && <Icon name="right" size={13} className="wt-faint" />}
                      <span className={"wt-chip c-" + state} data-state={state}><Icon name={chainIcon[state]} size={12} />{label}</span>
                    </span>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
        <section className="wt-tools" aria-label="Related tools">
          {catalog && <ResearchStudies revision={revision} operator={operator} />}
          {catalog && <PhysicsMeasurements revision={revision} operator={operator} />}
          {!id && operator && clean && <ObservationReconstruction revision={revision} disabled={!!busy || !writable} />}
        </section>
      </div>
      {prompt}
    </section>
  );
}

// A selectable world tile: the top-view map, its role, the XY offset from the reference and the check summary.
function WorldCard({ world, role, selected, map, onSelect }: {
  world: World; role: WorldRole; selected: boolean; map: ReactNode; onSelect: () => void;
}) {
  return (
    <button type="button" className={"card wt-world" + (world.accepted ? "" : " rejected")} aria-pressed={selected}
      aria-label={"World " + world.id} onClick={onSelect}>
      <span className="wt-world-map">{map}</span>
      <span className="wt-world-body">
        <span className="wt-row"><b className="mono">{world.id}</b><span className="spacer" />
          <span className={"wt-chip r-" + role}>{roleLabels[role]}</span></span>
        <span className="mono label">
          {world.id === "reference" ? "reference layout" : world.offset_xy_m.length === 2 ? "Δ " + world.offset_xy_m.map(signed).join(", ") + " mm" : "Offset not archived"}
        </span>
        {world.accepted
          ? <span className="label">{checkCount(world)}</span>
          : <span className="wt-reason">{world.reasons.map(words).join(" · ") || "Rejected"}</span>}
      </span>
    </button>
  );
}
