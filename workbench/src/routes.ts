// Every page of the workbench, where it is served from, and where it sits in the navigation.
// Source: design/prototype/Sidebar.dc.html.
import type { IconName } from "./ui/Icon";

export type RouteId =
  | "home"
  | "transfer"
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
  | "start"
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
  /** Query that, with the hash, opens a tool inside another page. */
  query?: string;
};

export const routes: Route[] = [
  { id: "home", label: "Home", icon: "home", group: "", hash: "home" },
  { id: "simulation", label: "Simulation", icon: "sim", group: "Simulation", hash: "simulation" },
  { id: "runs", label: "Run history", icon: "history", group: "Simulation", hash: "runs" },
  { id: "data", label: "Datasets", icon: "data", group: "Data", hash: "data" },
  { id: "annotation", label: "Annotation", icon: "edit", group: "Data", hash: "annotation" },
  { id: "augmentation", label: "Augmentation", icon: "wand", group: "Data", hash: "augmentation" },
  { id: "training", label: "Overview", icon: "curve", group: "Training", hash: "training", view: "overview" },
  { id: "metrics", label: "Metrics", icon: "bars", group: "Training", hash: "training", view: "metrics" },
  { id: "jobs", label: "Manage runs", icon: "queue", group: "Training", hash: "training", view: "runs" },
  { id: "foundation", label: "Foundation models", icon: "layers", group: "Training", hash: "training", view: "foundation" },
  { id: "benchmarks", label: "Benchmarks", icon: "gauge", group: "Evaluation", hash: "benchmarks" },
  { id: "checkpoints", label: "Checkpoints", icon: "checkpoint", group: "Evaluation", hash: "checkpoints" },
  { id: "compare", label: "Compare", icon: "compare", group: "Evaluation", hash: "compare" },
  { id: "arena", label: "Model arena", icon: "podium", group: "Evaluation", hash: "arena" },
  { id: "spatial", label: "Spatial", icon: "spatial", group: "Workcell", hash: "spatial" },
  { id: "depth", label: "Depth camera", icon: "depth", group: "Workcell", hash: "depth" },
  { id: "hardware", label: "Hardware", icon: "arm", group: "Workcell", hash: "hardware" },
  { id: "transfer", label: "World transfer", icon: "world", group: "Loops", hash: "simulation", query: "studio=scene&transfer=open" },
  { id: "studies", label: "Studies", icon: "flow", group: "Loops", hash: "studies" },
  { id: "rsi", label: "RSI", icon: "improve", group: "Loops", hash: "rsi" },
  { id: "assistant", label: "Research assistant", icon: "bot", group: "Platform", hash: "assistant" },
  { id: "integrations", label: "Integrations", icon: "branch", group: "Platform", hash: "integrations" },
  { id: "compute", label: "Compute", icon: "chip", group: "Platform", hash: "compute" },
  { id: "access", label: "Account & access", icon: "lock", group: "", hash: "access" },
  { id: "notifications", label: "Notifications", icon: "bell", group: "", hash: "notifications" },
  { id: "handbook", label: "User guide", icon: "book", group: "", hash: "handbook" },
  { id: "start", label: "Getting started", icon: "check", group: "", hash: "start" },
  { id: "settings", label: "Settings", icon: "sliders", group: "", hash: "settings" },
];
export const routeById = Object.fromEntries(routes.map((r) => [r.id, r])) as Record<RouteId, Route>;

/** Pages that exist only while a research component is installed, by the component that provides them. */
export const OPTIONAL_ROUTES: Partial<Record<RouteId, "rsi">> = { rsi: "rsi" };

/** Whether a page is part of this installation. Callers pass `site.research_components`; an absent flag means off. */
export function routeAvailable(id: RouteId, components: Partial<Record<string, boolean>> | undefined, workcell = true): boolean {
  if (id === "depth" && !workcell) return false;
  if (id === "transfer" && components?.studio === false) return false;
  const component = OPTIONAL_ROUTES[id];
  return !component || components?.[component] === true;
}

/** A route as the navigation lists it. Without a workcell its group is about monitoring the computers. */
export function navRoute(id: RouteId, workcell: boolean): Route {
  const r = routeById[id];
  if (workcell || r.group !== "Workcell") return r;
  return { ...r, group: "Monitoring", ...(id === "spatial" ? { label: "Monitoring" } : {}) };
}

/** The page a URL shows. Training sub-views come from the `view` parameter. */
export function routeFromLocation(hash = location.hash, search = location.search): RouteId | null {
  const name = hash.replace(/^#/, "");
  if (!name) return "home";
  if (name === "experiments") return "simulation";
  if (name === "simulation") {
    const p = new URLSearchParams(search);
    return p.get("studio") === "scene" && p.get("transfer") === "open" ? "transfer" : "simulation";
  }
  if (name === "training") {
    const p = new URLSearchParams(search);
    const view = p.get("view");
    if (view === "foundation") return "foundation";
    if (view === "metrics" || ((p.has("chart") || p.has("group")) && !view)) return "metrics";
    if (view === "runs" || (!view && (p.has("job") || p.has("version")))) return "jobs";
    return "training";
  }
  const found = routes.find((r) => r.hash === name && !r.view && !r.query);
  return found?.id ?? null;
}

/** A link to a page from the current host. */
export function routeHref(id: RouteId) {
  const r = routeById[id];
  const query = r.query ?? (r.view && r.view !== "overview" ? "view=" + r.view : "");
  return location.pathname + (query ? "?" + query : "") + "#" + r.hash;
}

/** The main destinations on a phone, in the order of the bottom bar. */
export const phoneTabs: RouteId[] = ["home", "simulation", "data", "training", "benchmarks"];
