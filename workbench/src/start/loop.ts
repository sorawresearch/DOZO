// What this workspace already has, and a suggested next step for someone who follows the loop in order.
import { routeHref } from "../routes";
import { demonstrationHref, studioHref } from "../studio/sceneApi";

export type AreaId = "simulate" | "data" | "train" | "evaluate";
/** done and todo are read counts; off means this installation cannot do it. */
export type AreaState = "done" | "todo" | "checking" | "unavailable" | "off";
export type Area = { id: AreaId; title: string; state: AreaState; detail: string; href: string };
export type NextStep = { label: string; why: string; href: string };
/** For each count, `undefined` means it is still loading and `null` means the read failed. */
export type Count = number | null | undefined;
/** policies counts the checkpoints Benchmarks and Compare accept: fine-tuned policies, not state-dynamics models. */
export type LoopInput = {
  runs: Count; sceneRuns: Count; versions: Count; checkpoints: Count; policies: Count; evaluated: Count;
  hasDemonstrations: boolean; latestScene?: string;
  studio: boolean; editor: boolean; latestVersion?: string;
};

const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);

function counted(value: Count, done: (n: number) => string, todo: string): Pick<Area, "state" | "detail"> {
  if (value === undefined) return { state: "checking", detail: "Checking…" };
  if (value === null) return { state: "unavailable", detail: "Could not be read." };
  return value > 0 ? { state: "done", detail: done(value) } : { state: "todo", detail: todo };
}

export function workspace(input: LoopInput): { areas: Area[]; next: NextStep | null } {
  const { runs, sceneRuns } = input;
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

  const furthest = areas.map(area => area.state === "done").lastIndexOf(true);
  // Scene demonstrations train directly. Other completed scene runs only count towards history.
  const fromScene = furthest === 0 && input.hasDemonstrations;
  const record = furthest === 0 && runs === 0 && !fromScene;
  const target = record ? simulate : fromScene ? train : areas[furthest + 1];
  const policies = input.policies ?? 0;
  const policyLaunch = location.pathname + "?view=runs&launch=" + (input.hasDemonstrations ? "scene" : "new") + "#training";
  const launch = input.latestVersion ? location.pathname + "?version=" + encodeURIComponent(input.latestVersion) + "#training" : policyLaunch;
  const steps: Record<AreaId, [string, string, string, string]> = {
    simulate: record
      ? ["Record demonstrations", "A physics preview checks the scene. Save a scene with a robot and run Demonstrations to record training episodes.",
        demonstrationHref(input.latestScene), "Scene editor"]
      : ["Run a scene", "Place a robot and objects in the scene editor. Save the scene and run Preview to check the layout.",
        studioHref(), "Simulation"],
    data: ["Build a dataset", "Choose eligible simulation runs in Datasets to build a version for numerical training.",
      routeHref("data"), "Datasets"],
    train: ["Start a training run", fromScene
      ? "Choose a completed Scene Studio demonstration to train a policy directly on its recorded episodes."
      : "Train a state-dynamics model on your newest numerical dataset version.", launch, "Manage runs"],
    evaluate: policies ? ["Evaluate a checkpoint", `You have ${plural(policies, "fine-tuned policy", "fine-tuned policies")} and no benchmark result yet.`,
      routeHref("benchmarks"), "Benchmarks"]
      : ["Compare in Metrics", `Your ${train.detail.toLowerCase()} ${input.checkpoints === 1 ? "is a state-dynamics model. Read its" : "are state-dynamics models. Compare their"} `
        + "curves in Metrics and test predictions from Checkpoints. Benchmarks score fine-tuned policies, which train on a GPU worker.",
        routeHref("metrics"), "Metrics"],
  };
  const [label, why, href, page] = target ? steps[target.id] : policies >= 2
    ? ["Compare checkpoints", "Every stage has a result. Compare checkpoints to choose what to test next.", routeHref("compare"), "Compare"]
    : ["Fine-tune another policy", "Every stage has a result. Compare needs a second fine-tuned policy to set against this one.", policyLaunch, "Manage runs"];
  return { areas, next: { href, ...(input.editor ? { label, why } : { label: "Open " + page, why: why + " An editor of this workspace can start this step." }) } };
}
