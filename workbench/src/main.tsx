import { DeviceParticipationProvider, type WorkcellDevice, useDeviceParticipation } from "./hardware/DeviceParticipation";
import { armPowerState, packetVoltage } from "./spatial/monitorPresence";
import { baseCount, calibratedBases, calibrationLabel } from "./spatial/sceneObservation";
import { installAppNavigation, navigateInApp } from "./appNavigation";
import { Select } from "./ui/Select";
import { configuredDevices, site, siteLabels, workcellConfigured } from "./site";
import React, { useEffect, useState } from "react";
import { useAuth, useWorkcellAccess } from "./auth";
const IntegrationsPage = React.lazy(() => import("./integrations/IntegrationsPage"));
const AccessPage = React.lazy(() => import("./access/AccessPage"));
import type { Layout } from "react-grid-layout";
const Grid = React.lazy(() => import("./spatial/WindowGrid"));
import {
  arms,
  fmt,
  joints,
  loadSetting,
  saveSetting,
  usePoll,
  useWidth,
  type Monitor,
  type Task,
} from "./data";
import { ChartPath } from "./chartSpecs";
const Chart = React.lazy(() => import("./Charts").then(m => ({default: m.Chart})));
const ResearchChart = React.lazy(() => import("./Charts").then(m => ({default: m.ResearchChart})));
import { DeviceSelect, InstanceMeasurements, instanceForMetric, isDevicePanel, metricGroups, spatialMetricNames, useMonitoringSources, type MonitoringCatalog } from "./hardware/SpatialMonitoring";
const Scene = React.lazy(() =>
  import("./spatial/Scene").then((module) => ({ default: module.Scene })),
);
const Camera = React.lazy(() => import("./camera/Camera").then(m => ({default: m.Camera})));
const DepthCamera = React.lazy(() => import("./camera/Camera").then(m => ({default: m.DepthCamera})));
const DataWorkspace = React.lazy(() => import("./research/DataWorkspace"));
const AnnotationWorkspace = React.lazy(() => import("./research/AnnotationWorkspace"));
const AugmentationWorkspace = React.lazy(() => import("./research/AugmentationWorkspace"));
const TrainingWorkspace = React.lazy(() => import("./research/TrainingWorkspace"));
const SimulationPage = React.lazy(() => import("./simulation/SimulationPage"));
const RunHistoryPage = React.lazy(() => import("./research/recordings/RunHistoryPage"));
const BenchmarksPage = React.lazy(() => import("./research/eval/BenchmarksPage"));
const StudiesPage = React.lazy(() => import("./research/studies/StudiesPage"));
const RsiPage = React.lazy(() => import("./research/rsi/RsiPage"));
const ComputePage = React.lazy(() => import("./compute/ComputePage"));
const NotificationsPage = React.lazy(() => import("./notifications/NotificationsPage"));
const ComparePage = React.lazy(() => import("./research/eval/ComparePage"));
const CheckpointsPage = React.lazy(() => import("./research/eval/CheckpointsPage"));
const ArenaPage = React.lazy(() => import("./research/arena/ArenaPage"));
const HardwarePage = React.lazy(() => import("./hardware/HardwarePage"));
const HandbookPage = React.lazy(() => import("./HandbookPage"));
const GettingStartedPage = React.lazy(() => import("./start/GettingStartedPage"));
const HomePage = React.lazy(() => import("./start/HomePage"));
import { SetupBanner } from "./start/SetupBanner";
const AssistantPage = React.lazy(() => import("./assistant/AssistantPage"));
const AssistantWindow = React.lazy(() => import("./assistant/AssistantWindow"));
import { SettingsHost, normalizeSettingsLink } from "./settings/SettingsHost";
import { routeAvailable, routeById, routeFromLocation, type RouteId } from "./routes";
import { ErrorPreview, ForbiddenPage, NotFoundPage, PageBoundary } from "./errors/pages";
import { PageLoading } from "./ui/LoadingState";
import { ConnectedNav, Stamp } from "./ui/ConnectedNav";
import { deviceState } from "./hostTelemetry";
import { HistoryProvider, MonitorProvider, useCameraConnection, useDeviceHistory, useHostLive, useLastObservation, useSpatialCloudMemory, useMonitorReading, useMonitorReadStatus, useResearchArchive, useSamples } from "./spatial/workcellReadings";
import { RunNotices } from "./ui/RunNotices";
import { EmptyState, Icon, Mark, StatusBadge, ToastProvider, type IconName } from "./ui";
import { uiScale } from "./ui/useUiScale";
import { usePreferences } from "./ui/preferences";
import "./theme.css";
import "./style.css";
import "./instruments.css";
import "./pages.css";
import "./spatial/scene.css";


const panels: Record<string, string> = {
  scene: "Spatial view",
  video: "Camera feed",
  arms: "Joint feedback",
  tasks: "Experiment log",
  instruments: "Instruments",
  health: "Device status",
  ...Object.fromEntries(
    Object.entries(spatialMetricNames).map(([id, name]) => ["plot-" + id, name]),
  ),
};
const workspacePanels = Object.keys(panels).filter(id => !id.startsWith("plot-"));
// Instruments tabs that can be dragged out into their own window.
const instrumentTabs = ["health", "arms", "tasks"];
const panelIcons: Record<string, IconName> = {
  scene: "spatial",
  video: "video",
  instruments: "gauge",
  health: "chip",
  arms: "joint",
  tasks: "terminal",
  utilization: "activity",
  cpu: "chip",
  gpu: "chip",
  memory: "memory",
  network: "signal",
  disk: "disk",
  storage: "disk",
  camera: "camera",
  depth: "depth",
  cloud: "points",
  thermal: "thermo",
  age: "timer",
  voltage: "bolt",
  clock: "clock",
  capacity: "memory",
  busy: "disk",
  gaps: "activity",
  feedback: "joint",
  arm_A: "arm",
  arm_B: "arm",
};
const config = (id: string): Layout => {
  const places: Record<string, number[]> = {
    scene: [0, 0, 12, 13],
    video: [8, 0, 4, 6],
    instruments: [8, 6, 4, 7],
    health: [1, 1, 4, 7],
    arms: [1, 2, 5, 8],
    tasks: [2, 3, 5, 7],
    "plot-utilization": [0, 13, 6, 5],
    "plot-cpu": [0, 13, 2, 5],
    "plot-gpu": [2, 13, 2, 5],
    "plot-memory": [4, 13, 2, 5],
    "plot-network": [6, 13, 3, 5],
    "plot-disk": [9, 13, 3, 5],
  };
  const [x, y, w, h] = places[id.replace(/^plot-rtx-/, "plot-")] ?? [0, 13, 4, 5];
  return {
    i: id,
    x,
    y,
    w,
    h,
    minW: id === "scene" ? 4 : 2,
    minH: id === "scene" ? 5 : 4,
  };
};
function placeNewPanel(id:string, layout:Layout[]) {
  const saved = loadSetting<Record<string,Layout>>("dozo.window.positions", {})?.[id];
  const tile = config(id);
  if (saved || id === "scene") return saved ?? tile;
  const windows = layout.filter(item => item.i !== "scene");
  const vacant = (x:number, y:number) => windows.every(item =>
    x + tile.w <= item.x || item.x + item.w <= x || y + tile.h <= item.y || item.y + item.h <= y);
  // Respect saved arrangements. Give a newly opened chart the closest free row above its default.
  for (let y = tile.y; y >= 0; y--) {
    for (let x = 0; x <= 12 - tile.w; x++) {
      const preferred = (tile.x + x) % (13 - tile.w);
      if (vacant(preferred,y)) return {...tile, x:preferred, y};
    }
  }
  return {...tile, y:Math.max(tile.y, ...windows.map(item => item.y + item.h))};
}
/** Without a workcell only the Simulation Computer's charts exist. */
export function panelAvailable(id: string, workcell: boolean): boolean {
  return workcell || id.startsWith("plot-rtx-");
}
const tile = (id: string, [x, y, w, h]: number[]): Layout => ({...config(id), x, y, w, h});
export function defaultLayout(workcell: boolean): Layout[] {
  // The overlay fits 18 rows, so the bottom row shares its width between both computers, network and disk.
  if (workcell) return [
    ...["scene", "video", "instruments"].map(config),
    tile("plot-utilization", [0, 13, 3, 5]), tile("plot-rtx-utilization", [3, 13, 3, 5]),
    tile("plot-network", [6, 13, 3, 5]), tile("plot-disk", [9, 13, 3, 5]),
  ];
  return [
    tile("plot-rtx-utilization", [0, 0, 12, 6]),
    ...["cpu", "gpu", "memory", "vram"].map((id, n) => tile("plot-rtx-" + id, [3 * n, 6, 3, 5])),
    tile("plot-rtx-network", [0, 11, 6, 5]),
    tile("plot-rtx-disk", [6, 11, 6, 5]),
  ];
}
// A workcell layout stays under its own key while the site has no workcell.
const layoutKey = (workcell: boolean) => workcell ? "dozo.layout.4" : "dozo.layout.research.1";
const validTile = (p: Layout) => p && [p.x, p.y, p.w, p.h].every(Number.isFinite) && p.w >= 1 && p.h >= 1 && p.w <= 12;
function readLayout(workcell: boolean): Layout[] {
  if (!workcell) {
    const saved = loadSetting<Layout[] | null>(layoutKey(false), null);
    if (!Array.isArray(saved)) return defaultLayout(false);
    const entries = saved.filter((p, i) => validTile(p) && Object.hasOwn(panels, p.i) && panelAvailable(p.i, false)
      && saved.findIndex(q => q?.i === p.i) === i);
    return entries.length || !saved.length ? entries : defaultLayout(false);
  }
  const current = loadSetting<Layout[] | null>("dozo.layout.4", null);
  const previous = loadSetting<Layout[] | null>("dozo.layout.3", null);
  let saved = current ?? previous ?? loadSetting<Layout[] | null>("dozo.layout.2", null);
  if (saved === null) {
    const old = loadSetting<Layout[] | null>("dozo.layout.1", null);
    // Previously stored custom layouts and intentionally empty layouts survive the upgrade.
    const original: Record<string, number[]> = {
      scene: [0, 0, 8, 9],
      video: [8, 0, 4, 9],
      arms: [0, 9, 6, 5],
      tasks: [6, 9, 6, 5],
      "plot-cpu": [0, 14, 2, 5],
      "plot-gpu": [2, 14, 2, 5],
      "plot-memory": [4, 14, 2, 5],
      "plot-network": [6, 14, 3, 5],
      "plot-disk": [9, 14, 3, 5],
    };
    if (
      Array.isArray(old) &&
      !(
        old.length === Object.keys(original).length &&
        old.every(
          (p) => p && original[p.i]?.join() === [p.x, p.y, p.w, p.h].join(),
        )
      )
    )
      saved = old;
  }
  const entries = Array.isArray(saved)
    ? saved.filter(
        (p, i) =>
          p &&
          (Object.hasOwn(panels, p.i) || isDevicePanel(p.i)) &&
          saved.findIndex((q) => q?.i === p.i) === i &&
          [p.x, p.y, p.w, p.h].every(Number.isFinite) &&
          p.w >= 1 &&
          p.h >= 1 &&
          p.w <= 12,
      )
    : defaultLayout(true);
  // An older dashboard could have its scene tile closed. Open the new world once.
  if (current === null && previous === null && !entries.some((p) => p.i === "scene"))
    entries.push(config("scene"));
  if (!current && !entries.some(p => p.i === "plot-utilization")) {
    const legacy = ["plot-cpu", "plot-gpu", "plot-memory"];
    const stock = legacy.every(id => {
      const p = entries.find(p => p.i === id), initial = config(id);
      return p && p.x === initial.x && p.y === initial.y && p.w === initial.w && p.h === initial.h;
    });
    if (stock) return [...entries.filter(p => !legacy.includes(p.i)), config("plot-utilization")];
  }
  return entries;
}
const armName = (id: string) => id === "arm_A" ? siteLabels.arm_A : id === "arm_B" ? siteLabels.arm_B : id;
const pair = (values: unknown[], unit: string, digits = 1) =>
  values.map((v) => fmt(v, digits)).join(" · ") + " " + unit;
function ArmFeedback() {
  const {included} = useDeviceParticipation();
  const watching = included("arm_A") || included("arm_B");
  return <Arms monitor={useMonitorReading(watching ? site.ui.monitor_poll_ms : null)} last={useLastObservation()} />;
}

type ArmReadings = {monitor: Monitor | null; last: Monitor | null};
function calibrationTone(count: number | undefined) {
  return !baseCount || count === undefined ? "" : count < baseCount ? "tone-warn" : "tone-success";
}
function livePose(monitor: Monitor | null, last: Monitor | null, id: (typeof arms)[number]) {
  const arm = monitor?.arms[id];
  return !!arm?.online && arm.sample === last?.arms[id]?.sample && joints.every(j => Number.isFinite(arm.sample?.[j]));
}
const Arms = React.memo(function Arms({ monitor, last }: ArmReadings) {
  const {included, ready} = useDeviceParticipation();
  // Before the first monitor reading an arm is not silent yet: it is still being reached.
  const {pending} = useMonitorReadStatus();
  const m = last?.metrics;
  const xyz = arms.map((id) => {
    const a = last?.arms[id],
      v = ["x", "y", "z"].map((k) => a?.sample?.[k]);
    return v.every(Number.isFinite) ? (v as number[]) : null;
  });
  const span = Math.max(
    600,
    ...xyz.flatMap((v) =>
      v ? v.slice(0, 2).map((n) => Math.ceil(Math.abs(n) / 100) * 100) : [],
    ),
  );
  const registered = calibratedBases(last?.scene);
  return (
    <div className="arms">
      <table className="joint-table">
        <thead>
          <tr>
            <th scope="col">
              <span className="visually-hidden">Arm</span>
            </th>
            {["Base", "Shldr", "Elbow", "Pitch", "Roll", "Grip"].map((n, i) => (
              <th scope="col" key={n} title={["Base", "Shoulder", "Elbow", "Wrist pitch", "Wrist roll", "Gripper"][i]}>
                {n}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {arms.map((id) => {
            const arm = monitor?.arms[id], measured = last?.arms[id], live = included(id) && livePose(monitor, last, id);
            return (
              <tr key={id} data-live={live}>
                <th scope="row">
                  {armName(id)}
                  <small className={!included(id) || (pending && !live && !measured?.sample) ? "faint" : live ? armPowerState(packetVoltage(arm)) === "Online" ? "tone-success" : "tone-warn" : "tone-danger"}>
                    {!ready ? "Checking settings…" : !included(id) ? "Not monitored" : live ? armPowerState(packetVoltage(arm)) : measured?.sample ? "Last pose" : pending ? "Connecting…" : "No feedback"}
                  </small>
                  {!live && measured?.received_at != null && <small>{clockTime(measured.received_at)}</small>}
                </th>
                {joints.map((j) => (
                  <td key={j} className="num">
                    {measured?.sample ? fmt((measured.sample[j] * 180) / Math.PI, 1) + "°" : "—"}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="arm-cells">
        {arms.map((id) => {
          const arm = monitor?.arms[id];
          return included(id) && arm && !arm.online && arm.error ? (
            <div className="wide" key={id}>
              <span className="label">{armName(id)} · connection</span>
              <span>{arm.error}</span>
            </div>
          ) : null;
        })}
        {xyz.map((v, i) => (
          <div key={arms[i]} className="arm-tool">
            <div>
              <span className="label">{armName(arms[i])} · tool X · Y · Z</span>
              <span className={"num" + (v ? "" : " faint")}>
                {v ? v.map((n) => fmt(n, 0)).join(" · ") + " mm" : "Unavailable"}
              </span>
            </div>
            <div className="tool-plane" role="img" aria-label={armName(arms[i]) + " tool position in the base XY plane"}>
              <span>+X</span>
              {v && (
                <i
                  style={{
                    left: 50 - (50 * v[1]) / span + "%",
                    top: 50 - (50 * v[0]) / span + "%",
                  }}
                />
              )}
            </div>
          </div>
        ))}
        <div>
          <span className="label">Supply voltage · {arms.map(armName).join(" · ")}</span>
          <span className="num">{pair(arms.map((id) => included(id) ? m?.arms?.[id]?.voltage_v : null), "V")}</span>
        </div>
        <div>
          <span className="label">Joint feedback rate</span>
          <span className="num">{pair(arms.map((id) => included(id) ? m?.arms?.[id]?.feedback_hz : null), "Hz")}</span>
        </div>
        <div className="wide">
          <span className="label">Base registration</span>
          <span className={"num " + calibrationTone(registered)}>
            {calibrationLabel(registered)}
          </span>
        </div>
      </div>
    </div>
  );
}, (before, after) => {
  const a = before.last, b = after.last;
  if (a === b && before.monitor === after.monitor) return true;
  if (!a || !b || calibratedBases(a.scene) !== calibratedBases(b.scene)) return false;
  return arms.every(id => {
    const x = a.arms[id], y = b.arms[id];
    const live = livePose(after.monitor, after.last, id);
    return livePose(before.monitor, before.last, id) === live && (live || x.received_at === y.received_at) &&
      before.monitor?.arms[id].error === after.monitor?.arms[id].error &&
      before.monitor?.arms[id].online === after.monitor?.arms[id].online &&
      jointFields.every(k => x.sample?.[k] === y.sample?.[k]) &&
      a.metrics?.arms?.[id]?.voltage_v === b.metrics?.arms?.[id]?.voltage_v &&
      a.metrics?.arms?.[id]?.feedback_hz === b.metrics?.arms?.[id]?.feedback_hz;
  });
});
const jointFields = [...joints, "x", "y", "z", "v"];
const clockTime = (at: number) =>
  new Date(at * 1000).toLocaleTimeString("en-GB", { hour12: false });
const words = (s: string | undefined) => (s ?? "").replaceAll("_", " ");
const noTasks: Task[] = [];
function TaskPanel() {
  const {ready, included} = useDeviceParticipation();
  const watching = included("workcell");
  const {data, error} = usePoll<{runs: Task[]}>("/api/tasks", site.ui.tasks_poll_ms, 0, true, {enabled:watching});
  if (!watching && !data) return <p className="label" role="status">{ready ? "Workcell monitoring paused" : "Waiting for device settings…"}</p>;
  if (!data) return <p className="label" role="status">{error || "Loading experiments…"}</p>;
  return <>{(error || !watching) && <small className="label">Showing the last experiment log</small>}<Tasks tasks={data.runs ?? noTasks} /></>;
}
const Tasks = React.memo(function Tasks({ tasks }: { tasks: Task[] }) {
  const [id, set] = useState(() => loadSetting("dozo.task", ""));
  const [compare, showCompare] = useState(false);
  const selected =
    tasks.find((t) => t.id === id) ?? (!id ? tasks[0] : undefined);
  if (!tasks.length)
    return (
      <div className="tasklist">
        <EmptyState icon="task" title="No recent experiments">
          Hardware experiments appear here when the workcell runs one.
        </EmptyState>
      </div>
    );
  const done = selected && ["complete", "failed", "cancelled"].includes(selected.state);
  const recent = selected?.history.slice(-3) ?? [];
  return (
    <div className="tasklist">
      <div className="task-card">
        <Select
          className="task-select"
          aria-label="Hardware experiment"
          value={selected?.id ?? ""}
          onValueChange={(value) => {
            set(value);
            showCompare(false);
            saveSetting("dozo.task", value);
          }}
        >
          {!selected && <option value="">Select a recent experiment</option>}
          {tasks.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name} · {r.id.slice(0, 6)}
            </option>
          ))}
        </Select>
        {selected && (
          <>
            <div className="task-title">
              <strong>
                {selected.name}
                <span className="mono label">{selected.id.slice(0, 6)}</span>
              </strong>
              <StatusBadge
                status={done ? selected.state : selected.fresh ? "running" : "warning"}
                label={words(selected.state).replace(/^./, (c) => c.toUpperCase())}
              />
            </div>
            <span className="label">
              {selected.method} · {selected.domain}
              {selected.history[0] && " · " + new Date(selected.history[0].at * 1000).toLocaleDateString("en-CA")}
            </span>
            <span className="mono task-chain">
              {recent.map((e, i) => (
                <React.Fragment key={i}>
                  {i > 0 && " → "}
                  {i === recent.length - 1 ? <b>{words(e.state)}</b> : words(e.state)}
                </React.Fragment>
              ))}
            </span>
            <span className="mono label">
              {fmt(selected.elapsed_s, 1)} s · {words(selected.stage) || "—"}
              {!selected.fresh && !done ? " · No recent update" : ""}
            </span>
            {selected.paired_images && (
              <button className="btn compare-action" aria-expanded={compare} onClick={() => showCompare(!compare)}>
                <Icon name="split" size={14} />
                {compare ? "Hide comparison" : "Compare observations"}
              </button>
            )}
            {compare && selected.paired_images && (
              <section className="task-pair" aria-label="Simulation and hardware observations">
                {(["sim", "real"] as const).map((d) => (
                  <a
                    key={d}
                    target="_blank"
                    rel="noreferrer"
                    href={"/api/tasks/" + selected.id + "/" + d + ".jpg"}
                  >
                    <img
                      alt={d === "sim" ? "Simulation observation" : "Hardware observation"}
                      src={"/api/tasks/" + selected.id + "/" + d + ".jpg"}
                    />
                    {d === "sim" ? "Simulation" : "Hardware"}
                  </a>
                ))}
                <small className="mono">
                  Target difference · {fmt(selected.result?.pair_delta_mm, 2)} mm
                </small>
              </section>
            )}
          </>
        )}
      </div>
      {selected && (
        <ol className="task-log" aria-label="Stage history" reversed>
          {[...selected.history].reverse().map((h, i) => (
            <li key={h.at + h.state} data-latest={i === 0}>
              <time className="mono">{clockTime(h.at)}</time>
              <span className="mono">stage {words(h.state)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}, (a, b) => a.tasks === b.tasks || JSON.stringify(a.tasks) === JSON.stringify(b.tasks));

function Health() {
  const monitor = useMonitorReading();
  const last = useLastObservation();
  const history = useDeviceHistory();
  const [preferences] = usePreferences();
  const {included, ready} = useDeviceParticipation();
  const deviceIds: Partial<Record<string,WorkcellDevice>> = {[siteLabels.camera]:"camera", [armName("arm_A")]:"arm_A", [armName("arm_B")]:"arm_B"};

  const m = last?.metrics;
  const registered = calibratedBases(last?.scene);
  const rows: [string, string, string][] = ([
    [
      siteLabels.camera,
      monitor?.camera.online ? "Live · " + fmt(m?.camera_age_s, 2) + " s" : "Offline",
      monitor?.camera.online ? "tone-success" : "tone-danger",
    ],
    ...arms.map((id): [string, string, string] => {
      const arm = monitor?.arms[id];
      const live = !!arm?.online;
      return [
        armName(id),
        live
          ? armPowerState(packetVoltage(arm)) + " · " + fmt(arm?.age_s, 2) + " s · " + fmt(packetVoltage(arm), 2) + " V"
          : "Offline",
        live ? "tone-success" : "tone-danger",
      ];
    }),
    [
      "Base registration",
      calibrationLabel(registered),
      calibrationTone(registered),
    ],
    ["Default uplink", String(m?.system?.network_interface ?? "—"), ""],
    [
      "Storage device",
      String(m?.system?.disk_device ?? "—") + " · " + fmt(m?.system?.disk_free_gib) + " GiB free",
      "",
    ],
  ] as [string, string, string][]).filter(([k]) => {
    // Only rows for devices the site profile configures.
    const device = deviceIds[k];
    return device ? configuredDevices[device] : k !== "Base registration" || baseCount > 0;
  });
  const temperatures = Object.entries(
    (m?.system?.temperatures_c as Record<string, number> | undefined) ?? {},
  ).filter(([, v]) => Number.isFinite(v));
  return (
    <div className="health">
      {!monitor && last && <small className="label">Last observation · {clockTime(last.updated_unix_s)}</small>}
      <dl className="health-list">
        {rows.map(([k, v, tone]) => {
          const name = deviceIds[k], stamp = name ? history?.devices[name] : undefined;
          const monitoring = name && included(name);
          const state = name && deviceState(history, name);
          return <div key={k}>
            <dt>{k}</dt>
            <dd className={"mono " + (name && !monitoring ? "faint" : name && state !== "Online" ? state === "No signal" ? "tone-danger" : "tone-warn" : tone)}>
              {name && !monitoring ? ready ? "Not monitored" : "Checking settings…" : name && !monitor && state === "Online" ? "Last observed online" : name && state !== "Online" ? state : v}
              {name && <small className="device-last-seen"><Stamp label="Last seen" at={stamp?.last_seen} utc={preferences.clock === "utc"}/></small>}
              {monitoring && name && <small className="device-last-seen"><Stamp label={state === "Stale" ? "Last observed" : name.startsWith("arm_") ? "Link state since" : "State since"} at={state === "Stale" ? stamp?.observed_at : stamp?.state_since} utc={preferences.clock === "utc"}/></small>}
            </dd>
          </div>;
        })}
      </dl>
      <section className="temperatures" aria-label="Temperatures">
        <h3 className="cap">Temperatures</h3>
        {temperatures.length ? (
          temperatures.map(([name, value]) => (
            <div className="temp-row" key={name} data-hot={value > 70}>
              <span>{name}</span>
              <span className="temp-bar" aria-hidden="true">
                <i style={{ clipPath: "inset(0 " + (100 - Math.max(0, Math.min(100, value))) + "% 0 0 round 999px)" }} />
              </span>
              <span className="mono">{fmt(value)} °C</span>
            </div>
          ))
        ) : (
          <p className="label">No temperature sensors reported</p>
        )}
      </section>
    </div>
  );
}
function Instruments({
  catalog,
  detach,
  isDetached,
  dock,
}: {
  catalog: MonitoringCatalog;
  detach: (id: string) => void;
  isDetached: (id: string) => boolean;
  dock: (id: string) => void;
}) {
  const [tab, setTab] = useState(() =>
      loadSetting("dozo.instrument.tab", "arms"),
    ),
    [metric, setMetric] = useState(() =>
      loadSetting("dozo.instrument.metric", "feedback"),
    );
  const [source, setSource] = useState(() => loadSetting("dozo.instrument.source", "all"));
  const chooseSource = (value:string) => {
    setSource(value);
    saveSetting("dozo.instrument.source", value);
  };
  useEffect(() => {
    const select = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      const v = id.startsWith("plot-") ? "trends" : id;
      setTab(v);
      saveSetting("dozo.instrument.tab", v);
      if (v === "trends") {
        chooseSource("all");
        setMetric(id.slice(5));
        saveSetting("dozo.instrument.metric", id.slice(5));
      }
    };
    window.addEventListener("dozo-dock", select);
    return () => window.removeEventListener("dozo-dock", select);
  }, []);
  const options = metricGroups(catalog, source).flatMap(group => group.metrics);
  const key = options.includes(metric) ? metric : options[0];
  const active = tab === "trends" ? "plot-" + key : tab;
  const loose = isDetached(active);
  return (
    <div className="instrument">
      <div className="instrument-tabs">
        <div className="line-tabs" role="tablist" aria-label="Instruments">
          {[
            ["health", "Status"],
            ["arms", "Arms"],
            ["tasks", "Task"],
            ["trends", "Trends"],
          ].map(([v, n]) => (
            <button
              key={v}
              role="tab"
              aria-selected={v === tab}
              title={"Show " + n.toLowerCase() + " · drag onto the scene to detach"}
              draggable
              onDragStart={(e) =>
                e.dataTransfer.setData(
                  "application/x-dozo-panel",
                  v === "trends" ? "plot-" + key : v,
                )
              }
              onClick={() => {
                setTab(v);
                saveSetting("dozo.instrument.tab", v);
              }}
            >
              {n}
            </button>
          ))}
        </div>
        <button
          className="icon-btn sm"
          title={loose ? "Dock selected tab" : "Detach selected tab"}
          aria-label={loose ? "Dock selected tab" : "Detach selected tab"}
          onClick={() => (loose ? dock(active) : detach(active))}
        >
          <Icon name={loose ? "arrow-down" : "external"} size={14} />
        </button>
      </div>
      {tab === "trends" && (
        <div className="monitor-selectors">
          <DeviceSelect catalog={catalog} value={source} label="Instrument monitoring device" onChange={chooseSource} />
          <Select aria-label="Instrument metric" value={key} onValueChange={value => {
            setMetric(value);
            saveSetting("dozo.instrument.metric", value);
          }}>
            {options.map(id => <option key={id} value={id}>{catalog.names[id]}</option>)}
          </Select>
        </div>
      )}
      {loose ? (
        <div className="instrument-detached">
          <p>{tab === "trends" ? catalog.names[key] : panels[active]} is open in its own window.</p>
          <button className="btn sm" onClick={() => dock(active)}>
            <Icon name="arrow-down" size={13} />
            Return to Instruments
          </button>
        </div>
      ) : tab === "health" ? (
        <Health />
      ) : tab === "arms" ? (
        <ArmFeedback />
      ) : tab === "tasks" ? (
        <TaskPanel />
      ) : (
        <HistoryChart id={key} />
      )}
    </div>
  );
}
function ResearchHistoryChart({id}: {id:string}) {
  const {rows, live} = useResearchArchive();
  return <ResearchChart key={id} id={id} rows={rows} live={live}/>;
}
function HistoryChart({id}: {id: string}) {
  const device = instanceForMetric(id);
  if (device) return <InstanceMeasurements key={device} id={device}/>;
  if (id.startsWith("rtx-")) return <ResearchHistoryChart id={id}/>;
  return <WorkcellHistoryChart id={id}/>;
}
function WorkcellHistoryChart({id}: {id: string}) {
  const {included, ready} = useDeviceParticipation();
  const armsEnabled = included("arm_A") || included("arm_B");
  const arm = arms.find(key => id === key || id.startsWith(key + "-"));
  const sensorEnabled = arm ? included(arm)
    : ["camera","depth","cloud","gaps","camera-age"].includes(id) ? included("camera")
    : ["feedback","voltage"].includes(id) ? armsEnabled : id === "age" ? armsEnabled || included("camera") : true;
  const live = useHostLive();
  const enabled = included("workcell") && sensorEnabled;
  return <Chart id={id} rows={useSamples()} live={live && enabled} paused={ready && !enabled} />;
}
function WorkcellCamera() {
  const online = useCameraConnection();
  const {denied, pending} = useMonitorReadStatus();
  const {ready, included} = useDeviceParticipation();
  if (ready && !included("camera")) return <span role="status">{siteLabels.camera + " · Not monitored"}</span>;
  // The feed is on screen while the device settings and the first reading load, and says it is connecting.
  return denied ? <span role="status">Camera access unavailable</span> : <Camera online={online} pending={pending || !ready} />;
}
function CameraMeasurements({monitor, pending, admitted}: {monitor: Monitor | null; pending: boolean; admitted: boolean}) {
  return <DepthCamera monitor={monitor} last={useLastObservation()} rows={useSamples()} historyLive={useHostLive()} pending={pending} admitted={admitted} />;
}
function WorkcellDepth() {
  const {ready, included} = useDeviceParticipation();
  const monitor = useMonitorReading(included("camera") ? site.ui.monitor_poll_ms : null);
  const {denied, pending} = useMonitorReadStatus();
  if (denied) return <EmptyState icon="lock" title="Workcell access required">
    Camera measurements are unavailable for this account.
  </EmptyState>;
  if (ready && !included("camera")) return <EmptyState icon="camera" title={siteLabels.camera + " · Not monitored"}>
    {"Include the camera and " + siteLabels.workcell + " in Device participation to see live images."}
  </EmptyState>;
  // The page does not wait for the device settings: its cards are on screen and say that the camera is connecting.
  return <CameraMeasurements monitor={monitor} pending={pending} admitted={ready} />;
}

type SceneProps = Omit<React.ComponentProps<typeof Scene>, "monitor" | "monitorPending" | "lastObservation" | "cloudMemory">;
function WorkcellScene(props: SceneProps) {
  const monitor = useMonitorReading();
  const {pending, denied} = useMonitorReadStatus();
  const last = useLastObservation();
  const cloudMemory = useSpatialCloudMemory();
  return <Scene key={denied ? "denied" : "workcell"} monitor={monitor} monitorPending={pending} lastObservation={last} cloudMemory={cloudMemory ?? undefined} {...props} />;
}

function Workbench() {
  const catalog = useMonitoringSources();
  const [panelSource, setPanelSource] = useState(() => loadSetting("dozo.panels.source", "all"));
  const panelGroups = [
    {name:"Workspace", ids:workspacePanels},
    ...metricGroups(catalog, panelSource).map(group => ({name:group.name, ids:group.metrics.map(id => "plot-" + id)})),
  ].map(group => ({...group, ids:group.ids.filter(id => panelAvailable(id, workcellConfigured))})).filter(group => group.ids.length);
  const panelName = (id:string) => panels[id] ?? catalog.names[id.slice(5)] ?? "Device readings";
  const [address, setAddress] = useState(() => new URL(location.href));
  const viewQuery = address.search;
  const located = routeFromLocation(address.hash, viewQuery);
  // Without a workcell a depth camera bookmark opens Monitoring.
  const routed = located === "depth" && !workcellConfigured ? "spatial" : located;
  // A page of a research component that is not installed does not exist here.
  const page = routed && routeAvailable(routed, site.research_components, workcellConfigured) ? routed : null;
  const [layout, setLayout] = useState<Layout[]>(() => readLayout(workcellConfigured)),
    [menu, showMenu] = useState<"panels" | null>(null),
    [expanded, expand] = useState(""),
    [hud, setHud] = useState(true),
    [full, setFull] = useState(!!document.fullscreenElement),
    [fullError, setFullError] = useState("");
  const mayObserve = useWorkcellAccess();
  const identity=useAuth();
  const physicalRoute = page === "spatial" || page === "depth" || new URLSearchParams(location.search).has("panel");
  const { ref, width } = useWidth();
  // Panels detached from Instruments in this session, and the one that just landed.
  const [loose, setLoose] = useState<string[]>([]),
    [landed, setLanded] = useState("");
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null),
    [statusbar, setStatusbar] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (new URLSearchParams(location.search).has("panel")) return;
    saveSetting(layoutKey(workcellConfigured), layout);
    const positions = loadSetting<Record<string, Layout>>(
      "dozo.window.positions",
      {},
    );
    for (const panel of layout) positions[panel.i] = panel;
    saveSetting("dozo.window.positions", positions);
  }, [layout]);
  useEffect(() => {
    if (!landed) return;
    const timer = setTimeout(() => setLanded(""), 1400);
    return () => clearTimeout(timer);
  }, [landed]);
  useEffect(() => {
    // Start from the route actually rendered. The address can change before this effect subscribes.
    let previous = page;
    const hash = () => {
      const next = routeFromLocation();
      setAddress(current => current.href === location.href ? current : new URL(location.href));
      if (previous === next) return;
      previous = next;
      showMenu(null);
      expand("");
    };
    const fullscreen = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", fullscreen);
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.composedPath().some(item => item instanceof Element && item.closest('[role="listbox"]')) && !document.querySelector('dialog[open], [role="listbox"]')) {
        showMenu(null);
        expand("");
      }
    };
    window.addEventListener("hashchange", hash);
    window.addEventListener("popstate", hash);
    hash();
    window.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("fullscreenchange", fullscreen);
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("popstate", hash);
      window.removeEventListener("keydown", esc);
    };
  }, []);
  const open = (id: string) => layout.some((l) => l.i === id);
  const toggle = (id: string) => {
    expand("");
    setLoose((all) => all.filter((p) => p !== id));
    setLayout((old) =>
      old.some((p) => p.i === id)
        ? old.filter((p) => p.i !== id)
        : [
            ...old,
            placeNewPanel(id, old),
          ],
    );
  };
  const [front, raise] = useState("");
  const detach = (id: string, at?: { x: number; y: number }) => {
    if (!Object.hasOwn(panels, id) && !Object.hasOwn(catalog.names,id.slice(5))) return;
    if (at) {
      setLayout((old) => {
        const item = old.find((p) => p.i === id) ?? config(id);
        return [
          ...old.filter((p) => p.i !== id),
          {
            ...item,
            x: Math.max(0, Math.min(12 - item.w, at.x)),
            y: Math.max(0, at.y),
          },
        ];
      });
    } else if (!open(id)) toggle(id);
    setLoose((all) => (all.includes(id) ? all : [...all, id]));
    setLanded(id);
    raise(id);
  };
  const saveWindows = (items: Layout[]) =>
    setLayout((old) => [
      ...old.filter((p) => p.i === "scene"),
      ...items.map((p) => ({ ...p })),
    ]);
  const dock = (id: string) => {
    saveSetting("dozo.instrument.tab", id.startsWith("plot-") ? "trends" : id);
    if (id.startsWith("plot-")) {
      saveSetting("dozo.instrument.source", "all");
      saveSetting("dozo.instrument.metric", id.slice(5));
    }
    setLoose((all) => all.filter((p) => p !== id));
    setLayout((old) => {
      const items = old.filter((p) => p.i !== id);
      return items.some((p) => p.i === "instruments")
        ? items
        : [...items, config("instruments")];
    });
    raise("instruments");
    setLanded("instruments");
    window.dispatchEvent(new CustomEvent("dozo-dock", { detail: id }));
  };
  const solo = new URLSearchParams(location.search).get("panel");
  const spatial = page === "spatial";
  const panelContent = (id: string) =>
    id === "scene" ? (
      <React.Suspense fallback={<div className="stage scene-loading" role="status">Loading scene…</div>}>
        <WorkcellScene
          toolbar={!solo && spatial ? toolbar : null}
          statusbar={!solo && spatial ? statusbar : null}
          bottomRail={
            !solo &&
            !expanded &&
            hud &&
            layout.some(
              (p) =>
                p.i !== "scene" && (width < 720 || (p.y >= 11 && p.y < 18)),
            )
          }
          sideRail={
            !solo &&
            !expanded &&
            width >= 720 &&
            hud &&
            layout.some((p) => p.i !== "scene" && p.x >= 8 && p.y < 8)
          }
        />
      </React.Suspense>
    ) : id === "video" ? (
      <WorkcellCamera />
    ) : id === "instruments" ? (
      <Instruments
        catalog={catalog}
        isDetached={(id) => !solo && open(id)}
        dock={dock}
        detach={(id) => {
          if (solo)
            window.open(
              "?panel=" + encodeURIComponent(id),
              "_blank",
              "noopener",
            );
          else detach(id);
        }}
      />
    ) : id === "health" ? (
      <Health />
    ) : id === "arms" ? (
      <ArmFeedback />
    ) : id === "tasks" ? (
      <TaskPanel />
    ) : (
      <HistoryChart id={id.slice(5)} />
    );
  const content = (id: string) => <React.Suspense fallback={<div role="status">Loading panel…</div>}>
    {panelContent(id)}
  </React.Suspense>;
  const glyph = (id: string) => (
    <Icon name={panelIcons[id.replace(/^plot-/, "")] ?? "activity"} size={15} />
  );
  const name = (id: string) =>
    id.startsWith("plot-") && !isDevicePanel(id) ? <ChartPath id={id.slice(5)} /> : panelName(id);
  const chartHostSwitch = (id:string) => {
    if (!id.startsWith("plot-") || !workcellConfigured) return null;
    const metric = id.slice(5).replace(/^rtx-/, "");
    if (!Object.hasOwn(spatialMetricNames,metric) || !Object.hasOwn(spatialMetricNames,"rtx-" + metric)) return null;
    const selected = id.startsWith("plot-rtx-") ? "research" : "workcell";
    return <Select className="chart-host-switch" aria-label="Chart monitoring device" value={selected} onValueChange={value => {
      if (value === selected) return;
      const next = "plot-" + (value === "research" ? "rtx-" : "") + metric;
      if (solo) {
        const url = new URL(location.href);
        url.searchParams.set("panel",next);
        navigateInApp(url);
        return;
      }
      // Two hosts can show the same metric side by side. Keep both windows when swapping sources.
      const swap = (key:string) => key === id ? next : key === next ? id : key;
      setLayout(old => old.map(item => ({...item, i:swap(item.i)})));
      setLoose(old => old.map(swap));
      expand(old => old === id ? next : old);
      raise(next);
    }}>
      <option value="workcell">{siteLabels.workcell}</option>
      <option value="research">{siteLabels.research}</option>
    </Select>;
  };
  const title = (id: string) => {
    const detached = loose.includes(id) && (id.startsWith("plot-") || instrumentTabs.includes(id));
    return (
      <div className="panel-title">
        <span className="panel-grip" aria-hidden="true">
          <Icon name="menu" size={14} />
        </span>
        {chartHostSwitch(id)}
        <strong title={panelName(id)}>
          {name(id)}
          {detached && <span className="panel-note">detached from Instruments</span>}
        </strong>
        {detached && (
          <button className="btn sm dock-btn" title={"Dock " + panelName(id) + " in Instruments"} onClick={() => dock(id)}>
            Dock
            <Icon name="arrow-down" size={13} />
          </button>
        )}
        <a
          className="icon-btn sm popout"
          onClick={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
            const child = window.open(
              e.currentTarget.href,
              "dozo-" + id,
              "popup=yes,width=760,height=540",
            );
            if (child) {
              child.opener = null;
              child.focus();
              e.preventDefault();
            }
          }}
          title={"Open separate window for " + panelName(id)}
          aria-label={"Open separate window for " + panelName(id)}
          href={"?panel=" + encodeURIComponent(id)}
          target="_blank"
          rel="noreferrer"
        >
          <Icon name="external" size={14} />
        </a>
        <button className="icon-btn sm" title={"Expand " + panelName(id)} aria-label={"Expand " + panelName(id)} onClick={() => expand(id)}>
          <Icon name="expand" size={14} />
        </button>
        <button className="icon-btn sm" title={"Close " + panelName(id)} aria-label={"Close " + panelName(id)} onClick={() => toggle(id)}>
          <Icon name="close" size={14} />
        </button>
      </div>
    );
  };
  const panel = ({ i }: Layout) => (
    <section
      key={i}
      className={
        "panel" +
        (front === i ? " raised" : "") +
        (landed === i ? " landed" : "") +
        (loose.includes(i) ? " detached" : "")
      }
      data-panel={i}
      aria-label={panelName(i)}
      onPointerDownCapture={() => raise(i)}
    >
      {title(i)}
      {expanded === i ? (
        <p className="panel-away label">Expanded · press Esc to return</p>
      ) : (
        content(i)
      )}
    </section>
  );
  // Instrument windows need 720 px of content at the interface scale; below that they become a strip.
  const compact = width / uiScale() < 720;
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null);
  const [overlaySize, setOverlaySize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (!overlay) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setOverlaySize({ width: Math.floor(width), height: Math.floor(height) });
    });
    observer.observe(overlay);
    return () => observer.disconnect();
  }, [overlay]);
  // Fit all 18 instrument rows above the dedicated scene controls, including wrapped phone layouts.
  const rowHeight = Math.max(10, (overlaySize.height + 8) / 18 - 8);
  const instruments = layout.filter((p) => p.i !== "scene");
  const scrollWindows = instruments.some(p => (p.y + p.h) * (rowHeight + 8) - 8 > overlaySize.height + 1);
  const fullscreen = async () => {
    try {
      setFullError("");
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      setFullError("Use your browser’s fullscreen command.");
    }
  };
  if (!page) return <div className="app"><ConnectedNav active={null}/>
    <main className="app-main"><NotFoundPage /></main></div>;
  const assistant = identity.status === "signed-in" && identity.workspace &&
    <React.Suspense fallback={null}><AssistantWindow page={page} /></React.Suspense>;
  if (page!=="access" && page!=="handbook" && page!=="notifications" && identity.status==="signed-in" && !identity.workspace) return <div className="app"><ConnectedNav active={page}/>
    <main className="app-main"><EmptyState icon="folder" title="No workspace assigned"
      action={<a className="btn" href="./#access">Account & access</a>}>Ask a platform administrator for a workspace grant.</EmptyState></main></div>;
  const preview = new URLSearchParams(viewQuery).get("error-preview");
  if (preview) return <div className="app"><ConnectedNav active={page}/>{assistant}
    <main className="app-main"><ErrorPreview kind={preview} /></main></div>;
  if (physicalRoute && !mayObserve) return <div className="app"><ConnectedNav active={page}/>{assistant}
    <main className="app-main"><ForbiddenPage user={identity.user} workspace={identity.workspace}
      role={identity.workspaces.find(w => w.id === identity.workspace)?.role} /></main></div>;
  if (solo && (Object.hasOwn(panels, solo) || isDevicePanel(solo)))
    return (
      <HistoryProvider><main className="solo" data-panel={solo}>
        <header className="panel-title">
          <a className="brand" href="./#spatial" aria-label="DOZO home">
            <Mark size={20} />
          </a>
          {chartHostSwitch(solo)}
          <strong title={panelName(solo)}>{name(solo)}</strong>
          <button
            className="icon-btn sm"
            aria-label="Close window"
            title="Close window"
            onClick={() => {
              window.close();
              if (!window.closed) location.assign("./");
            }}
          >
            <Icon name="close" size={14} />
          </button>
        </header>
        {content(solo)}
      </main></HistoryProvider>
    );
  // World transfer is a dialog in Scene Studio. Keep the same editor and unsaved scene.
  const pageKey = page === "transfer" ? "simulation" : page;
  const LocalPage = researchPages[pageKey];
  const resetLayout = () => {
    setLayout(defaultLayout(workcellConfigured));
    setLoose([]);
    setHud(true);
    saveSetting("dozo.window.positions", {});
    showMenu(null);
  };
  return (
    <HistoryProvider>
    <div className={"app" + (spatial ? " spatial-app" : "")}>
      <ConnectedNav active={page} />
      {assistant}
      {menu && <div className="menu-scrim" onClick={() => showMenu(null)} />}
      {menu === "panels" && spatial && (
        <section className="panel-menu" id="panels" aria-label="Workspace panels">
          <header>
            <h2>Workspace panels</h2>
            <button className="reset-layout" onClick={resetLayout}>
              <Icon name="retry" size={12} stroke={2} />
              Reset layout
            </button>
            <button
              className="icon-btn sm"
              aria-label="Close panel menu"
              title="Close panel menu"
              onClick={() => showMenu(null)}
            >
              <Icon name="close" size={14} />
            </button>
          </header>
          <div className="panel-source"><DeviceSelect catalog={catalog} value={panelSource} label="Panel monitoring device" onChange={value => {
            setPanelSource(value);
            saveSetting("dozo.panels.source", value);
          }}/></div>
          {panelGroups.map((group) => (
            <section key={group.name} aria-label={group.name}>
              <h3 className="cap">{group.name}</h3>
              {group.ids.map((id) => (
                <button
                  key={id}
                  className="panel-choice"
                  aria-pressed={open(id)}
                  onClick={() => {
                    if (!open(id)) setHud(true);
                    toggle(id);
                  }}
                >
                  <span className="check-box" aria-hidden="true">
                    {open(id) && <Icon name="check" size={11} stroke={2.6} />}
                  </span>
                  <span className="panel-glyph">{glyph(id)}</span>
                  <span className="panel-choice-name">{panelName(id)}</span>
                </button>
              ))}
            </section>
          ))}
        </section>
      )}
      <main className="app-main">
        {spatial && (
          <header className="spatial-head">
            <h1>{workcellConfigured ? "Spatial" : "Monitoring"}</h1>
            <SetupBanner />
            <div className="spatial-tools" ref={setToolbar} />
            <div className="view-actions">
              {workcellConfigured && <button
                className="btn icon-only"
                aria-pressed={!hud}
                title={hud ? "Hide instruments" : "Show instruments"}
                aria-label={hud ? "Hide instruments" : "Show instruments"}
                onClick={() => setHud(!hud)}
              >
                <Icon name={hud ? "eye" : "eye-off"} size={14} />
              </button>}
              <button
                className="btn panels-trigger"
                aria-expanded={menu === "panels"}
                aria-controls="panels"
                aria-label="Panels"
                onClick={() => showMenu(menu === "panels" ? null : "panels")}
              >
                <Icon name="panel" size={14} />
                <span className="btn-text">Panels</span>
              </button>
              <button
                className="btn icon-only"
                title={full ? "Exit fullscreen" : "Enter fullscreen"}
                aria-label={full ? "Exit fullscreen" : "Enter fullscreen"}
                onClick={fullscreen}
              >
                <Icon name={full ? "minimize" : "fullscreen"} size={14} />
              </button>
            </div>
          </header>
        )}
        {fullError && spatial && (
          <p className="fullscreen-note" role="status">
            {fullError}
          </p>
        )}
        {LocalPage && (
          <React.Suspense fallback={<PageLoading title={routeById[page].label} />}>
            <PageBoundary key={pageKey}><LocalPage key={pageKey === "studies" ? viewQuery : pageKey === "simulation" ? new URLSearchParams(viewQuery).get("studio") : undefined} /></PageBoundary>
          </React.Suspense>
        )}
        {page === "depth" && <React.Suspense fallback={<PageLoading title="Depth camera" />}><WorkcellDepth /></React.Suspense>}
        <div
          className="flight-deck"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("application/x-dozo-panel"))
              e.preventDefault();
          }}
          onDrop={(e) => {
            const id = e.dataTransfer.getData("application/x-dozo-panel");
            if (id) {
              e.preventDefault();
              const overlay = e.currentTarget.querySelector(
                ".flight-instruments",
              );
              const bounds = (
                overlay ?? e.currentTarget
              ).getBoundingClientRect();
              detach(id, {
                x: Math.floor((12 * (e.clientX - bounds.left)) / bounds.width),
                y: Math.floor((e.clientY - bounds.top) / (rowHeight + 8)),
              });
            }
          }}
          ref={ref}
          style={{ display: spatial ? "grid" : "none" }}
        >
          {spatial && open("scene") && (
            <section className="spatial-world" aria-label="Spatial viewport">
              {content("scene")}
            </section>
          )}
          {spatial && workcellConfigured && !open("scene") && (
            <div className="restore-world">
              <EmptyState
                icon="spatial"
                title="Spatial view is closed"
                action={
                  <button className="btn" onClick={() => toggle("scene")}>
                    <Icon name="spatial" size={14} />
                    Open spatial view
                  </button>
                }
              >
                The instrument windows stay where you left them.
              </EmptyState>
            </div>
          )}
          {spatial && width > 0 && hud && instruments.length > 0 && (
            <div className={"flight-instruments" + (compact ? " compact-instruments" : scrollWindows ? " scroll-windows" : "")} ref={setOverlay}>
              {compact ? (
                <div className="mobile-panels" aria-label="Instrument windows">
                  {[...instruments]
                    .sort((a, b) => a.y - b.y || a.x - b.x)
                    .map(panel)}
                </div>
              ) : overlaySize.width > 0 && (
                <React.Suspense fallback={null}><Grid
                  width={overlaySize.width}
                  cols={12}
                  allowOverlap
                  compactType={null}
                  rowHeight={rowHeight}
                  margin={[8, 8]}
                  containerPadding={[0, 0]}
                  layout={instruments}
                  draggableHandle=".panel-title"
                  draggableCancel="button,select,a"
                  onDragStop={(l, _old, p, _placeholder, event) => {
                    const tabs = document
                      .querySelector('[data-panel="instruments"] .line-tabs')
                      ?.getBoundingClientRect();
                    setLanded(p.i);
                    if (
                      (p.i.startsWith("plot-") || instrumentTabs.includes(p.i)) &&
                      tabs &&
                      event.clientX >= tabs.left &&
                      event.clientX <= tabs.right &&
                      event.clientY >= tabs.top &&
                      event.clientY <= tabs.bottom
                    )
                      dock(p.i);
                    else saveWindows(l);
                  }}
                  onResizeStop={(l) => saveWindows(l)}
                >
                  {instruments.map(panel)}
                </Grid></React.Suspense>
              )}
            </div>
          )}
          {spatial && open("scene") && <div className="spatial-statusbar" ref={setStatusbar} />}
        </div>
        {expanded && (
          <div className="backdrop" onClick={(e) => e.target === e.currentTarget && expand("")}>
            <section
              className="expanded"
              role="dialog"
              aria-modal="true"
              aria-label={panelName(expanded)}
              data-panel={expanded}
            >
              <div className="panel-title">
                {chartHostSwitch(expanded)}
                <strong title={panelName(expanded)}>{name(expanded)}</strong>
                <button
                  className="btn sm"
                  autoFocus
                  onClick={() => expand("")}
                >
                  <Icon name="left" size={12} stroke={2} />
                  Return to layout
                </button>
              </div>
              {content(expanded)}
            </section>
          </div>
        )}
      </main>
    </div></HistoryProvider>
  );
}
const researchPages: Partial<Record<RouteId, React.ComponentType>> = {
  access: AccessPage,
  integrations: IntegrationsPage,
  simulation: SimulationPage,
  runs: RunHistoryPage,
  studies: StudiesPage,
  rsi: RsiPage,
  compute: ComputePage,
  notifications: NotificationsPage,
  data: DataWorkspace,
  annotation: AnnotationWorkspace,
  augmentation: AugmentationWorkspace,
  training: TrainingWorkspace,
  foundation: TrainingWorkspace,
  metrics: TrainingWorkspace,
  jobs: TrainingWorkspace,
  benchmarks: BenchmarksPage,
  compare: ComparePage,
  arena: ArenaPage,
  hardware: HardwarePage,
  checkpoints: CheckpointsPage,
  assistant: AssistantPage,
  handbook: HandbookPage,
  start: GettingStartedPage,
  home: HomePage,
};

normalizeSettingsLink();
installAppNavigation();

export default function Application() {
  return <ToastProvider><DeviceParticipationProvider><MonitorProvider>
    <RunNotices />
    <SettingsHost />
    <Workbench />
  </MonitorProvider></DeviceParticipationProvider></ToastProvider>;
}
