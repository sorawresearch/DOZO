// Archived World transfer measurements: read-only panels for the `archive` field a transfer record
// (GET /api/scenes/worlds/{id}) may carry. WorldTransferPage shows ArchivedTraining on the Training step and
// ArchivedTrial beside the matching held-out evaluation.
// The set of archived measurements can be smaller than the working experiment.
// Only publish the optional station record when both sides name the same bytes.
import { plural } from "../ui/plural";

// Offline validation scores: mean absolute action error and action-token accuracy as a fraction (0 to 1).
type ActionMetrics = { action_mae: number; token_accuracy: number };
/**
 * Archived training and held-out trial of one transfer experiment.
 *
 * `scene_files_available` false means the archive has layouts, IDs and scores but no editable scene files.
 * `source_report` and `source_station` are archive paths; only their file names are shown.
 * `validation` compares the base model with the adapted checkpoint. `metrics` is the held-out MuJoCo grasp
 * of `run_id` in `world_id`: lift in millimeters, two-finger contact as a fraction, contacts in steps.
 * `station` is the optional station-side model rehearsal: `proposal` is the returned action vector,
 * `inference_ms` milliseconds, and `physical_hardware` false when the hardware and calibration were simulated.
 */
export type WorldArchive = {
  scene_files_available: boolean;
  source_report: string;
  source_station: string;
  checkpoint_id: string;
  checkpoint_digest: string;
  training_steps: number;
  training_samples: number;
  validation_samples: number;
  validation: { base: ActionMetrics; adapted: ActionMetrics };
  world_id: string;
  run_id: string;
  metrics: {
    task_success: boolean;
    minimum_hold_lift_mm: number;
    bilateral_hold_fraction: number;
    table_contact_steps: number;
    policy_steps: number;
  };
  station?: {
    checkpoint_id: string;
    checkpoint_digest: string;
    proposal: number[];
    inference_ms: number;
    physical_hardware: boolean;
    physical_trials: number;
    image_source: string;
    test_doubles: string[];
  };
};

/**
 * Collapsed summary of the archived OpenVLA LoRA training: optimizer steps, sample counts and the base to
 * adapted change in validation action MAE and token accuracy.
 *
 * @param props.archive The transfer record's archive.
 */
export function ArchivedTraining({ archive }: { archive: WorldArchive }) {
  return (
    <details className="world-job-history">
      <summary>Read archived training measurements</summary>
      <dl className="studio-facts">
        <div>
          <dt>OpenVLA LoRA</dt>
          <dd>{archive.training_steps} optimizer steps</dd>
        </div>
        <div>
          <dt>Training / validation</dt>
          <dd>
            {archive.training_samples} / {archive.validation_samples} samples
          </dd>
        </div>
        <div>
          <dt>Validation action MAE</dt>
          <dd>
            {archive.validation.base.action_mae.toFixed(3)} →{" "}
            {archive.validation.adapted.action_mae.toFixed(3)}
          </dd>
        </div>
        <div>
          <dt>Validation token accuracy</dt>
          <dd>
            {(100 * archive.validation.base.token_accuracy).toFixed(1)}% →{" "}
            {(100 * archive.validation.adapted.token_accuracy).toFixed(1)}%
          </dd>
        </div>
      </dl>
    </details>
  );
}

/**
 * Held-out grasp measurements and, when present, the station-side model rehearsal.
 *
 * @param props.archive The transfer record's archive. The caller shows this only when the archive's run,
 *   world and checkpoint match the evaluation on screen.
 */
export function ArchivedTrial({ archive }: { archive: WorldArchive }) {
  const { metrics, station } = archive;
  // Show the rehearsal only for a software-only station that loaded the same checkpoint ID and digest.
  const rehearsal =
    station &&
    !station.physical_hardware &&
    station.checkpoint_id === archive.checkpoint_id &&
    station.checkpoint_digest === archive.checkpoint_digest;
  return (
    <>
      <details>
        <summary>Inspect held-out contact and lift</summary>
        <dl className="studio-facts">
          <div>
            <dt>Unseen layout</dt>
            <dd>{archive.world_id}</dd>
          </div>
          <div>
            <dt>Native MuJoCo grasp</dt>
            <dd>{metrics.task_success ? "Passed" : "Failed"}</dd>
          </div>
          <div>
            <dt>Minimum hold lift</dt>
            <dd>{Number(metrics.minimum_hold_lift_mm.toFixed(1))} mm</dd>
          </div>
          <div>
            <dt>Two-finger contact</dt>
            <dd>{(100 * metrics.bilateral_hold_fraction).toFixed(1)}%</dd>
          </div>
          <div>
            <dt>Table contacts</dt>
            <dd>{plural(metrics.table_contact_steps, "step")}</dd>
          </div>
        </dl>
        <p className="label">
          Source · <code>{archive.source_report.split("/").at(-1)}</code>
        </p>
      </details>
      {rehearsal && (
        <details>
          <summary>Read the station-side model rehearsal</summary>
          <p className="label">
            A separate software station loaded this checkpoint and returned one action proposal for a
            synthetic image. The hardware and calibration were simulated.
          </p>
          <dl className="studio-facts">
            <div>
              <dt>Checkpoint</dt>
              <dd>
                {archive.checkpoint_id.slice(-8)} · {archive.checkpoint_digest.slice(0, 12)}
              </dd>
            </div>
            <div>
              <dt>Returned action vector</dt>
              <dd>{station.proposal.map((v) => v.toFixed(3)).join(" · ")}</dd>
            </div>
            <div>
              <dt>Model inference</dt>
              <dd>{station.inference_ms.toFixed(1)} ms</dd>
            </div>
            <div>
              <dt>Physical trials</dt>
              <dd>{station.physical_trials}</dd>
            </div>
          </dl>
          <p className="label">
            Source · <code>{archive.source_station.split("/").at(-1)}</code>
          </p>
        </details>
      )}
    </>
  );
}
