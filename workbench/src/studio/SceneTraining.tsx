// "Train from demonstrations" section under the Scene editor's simulation panel (SceneRuns).
// It picks a completed demonstration recording of this scene, shows its training and validation split, and
// submits a fine-tune training run (POST /api/training/vla/runs through submitVlaRun, pinned to the site
// settings revision from GET /api/research/config and the VLA index revision). It reads GET /api/training/vla
// for recipes, readiness and runs, the recording's episodes from GET /api/scenes/runs/{id}, and the progress
// of a running fine-tune from GET /api/training/vla/runs/{id}. A finished checkpoint can be handed back to
// the panel for a policy test.
import { useState } from "react";
import { useComputeAllocation } from "../research/ComputeAllocation";
import { usePoll } from "../data";
import { site } from "../site";
import { useToast, Banner, Icon, StatusBadge, useTimeFormat } from "../ui";
import { Select } from "../ui/Select";
import { recordHref } from "../research/api";
import { submitVlaRun } from "../research/VlaLaunch";
import { vlaPath, vlaRunsPath, type VlaDetail, type VlaIndex, type VlaRun } from "../research/vlaApi";
import { liveRun, sceneApi, sceneRequest, type SceneRun } from "./sceneApi";
import { plural } from "../ui/plural";

// A completed demonstration run with a manifest: usable as training data.
function isRecording(r: SceneRun) {
  return r.mode === "demonstrate" && r.state === "completed" && Boolean(r.demonstrations);
}

/**
 * Fine-tune a scene policy from one of the scene's demonstration recordings.
 *
 * The Fine-tune button stays disabled with the first blocking reason as its title and the label under it:
 * an archived or unsaved scene, no recording, missing editor access, a read error, a recording without
 * nonempty training and validation episodes, no scene recipe, an unready trainer, an invalid GPU allocation,
 * or a busy GPU (any running training run or live scene run).
 *
 * @param props.sceneId The saved scene revision ID, or "" for a draft.
 * @param props.runs The workspace's scene runs from the panel's list read.
 * @param props.selected The run shown in the panel; when it is a recording it is the default source.
 * @param props.operator True when the user can edit the workspace.
 * @param props.draft True when the editor holds unsaved changes.
 * @param props.archived True when the scene file is in Trash.
 * @param props.selectRun Shows a recording in the panel (View recording).
 * @param props.testCheckpoint Called with a finished fine-tune's run ID to start a policy test with it.
 */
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
    [submitting, submit] = useState(false);
  const toast = useToast();
  const time = useTimeFormat();
  const [newJob, setNewJob] = useState<{ source: string; run: VlaRun } | null>(null);
  const [tick, refresh] = useState(0);
  const recordings = runs.filter((r) => r.scene_id === sceneId && isRecording(r));
  // The run on screen may be newer than the polled list.
  if (selected && isRecording(selected) && !recordings.some((r) => r.id === selected.id))
    recordings.unshift(selected);
  // The explicitly chosen recording, else the one on screen, else the newest.
  const source = requested
    ? recordings.find((r) => r.id === requested)
    : selected && isRecording(selected)
      ? selected
      : recordings[0];
  const id = source?.id;
  // Reuse the episodes of the run on screen; otherwise read the recording once (live = false).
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
  // Fine-tunes of this recording. A just-submitted one is shown until the index lists it.
  const fits = index.data?.runs.filter((r) => r.kind === "finetune" && r.scene_input?.run_id === id) ?? [];
  if (newJob && newJob.source === id && !fits.some((r) => r.id === newJob.run.id)) fits.unshift(newJob.run);
  const running = fits.find((r) => r.state === "running" || r.state === "starting");
  const worker = usePoll<VlaDetail>(running ? vlaRunsPath + "/" + running.id : null, site.ui.run_poll_ms);
  const lastStep = worker.data?.history?.at(-1);
  // Training needs at least one nonempty episode in each of the train and validation splits.
  const eligibleSplits =
    episodes?.some((e) => e.split === "train" && e.frames > 0) &&
    episodes.some((e) => e.split === "validation" && e.frames > 0);
  // Any running training run or live scene run is taken to hold the GPU, so training waits for it.
  const activeGpu =
    index.data?.runs.some((r) => r.state === "running" || r.state === "starting") || runs.some(liveRun);
  // The first reason training cannot start, or "".
  let hold = "";
  if (archived) hold = "Restore the scene file before starting training.";
  else if (draft || !sceneId) hold = "Save the scene before choosing its demonstrations.";
  else if (!source) hold = "Run Demonstrations on this scene revision to create its training data.";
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

  // Submit the fine-tune. The request carries the site settings revision read just before the write and the
  // VLA index revision the form was built from, so the server can reject a launch against changed settings.
  // Errors go to a toast.
  async function train() {
    if (hold || submitting || !id || !recipe || !index.data) return;
    submit(true);
    try {
      const settings = await sceneRequest<{ revision: string }>("/api/research/config");
      const run = await submitVlaRun(
        { kind: "finetune", recipe: recipe.id, scene_run_id: id, ...compute.request },
        { settings: settings.revision, vla: index.data.revision },
      );
      setNewJob({ source: id, run });
      refresh((t) => t + 1);
    } catch (e) {
      toast({ tone: "danger", title: e instanceof Error ? e.message : String(e) });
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
            }}
          >
            {recordings.map((r) => (
              <option key={r.id} value={r.id}>
                {time(r.created_at)} ·{" "}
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
                <strong>{plural(matches.reduce((total, e) => total + e.frames, 0), "frame")}</strong> ·{" "}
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
          title={hold || undefined}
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
