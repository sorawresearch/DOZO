import { useEffect, useRef, useState } from "react";
import { useAuth } from "../auth";
import { usePoll } from "../data";
import { libraryPath, type Library } from "../hardware/libraryApi";
import { site } from "../site";
import { Banner, Dialog, Icon, Segmented } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { Select } from "../ui/Select";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { sceneApi, sceneRequest, type Catalog, type SceneRecord, type SceneRun } from "./sceneApi";
import { PhysicalAssessment } from "./PhysicalAssessment";
import { ObservationReconstruction } from "./ObservationReconstruction";
import { PhysicsMeasurements } from "./PhysicsMeasurements";
import { ResearchStudies } from "./ResearchStudies";
import { ArchivedTraining, ArchivedTrial } from "./WorldArchive";
import { WorldTraining } from "./WorldTraining";
import { WorldCaptureForm } from "./WorldCaptureForm";
import {
  eligibleEvaluation,
  examplePath,
  rememberTransfer,
  transferPath,
  worldScene,
  type ExampleLayout,
  type Transfer,
  type WorldsCatalog,
} from "./worldTransfer";
import "./worldTransfer.css";

const leave = () => false;
const tabs = [
  ["worlds", "Worlds"],
  ["evidence", "Capture"],
  ["training", "Training"],
  ["transfer", "Evaluation & handover"],
] as const;
export type OpenWorld = (
  scene: string,
  mode: "demonstrate" | "policy",
  family: Transfer,
  worldId: string,
  run?: string,
) => Promise<void>;

export function WorldTransferDialog({
  scene,
  catalog,
  clean,
  close,
  openExample,
  openWorld,
}: {
  scene: SceneRecord | null;
  catalog: Catalog;
  clean: boolean;
  close: () => void;
  openExample: (layout: ExampleLayout) => void;
  openWorld: OpenWorld;
}) {
  const entry = new URLSearchParams(location.search);
  const [id, setId] = useState(entry.get("worldExperiment") || "");
  const [worldId, setWorldId] = useState(entry.get("world") || "reference");
  const [tab, setTab] = useState<(typeof tabs)[number][0]>(
    () => tabs.find(([key]) => key === entry.get("transferTab"))?.[0] ?? "worlds",
  );
  const [rev, refresh] = useState(0),
    [busy, setBusy] = useState(""),
    [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [confirmedPixel, setConfirmedPixel] = useState(false);
  const [calibration, setCalibration] = useState("");
  const [trial, setTrial] = useState<File | null>(null);
  const [runId, setRun] = useState(entry.get("sceneRun") || ""),
    [device, setDevice] = useState("");
  const lock = useRef(false);
  const scope = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    scope.current = ctrl;
    return () => ctrl.abort();
  }, []);
  const auth = useAuth();
  const canPrepare = auth.status === "open" || auth.admin || Boolean(auth.access?.workcell_edit);
  const interval = site.ui.catalog_poll_ms;
  const all = usePoll<WorldsCatalog>(transferPath, interval, rev, false);
  const path = transferPath + "/" + encodeURIComponent(id);
  const [confirmed, setConfirmed] = useState<Transfer | null>(null);
  const [savedWorld, setSavedWorld] = useState<{ family: string; world: string; scene: string } | null>(null);
  const selected = usePoll<Transfer>(id ? path : null, interval, rev, false);
  const observed = selected.data?.id === id ? selected.data : null;
  const newest =
    confirmed?.id === id && (!observed || confirmed.revision > observed.revision) ? confirmed : observed;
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
  const runs = usePoll<{ runs: SceneRun[] }>(
    tab === "transfer" && detail && sceneId ? sceneApi + "/runs" : null,
    site.ui.run_poll_ms,
    rev,
  );
  const eligible =
    runs.data?.runs.filter((r) => detail && world && eligibleEvaluation(r, sceneId, detail, world)) ?? [];
  const run = eligible.find((r) => r.id === runId) ?? eligible[0];
  const devices = usePoll<Library>(
    tab === "transfer" && detail && canPrepare && catalog.operator ? libraryPath : null,
    interval,
    rev,
    false,
  );
  const arms =
    devices.data?.devices.filter(
      (d) => d.model_id === "roarm-m3" && (d.observation === "arm_A" || d.observation === "arm_B"),
    ) ?? [];
  const events = detail?.events.filter((e) => e.receipt.world_id === world?.id) ?? [];
  const evaluated = Boolean(run && events.some((e) => e.event === "evaluation" && e.receipt.run_id === run.id));
  const prepared = events.filter((e) => e.event === "handover");
  const writable =
    catalog.operator &&
    !all.error &&
    !all.delayed &&
    !!all.lastRead &&
    (!id || (!!detail && !!selected.lastRead && !selected.error && !selected.delayed));
  const { ask, prompt } = useWorkbenchPrompt();
  useDraftNavigationGuard(dirty, "Discard the capture import?", leave);
  async function discard() {
    return !dirty || Boolean(await ask({ title: "Discard the capture import?", action: "Discard import" }));
  }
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
    setError("");
    setDirty(false);
    setConfirmedPixel(false);
    rememberTransfer(experiment, world, true);
  }
  function changeWorld(value: string) {
    setWorldId(value);
    setRun("");
    setDevice("");
    setTrial(null);
    setCalibration("");
    setError("");
    rememberTransfer(id, value, true, tab);
  }
  async function perform(label: string, work: (signal: AbortSignal) => Promise<void>) {
    if (lock.current || !scope.current) return;
    const { signal } = scope.current;
    lock.current = true;
    setBusy(label);
    setError("");
    try {
      await work(signal);
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!signal.aborted) {
        setBusy("");
        refresh((r) => r + 1);
      }
      lock.current = false;
    }
  }
  async function record(kind: "evaluation" | "handover") {
    if (!writable || !world || !detail || !run || !sceneId) return;
    await perform(kind === "evaluation" ? "Recording evaluation" : "Preparing handover", async (signal) => {
      const family = await sceneRequest<Transfer>(
        path + "/" + kind,
        catalog.revision,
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
  const canPlaceTarget = catalog.operator && !detail?.measured_parent && capture?.origin === "measured" &&
    capture.depth && capture.camera_serial && capture.calibration_id && capture.robot_device_id &&
    capture.base_registration && capture.base_from_color && pixel;
  return (
    <Dialog
      open
      wide
      title="World transfer"
      icon="world"
      onClose={async () => {
        if (!lock.current && (await discard())) close();
      }}
    >
      <div className="world-transfer">
        {!id && (
          <div className="world-intro">
            <p>Teach a RoArm-M3 to grasp the yellow cube. Record demonstrations on two layouts, train a policy and test it on a third. You can complete these steps in simulation with both arms disconnected.</p>
            <a href="/docs/en/world-transfer.html" target="_blank" rel="noreferrer">Experiment walkthrough <Icon name="right" size={13} /></a>
          </div>
        )}
        <ResearchStudies revision={catalog.revision} operator={catalog.operator} />
        <PhysicsMeasurements revision={catalog.revision} operator={catalog.operator} />
        {!id && catalog.operator && clean && <ObservationReconstruction revision={catalog.revision} disabled={!!busy || !writable} />}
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
            <option value="">{catalog.operator ? "New experiment" : "Choose an experiment"}</option>
            {id && !all.data?.experiments.some((row) => row.id === id) && (
              <option value={id}>{detail?.name || "Selected experiment"}</option>
            )}
            {all.data?.experiments.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} · {row.id.slice(-8)}
              </option>
            ))}
          </Select>
        </label>
        {(error || all.error || selected.error) && (
          <Banner
            tone="warn"
            action={
              <button
                className="btn sm"
                disabled={!!busy}
                onClick={() => {
                  setError("");
                  refresh((r) => r + 1);
                }}
              >
                Refresh
              </button>
            }
          >
            {error || selected.error || all.error}
          </Banner>
        )}
        {busy && (
          <p role="status" className="label">
            {busy}…
          </p>
        )}
        {!id &&
          (catalog.operator ? (
            !scene || !clean ? (
              <div className="world-evaluation">
                <h3>{!scene ? "Set up a reference scene" : "Save the reference scene"}</h3>
                <p className="label">{!scene
                  ? "In Scene editor, place a RoArm-M3 and a Yellow cube on the ground or a table. Name the scene, save it, then reopen World transfer to import the camera capture."
                  : "Save the current layout as a scene revision, then reopen World transfer. The experiment will keep that exact layout."}</p>
                {!scene && clean && (
                  <button className="btn primary" disabled={!!busy || !writable} onClick={() =>
                    perform("Loading example layout", async (signal) => {
                      const layout = await sceneRequest<ExampleLayout>(examplePath + "scene.json", undefined, undefined, signal);
                      if (!signal.aborted) openExample(layout);
                    })}>Load example layout</button>
                )}
                <button className="btn sm" onClick={close}>Return to scene editor</button>
              </div>
            ) : profile ? (
              <WorldCaptureForm
                key={scene.id}
                scene={scene}
                profile={profile}
                revision={catalog.revision}
                disabled={!!busy || !writable}
                onDirty={setDirty}
                create={(build) =>
                  void perform("Creating transfer experiment", async (signal) => {
                    const payload = await build(signal);
                    const result = await sceneRequest<Transfer>(transferPath, catalog.revision, payload, signal);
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
            <Segmented label="Transfer details" value={tab} options={tabs} onChange={(value) => {
              setTab(value);
              rememberTransfer(id, worldId, true, value);
            }} />
            {tab === "training" ? (
              <>
                <WorldTraining key={id} current={detail} families={all.data?.experiments ?? []} writable={writable} />
                {detail.archive && <ArchivedTraining archive={detail.archive} />}
              </>
            ) : tab === "evidence" ? (
              <section className="world-evidence">
                <figure className="world-capture-image">
                  <img src={path + "/capture/rgb.png"} alt="Archived reference capture" loading="lazy" />
                  {pixel && capture && (
                    <i aria-hidden="true" className="world-capture-marker" style={{
                      left: ((pixel[0] + 0.5) / capture.rgb.shape[1]) * 100 + "%",
                      top: ((pixel[1] + 0.5) / capture.rgb.shape[0]) * 100 + "%",
                    }} />
                  )}
                </figure>
                <dl className="studio-facts">
                  <div>
                    <dt>Capture origin</dt>
                    <dd>{detail.capture.origin}</dd>
                  </div>
                  <div>
                    <dt>Device instance</dt>
                    <dd>{detail.capture.device_id}</dd>
                  </div>
                  {capture?.camera_serial && <div><dt>Camera serial</dt><dd>{capture.camera_serial}</dd></div>}
                  <div>
                    <dt>Captured at</dt>
                    <dd>{new Date(detail.capture.captured_at).toLocaleString()}</dd>
                  </div>
                  <div>
                    <dt>RGB shape</dt>
                    <dd>{detail.capture.rgb.shape.join(" × ")}</dd>
                  </div>
                  <div>
                    <dt>Aligned depth</dt>
                    <dd>{detail.capture.depth?.shape.join(" × ") || "Unavailable"}</dd>
                  </div>
                  {pixel && <div><dt>Marked pixel (column, row)</dt><dd>{pixel.join(", ")}</dd></div>}
                  {detail.measured_parent && <div><dt>Target placement</dt><dd>Measured top-face centre</dd></div>}
                  {detail.grounding && (
                    <div>
                      <dt>Grounding</dt>
                      <dd>{detail.grounding.status.replaceAll("_", " ")}</dd>
                    </div>
                  )}
                  {typeof detail.grounding?.surface_error_m === "number" && (
                    <div>
                      <dt>Surface error</dt>
                      <dd>{(detail.grounding.surface_error_m * 1000).toFixed(1)} mm</dd>
                    </div>
                  )}
                </dl>
                {capture?.origin === "measured" && detail.grounding?.status === "linked_only" && (
                  <p className="label">The RGB image is archived. You can simulate the authored layout. To locate the cube from the camera, import aligned depth, the top-face centre pixel, accepted camera calibration and surveyed arm base registration with the capture.</p>
                )}
                {canPlaceTarget && (
                  <div className="world-evaluation">
                    <label>
                      <input type="checkbox" checked={confirmedPixel} disabled={!!busy || !writable}
                        onChange={(e) => setConfirmedPixel(e.target.checked)} />{" "}
                      I confirm the marked pixel is the centre of the cube’s top face.
                    </label>
                    <button className="btn" disabled={!!busy || !writable || !confirmedPixel}
                      onClick={() => perform("Creating measured reference", async (signal) => {
                        const result = await sceneRequest<{ family: Transfer }>(
                          path + "/measured-reference", catalog.revision,
                          { annotation: "cube_top_face_center", expected_revision: detail.revision }, signal);
                        if (!signal.aborted) {
                          select(result.family.id);
                          setConfirmed(result.family);
                        }
                      })}>Create reference from measured position</button>
                  </div>
                )}
                <details>
                  <summary>Capture integrity</summary>
                  <code>{detail.capture.rgb.sha256}</code>
                </details>
              </section>
            ) : (
              <>
                <label className="field">
                  World
                  <Select value={world.id} aria-label="World" disabled={!!busy} onValueChange={changeWorld}>
                    {detail.worlds.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.id} · {w.accepted ? "Accepted" : "Rejected"}
                      </option>
                    ))}
                  </Select>
                </label>
                {tab === "worlds" ? (
                  <>
                    <p className="label">
                      {detail.accepted_count} of {detail.world_count} worlds accepted by geometry checks ·{" "}
                      {detail.capture.origin} capture
                    </p>
                    {detail.variation_profile && <p className="label">Variation profile · {detail.variation_profile}{detail.physics_calibration && <> · friction {detail.physics_calibration.sliding_friction.toFixed(3)} · held-out RMSE {(detail.physics_calibration.holdout_rmse_m*1000).toFixed(2)} mm ({detail.physics_calibration.origin})</>}</p>}
                    {world.cousin && <details><summary>Native material and placement</summary><pre>{JSON.stringify(world.cousin,null,2)}</pre></details>}
                    {world.accepted && <p className="label">{detail.archive?.scene_files_available === false
                      ? "The archive includes the recorded layouts, source IDs and scores. Editable scene files are unavailable in this publication."
                      : sceneId
                      ? "Open this scene to record demonstrations. Use a second layout for validation and keep a third layout out of training for the checkpoint test."
                      : "Save this layout as a scene revision to enable demonstrations and checkpoint testing."}</p>}
                    <dl className="studio-facts">
                      <div>
                        <dt>Native physics at generation</dt>
                        <dd>{world.native_physics}</dd>
                      </div>
                      <div>
                        <dt>Layout seed</dt>
                        <dd>{world.seed ?? (world.id === "reference" ? "Reference" : "Not archived")}</dd>
                      </div>
                      <div>
                        <dt>XY offset</dt>
                        <dd>{world.offset_xy_m.length === 2 ? world.offset_xy_m.map(v => (v * 1000).toFixed(1)).join(", ") + " mm" : "Not archived"}</dd>
                      </div>
                      {Object.entries(world.checks).map(([key, pass]) => (
                        <div key={key}>
                          <dt>{key.replaceAll("_", " ")}</dt>
                          <dd>{pass ? "Pass" : "Fail"}</dd>
                        </div>
                      ))}
                    </dl>
                    {world.reasons.length > 0 && <Banner tone="warn">{world.reasons.join(" · ")}</Banner>}
                    {world.accepted && detail.archive?.scene_files_available !== false &&
                      (sceneId ? (
                        <div className="world-actions">
                          <button
                            className="btn primary"
                            disabled={!!busy}
                            onClick={() =>
                              perform("Opening world", () => openWorld(sceneId, "demonstrate", detail, world.id))
                            }
                          >
                            Open scene & demonstrations
                          </button>
                          <button
                            className="btn"
                            disabled={!!busy}
                            onClick={() =>
                              perform("Opening world", () => openWorld(sceneId, "policy", detail, world.id))
                            }
                          >
                            Test a checkpoint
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
                                catalog.revision,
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
                  </>
                ) : (
                  <section className="world-evaluation">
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
                                {r.id} ·{" "}
                                {r.metrics?.task_success === true
                                  ? "Passed"
                                  : r.metrics?.task_success === false
                                    ? "Failed"
                                    : "Unscored"}
                              </option>
                            ))}
                          </Select>
                        </label>
                        {run && detail.archive?.scene_files_available !== false && (
                          <button
                            className="btn sm"
                            disabled={!!busy}
                            onClick={() =>
                              perform("Opening run", () => openWorld(sceneId, "policy", detail, world.id, run.id))
                            }
                          >
                            View run and replay <Icon name="right" size={13} />
                          </button>
                        )}
                        {runs.error && <Banner tone="warn">{runs.error}</Banner>}
                        {!eligible.length && runs.lastRead && !runs.error && !runs.delayed && (
                          <p className="label">In Worlds, select this layout and open Test a checkpoint. A finished policy run will appear here with its replay.</p>
                        )}
                        {evaluated ? (
                          <p className="label">Evaluation recorded.</p>
                        ) : (
                          <button
                            className="btn"
                            disabled={!writable || !!busy || !run || !runs.lastRead || runs.delayed || !!runs.error}
                            onClick={() => record("evaluation")}
                          >
                            Record simulation evaluation
                          </button>
                        )}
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
                    <h3>Physical handover</h3>
                    <p className="label">
                      Real validation: {detail.real_validation.replaceAll("_", " ")}. Preparation exports a frozen
                      policy for supervised use. Physical execution requires a passing test on the measured
                      reference layout and accepted calibration for the selected arm and camera.
                    </p>
                    {canPrepare && catalog.operator && (
                      <>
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
                        {!evaluated && <p className="label">Record a passing policy evaluation above before preparing a handover.</p>}
                        {evaluated && run?.metrics?.task_success === true && !device && devices.lastRead && !devices.error && (
                          <p className="label">{arms.length ? "Choose the registered arm that will receive the package." : "Register the physical arm in Hardware library to prepare its handover package."}</p>
                        )}
                        <button
                          className="btn"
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
                          Prepare handover package
                        </button>
                      </>
                    )}
                    {prepared.map((e) => (
                      <a
                        className="btn sm"
                        key={e.receipt.run_id + "/" + e.receipt.device_id}
                        href={
                          path +
                          "/handover?" +
                          new URLSearchParams({ run_id: e.receipt.run_id!, device_id: e.receipt.device_id! })
                        }
                        download
                      >
                        <Icon name="download" size={14} /> Handover · {e.receipt.device_id} ·{" "}
                        {e.receipt.run_id?.slice(-8)}
                      </a>
                    ))}
                    {events
                      .filter((e) => e.event === "physical_trial" && e.receipt.trial_id)
                      .map((e) => (
                        <div key={e.receipt.trial_id} className="world-evaluation">
                          <p className="label">
                            Operator-imported trial · {e.receipt.trial_id} · {e.receipt.outcome} ·{" "}
                            {e.receipt.steps_completed} steps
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
                            canReview={catalog.operator && canPrepare}
                            disabled={!writable || !!busy}
                            submit={(build) =>
                              perform("Recording physical assessment", async (signal) => {
                                const assessment = await build();
                                const family = await sceneRequest<Transfer>(
                                  path + "/physical-assessment",
                                  catalog.revision,
                                  { revision: detail.revision, trial_id: e.receipt.trial_id, ...assessment },
                                  signal,
                                );
                                if (!signal.aborted) setConfirmed(family);
                              })
                            }
                          />
                        </div>
                      ))}
                    {prepared.length > 0 && canPrepare && catalog.operator && (
                      <details>
                        <summary>Import an operator trial</summary>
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
                                catalog.revision,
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
                          Import trial receipt
                        </button>
                      </details>
                    )}
                  </section>
                )}
              </>
            )}
          </>
        )}
      </div>
      {prompt}
    </Dialog>
  );
}
