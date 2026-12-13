// Every page of the workbench, where it is served from, and where it sits in the navigation.
// The sidebar and phone menu (ui/AppNav.tsx), page search (ui/PageSearch.tsx), the page router in main.tsx,
// Home and Getting started read their labels, groups, icons and links from here. The sketch in
// design/prototype/Sidebar.dc.html shows the sidebar layout; the labels, groups and icons in this file are
// authoritative. Each area keeps its own icon here, and a link to an area elsewhere reuses `routeById[id].icon`.
// Nothing here reads the server: availability comes from the site profile (`site.research_components`).
import type { IconName } from "./ui/Icon";

/**
 * The stable identity of a page or a view inside one. IDs key handbook links and the assistant's page context,
 * so they keep their names when a label changes. Several IDs can share one URL hash (see `Route.hash`);
 * `metrics` is an alias that only old links use.
 */
export type RouteId =
  | "home"
  | "transfer"
  | "spatial"
  | "monitoring"
  | "depth"
  | "hardware"
  | "simulation"
  | "editor"
  | "integrations"
  | "runs"
  | "studies"
  | "rsi"
  | "compute"
  | "data"
  | "training"
  | "foundation"
  | "metrics"
  | "trainingRuns"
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

/** One navigation entry: what the sidebar shows and which URL opens it. */
export type Route = {
  id: RouteId;
  /** The visible name in the sidebar, page search and the document title. Uses the glossary terms. */
  label: string;
  /** The area's own icon. Links to the area elsewhere reuse it, so each area reads the same everywhere. */
  icon: IconName;
  /**
   * The sidebar section, listed in the order the sections first appear in `routes`. An empty group keeps the
   * page out of the sections: Home sits above them, Notifications is the bell in the workspace bar, and the
   * account destinations live in the avatar menu (rows of the phone menu). Without a workcell, `navRoute`
   * renames the Workcell group to Monitoring.
   */
  group: string;
  /**
   * The URL hash (without `#`) that selects the mounted page. Routes that share a hash are views of one page,
   * which stays mounted while the operator moves between them, so its readers and drafts survive.
   */
  hash: RouteId;
  /** Training sub-view carried in the `view` query parameter. */
  view?: string;
  /** Query that, with the hash, opens a tool inside another page, for example the Scene editor inside Simulation. */
  query?: string;
};

/**
 * Every navigable page in sidebar order. The order also fixes the order of the sidebar sections. Pages a
 * research component provides are filtered by `routeAvailable` before display.
 */
export const routes: Route[] = [
  { id: "home", label: "Home", icon: "home", group: "", hash: "home" },
  { id: "simulation", label: "Simulation", icon: "sim", group: "Simulation", hash: "simulation" },
  { id: "editor", label: "Scene editor", icon: "bbox", group: "Simulation", hash: "simulation", query: "studio=scene" },
  { id: "runs", label: "Run history", icon: "history", group: "Simulation", hash: "runs" },
  { id: "data", label: "Datasets", icon: "data", group: "Data", hash: "data" },
  { id: "training", label: "Overview", icon: "curve", group: "Training", hash: "training", view: "overview" },
  { id: "trainingRuns", label: "Manage runs", icon: "queue", group: "Training", hash: "training", view: "runs" },
  { id: "foundation", label: "Foundation models", icon: "layers", group: "Training", hash: "training", view: "foundation" },
  { id: "benchmarks", label: "Benchmarks", icon: "gauge", group: "Evaluation", hash: "benchmarks" },
  { id: "checkpoints", label: "Checkpoints", icon: "checkpoint", group: "Evaluation", hash: "checkpoints" },
  { id: "compare", label: "Compare checkpoints", icon: "compare", group: "Evaluation", hash: "compare" },
  { id: "arena", label: "Model arena", icon: "podium", group: "Evaluation", hash: "arena" },
  { id: "spatial", label: "Spatial", icon: "spatial", group: "Workcell", hash: "spatial" },
  { id: "monitoring", label: "Monitoring", icon: "activity", group: "Workcell", hash: "monitoring" },
  { id: "depth", label: "Depth camera", icon: "depth", group: "Workcell", hash: "depth" },
  { id: "hardware", label: "Hardware", icon: "arm", group: "Workcell", hash: "hardware" },
  { id: "transfer", label: "World transfer", icon: "world", group: "Loops", hash: "simulation", query: "studio=scene&transfer=open" },
  { id: "studies", label: "Studies", icon: "flask", group: "Loops", hash: "studies" },
  { id: "rsi", label: "RSI", icon: "improve", group: "Loops", hash: "rsi" },
  { id: "assistant", label: "Research assistant", icon: "bot", group: "Platform", hash: "assistant" },
  { id: "integrations", label: "Integrations", icon: "branch", group: "Platform", hash: "integrations" },
  { id: "jobs", label: "Jobs", icon: "list", group: "Platform", hash: "jobs" },
  { id: "compute", label: "Compute", icon: "chip", group: "Platform", hash: "compute" },
  { id: "access", label: "Account & access", icon: "lock", group: "", hash: "access" },
  { id: "notifications", label: "Notifications", icon: "bell", group: "", hash: "notifications" },
  { id: "handbook", label: "User guide", icon: "book", group: "", hash: "handbook" },
  { id: "start", label: "Getting started", icon: "task", group: "", hash: "start" },
  { id: "settings", label: "Settings", icon: "sliders", group: "", hash: "settings" },
];
/** Addresses kept for old links, outside the navigation. Metrics is a section of the Training overview. */
const aliases: Route[] = [
  { id: "metrics", label: "Training metrics", icon: "bars", group: "Training", hash: "training", view: "metrics" },
];
/** Lookup by ID, including the `metrics` alias, for labels and icons of a known page. */
export const routeById = Object.fromEntries([...routes, ...aliases].map((r) => [r.id, r])) as Record<RouteId, Route>;

/** Pages that exist only while a research component is installed, by the component that provides them. */
export const OPTIONAL_ROUTES: Partial<Record<RouteId, "rsi">> = { rsi: "rsi" };

/**
 * Whether a page is part of this installation. Callers pass `site.research_components`; for a page listed in
 * `OPTIONAL_ROUTES` an absent flag means off. `workcell` is false when the site profile binds no Onboard
 * Computer: Spatial and Depth camera then do not exist. World transfer disappears only when the profile turns
 * the MuJoCo scene runtime (`studio`) off explicitly; the Scene editor stays available either way. The router in
 * main.tsx, the sidebar, Home, Getting started and the handbook page all ask this, so a hidden page is also
 * unreachable through a bookmark.
 */
export function routeAvailable(id: RouteId, components: Partial<Record<string, boolean>> | undefined, workcell = true): boolean {
  // Without a workcell there is no scene or camera. Monitoring charts the Simulation Computer.
  if ((id === "depth" || id === "spatial") && !workcell) return false;
  // Editing saved scenes remains available without the MuJoCo runtime.
  if (id === "transfer" && components?.studio === false) return false;
  const component = OPTIONAL_ROUTES[id];
  return !component || components?.[component] === true;
}

/**
 * A route as the navigation lists it. Without a workcell (`workcell` false) the Workcell group is renamed
 * Monitoring, because its remaining pages chart the computers rather than a robot cell. Returns the shared
 * `routeById` entry unchanged when no rename applies.
 */
export function navRoute(id: RouteId, workcell: boolean): Route {
  const r = routeById[id];
  if (workcell || r.group !== "Workcell") return r;
  return { ...r, group: "Monitoring" };
}

/**
 * The page a URL shows, from its hash and query (defaults: the current location). An empty hash is Home.
 * Simulation, the Scene editor and World transfer share the `simulation` hash (or the `experiments` hash of old
 * links) and differ by the `studio` and `transfer` parameters. Training views come from `view`, and a run, job
 * or dataset version parameter without a view opens Manage runs. Annotation and Augmentation links open
 * Datasets. Returns null for an unknown hash, which the router shows as the not-found page. The `metrics`
 * alias is never returned: its view opens the Training overview.
 */
export function routeFromLocation(hash = location.hash, search = location.search): RouteId | null {
  const name = hash.replace(/^#/, "");
  if (!name) return "home";
  // Annotation and Augmentation are tabs of a dataset version; Datasets rewrites their old links.
  if (name === "annotation" || name === "augmentation") return "data";
  if (name === "simulation" || name === "experiments") {
    const p = new URLSearchParams(search);
    if (p.get("studio") !== "scene") return "simulation";
    return p.get("transfer") === "open" ? "transfer" : "editor";
  }
  if (name === "training") {
    const p = new URLSearchParams(search);
    const view = p.get("view");
    if (view === "foundation") return "foundation";
    // A deep link to one run, job or dataset version belongs to Manage runs even when it names no view.
    if (view === "runs" || (!view && (p.has("job") || p.has("run") || p.has("version")))) return "trainingRuns";
    return "training";
  }
  // Only the plain entry for a hash matches; views and tools were resolved above from their parameters.
  const found = routes.find((r) => r.hash === name && !r.view && !r.query);
  return found?.id ?? null;
}

/**
 * A same-document link to a page: the current path plus the page's query and hash, so it works under any
 * install prefix (`/workbench/`). Moving between the Scene editor and World transfer keeps the current scene,
 * run and draft parameters, and moving between Training overview and its metrics keeps the selected `job` and
 * `compare` parameters. Every other link starts the page clean. Reads `location`, so call it while rendering
 * rather than caching the result.
 */
export function routeHref(id: RouteId) {
  const r = routeById[id];
  // Reopening the editor or its transfer dialog keeps the same scene, run and draft.
  if (id === "editor" || id === "transfer") {
    const current = routeFromLocation();
    if (current === "editor" || current === "transfer") {
      const url = new URL(location.href);
      if (id === "transfer") url.searchParams.set("transfer", "open");
      else if (current === "transfer") {
        url.searchParams.delete("transfer");
        url.searchParams.delete("transferTab");
      }
      return url.pathname + url.search + url.hash;
    }
  }
  // Keep the selected records across sibling views, without carrying launch or chart commands.
  if (location.hash === "#training" && (id === "training" || id === "metrics")) {
    const current = routeFromLocation();
    const params = new URLSearchParams(location.search);
    if ((current === "training" || current === "metrics") && (params.has("job") || params.has("compare"))) {
      const query = new URLSearchParams({ view: r.view! });
      for (const key of ["job", "compare"]) if (params.get(key)) query.set(key, params.get(key)!);
      return location.pathname + "?" + query + location.hash;
    }
  }
  const query = r.query ?? (r.view && r.view !== "overview" ? "view=" + r.view : "");
  return location.pathname + (query ? "?" + query : "") + "#" + r.hash;
}

/**
 * The main destinations on a phone, in the order of the bottom bar (ui/AppNav.tsx). A page outside this list
 * highlights the tab whose group it shares.
 */
export const phoneTabs: RouteId[] = ["home", "simulation", "data", "training", "benchmarks"];
