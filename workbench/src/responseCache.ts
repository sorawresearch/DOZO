// ETags validate shared reads. Recent catalog snapshots may paint while a new request is in flight.
import { canPreviewCatalog, catalogLabel, relatedWrite, reportCatalogRead, temporaryReadFailure } from "./catalogReads";
import { site } from "./site";
import type { Monitor } from "./data";
import { rememberMonitorClock } from "./spatial/monitorPresence";

type Entry = { data: unknown; etag: string; bytes: number; verifiedAt: number };
type Flight = { controller: AbortController; result: Promise<unknown>; readers: number };
const saved = new Map<string, Entry>();
const pending = new Map<string, Flight>();
let retainedBytes = 0;
const generations = new Map<string, number>();
const groupOf = (url: string) => new URL(url, location.href).pathname.split("/")[2];

type MonitorRead = {startedAt: number} & (
  {outcome: "sample"; packet: Monitor} | {outcome: "temporary" | "unavailable"}
);
const monitorListeners = new Set<(read: MonitorRead) => void>();
export function watchMonitorReads(listener: (read: MonitorRead) => void) {
  monitorListeners.add(listener);
  return () => { monitorListeners.delete(listener); };
}

function forget(key: string) {
  const entry = saved.get(key);
  if (entry) retainedBytes -= entry.bytes;
  saved.delete(key);
}

export function clearResponseCache() {
  for (const flight of pending.values()) flight.controller.abort();
  pending.clear();
  saved.clear();
  retainedBytes = 0;
}
window.addEventListener("dozo:session-changed", clearResponseCache);
window.addEventListener("pagehide", clearResponseCache);

// A write in this tab or a sibling tab invalidates previews. In-flight GETs can
// finish for their callers, but cannot seed the next visit with pre-write data.
window.addEventListener("dozo:catalog-write", event => {
  const path: string | undefined = (event as CustomEvent).detail;
  const affected = new Set<string>();
  for (const key of [...saved.keys(), ...pending.keys()]) {
    if (!relatedWrite(key, path)) continue;
    affected.add(groupOf(key));
    forget(key);
  }
  for (const group of affected) generations.set(group, (generations.get(group) ?? 0) + 1);
});

function runReport(url: string) {
  const address = new URL(url, location.href);
  return address.origin === location.origin && /^\/api\/training\/vla\/runs\/vla-[a-f0-9]{32}$/.test(address.pathname);
}

function recent<T>(url: string) {
  if (!site.ui.catalog_preview_ms) return null;
  const entry = saved.get(new URL(url, location.href).href);
  if (!entry || Date.now() - entry.verifiedAt > site.ui.catalog_preview_ms) return null;
  return {url, data: entry.data as T, at: entry.verifiedAt};
}

export function previewCatalog<T>(url: string) {
  if (canPreviewCatalog(url)) return recent<T>(url);
  // An immutable manifest is reusable only while the same workspace still lists that version.
  const version = /^\/api\/data\/versions\/([^/]+)\/manifest$/.exec(url)?.[1];
  if (!version) return null;
  const manifest = recent<T>(url);
  const catalog = manifest && recent<{ versions: { id: string }[] }>("/api/data/versions");
  return catalog?.data.versions?.some(item => item.id === version) ? manifest : null;
}

// The evaluation reader additionally checks the current registry identity and revision.
export function previewReport<T>(url: string) { return runReport(url) ? recent<T>(url)?.data : undefined; }

async function request(key: string, signal: AbortSignal, mayRecheck = true): Promise<unknown> {
  const group = groupOf(key);
  const generation = generations.get(group);
  const changed = () => generation !== generations.get(group) && !!catalogLabel(key);
  function recheck() {
    // One catch-up GET shares the original deadline. During sustained writes the
    // subscriber's normal retry budget takes over rather than issuing a request per write.
    signal.throwIfAborted();
    if (!mayRecheck) throw new TypeError("This record changed again while loading.");
    return request(key, signal, false);
  }
  const entry = saved.get(key);
  let response: Response;
  try {
    response = await fetch(key, {
      cache: "no-store", signal, headers: entry ? { "If-None-Match": entry.etag } : undefined,
    });
  } catch (error) {
    if (changed()) return recheck();
    throw error;
  }
  signal.throwIfAborted();
  const terminal = ({401:"Sign in to continue.", 403:"Access denied.", 404:"This record is unavailable.", 410:"This record is unavailable."} as Record<number,string>)[response.status];
  if (terminal) {
    // Withhold the preview as soon as the headers arrive. Only a new authoritative
    // response can restore it if the operator changed access during this GET.
    forget(key);
    void response.body?.cancel().catch(() => {});
    if (response.status !== 401 && changed() && mayRecheck) return recheck();
    throw Object.assign(new Error(terminal), {httpStatus:response.status});
  }
  if (changed()) {
    void response.body?.cancel().catch(() => {});
    return recheck();
  }
  if (response.status === 304 && entry) {
    // Another URL may have evicted this entry while the validator was in flight.
    if (saved.get(key) === entry) {
      entry.verifiedAt = Date.now();
      saved.delete(key);
      saved.set(key, entry);
    }
    return entry.data;
  }
  if (!response.ok) {
    if (response.status < 500 && ![408, 429].includes(response.status)) forget(key);
    const detail = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (changed()) return recheck();
    if (response.status === 409 && detail?.code === "monitoring_disabled" && new URL(key).pathname === "/api/monitor") {
      // A different operator can pause every sensor before this browser's next settings poll.
      window.dispatchEvent(new CustomEvent("dozo:catalog-write", {detail:"/api/workcell/admission"}));
    }
    throw Object.assign(new Error(detail?.error || "HTTP " + response.status), { httpStatus: response.status });
  }
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    signal.throwIfAborted();
    if (changed()) return recheck();
    // The browser failed before delivering the complete representation. Retain
    // the last verified entry and let callers handle this like a network outage.
    throw new TypeError("The connection closed before the response was complete.", {cause:error});
  }
  signal.throwIfAborted();
  if (changed()) return recheck();
  const isMonitor = new URL(key).pathname === "/api/monitor";
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch (error) {
    if (isMonitor) throw new TypeError("The workcell returned an incomplete monitor reading.", {cause:error});
    forget(key);
    throw error;
  }
  if (isMonitor) {
    const packet = data as Partial<Monitor> | null;
    if (!packet || !Number.isFinite(packet.updated_unix_s) || typeof packet.camera?.online !== "boolean"
        || typeof packet.arms?.arm_A?.online !== "boolean" || typeof packet.arms?.arm_B?.online !== "boolean") {
      throw new TypeError("The workcell returned an incomplete monitor reading.");
    }
    rememberMonitorClock(packet, response.headers.get("X-Dozo-Workcell-Date") ?? response.headers.get("Date"));
  }
  forget(key);
  const etag = response.headers.get("ETag");
  const size = response.headers.get("Content-Length");
  const encoding = response.headers.get("Content-Encoding");
  // Fetch decodes gzip. Charge the decoded catalog size, never the smaller wire length.
  const bytes = !encoding ? Number(size)
    : etag && encoding === "gzip" && body.length <= site.ui.response_cache_item_bytes && canPreviewCatalog(key)
      ? new TextEncoder().encode(body).byteLength : 0;
  if (etag && Number.isSafeInteger(bytes) &&
      bytes > 0 && bytes <= site.ui.response_cache_item_bytes && bytes <= site.ui.response_cache_bytes) {
    saved.set(key, { data, etag, bytes, verifiedAt: Date.now() });
    retainedBytes += bytes;
    while (saved.size > site.ui.response_cache_entries || retainedBytes > site.ui.response_cache_bytes) {
      forget(saved.keys().next().value!);
    }
  }
  return data;
}

// Limit archive fan-out so large benchmark suites leave connections for navigation
// and live telemetry. The request timeout starts when an HTTP request actually starts.
let activeReports = 0;
const queuedReports = new Set<() => void>();

function startRead(key: string, controller: AbortController): Promise<unknown> {
  const read = () => request(key, AbortSignal.any([controller.signal, AbortSignal.timeout(site.ui.request_timeout_ms)]));
  if (!runReport(key)) return read();
  return new Promise((resolve, reject) => {
    function cancel() {
      queuedReports.delete(start);
      reject(controller.signal.reason);
    }
    function start() {
      queuedReports.delete(start);
      controller.signal.removeEventListener("abort", cancel);
      activeReports++;
      read().then(resolve, reject).finally(() => {
        activeReports--;
        queuedReports.values().next().value?.();
      });
    }
    if (activeReports < site.ui.report_concurrency) start();
    else {
      queuedReports.add(start);
      controller.signal.addEventListener("abort", cancel, {once:true});
    }
  });
}

export function readSnapshot<T>(url: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const address = new URL(url, location.href);
  address.hash = "";
  const key = address.href;
  let flight = pending.get(key);
  if (!flight) {
    const controller = new AbortController();
    const monitor = address.origin === location.origin && address.pathname === "/api/monitor";
    const startedAt = performance.now();
    const result = startRead(key, controller);
    const created = { controller, result, readers: 0 };
    pending.set(key, created);
    const done = () => { if (pending.get(key) === created) pending.delete(key); };
    result.then(data => {
      if (!controller.signal.aborted) {
        reportCatalogRead(key, "success");
        if (monitor) for (const listener of monitorListeners) listener({startedAt, outcome:"sample", packet:data as Monitor});
      }
      done();
    }, error => {
      if (!controller.signal.aborted) {
        const temporary = temporaryReadFailure(error);
        reportCatalogRead(key, temporary ? "temporary" : "denied");
        if (monitor) for (const listener of monitorListeners) listener({startedAt, outcome:temporary ? "temporary" : "unavailable"});
      }
      done();
    });
    flight = created;
  }
  const shared = flight;
  shared.readers++;
  if (!signal) return shared.result as Promise<T>;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      if (--shared.readers === 0 && pending.get(key) === shared) {
        pending.delete(key);
        shared.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    shared.result.then(value => {
      signal.removeEventListener("abort", cancel);
      resolve(value as T);
    }, error => {
      signal.removeEventListener("abort", cancel);
      reject(error);
    });
  });
}
