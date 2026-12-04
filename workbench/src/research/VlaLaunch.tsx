import { submitRun } from "../runSubmission";
import { Select } from "../ui/Select";
import { useComputeAllocation, type ComputeRequest } from "./ComputeAllocation";
import { useId, useState } from "react";
import { Banner, Dialog, Icon } from "../ui";
import { utcLabel } from "./trainingMetricSeries";
import { suitesForRun, vlaRunsPath, type VlaIndex, type VlaRun } from "./vlaApi";

/** Submit a VLA run. The service accepts exactly these fields. */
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

/** Run benchmark dialog (or a recipe-only fine-tune) on the GPU runner. */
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
  // Freeze catalog and revisions while reviewing a submission. A changed profile is rejected by the service.
  const [opened] = useState(() => ({ index, revision }));
  const training = kind === "finetune";
  const compute = useComputeAllocation(index.execution, training);
  const checkpoints = opened.index.runs.filter(
    (r) => r.kind !== "benchmark" && r.state === "completed" && r.has_checkpoint && suitesForRun(opened.index.suites, r).length > 0,
  );
  const [checkpoint, setCheckpoint] = useState(parent || checkpoints[0]?.id || "");
  const options = training ? opened.index.recipes.filter(r => r.input !== "scene_demonstrations") :
    suitesForRun(opened.index.suites, checkpoints.find(r => r.id === checkpoint));
  const [preferred, setOption] = useState(suite || "");
  const option = options.find(o => o.id === preferred)?.id || options[0]?.id || "";
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const busyGpu = index.runs.find((r) => r.state === "running" || r.state === "starting");
  const native = !training && checkpoints.find(r => r.id === checkpoint)?.kind === "foundation";
  const ready = native ? !busyGpu : index.readiness.ready;
  const canSubmit =
    compute.valid && index.operator &&
    ready &&
    !!option &&
    (training || checkpoints.some((r) => r.id === checkpoint)) &&
    !busy;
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
          <button type="submit" form="vla-launch" className="btn primary" disabled={!canSubmit}>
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
                  {r.label} · {r.id.slice(-6)} · {utcLabel(r.created_at)} UTC
                </option>
              ))}
            </Select>
          </label>
        )}
        {compute.controls}
        {!index.operator && <Banner tone="info" icon="lock">Read-only access. A workspace editor can start GPU runs.</Banner>}
        {!native && !index.readiness.ready && <Banner tone="warn">{index.readiness.message}</Banner>}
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
