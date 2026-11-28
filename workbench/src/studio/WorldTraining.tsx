import { useRef, useState } from "react";
import { usePoll } from "../data";
import { useComputeAllocation } from "../research/ComputeAllocation";
import { recordHref, timestamp } from "../research/api";
import { submitVlaRun } from "../research/VlaLaunch";
import { type VlaIndex, vlaPath } from "../research/vlaApi";
import { site } from "../site";
import { Banner } from "../ui";
import { Select } from "../ui/Select";
import { liveRun, sceneApi, sceneRequest, type SceneRun } from "./sceneApi";
import { transferPath, worldScene, type Transfer, type WorldSummary } from "./worldTransfer";

export type WorldSource = { family_id: string; world_id: string; run_id: string; split: "train" | "validation" };

export function WorldTraining({
  current,
  families,
  writable,
}: {
  current: Transfer;
  families: WorldSummary[];
  writable: boolean;
}) {
  const [requested, pick] = useState(current.id);
  const [sources, setSources] = useState<WorldSource[]>([]);
  const [choice, choose] = useState(() => new URLSearchParams(location.search).get("sceneRun") ?? ""),
    [split, setSplit] = useState<WorldSource["split"]>("train");
  const [job, setJob] = useState(""),
    [error, fail] = useState(""),
    [busy, setBusy] = useState(false);
  const active = useRef(false);
  const other = usePoll<Transfer>(
    requested !== current.id ? transferPath + "/" + encodeURIComponent(requested) : null,
    site.ui.catalog_poll_ms,
    0,
    false,
  );
  const family = requested === current.id ? current : other.data?.id === requested ? other.data : null;
  const readings = usePoll<{ runs: SceneRun[] }>(sceneApi + "/runs", site.ui.run_poll_ms);
  const index = usePoll<VlaIndex>(vlaPath, site.ui.tasks_poll_ms);
  const recipes = index.data?.recipes.filter((r) => r.input === "scene_demonstrations") ?? [];
  const [requestedRecipe, setRecipe] = useState("");
  const recipe =
    recipes.find((r) => r.id === requestedRecipe) ??
    recipes.find((r) => r.id === "openvla-world-lora") ??
    recipes[0];
  const compute = useComputeAllocation(index.data?.execution, recipe?.multi_gpu ?? true);
  const episodes =
    family?.worlds
      .filter((w) => w.accepted)
      .flatMap((w) =>
        (readings.data?.runs ?? [])
          .filter(
            (r) =>
              r.mode === "demonstrate" &&
              r.state === "completed" &&
              !!r.demonstrations &&
              r.scene_id === worldScene(family, w) &&
              r.task_id === family.task_id &&
              r.world_binding?.family_id === family.id &&
              r.world_binding.world_id === w.id,
          )
          .map((r) => ({ family_id: family.id, world_id: w.id, run_id: r.id })),
      ) ?? [];
  const available = episodes.filter(
    (e) =>
      !sources.some((s) => (s.family_id === e.family_id && s.world_id === e.world_id) || s.run_id === e.run_id),
  );
  const input = available.find((r) => r.run_id === choice) ?? available[0];
  const simulationsActive = readings.data?.runs.some(liveRun);
  const trainingActive = index.data?.runs.some((r) => r.state === "starting" || r.state === "running");
  const savedJobs = index.data?.runs.filter((r) => r.scene_input?.sources?.some((source) => source.family_id === current.id)) ?? [];
  const ready =
    !!index.data?.readiness.ready &&
    !!index.data.operator &&
    !!recipe &&
    recipe.readiness?.ready !== false &&
    compute.valid &&
    writable &&
    !index.error &&
    !index.delayed &&
    !!index.lastRead &&
    !readings.error &&
    !readings.delayed &&
    !!readings.lastRead &&
    !simulationsActive &&
    !trainingActive;
  const hasSplits = sources.some((s) => s.split === "train") && sources.some((s) => s.split === "validation");
  async function train() {
    if (!ready || !hasSplits || active.current || !index.data || !recipe) return;
    active.current = true;
    setBusy(true);
    fail("");
    try {
      const settings = await sceneRequest<{ revision: string }>("/api/research/config");
      const result = await submitVlaRun(
        { kind: "finetune", recipe: recipe.id, world_sources: sources, ...compute.request },
        { settings: settings.revision, vla: index.data.revision },
      );
      setJob(result.id);
      setSources([]);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      active.current = false;
    }
  }
  return (
    <section className="world-evaluation" aria-label="Multi-world training">
      {savedJobs.length > 0 && (
        <details open className="world-job-history">
          <summary>Training runs for this experiment ({savedJobs.length})</summary>
          <ul className="world-sources">
            {savedJobs.map((r) => <li key={r.id}>
              <a href={recordHref("training", { job: r.id })}>{r.label} · {r.id.slice(-8)}</a>
              <span>{r.state}{r.has_checkpoint ? " · Checkpoint saved" : ""} · {timestamp(r.created_at)}</span>
            </li>)}
          </ul>
        </details>
      )}
      <div className="world-fields">
        <label className="field">
          Source family
          <Select
            aria-label="Source family"
            value={requested}
            disabled={busy}
            onValueChange={(v) => {
              pick(v);
              choose("");
            }}
          >
            {families.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name} · {f.id.slice(-8)}
              </option>
            ))}
          </Select>
        </label>
        <label className="field">
          Demonstration
          <Select
            aria-label="World demonstration"
            value={input?.run_id || ""}
            disabled={busy || !available.length}
            onValueChange={choose}
          >
            {!available.length && <option value="">{!family || !readings.data ? "Loading recordings…" : "No eligible recordings"}</option>}
            {available.map((s) => (
              <option key={s.world_id + s.run_id} value={s.run_id}>
                {s.world_id} · {s.run_id.slice(-8)}
              </option>
            ))}
          </Select>
        </label>
        <label className="field">
          Split
          <Select
            aria-label="World split"
            value={split}
            onValueChange={(v) => setSplit(v as typeof split)}
            disabled={busy}
          >
            <option value="train">Training</option>
            <option value="validation">Validation</option>
          </Select>
        </label>
      </div>
      <button
        className="btn sm"
        disabled={!input || busy || !writable}
        onClick={() => {
          if (!input) return;
          setSources([...sources, { ...input, split }]);
          if (!sources.length && split === "train") setSplit("validation");
        }}
      >
        Add recording
      </button>
      {sources.length > 0 && (
        <ul className="world-sources">
          {sources.map((s) => (
            <li key={s.run_id}>
              <span>
                {families.find((f) => f.id === s.family_id)?.name || s.family_id} · {s.world_id} · {s.split}{" "}
                <code>{s.run_id.slice(-8)}</code>
              </span>
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => setSources(sources.filter((other) => s.run_id !== other.run_id))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {!hasSplits && (
        <p className="label">{readings.data && family && !episodes.length
          ? "In Worlds, open a scene and record robot demonstrations. Repeat on a second layout. The completed recordings appear here."
          : "Add at least one layout to Training and a different layout to Validation. Keep another layout for evaluation."}</p>
      )}
      <label className="field">
        Training recipe
        <Select
          aria-label="World training recipe"
          value={recipe?.id ?? ""}
          onValueChange={setRecipe}
          disabled={busy || !recipes.length}
        >
          {!recipes.length && <option value="">No scene training recipe</option>}
          {recipes.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label || r.id}
            </option>
          ))}
        </Select>
      </label>
      {compute.controls}
      {(!recipe || !ready) && (
        <p className="label">
          {!index.data || !readings.data ? "Checking training availability…"
            : simulationsActive ? "A simulation is using the runner. Submit training when it finishes."
            : trainingActive ? "A training job is active. Wait for it to finish before submitting another."
            : !index.data.operator ? "A workspace editor can submit training runs."
            : !index.data.readiness.ready ? index.data.readiness.message
            : !recipe ? "No scene training recipe is available on this host."
            : recipe.readiness?.ready === false ? recipe.readiness.message
            : !compute.valid ? "Select an available GPU and a valid wall time."
            : "Waiting for current runner and experiment status…"}
        </p>
      )}
      {(error || index.error || readings.error || other.error) && (
        <Banner tone="warn">{error || index.error || readings.error || other.error}</Banner>
      )}
      <button className="btn primary" disabled={!ready || !hasSplits || busy} onClick={train}>
        {busy ? "Submitting…" : recipe?.policy_id && recipe.policy_id !== "openvla" ? "Train selected policy on these worlds" : "Train OpenVLA on selected worlds"}
      </button>
      {job && !index.unavailable && !savedJobs.some((r) => r.id === job) && (
        <a href={recordHref("training", { job })} target="_top">
          Open training run · {job.slice(-8)}
        </a>
      )}
    </section>
  );
}
