import { useDeviceParticipation, type WorkcellDevice } from "../hardware/DeviceParticipation";
import { useAuth, useWorkcellAccess } from "../auth";
import { navigateInApp } from "../appNavigation";
// Toasts for the account's notifications (finished runs, silent machines, review requests), and for
// checkpoint, benchmark and device changes the viewer turned on for this browser on the Notifications page
// (ui/preferences.ts, `notices`). Read-only: it polls the
// notification list, the run registries and the workcell monitor and never writes.
import { useEffect, useRef } from "react";
import { site, siteLabels } from "../site";
import { currentMonitor } from "../spatial/monitorPresence";
import { useMonitorInterest } from "../spatial/workcellReadings";
import { relatedWrite } from "../catalogReads";
import { routeFromLocation } from "../routes";
import type { Monitor } from "../data";
import { readSnapshot, watchMonitorReads } from "../responseCache";
import { useToast, type ToastMessage } from "./index";
import { usePreferences } from "./preferences";
import { unavailableRead } from "../access/api";
import { clearSummary, notificationScope, listNotifications, publish, quiet, refreshEvent, resourceHref, urgent, type Notification, type Preferences } from "../notifications/api";

type RunState = { label: string; state: string; checkpoint: boolean; kind: string };
type Index = { runs: { id: string; kind: string; label: string; state: string; has_checkpoint: boolean; suite: string | null }[] };
type Jobs = { recipes: { id: string; label: string }[]; jobs: { id: string; recipe: string; state: string; has_checkpoint: boolean }[] };
type Detail = { benchmark: { tasks: { id: string; label: string; episodes: number; planned_episodes: number; successes?: number }[] } | null };

const devices: [WorkcellDevice, string, (m: Monitor) => boolean][] = [
  ["camera", siteLabels.camera, (m) => m.camera.online],
  ["arm_A", siteLabels.arm_A, (m) => m.arms.arm_A.online],
  ["arm_B", siteLabels.arm_B, (m) => m.arms.arm_B.online],
];

const runHref = (id: string) => location.pathname + "?view=runs&job=" + encodeURIComponent(id) + "#training";

export function RunNotices() {
  const [{ notices }] = usePreferences();
  const toast = useToast();
  const push = useRef(toast);
  push.current = toast;
  const mayObserve = useWorkcellAccess();
  const auth = useAuth();
  const {workspace,status,user} = auth;
  const scope = notificationScope(auth);
  const { checkpoints, tasks } = notices;
  const watchDevices = mayObserve && notices.devices;
  // The account's notifications are read whenever someone is signed in; run details only for the local notices.
  const feed = status === "signed-in";

  useEffect(() => {
    clearSummary();
    const runReads = (checkpoints || tasks) && (!!workspace || status !== "signed-in");
    if (!feed && !runReads) return;
    let live = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let delay = site.ui.catalog_poll_ms;
    let seen: Map<string, RunState> | null = null;
    let latest: number | null = null, reachable = feed;
    let preferences: Preferences | null = null;
    const scored = new Map<string, number>();
    const open = (id: string) => ({ label: "Open", onClick: () => navigateInApp(runHref(id)) });
    // Browser notifications reach a hidden tab, so the account feed keeps reading while one is wanted.
    const background = () => reachable && !!preferences && typeof Notification !== "undefined" && Notification.permission === "granted"
      && Object.values(preferences.kinds).some((k) => k.browser);
    function announce(items: Notification[]) {
      if (!preferences) return;
      const hush = quiet(preferences);
      for (const n of [...items].reverse()) {
        const wanted = preferences.kinds[n.kind];
        if (hush && !urgent(n)) continue;
        const body = n.detail + (n.workspace_name ? " · " + n.workspace_name : "");
        if (wanted.app && !document.hidden)
          push.current({ tone: n.tone, title: n.title, body, action: { label: "Open", onClick: () => navigateInApp(resourceHref(n)) } });
        if (wanted.browser && document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted")
          new Notification(n.title, { body, tag: "dozo-" + n.id });
      }
    }
    async function poll() {
      if (reading || !live || (document.hidden && !background())) return;
      clearTimeout(timer);
      reading = true;
      const hidden = document.hidden;
      try {
        const [index, jobs, listing] = await Promise.all([
          runReads && !hidden ? readSnapshot<Index>("/api/training/vla?view=notices", controller.signal).catch(() => null) : null,
          runReads && checkpoints && !hidden ? readSnapshot<Jobs>("/api/training/jobs?view=registry", controller.signal).catch(() => null) : null,
          reachable ? listNotifications(latest === null ? { limit: 1 } : { after: latest }, controller.signal).catch((e) => {
            if (unavailableRead(e)) reachable = false;
            return null;
          }) : null,
        ]);
        if (!live) return;
        if (listing) {
          preferences = listing.preferences;
          if (latest !== null) announce(listing.items.filter((n) => n.id > latest! && !n.read));
          latest = Math.max(latest ?? 0, listing.next_after ?? listing.latest);
          publish({ unread: listing.unread, counts: listing.counts, latest: listing.latest, preferences, revision: listing.revision });
        }
        if (!index && !jobs) return;
        const now = new Map<string, RunState>();
        // Each service has its own availability. Keep its last observation across a
        // failed poll so a checkpoint saved during the outage is compared on recovery.
        for (const [id, previous] of seen ?? [])
          if (previous.kind === "job" ? !jobs : !index) now.set(id, previous);
        for (const r of index?.runs ?? []) now.set(r.id, { label: r.label, state: r.state, checkpoint: r.has_checkpoint, kind: r.kind });
        for (const j of jobs?.jobs ?? [])
          now.set(j.id, { label: jobs!.recipes.find((x) => x.id === j.recipe)?.label ?? j.recipe, state: j.state, checkpoint: j.has_checkpoint, kind: "job" });
        // The first reading is the baseline; only later changes are news. Finished runs are account notifications.
        if (seen && checkpoints) {
          for (const [id, r] of now) {
            const before = seen.get(id);
            if (r.checkpoint && before && !before.checkpoint)
              push.current({ tone: "success", title: "Checkpoint saved", body: r.label + " · " + id.slice(-6), action: open(id) });
          }
        }
        if (tasks)
          for (const r of index?.runs ?? []) {
            if (r.kind !== "benchmark" || (r.state !== "running" && r.state !== "starting" && !scored.has(r.id + "/"))) continue;
            const detail = await readSnapshot<Detail>("/api/training/vla/runs/" + encodeURIComponent(r.id), controller.signal).catch(() => null);
            if (!live) return;
            for (const t of detail?.benchmark?.tasks ?? []) {
              const key = r.id + "/" + t.id;
              const done = t.episodes >= t.planned_episodes && t.planned_episodes > 0;
              if (done && scored.get(key) === 0 && live)
                push.current({
                  tone: "info",
                  title: "Benchmark task scored",
                  body: t.label + (typeof t.successes === "number" ? " · " + t.successes + " / " + t.episodes + " successful" : "") + " · " + r.label,
                  action: open(r.id),
                });
              scored.set(key, done ? 1 : 0);
            }
            // Read once more after the run ends so its last task is not missed.
            if (r.state === "running" || r.state === "starting") scored.set(r.id + "/", 1);
            else scored.delete(r.id + "/");
          }
        seen = now;
        delay = Array.from(now.values()).some(row => ["starting", "queued", "running"].includes(row.state))
          ? site.ui.tasks_poll_ms : site.ui.catalog_poll_ms;
      } finally {
        reading = false;
        if (reachable) delay = Math.min(delay, site.ui.library_poll_ms);
        if (live && (!document.hidden || background())) timer = setTimeout(poll, delay);
      }
    }
    function onWrite(event: Event) {
      if (relatedWrite("/api/training/jobs", (event as CustomEvent).detail)) void poll();
    }
    void poll();
    document.addEventListener("visibilitychange", poll);
    window.addEventListener("dozo:catalog-write", onWrite);
    window.addEventListener(refreshEvent, poll);
    return () => {
      document.removeEventListener("visibilitychange", poll);
      window.removeEventListener("dozo:catalog-write", onWrite);
      window.removeEventListener(refreshEvent, poll);
      live = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [checkpoints, tasks, workspace, status, feed, user, scope]);

  return watchDevices ? <DeviceNotices /> : null;
}

function DeviceNotices() {
  const {included, revision} = useDeviceParticipation();
  const camera = included("camera"), armA = included("arm_A"), armB = included("arm_B");
  useMonitorInterest(camera || armA || armB ? site.ui.tasks_poll_ms : null);
  const push = useToast();
  useEffect(() => {
    if (!camera && !armA && !armB) return;
    const watching = {workcell:true, camera, arm_A:armA, arm_B:armB};
    const confirms = site.ui.monitor_confirmation_samples;
    const staleMs = site.ui.monitor_stale_s * 1000;
    const seen = new Map<string, {online: boolean; count: number; dismiss?: () => void}>();
    let page = routeFromLocation(), enteredAt = performance.now();
    let healthySince: number | undefined, lastFreshAt = 0, lastStamp: number | undefined;
    let successes = 0, failures = 0, established = false, incident = false;
    let dismiss: (() => void) | undefined;

    function resetVisit() {
      enteredAt = performance.now();
      healthySince = undefined;
      lastFreshAt = 0;
      lastStamp = undefined;
      successes = failures = 0;
      established = incident = false;
      dismiss?.();
      dismiss = undefined;
    }
    function clearDevices() {
      for (const state of seen.values()) state.dismiss?.();
      seen.clear();
    }
    function rebaseline() {
      resetVisit();
      clearDevices();
    }
    function navigation() {
      const next = routeFromLocation();
      if (next !== page) { page = next; rebaseline(); }
    }
    function notify(message: ToastMessage) {
      dismiss?.();
      dismiss = push(message);
    }
    const stop = watchMonitorReads(read => {
      navigation();
      if (document.hidden || read.startedAt < enteredAt) return;
      if (read.outcome === "unavailable") { rebaseline(); return; }
      const packet = read.outcome === "sample" ? read.packet : null;
      if (packet?.admission_revision != null && packet.admission_revision !== revision) return;
      const reading = currentMonitor(packet);
      const now = performance.now();
      // Repeated or out-of-order observations cannot establish a healthy stream.
      // Rebaseline a publisher whose own clock has stepped back by a whole stale window.
      if (reading && lastStamp !== undefined && lastStamp - reading.updated_unix_s > site.ui.monitor_stale_s) {
        rebaseline();
      }
      if (reading && (lastStamp === undefined || reading.updated_unix_s > lastStamp)) {
        for (const [id, name, connected] of devices) {
          if (!watching[id]) continue;
          const on = connected(reading), before = seen.get(name);
          if (!before) { seen.set(name, {online:on, count:0}); continue; }
          before.count = before.online === on ? 0 : before.count + 1;
          if (before.count < confirms) continue;
          before.count = 0;
          before.online = on;
          before.dismiss?.();
          before.dismiss = push(on
            ? {tone:"success", title:name + " is back", body:"Device feedback resumed."}
            : {tone:"warn", title:name + " lost signal", body:"Device feedback is unavailable."});
        }
        if (now - lastFreshAt >= staleMs) { healthySince = undefined; successes = 0; }
        lastStamp = reading.updated_unix_s;
        lastFreshAt = now;
        healthySince ??= now;
        successes++;
        failures = 0;
        // A few fast packets between two long gaps are still the same incident.
        if (successes >= confirms && now - healthySince >= staleMs) {
          established = true;
          if (incident) notify({tone:"success", title:"Workcell monitor is back", body:"Fresh observations resumed."});
          incident = false;
        }
        return;
      }
      if (reading || (page !== "spatial" && page !== "depth")) return;
      successes = 0;
      healthySince = undefined;
      failures++;
      // Staleness changes the badge immediately. An alert also requires independent
      // completed reads after a healthy baseline, with time for one network retry.
      if (established && failures >= confirms && now - lastFreshAt >= staleMs + site.ui.request_timeout_ms) {
        established = false;
        incident = true;
        clearDevices();
        notify({tone:"warn", title:"Workcell monitor lost signal",
          body:"Telemetry updates have stopped. Reconnecting…"});
      }
    });
    window.addEventListener("popstate", navigation);
    window.addEventListener("hashchange", navigation);
    document.addEventListener("visibilitychange", rebaseline);
    return () => {
      stop();
      clearDevices();
      dismiss?.();
      window.removeEventListener("popstate", navigation);
      window.removeEventListener("hashchange", navigation);
      document.removeEventListener("visibilitychange", rebaseline);
    };
  }, [push, camera, armA, armB, revision]);
  return null;
}
