// What this workspace already has, and a suggested next step for someone who follows the loop in order:
// simulate, build a dataset, train, evaluate. Pure functions over counts; it reads nothing itself. reads.ts turns
// the shared Home reads into a LoopInput, and the Next step and This workspace widgets on Home draw the result.
import { routeHref } from "../routes";
import { demonstrationHref, studioHref } from "../studio/sceneApi";
import { plural } from "../ui/plural";

/** The four stages of the loop, in order. */
export type AreaId = "simulate" | "data" | "train" | "evaluate";
/** done and todo are read counts (done: at least one record, todo: none); checking is still loading; unavailable
 *  means the read failed; off means this installation cannot do it (the MuJoCo Studio component is not installed). */
export type AreaState = "done" | "todo" | "checking" | "unavailable" | "off";
/** One stage as Home shows it: `title` names the page `href` opens, and `detail` is a short sentence with the count
 *  (built with `plural()`) or the reason there is none. */
export type Area = { id: AreaId; title: string; state: AreaState; detail: string; href: string };
/** The suggested step: the button `label`, the sentence `why` that explains it, and the in-app `href` it opens. */
export type NextStep = { label: string; why: string; href: string };
/** For each count, `undefined` means it is still loading and `null` means the read failed. */
export type Count = number | null | undefined;
/**
 * What the loop needs from the workspace's reads (built by `loopInput` in reads.ts).
 * - `runs`: simulation runs in Run history. `sceneRuns`: completed Scene editor runs (scene recordings).
 * - `versions`: dataset versions. `checkpoints`: checkpoints outside Trash.
 * - `policies` counts the checkpoints Benchmarks and Compare accept: fine-tuned policies, not state-dynamics models.
 * - `evaluated`: checkpoints outside Trash with at least one benchmark result.
 * - `hasDemonstrations`: a completed demonstration recording can train a policy directly.
 * - `latestScene`: the scene of the first completed scene recording the list returns, for the demonstration link.
 * - `studio`: the MuJoCo Studio component is installed. `editor`: this account may start work in the workspace,
 *   so the step is offered as an action rather than as "Open <page>".
 * - `latestVersion`: the newest dataset version's ID, preselected when the step starts a training run.
 */
export type LoopInput = {
  runs: Count; sceneRuns: Count; versions: Count; checkpoints: Count; policies: Count; evaluated: Count;
  hasDemonstrations: boolean; latestScene?: string;
  studio: boolean; editor: boolean; latestVersion?: string;
};

/** The state and detail of a stage from one count: loading, unreadable, at least one (done) or none (todo). */
function counted(value: Count, done: (n: number) => string, todo: string): Pick<Area, "state" | "detail"> {
  if (value === undefined) return { state: "checking", detail: "Checking…" };
  if (value === null) return { state: "unavailable", detail: "Could not be read." };
  return value > 0 ? { state: "done", detail: done(value) } : { state: "todo", detail: todo };
}

/**
 * The four stages of this workspace and the step to suggest next.
 *
 * `next` is null while any stage is still loading, could not be read or is not installed, so no suggestion rests on
 * part of the workspace. Otherwise the target is the stage after the furthest one that has a record, with two
 * shortcuts when only Simulation has one: a training-ready scene recording goes straight to training, and scene
 * recordings without a simulation run or a demonstration ask for demonstrations. Once Benchmarks has a result, it
 * suggests comparing (two or more policies) or fine-tuning another policy.
 *
 * Pure apart from reading `location` for the in-app links. For an account that cannot start work
 * (`editor` false) the label becomes "Open <page>" and the sentence says an editor can start the step.
 */
export function workspace(input: LoopInput): { areas: Area[]; next: NextStep | null } {
  const { runs, sceneRuns } = input;
  // Simulation counts both kinds of run: unknown while either loads, unreadable when either failed.
  const simulated: Count = typeof runs === "number" && typeof sceneRuns === "number" ? runs + sceneRuns
    : runs === undefined || sceneRuns === undefined ? undefined : null;
  const simulate: Area = {
    id: "simulate", title: "Runs", href: routeHref("runs"),
    ...(!input.studio ? { state: "off" as const, detail: "Needs the MuJoCo Studio component." }
      : counted(simulated, () => [!!runs && plural(runs, "run"), !!sceneRuns && plural(sceneRuns, "scene recording")]
        .filter(Boolean).join(" · "), "No runs yet.")),
  };
  const data: Area = { id: "data", title: "Datasets", href: routeHref("data"),
    ...counted(input.versions, n => plural(n, "dataset version"), "No dataset yet.") };
  const train: Area = { id: "train", title: "Checkpoints", href: routeHref("checkpoints"),
    ...counted(input.checkpoints, n => plural(n, "checkpoint"), "No checkpoint yet.") };
  const evaluate: Area = { id: "evaluate", title: "Benchmarks", href: routeHref("benchmarks"),
    ...counted(input.evaluated, n => plural(n, "evaluated checkpoint"), "No benchmark result yet.") };
  const areas = [simulate, data, train, evaluate];
  if (areas.some(area => area.state !== "done" && area.state !== "todo")) return { areas, next: null };

  // The last stage with a record, or -1 for an empty workspace (which then starts at Simulation).
  const furthest = areas.map(area => area.state === "done").lastIndexOf(true);
  // Scene demonstrations train directly. Other completed scene runs only count toward history.
  const fromScene = furthest === 0 && input.hasDemonstrations;
  // Only scene recordings so far, none of them a training-ready demonstration: suggest recording demonstrations.
  const record = furthest === 0 && runs === 0 && !fromScene;
  const target = record ? simulate : fromScene ? train : areas[furthest + 1];
  const policies = input.policies ?? 0;
  // Manage runs with the launch form open: from a scene demonstration when one exists, else a new run.
  const policyLaunch = location.pathname + "?view=runs&launch=" + (input.hasDemonstrations ? "scene" : "new") + "#training";
  const launch = input.latestVersion ? location.pathname + "?version=" + encodeURIComponent(input.latestVersion) + "#training" : policyLaunch;
  // Per target stage: [action label, why, href, page name for the "Open <page>" label of a viewer].
  const steps: Record<AreaId, [string, string, string, string]> = {
    simulate: record
      ? ["Record demonstrations", "A physics preview checks the scene. Save a scene with a robot and run Demonstrations to record training episodes.",
        demonstrationHref(input.latestScene), "Scene editor"]
      : ["Run a scene", "Place a robot and objects in the scene editor. Save the scene and run Preview to check the layout.",
        studioHref(), "Simulation"],
    data: ["Build a dataset", "Choose eligible simulation runs in Datasets to build a version for numerical training.",
      routeHref("data"), "Datasets"],
    train: ["Start a training run", fromScene
      ? "Choose a completed Scene editor demonstration to train a policy directly on its recorded episodes."
      : "Train a state-dynamics model on your newest numerical dataset version.", launch, "Manage runs"],
    // Without a fine-tuned policy every checkpoint is a state-dynamics model, which Benchmarks cannot score.
    evaluate: policies ? ["Evaluate a checkpoint", `You have ${plural(policies, "fine-tuned policy", "fine-tuned policies")} and no benchmark result yet.`,
      routeHref("benchmarks"), "Benchmarks"]
      : ["Compare in Metrics", `Your ${train.detail.toLowerCase()} ${input.checkpoints === 1 ? "is a state-dynamics model. Read its" : "are state-dynamics models. Compare their"} `
        + "curves in Metrics and test predictions from Checkpoints. Benchmarks score fine-tuned policies, which train on a GPU worker.",
        routeHref("metrics"), "Metrics"],
  };
  // Benchmarks has a result, so there is no next stage: compare, or train another policy.
  const [label, why, href, page] = target ? steps[target.id] : policies >= 2
    ? ["Compare checkpoints", "You have multiple policies. Compare their benchmark results to choose what to test next.", routeHref("compare"), "Compare"]
    : ["Fine-tune another policy", "You have a benchmark result. Train a second policy to compare the two.", policyLaunch, "Manage runs"];
  return { areas, next: { href, ...(input.editor ? { label, why } : { label: "Open " + page, why: why + " An editor of this workspace can start this step." }) } };
}
