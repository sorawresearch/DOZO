// GPU run submission. `submitVlaRun` posts a fine-tune, benchmark or foundation run to `/api/training/vla/runs`
// for every launcher (Training form, Foundation models, physical training and this dialog). `VlaLaunch` is the
// "Run task benchmark" dialog that Training → Manage runs opens on a completed checkpoint: the operator picks a
// suite, the checkpoint and the GPUs, then starts the run. It reads the GPU registry (`VlaIndex` from
// `/api/training/vla`) that its caller already polled; the only request it makes is the submission.
import { submitRun } from "../runSubmission";
import { Select } from "../ui/Select";
import { useComputeAllocation, type ComputeRequest } from "./ComputeAllocation";
import { useId, useState } from "react";
import { Banner, Dialog, Icon, useTimeFormat } from "../ui";
import { suitesForRun, vlaRunsPath, type VlaIndex, type VlaRun } from "./vlaApi";

/**
 * Submit a VLA run. The service accepts exactly these fields.
 *
 * - `body`: the run kind and its inputs plus the compute request (`gpu_indices`, `wall_time_s` in seconds).
 *   A finetune names a recipe and optionally one source of demonstrations (a scene recording, physical trials or
 *   world-transfer runs, each with its split); a benchmark names a suite and the checkpoint run it scores
 *   (`parent_id`); a foundation run names `model.stage` as the recipe, the dataset and changed settings.
 * - `revisions`: the research settings revision and the GPU registry revision the operator reviewed. The server
 *   rejects the request when either changed (`X-Dozo-Config`, `X-Dozo-VLA-Config`).
 *
 * Side effects: one POST with the `X-Workcell-Action: train` header. submitRun adds a `request_id` idempotency
 * key that it keeps in sessionStorage for the same account, workspace, revisions and body, so a retry after a
 * lost response sends the same key and the server can return the run it already created. Resolves to the
 * created run; rejects with the server's error message, when the account or workspace changed while the key was
 * prepared, or when the reply does not confirm a `vla-` run ID.
 */
export async function submitVlaRun(
  body: ComputeRequest & ({ kind: "finetune"; recipe: string; scene_run_id?: string; physical_sources?: Array<{family_id:string;trial_id:string;episode_sha256:string;split:"train"|"validation"}>; world_sources?: Array<{family_id:string; world_id:string; run_id:string; split:"train"|"validation"}> } | { kind: "benchmark"; suite: string; parent_id: string } | { kind: "foundation"; recipe: string; dataset_id: string; parameters?: Record<string, string | number> }),
  revisions: { settings: string; vla: string },
): Promise<VlaRun> {
  return submitRun("vla", revisions, body, async key => {
    const response = await fetch(vlaRunsPath, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Workcell-Action": "train",
        "X-Dozo-Config": revisions.settings,
        "X-Dozo-VLA-Config": revisions.vla,
      },
      body: JSON.stringify({...body, request_id: key}),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw new Error(failure?.error || "Submission failed (HTTP " + response.status + ")");
    }
    return response.json();
  });
}

/**
 * Run benchmark dialog (or a recipe-only fine-tune) on the GPU runner. Manage runs opens it with kind
 * "benchmark"; the finetune mode lists recipes that need no scene demonstrations.
 *
 * - `kind`: "benchmark" scores a checkpoint on a suite; "finetune" starts training from a recipe.
 * - `index`: the live GPU registry; the catalog is frozen when the dialog opens, readiness and the busy GPU stay live.
 * - `parent`: the checkpoint run to preselect; an ineligible one shows as "Checkpoint unavailable" and blocks submission.
 * - `suite`: the suite (or recipe) to preselect; ignored when the checkpoint cannot run it.
 * - `revision`: the research settings revision, sent with the submission.
 * - `close`: dismiss without submitting.
 * - `saved`: receives the created run; the caller closes the dialog and selects or announces the run.
 */
export function VlaLaunch({
  kind,
  index,
  parent,
  suite,
  revision,
  close,
  saved,
}: {
  kind: "benchmark" | "finetune";
  index: VlaIndex;
  parent?: string;
  suite?: string;
  revision: string;
  close: () => void;
  saved: (run: VlaRun) => void;
}) {
  const time = useTimeFormat();
  // Freeze catalog and revisions while reviewing a submission. A changed profile is rejected by the service.
  const [opened] = useState(() => ({ index, revision }));
  const training = kind === "finetune";
  const compute = useComputeAllocation(index.execution, training, true, undefined, training ? "training" : "evaluation");
  // Completed non-benchmark runs with saved weights that at least one suite can score.
  const checkpoints = opened.index.runs.filter(
    (r) => r.kind !== "benchmark" && r.state === "completed" && r.has_checkpoint && suitesForRun(opened.index.suites, r).length > 0,
  );
  const [checkpoint, setCheckpoint] = useState(parent || checkpoints[0]?.id || "");
  const options = training ? opened.index.recipes.filter(r => r.input !== "scene_demonstrations") :
    suitesForRun(opened.index.suites, checkpoints.find(r => r.id === checkpoint));
  const [preferred, setOption] = useState(suite || "");
  // The preferred suite or recipe while the chosen checkpoint supports it, else the first option.
  const option = options.find(o => o.id === preferred)?.id || options[0]?.id || "";
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const busyGpu = index.runs.find((r) => r.state === "running" || r.state === "starting");
  // A foundation checkpoint is benchmarked by its own native runtime, so the OpenVLA runtime readiness does not
  // apply; it only waits for a free GPU.
  const native = !training && checkpoints.find(r => r.id === checkpoint)?.kind === "foundation";
  const ready = native ? !busyGpu : index.readiness.ready;
  const canSubmit =
    compute.valid && index.operator &&
    ready &&
    !!option &&
    (training || checkpoints.some((r) => r.id === checkpoint)) &&
    !busy;
  /** Submit once; the button shows "Submitting…" and stays disabled until the request settles. Errors stay in the dialog. */
  async function launch() {
    if (!canSubmit) return;
    setBusy(true);
    fail("");
    try {
      saved(
        await submitVlaRun(
          training
            ? { kind: "finetune", recipe: option, ...compute.request }
            : { kind: "benchmark", suite: option, parent_id: checkpoint, ...compute.request },
          { settings: opened.revision, vla: opened.index.revision },
        ),
      );
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  const field = useId();
  // The GPU field already says when the Simulation Computer has no CUDA GPU. Name the other conditions once.
  const readiness = index.readiness.issues && index.readiness.messages
    ? index.readiness.messages.filter((_, i) => !(compute.noGpu && index.readiness.issues![i] === "gpu_undetected")).join(" ")
    : index.readiness.message;
  const title = training ? "Fine-tune OpenVLA" : "Run task benchmark";
  return (
    <Dialog
      open
      onClose={close}
      title={title}
      icon={training ? "curve" : "gauge"}
      footer={
        <>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          {/* The disabled title names the first unmet condition, in the order canSubmit checks them. */}
          <button type="submit" form="vla-launch" className="btn primary" disabled={!canSubmit}
            title={canSubmit || busy ? undefined : !index.operator ? "Requires workspace edit access."
              : !ready ? (native ? "Wait for the running GPU job to finish." : readiness || "The Simulation Computer is not ready.")
              : !option ? (training ? "Choose a recipe." : "Choose a suite.") : !compute.valid ? "Check the compute settings." : "Choose a checkpoint."}>
            {busy ? <Icon name="running" size={14} stroke={2} /> : <Icon name="play" size={14} stroke={2} />}
            {busy ? "Submitting…" : training ? "Start fine-tuning" : "Start benchmark"}
          </button>
        </>
      }
    >
      <form
        id="vla-launch"
        className="tl-form"
        onSubmit={(e) => {
          e.preventDefault();
          void launch();
        }}
      >
        <div className="field">
          <label htmlFor={field + "-option"}>{training ? "Training recipe" : "Benchmark suite"}</label>
          <Select
            id={field + "-option"}
            className="input"
            aria-describedby={field + "-about"}
            value={option}
            onValueChange={setOption}
          >
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </Select>
          <span className="label" id={field + "-about"}>
            {options.find((o) => o.id === option)?.description}
          </span>
        </div>
        {!training && (
          <label className="field">
            <span>Fine-tuned checkpoint</span>
            <Select className="input" value={checkpoint} onValueChange={setCheckpoint}>
              {checkpoint && !checkpoints.some((r) => r.id === checkpoint) && (
                <option value={checkpoint}>Checkpoint unavailable · {checkpoint}</option>
              )}
              {!checkpoints.length && !checkpoint && <option value="">No completed checkpoints</option>}
              {checkpoints.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label} · {r.id.slice(-6)} · {time(r.created_at)}
                </option>
              ))}
            </Select>
          </label>
        )}
        {compute.controls}
        {!index.operator && <Banner tone="info" icon="lock">Read-only access. A workspace editor can start GPU runs.</Banner>}
        {!native && !index.readiness.ready && readiness && <Banner tone="warn">{readiness}</Banner>}
        {busyGpu && (native || index.readiness.ready) && (
          <Banner tone="info">
            {busyGpu.label} · {busyGpu.id.slice(-6)} is using the GPU. The runner may decline this run until it finishes.
          </Banner>
        )}
        {error && <Banner tone="danger">{error}</Banner>}
      </form>
    </Dialog>
  );
}
