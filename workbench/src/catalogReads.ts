import {site} from "./site";

// Track a read outage once per resource, across components that share its request.
const catalogs: Record<string, string> = {
  "/api/hardware/library": "Hardware library",
  "/api/workcell/admission": "Workcell device settings",
  "/api/training/checkpoints": "Checkpoint registry", "/api/training/vla": "Checkpoint registry",
  "/api/training/jobs": "Training jobs", "/api/data/versions": "Datasets", "/api/data/sources": "Data sources",
  "/api/scenes": "Scenes", "/api/scenes/worlds": "World experiments", "/api/scenes/files": "Scene files", "/api/scenes/runs": "Scene runs",
  "/api/scenes/catalog": "Scene library", "/api/scenes/assets": "Asset library", "/api/runs/library": "Run history", "/api/runs/insights": "Run insights",
  "/api/sim/catalog": "Simulator catalog", "/api/integrations/adapters": "Algorithms",
  "/api/hub/imports": "Hub imports", "/api/arena": "Model Arena",
  "/api/research/config":"Site defaults", "/api/research/workspace-defaults":"Workspace defaults",
  "/api/scenes/templates":"Workspace task templates", "/api/ra/sessions":"Conversations",
  "/api/studies/catalog": "Studies", "/api/studies/runs": "Study runs",
  "/api/rsi/catalog": "RSI catalog", "/api/rsi/lines": "RSI lines",
};
export function catalogLabel(url: string) {
  const address = new URL(url, location.href);
  if (address.origin !== location.origin) return undefined;
  const path = address.pathname;
  if (catalogs[path]) return catalogs[path];
  if (/^\/api\/training\/vla\/runs\/[^/]+$/.test(path)) return "Experiment reports";
  if (/^\/api\/training\/jobs\/[^/]+$/.test(path)) return "Training details";
  if (/^\/api\/data\/versions\/[^/]+(?:\/(?:manifest|preview|episodes|annotations|augmentation|samples))?$/.test(path)) return "Dataset details";
  if (/^\/api\/scenes\/(?:files|runs|worlds)\/[^/]+$/.test(path)) return "Scene details";
  if (/^\/api\/(?:hub\/imports|integrations\/adapters)\/[^/]+$/.test(path)) return "Library details";
  if (/^\/api\/studies\/runs\/[^/]+$/.test(path)) return "Study run";
  if (/^\/api\/rsi\/lines\/[^/]+$/.test(path)) return "RSI line";
}
export function includesLiveReadiness(url: string) {
  const address = new URL(url, location.href);
  return ["/api/training/vla", "/api/training/jobs"].includes(address.pathname) && !["registry", "notices"].includes(address.searchParams.get("view") ?? "");
}
export function canPreviewCatalog(url: string) {
  const address = new URL(url, location.href);
  // Admission and live device observations always need the authority.
  return address.origin === location.origin && address.pathname !== "/api/workcell/admission" && !!catalogs[address.pathname] && !includesLiveReadiness(url);
}

// Writes invalidate related readers in every tab. Unknown operations and permission
// changes use the conservative path because they can change multiple workspace views.
const affects: Record<string, string[]> = {
  data:["data", "training", "arena", "runs"], training:["training", "arena", "scenes"],
  scenes:["scenes", "data", "training", "runs", "arena"], hub:["hub", "integrations", "scenes", "training"],
  integrations:["integrations", "training", "scenes", "hub"], arena:["arena"],
  runs:["runs", "data", "sim", "training", "arena"], sim:["runs", "data", "sim", "training", "arena"],
  launch:["runs", "data", "sim", "training", "arena"], research:["research", "training", "data"],
  studies:["studies"],
  // An RSI write starts or cancels its generation runs, which Studies lists.
  rsi:["rsi", "studies"],
};
export function relatedWrite(read: string, path?: string) {
  if (!path) return true;
  const target = new URL(read, location.href).pathname;
  if (path === "/api/admin/hardware" || path === "/api/hardware/library")
    return ["/api/workcell/admission", "/api/hardware/library", "/api/hardware/instances", "/api/admin/hardware"].includes(target);
  if (path.startsWith("/api/hardware/")) return target === "/api/hardware/instances" || target === "/api/hardware/observations";
  if (path === "/api/workcell/admission") return [path, "/api/launch"].includes(new URL(read, location.href).pathname);
  const group = path.split("/")[2];
  const readGroup = new URL(read, location.href).pathname.split("/")[2];
  if (group === "ra" && /^\/api\/ra\/(?:settings|keys|models(?:\/refresh)?|sessions(?:\/[^/]+(?:\/(?:rename|archive|pin))?)?)$/.test(path)) return readGroup === "ra";
  return !affects[group] || affects[group].includes(readGroup);
}

export function readInterval(url: string, value: unknown, interval: number) {
  const address = new URL(url, location.href);
  if (address.origin !== location.origin || !value || typeof value !== "object") return interval;
  const path = address.pathname;
  const payload = value as Record<string, unknown>;
  if (includesLiveReadiness(url)) return interval;
  const dynamic = ["/api/training/jobs","/api/training/vla","/api/scenes/runs","/api/hub/imports","/api/ra/sessions"].includes(path);
  const detail = /^\/api\/(?:training\/(?:jobs|vla\/runs)|scenes\/runs|hub\/imports|runs)\/[^/]+(?:\/status)?$/.test(path);
  if (!dynamic && !detail) return interval;
  const rows = dynamic ? payload.jobs ?? payload.runs ?? payload.imports ?? payload.sessions : [payload];
  if (!Array.isArray(rows)) return interval;
  return rows.some(r => ["queued","starting","running","preparing","downloading","verifying","cancelling"].includes(r?.state))
    ? interval : Math.max(interval, site.ui.catalog_poll_ms);
}

// Responses without a validator can contain identical JSON in a new object.
export function sameReading(left: unknown, right: unknown, depth = 0): boolean {
  if (left === right) return true;
  if (depth >= 64 || left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameReading(value, right[index], depth + 1));
  }
  const previous = left as Record<string, unknown>, incoming = right as Record<string, unknown>;
  const keys = Object.keys(previous);
  return keys.length === Object.keys(incoming).length &&
    keys.every(key => Object.hasOwn(incoming, key) && sameReading(previous[key], incoming[key], depth + 1));
}

// Keep historical results visible on transport failure. Disable live admission
// fields immediately so a worker or accelerator is never reported ready from old data.
export function withoutReadiness<T>(url: string, previous: T): T {
  if (!previous || typeof previous !== "object") return previous;
  const path = new URL(url, location.href).pathname;
  const info = previous as Record<string, unknown>;
  const readiness = {ready:false, message:"Waiting for current compute availability."};
  if (path === "/api/launch") return {...previous, operator:false, can_record_workcell:false, gpu:readiness};
  if (path === "/api/training/foundation/preflight") return {...previous, ...readiness};
  if (!includesLiveReadiness(url)) return previous;
  if ("finetune_gpu" in info || "jobs" in info)
    return {...previous, finetune_gpu:readiness, health:undefined, operator:false};
  return {...previous, operator:false, readiness, execution:undefined,
    recipes:Array.isArray(info.recipes) ? info.recipes.map(recipe => ({...recipe, readiness})) : []};
}
export function retryDelay(failures: number) {
  return Math.min(site.ui.insights_poll_ms, site.ui.tasks_poll_ms * 2 ** Math.min(Math.max(failures - 1, 0), 5));
}
export function temporaryReadFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & {httpStatus?: number}).httpStatus;
  if (status !== undefined) return status >= 500 || status === 408 || status === 429;
  return error instanceof TypeError || error instanceof SyntaxError || error.name === "TimeoutError" || error.name === "NetworkError";
}

type Watched = {label:string; readers:Set<() => void>; failures:number; lastRead:number | null; dismissed:boolean};
const watched = new Map<string, Watched>();
const listeners = new Set<() => void>();
type Delay = {labels: string; lastRead: number | null};
let delay: Delay | null = null;
const visible = (r: Watched) => r.failures >= (r.lastRead === null ? 1 : 2);
function publish() {
  const outages = [...watched.values()].filter(record => record.readers.size && !record.dismissed && visible(record));
  const labels = [...new Set(outages.map(r => r.label))].sort().join(", ");
  const times = outages.map(r => r.lastRead);
  const stamp = times.length && times.every((n): n is number => n !== null) ? Math.min(...times) : null;
  const next = labels ? {labels, lastRead:stamp} : null;
  if (delay?.labels === next?.labels && delay?.lastRead === next?.lastRead) return;
  delay = next;
  listeners.forEach(notify => notify());
}
export function watchCatalog(url: string, retry: () => void, lastRead: number | null) {
  const label = catalogLabel(url);
  if (!label) return () => {};
  const key = new URL(url, location.href).href;
  const record = watched.get(key) ?? {label, readers:new Set(), failures:0, lastRead, dismissed:false};
  record.readers.add(retry);
  watched.set(key, record);
  publish();
  return () => {
    record.readers.delete(retry);
    if (!record.readers.size && !record.failures) watched.delete(key);
    // Keep dismissal across navigation during the same outage, with bounded retention.
    if (watched.size > site.ui.response_cache_entries) {
      for (const [id, old] of watched) {
        if (!old.readers.size) watched.delete(id);
        if (watched.size <= site.ui.response_cache_entries) break;
      }
    }
    publish();
  };
}
export function reportCatalogRead(key: string, outcome: "success" | "temporary" | "denied") {
  const record = watched.get(key);
  if (!record) return;
  if (outcome === "temporary") {
    record.failures++;
    if (includesLiveReadiness(key)) record.lastRead = null;
  }
  else {
    record.failures = 0;
    record.dismissed = false;
    if (!record.readers.size) watched.delete(key);
    record.lastRead = outcome === "success" ? Date.now() : null;
  }
  publish();
}
export const readDelay = {
  subscribe(callback: () => void) { listeners.add(callback); return () => { listeners.delete(callback); }; },
  current: () => delay,
  dismiss() { for (const record of watched.values()) if (record.readers.size && visible(record)) record.dismissed = true; publish(); },
  retry() {
    const callbacks = new Set([...watched.values()].filter(visible).flatMap(record => [...record.readers]));
    callbacks.forEach(retry => retry());
  },
};
window.addEventListener("dozo:session-changed", () => { for (const [key, record] of watched) {
    if (!record.readers.size) watched.delete(key);
    record.failures = 0; record.lastRead = null; record.dismissed = false;
  }
  publish(); });
