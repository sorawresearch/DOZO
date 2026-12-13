import { site } from "./site";
import { catalogLabel, readInterval, relatedWrite, retryDelay, sameReading, temporaryReadFailure, watchCatalog, withoutReadiness } from "./catalogReads";
import { previewCatalog, readSnapshot } from "./responseCache";
import { useEffect, useRef, useState } from "react";

export type ArmId = "arm_A" | "arm_B";
export const arms: ArmId[] = ["arm_B", "arm_A"];
export const joints = ["b", "s", "e", "t", "r", "g"] as const;
export type Arm = {
  online: boolean;
  received_at?: number | null;
  age_s: number | null;
  sample: Record<string, number> | null;
  error?: string | null;
};
export type Metric = {
  time: number;
  system: Record<string, unknown>;
  rates: Record<string, number | null>;
  arms: Record<
    ArmId,
    {
      feedback_hz: number | null;
      voltage_v: number | null;
      joints_deg: Record<string, number | null>;
      age_s: number | null;
    }
  >;
  depth_percent: number | null;
  camera_age_s: number | null;
  point_count: number | null;
};
export type Monitor = {
  admission_revision?: number;
  updated_unix_s: number;
  arms: Record<ArmId, Arm>;
  camera: {
    online: boolean;
    frames: number;
    published_frames: number;
    width?: number;
    height?: number;
    center_40x40_median_m?: number;
    depth_frame_number_gaps?: number;
    age_s?: number;
  };

  metrics: Metric;
  // Some publishers report device observations before camera geometry is available.
  scene?: {
    cloud_status?: string;
    points?: number;
    cloud_stamp?: number;
    registered_arms?: string[];
    fitted_at?: number;
    table_plane?: {
      rmse_m: number;
      camera_height_m: number;
      inliers: number;
    } | null;
    T_world_color_optical?: number[][] | null;
    robot_extrinsics?: {
      arms: Partial<
        Record<
          ArmId,
          { status: string; T_color_optical_urdf_root?: number[][] } | null
        >
      >;
    };
  };
};
export type Task = {
  id: string;
  name: string;
  state: string;
  method: string;
  domain: string;
  stage: string;
  fresh: boolean;
  paired_images: boolean;
  elapsed_s?: number;
  result?: { pair_delta_mm?: number };
  history: { state: string; at: number }[];
};

export function usePoll<T>(url: string | null, interval: number, revision = 0, live = true, { maxRetryMs = Infinity, enabled = true }: { maxRetryMs?: number; enabled?: boolean } = {}) {
  const preview = url ? previewCatalog<T>(url) : null;
  const [packet, set] = useState<{ url: string; data: T } | null>(null);
  const [failure, setFailure] = useState<{ url: string; message: string; repeated: boolean; background: boolean; accessDenied: boolean; unavailable: boolean } | null>(null);
  const lastRead = useRef<{url: string; at: number} | null>(null);
  const applied = useRef({url, revision});
  const [readRevision, setReadRevision] = useState(revision);
  const [previousUrl, selectUrl] = useState(url);
  if (url !== previousUrl) {
    selectUrl(url);
    set(null);
    setFailure(null);
    lastRead.current = null;
  }
  useEffect(() => {
    if (!url || !enabled) return;
    const managed = !!catalogLabel(url);
    const cached = previewCatalog<T>(url);
    if (cached && cached.at > (lastRead.current?.at ?? 0)) { set(cached); lastRead.current = {url, at:cached.at}; }
    const controller = new AbortController();
    let active = true, polling = false, dirty = false, misses = 0;
    let cadence = cached ? readInterval(url, cached.data, interval) : interval;
    const force = applied.current.url === url && applied.current.revision !== revision;
    applied.current = {url, revision};
    dirty = force;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      clearTimeout(timer);
      if (!active || document.hidden || polling) return;
      polling = true;
      dirty = false;
      let received = false, terminal = false, transient = false;
      try {
        const value = await readSnapshot<T>(url!, controller.signal);
        received = true;
        if (active) {
          cadence = readInterval(url!, value, interval);
          misses = 0;
          lastRead.current = {url: url!, at: Date.now()};
          setReadRevision(revision);
          // Monitor packets also carry a verified source clock outside the JSON body.
          set(previous => previous?.url === url && (previous.data === value ||
            (url !== "/api/monitor" && sameReading(previous.data, value))) ? previous : {url:url!, data:value});
          setFailure(null);
        }
      } catch (err) {
        if (active) {
          misses++;
          const status = err && typeof err === "object" && "httpStatus" in err ? Number(err.httpStatus) : 0;
          terminal = status === 401 || status === 403 || status === 404 || status === 410;
          transient = temporaryReadFailure(err);
          const background = managed && transient;
          if (terminal) {
            set(null);
            lastRead.current = null;
          } else {
            set(previous => {
              if (previous?.url !== url) return previous;
              const data = withoutReadiness(url!, previous.data);
              return data === previous.data ? previous : {...previous, data};
            });
          }
          const message = err instanceof Error ? (err.name === "TimeoutError" ? "The request timed out." : err.message) : "Service unavailable";
          const repeated = misses > 1;
          const accessDenied = status === 401 || status === 403;
          setFailure(previous => previous?.url === url && previous.message === message && previous.repeated === repeated && previous.background === background && previous.accessDenied === accessDenied && previous.unavailable === terminal
            ? previous : {url: url!, message, repeated, background, accessDenied, unavailable: terminal});
        }
      } finally {
        polling = false;
        if (active && dirty && !document.hidden) {
          timer = setTimeout(poll, 0);
        } else if (active && !terminal && !document.hidden && (live || !received)) {
          const delay = transient ? Math.min(maxRetryMs, retryDelay(misses)) : cadence;
          timer = setTimeout(poll, delay);
        }
      }
    }
    function resume() {
      clearTimeout(timer);
      if (!active || document.hidden) return;
      const verified = lastRead.current?.url === url ? lastRead.current.at : 0;
      const remaining = verified + cadence - Date.now();
      if (dirty || !managed || !verified || misses || remaining <= 0) void poll();
      else if (live) timer = setTimeout(poll, remaining);
    }
    function written(event: Event) {
      if (relatedWrite(url!, (event as CustomEvent).detail)) {
        // A hidden tab or an in-flight read must still observe the write on its next read.
        dirty = true;
        void poll();
      }
    }
    const unwatch = watchCatalog(url, poll, lastRead.current?.url === url ? lastRead.current.at : null);
    if (cached && !force) resume();
    else void poll();
    document.addEventListener("visibilitychange",resume);
    if (managed) window.addEventListener("dozo:catalog-write", written);
    return () => {
      active = false;
      unwatch();
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange",resume);
      window.removeEventListener("dozo:catalog-write", written);
    };
  }, [url, interval, revision, live, maxRetryMs, enabled]);
  const failed = failure?.url === url ? failure : null;
  const data = failed?.unavailable ? null : packet?.url === url ? packet.data : preview?.data ?? null;
  return {
    data, readRevision, error: !failed?.background ? failed?.message ?? "" : "",
    accessDenied: !!failed?.accessDenied, unavailable: !!failed?.unavailable, delayed: !!failed && !failed.unavailable && (data != null || failed.background), repeatedFailure: !!failed?.repeated,
    lastRead: lastRead.current?.url === url ? lastRead.current.at : null,
  };
}
export function useWidth() {
  const ref = useRef<HTMLDivElement>(null),
    [width, set] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) =>
      set(Math.floor(e.contentRect.width)),
    );
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}
// Each origin stores its own workbench settings (the Onboard Computer and the Simulation Computer use distinct
// origins).
// Migrate once so an older open tab cannot restore a preference the user later clears.
function migrateWorkbenchSettings() {
  try {
    const marker = "dozo.migrated.settings.1";
    if (localStorage.getItem(marker) !== null) return;
    // Sites that already migrated to cyphai.* may have intentionally cleared preferences.
    // On a direct upgrade from phai.*, read the older namespace after the newer one.
    const prefixes = localStorage.getItem("cyphai.migrated.settings.1") === null
      ? ["cyphai.", "phai."] : ["cyphai."];
    const supported = /^(layout\.[1-4]|sim\.(config|run)|task|instrument\.(tab|metric)|window\.positions|chart\.hidden\.[\w-]+)$/;
    for (const prefix of prefixes) {
      for (const oldKey of Object.keys(localStorage)) {
        if (!oldKey.startsWith(prefix)) continue;
        const name = oldKey.slice(prefix.length);
        if (!supported.test(name)) continue;
        const newKey = "dozo." + name;
        const saved = localStorage.getItem(oldKey);
        if (saved !== null && localStorage.getItem(newKey) === null)
          localStorage.setItem(newKey, saved);
        localStorage.removeItem(oldKey);
      }
    }
    localStorage.setItem(marker, "1");
  } catch {
    // The live views also work when browser storage is unavailable.
  }
}
migrateWorkbenchSettings();

export function loadSetting<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function saveSetting(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage may be disabled in private browsing. */
  }
}
export const fmt = (v: unknown, n = 1) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(n) : "—";
export function simulationUrl(runId: string | null) {
  const url = new URL("/workbench/", location.origin);
  if (runId) url.searchParams.set("run", runId);
  url.hash = "simulation";
  return url.href;
}
