import { useEffect, useRef, useState } from "react";
import { Banner, Icon, StatusBadge } from "../ui";
import { usePoll } from "../data";
import { site } from "../site";
import { Select } from "../ui/Select";
import { VideoPlayer } from "../ui/VideoPlayer";
import {
  checkpointPath,
  type Catalog as Checkpoints,
} from "../research/eval/checkpointData";
import { SceneCheckpoint, PolicyResult } from "./SceneCheckpoint";
import { graspTask, sweepTask, type TransferTab } from "./worldTransfer";
import { SceneTraining } from "./SceneTraining";
import {
  experimentNames,
  liveRun,
  sceneApi,
  sceneRequest,
  type Asset,
  type Catalog,
  type Engine,
  type GraspMetrics,
  type SceneObject,
  type SceneRun,
} from "./sceneApi";

export function SceneRuns({
  sceneId,
  objects,
  assets,
  catalog,
  dirty,
  archived = false,
  runId,
  selectRun,
  openTransfer,
}: {
  sceneId: string;
  objects: SceneObject[];
  assets: Asset[];
  catalog: Catalog;
  dirty: boolean;
  archived?: boolean;
  runId: string;
  selectRun: (id: string) => void;
  openTransfer: (binding: NonNullable<SceneRun["world_binding"]>, tab: TransferTab) => void;
}) {
  const [engine, setEngine] = useState<Engine>("isaac"),
    [mode, setMode] = useState<SceneRun["mode"]>(() => {
      const requested = new URLSearchParams(location.search).get("sceneMode");
      return requested === "policy" || requested === "demonstrate" ? requested : "preview";
    });
  const [taskId, setTask] = useState(() => new URLSearchParams(location.search).get("sceneTask") === graspTask ? graspTask : sweepTask);
  const [sealed, setSealed] = useState(false);
  const context = new URLSearchParams(location.search);
  const family = context.get("sceneFamily"), world = context.get("sceneWorld");
  const familyBinding = family && world && context.get("sceneTask") === graspTask && context.get("scene") === sceneId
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
  const sceneRuns = (list.data?.runs || []).filter(
    (run) => run.scene_id === sceneId,
  );
  useEffect(() => {
    if (list.unavailable || detail.unavailable) setSubmitted(null);
  }, [list.unavailable, detail.unavailable]);
  if (
    !list.unavailable && !detail.unavailable && submitted?.scene_id === sceneId &&
    !sceneRuns.some((r) => r.id === submitted.id)
  )
    sceneRuns.unshift(submitted);
  const requested = list.unavailable || detail.unavailable ? null : detail.data || sceneRuns.find((r) => r.id === runId);
  const run = requested?.scene_id === sceneId ? requested : null;
  const transferBinding = run?.world_binding ?? familyBinding;
  const models = usePoll<Checkpoints>(
    mode === "policy" ? checkpointPath : null,
    site.ui.catalog_poll_ms,
    revision,
  );
  const checkpoint = models.data?.checkpoints.find(
    (c) =>
      c.id === model &&
      c.scene_policy?.compatible &&
      !c.card.trashed &&
      !c.card.purged,
  );
  const robots = objects.filter(
    (o) => assets.find((a) => a.id === o.asset_id)?.kind === "robot",
  );
  const targets = objects.filter(o => o.asset_id === "cube");
  const activeTarget = targets.find(o => o.id === target)?.id ?? targets[0]?.id;
  const engines = (["isaac", "mujoco"] as const).filter((e) =>
    objects.every((o) =>
      assets.find((a) => a.id === o.asset_id)?.engines.includes(e),
    ),
  );
  const activeEngine = engines.includes(engine) ? engine : engines[0];
  const activeRobot = robots.some((r) => r.id === robot)
    ? robot
    : robots[0]?.id;
  const hasActive = sceneRuns.some(liveRun);
  useEffect(() => {
    if (run && run.id === focusResult.current && viewer.current) {
      focusResult.current = "";
      viewer.current.focus({ preventScroll: true });
      viewer.current.scrollIntoView({ block: "nearest" });
    }
  }, [run]);
  const currentMode = robots.length ? mode : "preview";
  useEffect(() => {
    fail("");
  }, [sceneId, runId]);
  const locked =
    archived ||
    !sceneId ||
    dirty ||
    !!busy ||
    !activeEngine ||
    !catalog.operator ||
    !list.data || Boolean(list.error) || list.delayed ||
    hasActive || (currentMode !== "preview" && taskId === graspTask && !activeTarget) ||
    (currentMode === "policy" &&
      (!checkpoint || !activeRobot || Boolean(models.error) || models.delayed));
  async function launch(openJaw = false) {
    if (locked) return;
    setBusy("run");
    fail("");
    try {
      const record = await sceneRequest<SceneRun>(
        sceneApi + "/runs",
        catalog.revision,
        {
          scene_id: sceneId,
          engine: activeEngine,
          mode: openJaw ? "control" : currentMode,
          ...(currentMode !== "preview" && { robot_id: activeRobot }),
          ...(currentMode !== "preview" && taskId !== sweepTask && {task_id: taskId, target_id: activeTarget}),
          ...(usesFamily && {family_id: family, world_id: world}),
          ...(usesFamily && currentMode === "policy" && sealed && {sealed_evaluation: true}),
          ...(currentMode === "policy" &&
            checkpoint && {
              checkpoint_id: checkpoint.id,
              checkpoint_digest: checkpoint.digest,
            }),
        },
      );
      focusResult.current = record.id;
      setSubmitted(record);
      selectRun(record.id);
      refresh((v) => v + 1);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }
  const launchButton = (
    <button className="btn primary" disabled={locked} onClick={() => launch()}>
      <Icon name={busy === "run" ? "running" : "play"} />
      {currentMode === "policy" ? "Run policy test" : "Run simulation"}
    </button>
  );
  return (
    <section className="card studio-runs" aria-label="Scene simulation">
      <header>
        <div>
          <span className="cap">Execution</span>
          <h2 className="h2">Scene simulation</h2>
        </div>
        {run && <StatusBadge status={run.state} />}
      </header>
      <div className="studio-launch" ref={launchForm}>
        <label className="field">
          <span>Physics engine</span>
          <Select
            aria-label="Physics engine"
            value={activeEngine || ""}
            onValueChange={(value) => setEngine(value as Engine)}
          >
            {!engines.length && <option>No compatible engine</option>}
            {engines.map((e) => (
              <option key={e} value={e}>
                {e === "isaac" ? "Isaac Sim" : "MuJoCo"}
              </option>
            ))}
          </Select>
        </label>
        <label className="field">
          <span>Experiment</span>
          <Select
            aria-label="Experiment"
            value={currentMode}
            onValueChange={(value) => setMode(value as typeof mode)}
          >
            <option value="preview">Physics preview</option>
            <option value="demonstrate" disabled={!robots.length}>
              Record robot demonstrations
            </option>
            <option value="policy" disabled={!robots.length}>
              Test a trained policy
            </option>
          </Select>
        </label>
        {currentMode !== "preview" && <label className="field"><span>Task</span>
          <Select aria-label="Simulation task" value={taskId} onValueChange={setTask} disabled={usesFamily}>
            <option value={sweepTask}>Sweep left and return</option>
            <option value={graspTask} disabled={!activeTarget}>Grasp and hold the yellow cube</option>
          </Select></label>}
        {currentMode !== "preview" && (
          <label className="field">
            <span>
              {currentMode === "policy"
                ? "Policy robot"
                : "Demonstration robot"}
            </span>
            <Select
              aria-label={
                currentMode === "policy"
                  ? "Policy robot"
                  : "Demonstration robot"
              }
              disabled={usesFamily}
              value={activeRobot}
              onValueChange={setRobot}
            >
              {robots.map((r) => (
                <option key={r.id}>{r.id}</option>
              ))}
            </Select>
          </label>
        )}
        {currentMode !== "preview" && taskId === graspTask && <label className="field">
          <span>Grasp target</span><Select aria-label="Simulation grasp target" value={activeTarget || ""} disabled={usesFamily} onValueChange={setTarget}>
            {targets.map(t => <option key={t.id}>{t.id}</option>)}
          </Select></label>}
        {currentMode !== "policy" && launchButton}
      </div>
      {currentMode === "demonstrate" && taskId === graspTask && <div className="studio-runlinks">
        <button type="button" className="btn sm" disabled={locked} onClick={() => launch(true)}>Run open-jaw control</button>
      </div>}
      {currentMode === "policy" && (
        <SceneCheckpoint
          catalog={models.data}
          error={models.error}
          sceneId={sceneId}
          checkpoint={checkpoint}
          selectedId={model}
          select={setModel}
        />
      )}
      {currentMode === "policy" && usesFamily && <label className="sf-favorite">
        <input type="checkbox" checked={sealed} onChange={e => setSealed(e.target.checked)} />
        Reserve one sealed trial for this checkpoint and world
      </label>}
      {currentMode === "policy" && (
        <div className="studio-runlinks">{launchButton}</div>
      )}
      {archived && (
        <p className="label">
          Restore this file from Trash to run a new simulation.
        </p>
      )}
      {(!sceneId || dirty) && (
        <p className="label">Save the scene to run this arrangement.</p>
      )}
      {engines.length === 1 && (
        <p className="label">
          The selected assets support{" "}
          {engines[0] === "isaac" ? "Isaac Sim" : "MuJoCo"}.
        </p>
      )}
      {hasActive && (
        <p className="label">A simulation is active for this scene.</p>
      )}
      {error && <Banner tone="danger">{error}</Banner>}
      {(list.error || detail.error) && (
        <Banner tone="warn">{detail.error || list.error}</Banner>
      )}
      {!!sceneRuns.length && (
        <label className="field studio-runselect">
          <span>Recorded runs</span>
          <Select
            aria-label="Recorded runs"
            value={runId}
            onValueChange={selectRun}
          >
            <option value="">Choose a run</option>
            {sceneRuns.map((r) => (
              <option key={r.id} value={r.id}>
                {new Date(r.created_at * 1000).toLocaleString()} · {r.engine} ·{" "}
                {experimentNames[r.mode]} · {r.state}
              </option>
            ))}
          </Select>
        </label>
      )}
      {runId && requested && requested.scene_id !== sceneId && (
        <Banner tone="danger">This run belongs to another scene.</Banner>
      )}
      {run && (
        <div className="studio-run-result" ref={viewer} tabIndex={-1}>
          <div className="studio-runfacts">
            <strong>{run.stage || run.state}</strong>
            <code>{run.id}</code>
            {liveRun(run) && <progress value={run.progress} max={1} />}
          </div>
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
                      {episode.split} · {episode.frames} frames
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
            ].map(
              ([file, label]) =>
                file && (
                  <a
                    key={label}
                    className="btn sm"
                    href={file}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Icon
                      name={label === "Inspect objects" ? "image" : "file"}
                    />
                    {label}
                  </a>
                ),
            )}
            {run.report && (
              <a
                className="btn sm"
                href={run.report}
                target="_blank"
                rel="noreferrer"
              >
                <Icon name="file" />
                Physics report
              </a>
            )}
            {run.log && (
              <a
                className="btn sm"
                href={run.log}
                target="_blank"
                rel="noreferrer"
              >
                <Icon name="terminal" />
                Run log
              </a>
            )}
            {run.demonstrations && (
              <a
                className="btn sm"
                href={run.demonstrations}
                target="_blank"
                rel="noreferrer"
              >
                <Icon name="data" />
                Demonstration manifest
              </a>
            )}
          </div>
        </div>
      )}
      {transferBinding ? (
        <section className="studio-training" aria-label="Continue world transfer">
          <h3>Continue world transfer</h3>
          <p className="label">World {transferBinding.world_id} · Use separate layouts for training, validation and the checkpoint test.</p>
          <div className="studio-runlinks">
            <button className="btn sm" onClick={() => openTransfer(transferBinding, "worlds")}>Choose another world</button>
            <button className="btn primary" onClick={() => openTransfer(transferBinding, "training")}>Open world training</button>
            {run?.mode === "policy" && run.state === "completed" &&
              <button className="btn sm" onClick={() => openTransfer(transferBinding, "transfer")}>Review world evaluation</button>}
          </div>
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
      />}
    </section>
  );
}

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
