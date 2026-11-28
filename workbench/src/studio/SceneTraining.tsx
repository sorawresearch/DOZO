import { useState } from "react";
import { useComputeAllocation } from "../research/ComputeAllocation";
import { usePoll } from "../data";
import { site } from "../site";
import { Banner, Icon, StatusBadge } from "../ui";
import { Select } from "../ui/Select";
import { recordHref } from "../research/api";
import { submitVlaRun } from "../research/VlaLaunch";
import { vlaPath, vlaRunsPath, type VlaDetail, type VlaIndex, type VlaRun } from "../research/vlaApi";
import { liveRun, sceneApi, sceneRequest, type SceneRun } from "./sceneApi";

function isRecording(r: SceneRun) {
  return r.mode === "demonstrate" && r.state === "completed" && Boolean(r.demonstrations);
}

export function SceneTraining({
  sceneId,
  runs,
  selected,
  operator,
  draft,
  archived,
  selectRun,
  testCheckpoint,
}: {
  sceneId: string;
  runs: SceneRun[];
  selected: SceneRun | null;
  operator: boolean;
  draft: boolean;
  archived: boolean;
  selectRun: (id: string) => void;
  testCheckpoint: (id: string) => void;
}) {
  const [requested, choose] = useState(""),
    [submitting, submit] = useState(false),
    [error, fail] = useState("");
  const [newJob, setNewJob] = useState<{ source: string; run: VlaRun } | null>(null);
  const [tick, refresh] = useState(0);
  const recordings = runs.filter((r) => r.scene_id === sceneId && isRecording(r));
  if (selected && isRecording(selected) && !recordings.some((r) => r.id === selected.id))
    recordings.unshift(selected);
  const source = requested
    ? recordings.find((r) => r.id === requested)
    : selected && isRecording(selected)
      ? selected
      : recordings[0];
  const id = source?.id;
  const viewedEpisodes = id && selected?.id === id ? selected.episodes : undefined;
  const info = usePoll<SceneRun>(
    id && !viewedEpisodes ? sceneApi + "/runs/" + id : null,
    site.ui.tasks_poll_ms,
    0,
    false,
  );
  const episodes = viewedEpisodes ?? info.data?.episodes;
  const index = usePoll<VlaIndex>(id ? vlaPath : null, site.ui.tasks_poll_ms, tick);
  const recipes = index.data?.recipes.filter((r) => r.input === "scene_demonstrations") ?? [];
  const [requestedRecipe, setRecipe] = useState("");
  const recipe = recipes.find((r) => r.id === requestedRecipe) ?? recipes[0];
  const compute = useComputeAllocation(index.data?.execution, recipe?.multi_gpu ?? true);
  const fits = index.data?.runs.filter((r) => r.kind === "finetune" && r.scene_input?.run_id === id) ?? [];
  if (newJob && newJob.source === id && !fits.some((r) => r.id === newJob.run.id)) fits.unshift(newJob.run);
  const running = fits.find((r) => r.state === "running" || r.state === "starting");
  const worker = usePoll<VlaDetail>(running ? vlaRunsPath + "/" + running.id : null, site.ui.run_poll_ms);
  const lastStep = worker.data?.history?.at(-1);
  const eligibleSplits =
    episodes?.some((e) => e.split === "train" && e.frames > 0) &&
    episodes.some((e) => e.split === "validation" && e.frames > 0);
  const activeGpu =
    index.data?.runs.some((r) => r.state === "running" || r.state === "starting") || runs.some(liveRun);
  let hold = "";
  if (archived) hold = "Restore the scene file before starting training.";
  else if (draft || !sceneId) hold = "Save the scene before choosing its demonstrations.";
  else if (!source) hold = "Run Record robot demonstrations to create training data for this scene revision.";
  else if (!operator || (index.data && !index.data.operator))
    hold = "Workspace editor access is required to start training.";
  else if (info.error || index.error) hold = info.error || index.error;
  else if (info.data && !episodes)
    hold = "The recording's episode index is unavailable. Record a new demonstration.";
  else if (!episodes || !index.data) hold = "Checking the recording and training environment…";
  else if (!eligibleSplits) hold = "This recording needs nonempty training and validation episodes.";
  else if (!recipe) hold = "No training recipe is registered for scene demonstrations.";
  else if (!index.data.readiness.ready || recipe.readiness?.ready === false)
    hold = recipe.readiness?.ready === false ? recipe.readiness.message : index.data.readiness.message;
  else if (!compute.valid) hold = "Review GPU allocation and the wall time limit.";
  else if (activeGpu || running)
    hold = "The GPU is running an experiment. Training will be available when it finishes.";

  async function train() {
    if (hold || submitting || !id || !recipe || !index.data) return;
    submit(true);
    fail("");
    try {
      const settings = await sceneRequest<{ revision: string }>("/api/research/config");
      const run = await submitVlaRun(
        { kind: "finetune", recipe: recipe.id, scene_run_id: id, ...compute.request },
        { settings: settings.revision, vla: index.data.revision },
      );
      setNewJob({ source: id, run });
      refresh((t) => t + 1);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      submit(false);
    }
  }
  return (
    <section className="studio-training" aria-label="Train from demonstrations">
      <h3>Train from demonstrations</h3>
      {recordings.length > 0 && (
        <label className="field">
          <span>Demonstration recording</span>
          <Select
            aria-label="Demonstration recording"
            value={id ?? ""}
            onValueChange={(value) => {
              choose(value);
              fail("");
            }}
          >
            {recordings.map((r) => (
              <option key={r.id} value={r.id}>
                {new Date(r.created_at * 1000).toLocaleString()} ·{" "}
                {r.engine === "isaac" ? "Isaac Sim" : "MuJoCo"} · {r.id.slice(-6)}
              </option>
            ))}
          </Select>
        </label>
      )}
      {id && episodes && (
        <p className="studio-data-split">
          {["train", "validation"].map((split) => {
            const matches = episodes.filter((e) => e.split === split);
            return (
              <span key={split}>
                <strong>{matches.reduce((total, e) => total + e.frames, 0)} frames</strong> ·{" "}
                {split === "train" ? "training" : "validation"} · {matches.length}{" "}
                {matches.length === 1 ? "episode" : "episodes"}
              </span>
            );
          })}
        </p>
      )}
      {id && recipes.length > 1 && (
        <label className="field">
          <span>Training recipe</span>
          <Select aria-label="Scene training recipe" value={recipe?.id ?? ""} onValueChange={setRecipe}>
            {recipes.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </Select>
        </label>
      )}
      {id && compute.controls}
      <div className="studio-runlinks">
        <button
          type="button"
          className="btn primary sm"
          disabled={Boolean(hold) || submitting}
          onClick={train}
        >
          <Icon name={submitting ? "running" : "curve"} />
          {submitting ? "Submitting…" : recipe?.policy_id && recipe.policy_id !== "openvla" ? "Fine-tune selected policy" : "Fine-tune OpenVLA"}
        </button>
        {id && selected?.id !== id && (
          <button className="btn sm" onClick={() => selectRun(id)}>
            View recording
          </button>
        )}
      </div>
      {hold && <p className="label">{hold}</p>}
      {error && <Banner tone="danger">{error}</Banner>}
      {worker.error && <Banner tone="warn">{worker.error}</Banner>}
      {fits.map((fit) => (
        <div key={fit.id} className="studio-fit">
          <StatusBadge status={worker.data?.id === fit.id ? worker.data.state : fit.state} />
          <a href={recordHref("training", { job: fit.id })} target="_top">
            Open training run · {fit.id.slice(-6)}
          </a>
          {lastStep && worker.data?.id === fit.id && (
            <span className="label">
              Optimizer step {lastStep.step}
              {typeof lastStep.train_loss === "number" && " · Loss " + lastStep.train_loss.toFixed(3)}
            </span>
          )}
          {fit.has_checkpoint && !fit.checkpoint_card?.trashed && fit.state === "completed" && (
            <button className="btn sm" onClick={() => testCheckpoint(fit.id)}>
              Test this checkpoint <Icon name="arrow-right" size={13} />
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
