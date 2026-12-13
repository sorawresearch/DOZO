// Shared rules for the workbench's polled API reads ("catalogs"): which lists and detail records are tracked,
// which writes make them stale, how often to poll, how failures back off, and the state of the "Data updates
// delayed" notice. usePoll in data.ts and readSnapshot in responseCache.ts apply these rules to every read;
// ui/Toasts.tsx renders the notice from `readDelay`; individual readers use `temporaryReadFailure`,
// `retryDelay` and `relatedWrite` directly. Timing values come from the site profile (`site.ui`, in ms).
import {site} from "./site";

// Catalog list paths and the name the delay notice shows for each. A read outage is tracked once per resource,
// across components that share its request. Two paths with one name are announced once.
const catalogs: Record<string, string> = {
  "/api/hardware/library": "Hardware library",
  "/api/workcell/admission": "Workcell device settings",
  "/api/training/checkpoints": "Checkpoint registry", "/api/training/vla": "Checkpoint registry",
  "/api/training/jobs": "Training runs", "/api/data/versions": "Datasets", "/api/data/sources": "Data sources",
  "/api/scenes": "Scenes", "/api/scenes/worlds": "World experiments", "/api/scenes/files": "Scene files", "/api/scenes/runs": "Scene recordings",
  "/api/scenes/catalog": "Scene library", "/api/scenes/assets": "Asset library", "/api/runs/library": "Run history", "/api/runs/insights": "Run insights",
  "/api/sim/catalog": "Simulator catalog", "/api/integrations/adapters": "Algorithms",
  "/api/hub/imports": "Hugging Face imports", "/api/arena": "Model Arena",
  "/api/research/config":"Site defaults", "/api/research/workspace-defaults":"Workspace defaults",
  "/api/scenes/templates":"Workspace task templates", "/api/ra/sessions":"Conversations",
  "/api/studies/catalog": "Studies", "/api/studies/runs": "Study runs",
  "/api/rsi/catalog": "RSI catalog", "/api/rsi/lines": "RSI lines",
};
/**
 * The operator-facing name of a catalog read, or undefined when `url` (absolute or relative to the page) is not
 * a tracked same-origin catalog. Lists come from the table above; single records (a training run or experiment
 * report, a dataset version with its manifest, preview and samples, a scene file, recording or world, an
 * import or algorithm, a study run, an RSI line) map to a shared "details" name. A labeled read is "managed":
 * its outages are announced and writes refresh it.
 */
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
/**
 * Whether a training list response carries live compute readiness (GPU availability, whether the account may
 * operate). The registry and notices views do not. Such a response is never served from the preview cache and
 * loses its readiness fields as soon as a read fails, so old data never reports a worker as ready.
 */
export function includesLiveReadiness(url: string) {
  const address = new URL(url, location.href);
  return ["/api/training/vla", "/api/training/jobs"].includes(address.pathname) && !["registry", "notices"].includes(address.searchParams.get("view") ?? "");
}
/**
 * Whether a recently verified copy of `url` may be shown at once when a reader mounts, before the network
 * answers (responseCache.ts, within `site.ui.catalog_preview_ms`). Only same-origin catalog lists qualify, not
 * device admission or responses with live readiness; previewCatalog in responseCache.ts separately reuses a
 * dataset manifest while its version is still listed.
 */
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
/**
 * Whether a successful write to the API path `path` can change the response of the read `read`. `path` comes
 * from the `dozo:catalog-write` event that auth.ts dispatches after every successful same-origin write in this
 * tab or a sibling tab; an absent path means an unknown write and refreshes everything. A hardware library
 * write refreshes the hardware lists and device admission, any other hardware write refreshes device instances
 * and observations, and an admission change also refreshes the launch state. Assistant settings, keys, models
 * and conversations refresh only assistant reads. Other writes are matched by the API group (the segment after
 * `/api/`) through `affects`; a group without an entry refreshes every read. usePoll re-reads a related
 * catalog at once and the response cache drops its stored copy.
 */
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

/**
 * The delay in ms before the next poll of `url` after it returned `value`. A list of training runs, checkpoints,
 * scene recordings, Hugging Face imports or assistant conversations, or a single training run, experiment
 * report, scene recording, import or simulation run, keeps the caller's `interval` while any entry is in an
 * active state (queued, starting, running, preparing, downloading, verifying, cancelling) and otherwise slows
 * to at least `site.ui.catalog_poll_ms`. Every other read, and every response with live readiness, keeps
 * `interval`.
 */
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
/**
 * Structural equality of two decoded JSON values, so usePoll can keep the previous object and its memoized views
 * when a poll returns the same content. Object key order is ignored. Nesting deeper than 64 levels counts as
 * different, which only costs a re-render.
 */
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
/**
 * The last good value of `url` with its live readiness withdrawn, for usePoll to keep on screen after a failed
 * read. The launch state loses operator rights, workcell recording and GPU readiness; the foundation-model
 * preflight becomes not ready; a training list with live readiness loses its GPU, health, execution and recipe
 * readiness and operator rights. Any other value is returned as the same object, which tells the caller nothing
 * changed.
 */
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
/**
 * The delay in ms before retrying after `failures` consecutive temporary failures (1 or more):
 * `site.ui.tasks_poll_ms` doubled for each failure after the first, up to 32 times its value, and never longer
 * than `site.ui.insights_poll_ms`.
 */
export function retryDelay(failures: number) {
  return Math.min(site.ui.insights_poll_ms, site.ui.tasks_poll_ms * 2 ** Math.min(Math.max(failures - 1, 0), 5));
}
/**
 * Whether a failed read is worth retrying with backoff while the last value stays on screen: a server error
 * (5xx), a request timeout (408 or a `TimeoutError`), rate limiting (429), a network failure, or a body that did
 * not parse. Denials, missing records and other client errors are final, as is a non-Error value or an abort.
 */
export function temporaryReadFailure(error: unknown) {
  if (!(error instanceof Error)) return false;
  const status = (error as Error & {httpStatus?: number}).httpStatus;
  if (status !== undefined) return status >= 500 || status === 408 || status === 429;
  return error instanceof TypeError || error instanceof SyntaxError || error.name === "TimeoutError" || error.name === "NetworkError";
}

// One tracked resource, keyed by absolute URL: the retry callbacks of its mounted readers, the count of
// consecutive temporary failures, the time of the last successful read (ms since the epoch, or null when none
// is known), and whether the operator dismissed the notice for this outage.
type Watched = {label:string; readers:Set<() => void>; failures:number; lastRead:number | null; dismissed:boolean};
const watched = new Map<string, Watched>();
const listeners = new Set<() => void>();
type Delay = {labels: string; lastRead: number | null};
let delay: Delay | null = null;
// A resource that never answered is announced after its first failure; one that has data on screen only after
// two in a row, so a single dropped poll stays silent.
const visible = (r: Watched) => r.failures >= (r.lastRead === null ? 1 : 2);
// Recompute the notice: the sorted names of visible, undismissed outages that still have a reader, and the
// oldest last-read time among them (null when any of them never answered). Subscribers hear only real changes.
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
/**
 * Register a mounted reader of `url` for outage tracking. `retry` re-reads at once and is what "Retry now"
 * calls; `lastRead` (ms since the epoch, or null) seeds the time the notice shows when the resource is new to
 * the tracker. A URL without a catalog label is ignored. Returns the cleanup for the reader's effect. A failing
 * resource stays tracked after its last reader leaves, so a dismissal survives navigation during the same
 * outage; resources without readers are trimmed once more than `site.ui.response_cache_entries` are tracked.
 */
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
/**
 * Record the outcome of one shared request for the absolute URL `key` (responseCache.ts calls this once per
 * request, not per reader). A temporary failure counts toward the notice; for a response with live readiness
 * it also forgets the last-read time, since that data is no longer shown as current. Success or a denial ends
 * the outage and clears its dismissal; only success records a new last-read time.
 */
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
/**
 * The "Data updates delayed" notice as an external store for `useSyncExternalStore` (ui/Toasts.tsx).
 * `current()` is null or `{labels, lastRead}` with `lastRead` in ms since the epoch or null. `dismiss` hides the
 * outages on screen until they recover; `retry` re-reads every resource in a visible outage at once.
 */
export const readDelay = {
  subscribe(callback: () => void) { listeners.add(callback); return () => { listeners.delete(callback); }; },
  current: () => delay,
  dismiss() { for (const record of watched.values()) if (record.readers.size && visible(record)) record.dismissed = true; publish(); },
  retry() {
    const callbacks = new Set([...watched.values()].filter(visible).flatMap(record => [...record.readers]));
    callbacks.forEach(retry => retry());
  },
};
// A new account or workspace starts with no outages, so a notice and its times never carry over to another identity.
window.addEventListener("dozo:session-changed", () => { for (const [key, record] of watched) {
    if (!record.readers.size) watched.delete(key);
    record.failures = 0; record.lastRead = null; record.dismissed = false;
  }
  publish(); });
