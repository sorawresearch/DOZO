// Every page of the workbench, where it is served from, and where it sits in the navigation.
// Source: design/prototype/Sidebar.dc.html.
import type { IconName } from "./ui/Icon";

export type RouteId =
  | "spatial"
  | "depth"
  | "hardware"
  | "simulation"
  | "integrations"
  | "runs"
  | "studies"
  | "rsi"
  | "compute"
  | "data"
  | "annotation"
  | "augmentation"
  | "training"
  | "foundation"
  | "metrics"
  | "jobs"
  | "benchmarks"
  | "compare"
  | "arena"
  | "checkpoints"
  | "access"
  | "notifications"
  | "handbook"
  | "assistant"
  | "settings";

export type Route = {
  id: RouteId;
  label: string;
  icon: IconName;
  group: string;
  hash: string;
  /** Training sub-view carried in the `view` query parameter. */
  view?: string;
};

export const routes: Route[] = [
  { id: "spatial", label: "Spatial", icon: "spatial", group: "Workcell", hash: "spatial" },
  { id: "depth", label: "Depth camera", icon: "depth", group: "Workcell", hash: "depth" },
  { id: "hardware", label: "Hardware", icon: "arm", group: "Workcell", hash: "hardware" },
  { id: "simulation", label: "Simulation", icon: "sim", group: "Experiments", hash: "simulation" },
  { id: "integrations", label: "Integrations", icon: "branch", group: "Experiments", hash: "integrations" },
  { id: "runs", label: "Run history", icon: "history", group: "Experiments", hash: "runs" },
  { id: "studies", label: "Studies", icon: "flow", group: "Experiments", hash: "studies" },
  { id: "rsi", label: "RSI", icon: "improve", group: "Experiments", hash: "rsi" },
  { id: "data", label: "Datasets", icon: "data", group: "Data", hash: "data" },
  { id: "annotation", label: "Annotation", icon: "edit", group: "Data", hash: "annotation" },
  { id: "augmentation", label: "Augmentation", icon: "wand", group: "Data", hash: "augmentation" },
  { id: "training", label: "Overview", icon: "curve", group: "Training", hash: "training", view: "overview" },
  { id: "metrics", label: "Metrics", icon: "bars", group: "Training", hash: "training", view: "metrics" },
  { id: "foundation", label: "Foundation models", icon: "layers", group: "Training", hash: "training", view: "foundation" },
  { id: "jobs", label: "Manage runs", icon: "queue", group: "Training", hash: "training", view: "runs" },
  { id: "compute", label: "Compute", icon: "chip", group: "Platform", hash: "compute" },
  { id: "benchmarks", label: "Benchmarks", icon: "gauge", group: "Evaluation", hash: "benchmarks" },
  { id: "compare", label: "Compare", icon: "compare", group: "Evaluation", hash: "compare" },
  { id: "arena", label: "Model arena", icon: "podium", group: "Evaluation", hash: "arena" },
  { id: "checkpoints", label: "Checkpoints", icon: "checkpoint", group: "Evaluation", hash: "checkpoints" },
  { id: "access", label: "Account & access", icon: "lock", group: "", hash: "access" },
  { id: "notifications", label: "Notifications", icon: "bell", group: "", hash: "notifications" },
  { id: "assistant", label: "Research assistant", icon: "bot", group: "Experiments", hash: "assistant" },
  { id: "handbook", label: "User guide", icon: "book", group: "", hash: "handbook" },
  { id: "settings", label: "Settings", icon: "sliders", group: "", hash: "settings" },
];
export const routeById = Object.fromEntries(routes.map((r) => [r.id, r])) as Record<RouteId, Route>;

/** Pages that exist only while a research component is installed, by the component that provides them. */
export const OPTIONAL_ROUTES: Partial<Record<RouteId, "rsi">> = { rsi: "rsi" };

/** Whether a page is part of this installation. Callers pass `site.research_components`; an absent flag means off. */
export function routeAvailable(id: RouteId, components: Partial<Record<string, boolean>> | undefined): boolean {
  const component = OPTIONAL_ROUTES[id];
  return !component || components?.[component] === true;
}

/** The page a URL shows. Training sub-views come from the `view` parameter. */
export function routeFromLocation(hash = location.hash, search = location.search): RouteId | null {
  const name = hash.replace(/^#/, "");
  if (!name) return "spatial";
  if (name === "experiments") return "simulation";
  if (name === "training") {
    const p = new URLSearchParams(search);
    const view = p.get("view");
    if (view === "foundation") return "foundation";
    if (view === "metrics" || ((p.has("chart") || p.has("group")) && !view)) return "metrics";
    if (view === "runs" || (!view && (p.has("job") || p.has("version")))) return "jobs";
    return "training";
  }
  const found = routes.find((r) => r.hash === name && !r.view);
  return found?.id ?? null;
}

/** A link to a page from the current host. */
export function routeHref(id: RouteId) {
  const r = routeById[id];
  return location.pathname + (r.view && r.view !== "overview" ? "?view=" + r.view : "") + "#" + r.hash;
}

/** The main destinations on a phone, in the order of the bottom bar. */
export const phoneTabs: RouteId[] = ["spatial", "runs", "training", "benchmarks", "data"];
