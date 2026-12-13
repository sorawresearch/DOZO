// Policy checkpoint picker and policy test results for the Scene editor's simulation panel (SceneRuns).
// SceneCheckpoint lists checkpoints from GET /api/training/checkpoints (read by SceneRuns) and, for the chosen
// one, reads its source demonstration run (GET /api/scenes/runs/{id}) and that run's manifest to show the
// training instruction. PolicyResult summarizes a completed policy test or open-jaw control run.
import { Banner, Icon, StatusBadge } from "../ui";
import { Select } from "../ui/Select";
import { usePoll } from "../data";
import { graspTask } from "./worldTransfer";
import { site } from "../site";
import {
  bytes,
  checkpointTitle,
  formatScore,
  type Catalog,
  type Checkpoint,
} from "../research/eval/checkpointData";
import { recordHref } from "../research/api";
import { policyOutcome, sceneApi, studioHref, type SceneRun } from "./sceneApi";
import { plural } from "../ui/plural";

// Held-out benchmark metrics shown for the selected checkpoint: [metric key, label, unit ("" when unitless)].
const heldOutScores = [
  ["translation_rmse", "Translation RMSE", "m"],
  ["rotation_rmse", "Rotation RMSE", "rad"],
  ["token_accuracy", "Action-token accuracy", ""],
  ["gripper_accuracy", "Gripper accuracy", ""],
] as const;

/**
 * Checkpoint field and model card for a scene policy test.
 *
 * A checkpoint is offered when the server marks it a compatible scene policy and it either names no task or
 * names `taskId`; trashed and purged checkpoints are left out. The others are listed under "Unavailable
 * checkpoints" with the server's reason.
 *
 * @param props.catalog The checkpoint catalog, or null while the first read is pending.
 * @param props.error The catalog read error, shown as a warning; "" when the last read succeeded.
 * @param props.sceneId The open scene, used to mark checkpoints trained on this scene's recordings.
 * @param props.checkpoint The selected checkpoint when it is still compatible and present in the catalog.
 * @param props.selectedId The selected checkpoint ID, kept even when the checkpoint has disappeared.
 * @param props.select Called with a checkpoint ID, or "" for no selection.
 * @param props.taskId The task the policy test will run, which filters task-specific checkpoints.
 */
export function SceneCheckpoint({
  catalog,
  error,
  sceneId,
  checkpoint,
  selectedId,
  select,
  taskId,
}: {
  catalog: Catalog | null;
  error: string;
  sceneId: string;
  checkpoint?: Checkpoint;
  selectedId: string;
  select: (id: string) => void;
  taskId:string;
}) {
  const records = catalog?.checkpoints.filter((c) => !c.card.trashed && !c.card.purged) ?? [];
  const compatible = records.filter(c => c.scene_policy?.compatible && (!c.scene_policy.task_id || c.scene_policy.task_id === taskId));
  const unavailable = records.filter(c => !compatible.includes(c));
  const source = checkpoint?.scene_input;
  // The training instruction lives in the source recording's demonstration manifest. Both reads run once
  // (live = false) since a completed recording does not change.
  const sourceRun = usePoll<SceneRun>(
    source ? sceneApi + "/runs/" + source.run_id : null,
    site.ui.tasks_poll_ms,
    0,
    false,
  );
  const manifest = usePoll<{ instruction?: string }>(
    sourceRun.data?.demonstrations || null,
    site.ui.tasks_poll_ms,
    0,
    false,
  );
  // The held-out benchmark is the checkpoint's first offline benchmark run.
  const benchmark = checkpoint?.benchmarks.find((b) => b.kind === "offline");
  return (
    <section className="studio-checkpoint" aria-label="Policy checkpoint">
      <label className="field">
        <span>Policy checkpoint</span>
        <Select
          aria-label="Policy checkpoint"
          value={checkpoint?.id ?? ""}
          onValueChange={select}
          disabled={!compatible.length}
        >
          <option value="">
            {!catalog
              ? "Loading checkpoints…"
              : compatible.length
                ? "Choose a compatible checkpoint"
                : "No compatible checkpoints"}
          </option>
          {compatible.map((c) => (
            <option key={c.id} value={c.id}>
              {checkpointTitle(c)}
              {c.scene_input?.scene_id === sceneId ? " · This scene" : ""}
            </option>
          ))}
        </Select>
      </label>
      {error && <Banner tone="warn">{error}</Banner>}
      {selectedId && !checkpoint && catalog && (
        <Banner tone="warn">
          The selected checkpoint is no longer available. Choose another checkpoint.
        </Banner>
      )}
      {catalog && !compatible.length && (
        <p className="label">
          Record robot demonstrations and fine-tune a compatible scene policy to create a checkpoint.
        </p>
      )}
      {checkpoint && (
        <div className="studio-model-card">
          <div className="studio-model-title">
            <Icon name="checkpoint" size={18} />
            <strong>{checkpoint.base_model || checkpoint.label}</strong>
            <span className="studio-pill">Scene compatible</span>
          </div>
          {manifest.data?.instruction && (
            <p className="studio-instruction">
              <span>Task instruction</span>
              {manifest.data.instruction}
            </p>
          )}
          {(manifest.error || sourceRun.error) && (
            <Banner tone="warn">Training instruction unavailable. {manifest.error || sourceRun.error}</Banner>
          )}
          <dl className="studio-facts">
            <div>
              <dt>Adapter size</dt>
              <dd>{bytes(checkpoint.bytes)}</dd>
            </div>
            <div>
              <dt>Validation action MAE</dt>
              <dd>{formatScore("action_mae", checkpoint.metrics.action_mae)}</dd>
            </div>
            <div>
              <dt>Validation frames</dt>
              <dd>{formatScore("samples", checkpoint.metrics.samples)}</dd>
            </div>
          </dl>
          <details className="studio-model-details">
            <summary>Checkpoint details</summary>
            <dl>
              <dt>Action schema</dt>
              <dd>{checkpoint.scene_policy?.action_schema || "Unavailable"}</dd>
              {checkpoint.scene_policy?.contract && <>
                <dt>Observation</dt><dd>{checkpoint.scene_policy.contract.observer}</dd>
                <dt>Control clock</dt><dd>{checkpoint.scene_policy.contract.clock || "Unavailable"}</dd>
                <dt>Task scorer</dt><dd>{checkpoint.scene_policy.contract.scorer || "Verified at launch"}</dd>
                <dt>Physical station</dt><dd>{checkpoint.scene_policy.contract.station ? "Eligible for qualification" : "Unavailable"}</dd>
              </>}
              <dt>Checkpoint SHA-256</dt>
              <dd>
                <code>{checkpoint.digest}</code>
              </dd>
              {source && (
                <>
                  <dt>Training data</dt>
                  <dd>
                    <a href={studioHref(source.scene_id, source.run_id)} target="_top">
                      {source.scene_id === sceneId ? "This scene" : "Another scene"} · recording{" "}
                      {source.run_id.slice(-6)}
                    </a>
                  </dd>
                </>
              )}
            </dl>
            <section aria-label="Held-out checkpoint scores" className="studio-heldout">
              <h4>Held-out checkpoint scores</h4>
              {benchmark ? (
                <>
                  <p>
                    {benchmark.label} ·{" "}
                    {benchmark.samples == null
                      ? "Sample count unavailable"
                      : benchmark.samples + " scored frames"}
                  </p>
                  <dl>
                    {heldOutScores.map(([key, label, unit]) => {
                      const value = benchmark.metrics[key];
                      return (
                        <div key={key}>
                          <dt>{label}</dt>
                          <dd>
                            {typeof value === "number" && Number.isFinite(value)
                              ? formatScore(key, value) + (unit ? " " + unit : "")
                              : "Unavailable"}
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                </>
              ) : (
                <p>No completed held-out benchmark for this checkpoint.</p>
              )}
            </section>
            <div className="studio-runlinks">
              <a href={recordHref("training", { job: checkpoint.id })} target="_top">
                Training record
              </a>
              {benchmark && (
                <a href={recordHref("training", { job: benchmark.id })} target="_top">
                  Held-out benchmark · {plural(benchmark.samples, "sample")}
                </a>
              )}
            </div>
          </details>
        </div>
      )}
      {unavailable.length > 0 && (
        <details className="studio-model-details">
          <summary>Unavailable checkpoints ({unavailable.length})</summary>
          <ul>
            {unavailable.map((c) => (
              <li key={c.id}>
                <strong>{checkpointTitle(c)}</strong> ·{" "}
                {c.scene_policy?.reason || (c.scene_policy?.task_id && c.scene_policy.task_id !== taskId ? "Trained for "+c.scene_policy.task_id : "Scene action compatibility has not been verified.")}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/**
 * Result card for a policy test or open-jaw control run: the outcome badge, the instruction, the measured
 * metrics that are present and finite, and links to the checkpoint record, rollout NPZ, inference log and
 * action trace. Lengths are meters unless the label says mm; times are seconds or milliseconds as labeled.
 *
 * @param props.run A scene run whose mode is "policy" or "control".
 */
export function PolicyResult({ run }: { run: SceneRun }) {
  const m = run.metrics;
  const outcome = policyOutcome(run);
  // A grasp run's lift and contact are shown with their thresholds in the Grasp score card.
  const grasp = run.task_id === graspTask;
  // [label, value, unit suffix, decimal places]. Missing or non-finite values are dropped below.
  const cells: [string, number | undefined, string, number][] = [
    ...(grasp ? [] : [
      ["Minimum held lift", m?.minimum_hold_lift_mm, " mm", 1],
      ["Bilateral contact fraction", m?.bilateral_hold_fraction, "", 3],
      ["Held table contacts", m?.table_contact_steps, " steps", 0],
    ] as [string, number | undefined, string, number][]),
    ["Hold duration", m?.hold_seconds, " s", 2],
    ["Policy steps", m?.policy_steps, "", 0],
    ["Mean inference", m?.mean_inference_ms, " ms", 0],
    ["Tool path", m?.tcp_path_length_m, " m", 3],
    ["Mean tracking error", m?.mean_tracking_error_m, " m", 3],
    ["Maximum excursion", m?.max_excursion_m, " m", 3],
  ];
  if (!grasp) {
    cells.push(
      ["Left excursion", m?.left_excursion_m, " m", 3],
      ["Return error", m?.return_error_m, " m", 3],
    );
  }
  // An open-jaw control is confirmed when the grasp is not scored a success, so its badge inverts the verdict.
  return (
    <section className="studio-policy-result" aria-label="Policy test results">
      <header>
        <h3>{run.mode === "control" ? "Open-jaw control" : "Policy test"}</h3>
        {outcome && <StatusBadge status={m?.task_success == null ? "unfinalized" : (run.mode === "control" ? !m.task_success : m.task_success) ? "completed" : "failed"} label={outcome} />}
      </header>
      {run.instruction && <p>{run.instruction}</p>}
      <dl className="studio-facts">
        {cells
          .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
          .map(([key, v, unit, digits]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>
                {v!.toFixed(digits)}
                {unit}
              </dd>
            </div>
          ))}
      </dl>
      <div className="studio-runlinks">
        {run.checkpoint_id && (
          <a
            target="_top"
            href={recordHref("training", { job: run.checkpoint_id })}
            title={run.checkpoint_digest || undefined}
          >
            Checkpoint · {run.checkpoint_id.slice(-6)}
          </a>
        )}
        {run.policy_data && (
          <a href={run.policy_data} download="rollout.npz">
            Download rollout NPZ
          </a>
        )}
        {run.policy_log && (
          <a href={run.policy_log} target="_blank" rel="noreferrer">
            Inference log
          </a>
        )}
        {run.trace && (
          <a href={run.trace} target="_blank" rel="noreferrer">
            Policy action trace
          </a>
        )}
      </div>
    </section>
  );
}
