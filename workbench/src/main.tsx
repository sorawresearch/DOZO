// The signed-in workbench: the shell (sidebar, assistant window, notices, Settings dialog), the page router and
// the Spatial page with its instrument windows. AuthEntry.tsx loads this module once the session is ready and
// remounts it when the account, workspace or role changes. Each page's code loads on demand (`pageCode`).
// This file also renders the Onboard Computer panels that Spatial, Monitoring and Depth camera share:
// Instruments (Status, Arms, Task, Trends), the camera feed and the history charts. Their readings come from
// the shared readers in spatial/workcellReadings.tsx (GET /api/monitor, GET /api/telemetry and
// GET /api/sim/telemetry, each polled only while a panel needs it) and from GET /api/tasks for the experiment
// log. Window arrangements and Instruments choices are saved in the browser (`dozo.layout.5`,
// `dozo.window.positions`, `dozo.instrument.*`, `dozo.panels.source`, `dozo.task`).
import { DeviceParticipationProvider, type WorkcellDevice, useDeviceParticipation } from "./hardware/DeviceParticipation";
import { LabStatusProvider } from "./hardware/labStatus";
import { MonitoringPage } from "./spatial/MonitoringPage";
import { armPowerState, packetVoltage } from "./spatial/monitorPresence";
import { baseCount, calibratedBases, calibrationLabel } from "./spatial/sceneObservation";
import { installAppNavigation, navigateInApp } from "./appNavigation";
import { NavigationConfirmations } from "./ui/ConfirmAction";
import { Select } from "./ui/Select";
import { configuredDevices, site, siteLabels, workcellConfigured } from "./site";
import React, { useEffect, useState } from "react";
import { useAuth, useWorkcellAccess } from "./auth";
import type { Layout } from "react-grid-layout";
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
import { ChartTip } from "./ui/ChartInspector";
import { WindowResize } from "./ui/WindowResize";
import { DeviceSelect, InstanceMeasurements, instanceForMetric, isDevicePanel, metricGroups, spatialMetricNames, useMonitoringSources, type MonitoringCatalog } from "./hardware/SpatialMonitoring";
import { SceneLoading } from "./spatial/SceneTools";
import { SettingsHost, normalizeSettingsLink } from "./settings/SettingsHost";
import { navRoute, routeAvailable, routeById, routeFromLocation, type RouteId } from "./routes";
import { ErrorPreview, ForbiddenPage, NotFoundPage, PageBoundary } from "./errors/pages";
import { ConnectedNav, Stamp } from "./ui/ConnectedNav";
import { deviceState } from "./hostTelemetry";
import { HistoryProvider, MonitorProvider, useCameraConnection, useDeviceHistory, useHostError, useHostLive, useLastObservation, useSpatialCloudMemory, useMonitorReading, useMonitorReadStatus, useResearchArchive, useSamples } from "./spatial/workcellReadings";
import { RunNotices } from "./ui/RunNotices";
import { EmptyState, Icon, Mark, StatusBadge, Time, ToastProvider, type IconName } from "./ui";
import { uiScale } from "./ui/useUiScale";
import "./theme.css";
import "./style.css";
import "./instruments.css";
import { PageLoading } from "./ui/LoadingState";
import "./pages.css";
import "./spatial/scene.css";

// Each page's code loads when the page opens, so the shell, navigation and the page's title render first.
// Once the first page is up, the rest download while the browser is idle; navigating later needs no network.
const pageCode = {
  IntegrationsPage: () => import("./integrations/IntegrationsPage"),
  AccessPage: () => import("./access/AccessPage"),
  DataWorkspace: () => import("./research/DataWorkspace"),
  // Tabs of a dataset version; listed so their code also arrives while the browser is idle.
  AnnotationWorkspace: () => import("./research/AnnotationWorkspace"),
  AugmentationWorkspace: () => import("./research/AugmentationWorkspace"),
  TrainingWorkspace: () => import("./research/TrainingWorkspace"),
  SimulationPage: () => import("./simulation/SimulationPage"),
  RunHistoryPage: () => import("./research/recordings/RunHistoryPage"),
  BenchmarksPage: () => import("./research/eval/BenchmarksPage"),
  StudiesPage: () => import("./research/studies/StudiesPage"),
  RsiPage: () => import("./research/rsi/RsiPage"),
  ComputePage: () => import("./compute/ComputePage"),
  NotificationsPage: () => import("./notifications/NotificationsPage"),
  ComparePage: () => import("./research/eval/ComparePage"),
  CheckpointsPage: () => import("./research/eval/CheckpointsPage"),
  ArenaPage: () => import("./research/arena/ArenaPage"),
  HardwarePage: () => import("./hardware/HardwarePage"),
  HandbookPage: () => import("./HandbookPage"),
  GettingStartedPage: () => import("./start/GettingStartedPage"),
  JobsPage: () => import("./start/JobsPage"),
  HomePage: () => import("./start/HomePage"),
  AssistantPage: () => import("./assistant/AssistantPage"),
  AssistantWindow: () => import("./assistant/AssistantWindow"),
  SettingsPage: () => import("./settings/SettingsPage"),
};
let prefetching = false;
/**
 * Rendered beside the first page that finished loading: the other pages download only after it is up.
 * Runs once per document: one second later, at the next idle moment (at most 3 s more), it fetches every page's
 * code and then sets `<html data-pages="ready">`, which the browser fixtures wait for.
 */
function PrefetchPages() {
  useEffect(() => {
    if (prefetching) return;
    prefetching = true;
    const all = () => void Promise.allSettled(Object.values(pageCode).map(load => load()))
      .then(() => { document.documentElement.dataset.pages = "ready"; });
    setTimeout(() => "requestIdleCallback" in window ? requestIdleCallback(all, { timeout: 3000 }) : all(), 1000);
  }, []);
  return null;
}
import { Camera, DepthCamera } from "./camera/Camera";
import { Chart, ResearchChart } from "./Charts";
const IntegrationsPage = React.lazy(pageCode.IntegrationsPage);
const AccessPage = React.lazy(pageCode.AccessPage);
import Grid from "./spatial/WindowGrid";
const DataWorkspace = React.lazy(pageCode.DataWorkspace);
const TrainingWorkspace = React.lazy(pageCode.TrainingWorkspace);
const SimulationPage = React.lazy(pageCode.SimulationPage);
const RunHistoryPage = React.lazy(pageCode.RunHistoryPage);
const BenchmarksPage = React.lazy(pageCode.BenchmarksPage);
const StudiesPage = React.lazy(pageCode.StudiesPage);
const RsiPage = React.lazy(pageCode.RsiPage);
const ComputePage = React.lazy(pageCode.ComputePage);
const NotificationsPage = React.lazy(pageCode.NotificationsPage);
const ComparePage = React.lazy(pageCode.ComparePage);
const CheckpointsPage = React.lazy(pageCode.CheckpointsPage);
const ArenaPage = React.lazy(pageCode.ArenaPage);
const HardwarePage = React.lazy(pageCode.HardwarePage);
const HandbookPage = React.lazy(pageCode.HandbookPage);
const GettingStartedPage = React.lazy(pageCode.GettingStartedPage);
const JobsPage = React.lazy(pageCode.JobsPage);
const HomePage = React.lazy(pageCode.HomePage);
const AssistantPage = React.lazy(pageCode.AssistantPage);
const AssistantWindow = React.lazy(pageCode.AssistantWindow);

// The 3D world (three.js) loads inside the Spatial viewport.
const Scene = React.lazy(() =>
  import("./spatial/Scene").then((module) => ({ default: module.Scene })),
);

// Spatial panels by ID, with their names: the workspace panels and one `plot-<metric>` window per monitoring
// metric. Device panels (`isDevicePanel`) are named from the monitoring catalog instead.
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
// Icons by panel ID, or by metric ID for a `plot-` window.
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
// The default tile of a panel on the instrument grid: [x, y, w, h] in cells of a 12-column grid whose 18 rows
// fill the instrument overlay. A Simulation Computer chart (`plot-rtx-…`) takes the place of its Onboard
// Computer counterpart, and any other panel gets a 4 by 5 tile on the bottom rows. The scene's entry only
// records that the world view is open; the world always fills the viewport behind the windows.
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
// Where a newly opened window goes: its last saved position (`dozo.window.positions`) if it has one, otherwise
// the nearest free slot at or above its default row, scanning the columns from its default x, and below every
// other window when no slot is free.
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
const tile = (id: string, [x, y, w, h]: number[]): Layout => ({...config(id), x, y, w, h});
/** Spatial opens on the world, the camera and Instruments. Charts live on Monitoring and can be added as windows. */
export function defaultLayout(): Layout[] {
  return ["scene", "video", "instruments"].map(config);
}
// The saved Spatial arrangement (Spatial exists only with a workcell). The stock version 5 arrangement has no
// chart row; `stockV4` is the stock version 4 arrangement, recognized so an untouched one moves to the new default.
const layoutKey = "dozo.layout.5";
const stockV4 = [config("scene"), config("video"), config("instruments"), tile("plot-utilization", [0, 13, 3, 5]),
  tile("plot-rtx-utilization", [3, 13, 3, 5]), tile("plot-network", [6, 13, 3, 5]), tile("plot-disk", [9, 13, 3, 5])];
// Drop saved tiles that are unknown, repeated or malformed (non-finite, empty, or wider than the 12-column grid).
const keepTiles = (saved: Layout[]) => saved.filter(
  (p, i) =>
    p &&
    (Object.hasOwn(panels, p.i) || isDevicePanel(p.i)) &&
    saved.findIndex((q) => q?.i === p.i) === i &&
    [p.x, p.y, p.w, p.h].every(Number.isFinite) &&
    p.w >= 1 &&
    p.h >= 1 &&
    p.w <= 12,
);
// The saved arrangement, or an older version's arrangement upgraded when version 5 has not been saved yet.
function readLayout(): Layout[] {
  const upgraded = loadSetting<Layout[] | null>(layoutKey, null);
  if (Array.isArray(upgraded)) return keepTiles(upgraded);
  const older = readLegacyLayout();
  // Only the untouched stock arrangement loses its chart row. A customized one stays as it was.
  const stock = older.length === stockV4.length && stockV4.every(initial => older.some(p =>
    p.i === initial.i && p.x === initial.x && p.y === initial.y && p.w === initial.w && p.h === initial.h));
  return stock ? defaultLayout() : older;
}
// The newest arrangement saved under versions 4 to 1, with the upgrades an older version needs; the default
// when none was saved.
function readLegacyLayout(): Layout[] {
  const current = loadSetting<Layout[] | null>("dozo.layout.4", null);
  const previous = loadSetting<Layout[] | null>("dozo.layout.3", null);
  let saved = current ?? previous ?? loadSetting<Layout[] | null>("dozo.layout.2", null);
  if (saved === null) {
    const old = loadSetting<Layout[] | null>("dozo.layout.1", null);
    // Custom and intentionally empty version 1 layouts survive the upgrade; only the untouched version 1 stock
    // arrangement is replaced.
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
  const entries = Array.isArray(saved) ? keepTiles(saved) : defaultLayout();
  // An older dashboard could have its scene tile closed. Open the new world once.
  if (current === null && previous === null && !entries.some((p) => p.i === "scene"))
    entries.push(config("scene"));
  // Untouched CPU, GPU and memory charts from before version 4 merge into the single utilization chart.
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
// Values joined with " · " and one unit, for example "12.1 · 12.0 V".
const pair = (values: unknown[], unit: string, digits = 1) =>
  values.map((v) => fmt(v, digits)).join(" · ") + " " + unit;
// The Arms tab: polls the monitor at the live rate only while an arm is included in Device participation;
// otherwise it shows the last observation.
function ArmFeedback() {
  const {included} = useDeviceParticipation();
  const watching = included("arm_A") || included("arm_B");
  return <Arms monitor={useMonitorReading(watching ? site.ui.monitor_poll_ms : null)} last={useLastObservation()} />;
}

type ArmReadings = {monitor: Monitor | null; last: Monitor | null};
// Base registration reads as a warning until every configured arm base is calibrated; no tone without arms or
// before the first reading.
function calibrationTone(count: number | undefined) {
  return !baseCount || count === undefined ? "" : count < baseCount ? "tone-warn" : "tone-success";
}
// Whether an arm's pose on screen is live: the current monitor reading has the arm online, the displayed
// observation holds that same sample, and every joint angle is finite.
function livePose(monitor: Monitor | null, last: Monitor | null, id: (typeof arms)[number]) {
  const arm = monitor?.arms[id];
  return !!arm?.online && arm.sample === last?.arms[id]?.sample && joints.every(j => Number.isFinite(arm.sample?.[j]));
}
// The tool position in the arm's base XY plane, as a dot on a square of plus or minus `span` mm (+X up, +Y to the
// left). The reading is the element's description; with a position it is focusable, and hover or focus shows the
// reading in a tip that Escape or leaving hides.
function ToolPlane({ label, xyz, span, live }: { label: string; xyz: number[] | null; span: number; live: boolean }) {
  const plane = React.useRef<HTMLDivElement>(null);
  const [inspecting, setInspecting] = useState(false);
  const reading = xyz && [
    label + (live ? " · Base XY" : " · Last base XY"),
    `X ${fmt(xyz[0], 2)} mm · Y ${fmt(xyz[1], 2)} mm`,
    `Distance from origin ${fmt(Math.hypot(xyz[0], xyz[1]), 2)} mm`,
  ].join("\n");
  return <div className="tool-plane" role="img" aria-label={label + " tool position in the base XY plane"}
    ref={plane} aria-description={reading ?? "Unavailable"} tabIndex={xyz ? 0 : undefined}
    onPointerEnter={() => setInspecting(true)} onPointerLeave={() => setInspecting(false)}
    onFocus={() => setInspecting(true)} onBlur={() => setInspecting(false)}
    onKeyDown={e => { if (e.key === "Escape") setInspecting(false); }}>
    <span>+X</span>
    {xyz && <i style={{ left: 50 - 50 * xyz[1] / span + "%", top: 50 - 50 * xyz[0] / span + "%" }} />}
    {inspecting && reading && <ChartTip anchor={plane} reading={reading} />}
  </div>;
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
  // Both planes share one scale: at least 600 mm, growing in 100 mm steps until both tools fit.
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
                  {!live && measured?.received_at != null && <small><Time at={measured.received_at} style="time-seconds" /></small>}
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
          <div key={arms[i]} className="arm-tool" data-arm={arms[i]}>
            <div>
              <span className="label">{armName(arms[i])} · tool X · Y · Z</span>
              <span className={"num" + (v ? "" : " faint")}>
                {v ? v.map((n) => fmt(n, 0)).join(" · ") + " mm" : "Unavailable"}
              </span>
            </div>
            <ToolPlane label={armName(arms[i])} xyz={v} span={span} live={livePose(monitor, last, arms[i])} />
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
  // Re-render only when something shown changes: liveness, the time of a pose that is no longer live, the
  // connection state and error, joint and tool values, supply voltage, feedback rate or the registered bases.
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
// The sample fields the Arms tab compares: joint angles (radians), tool position x, y, z (mm) and the supply
// voltage `v` (hundredths of a volt).
const jointFields = [...joints, "x", "y", "z", "v"];
// An API state or stage name as words.
const words = (s: string | undefined) => (s ?? "").replaceAll("_", " ");
const noTasks: Task[] = [];
// The Task tab: recent hardware experiments from GET /api/tasks, polled every `site.ui.tasks_poll_ms` while
// the Onboard Computer is included in Device participation. A failed read or paused monitoring keeps the last
// log on screen and says so.
function TaskPanel() {
  const {ready, included} = useDeviceParticipation();
  const watching = included("workcell");
  const {data, error} = usePoll<{runs: Task[]}>("/api/tasks", site.ui.tasks_poll_ms, 0, true, {enabled:watching});
  if (!watching && !data) return <p className="label" role="status">{ready ? "Workcell monitoring paused" : "Waiting for device settings…"}</p>;
  if (!data) return <p className="label" role="status">{error || "Loading experiments…"}</p>;
  return <>{(error || !watching) && <small className="label">Showing the last experiment log</small>}<Tasks tasks={data.runs ?? noTasks} /></>;
}
// The experiment log: a picker of recent experiments (saved as `dozo.task`; a saved experiment that is no longer
// listed selects nothing rather than another one), its state, the last three stages, elapsed time, the optional
// pair of simulation and hardware observation images (GET /api/tasks/<id>/sim.jpg and real.jpg), and the stage
// history, newest first. Re-renders only when the list's content changes.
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
              {selected.history[0] && <> · <Time at={selected.history[0].at} style="date" /></>}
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
              <Time className="mono" at={h.at} style="time-seconds" />
              <span className="mono">stage {words(h.state)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}, (a, b) => a.tasks === b.tasks || JSON.stringify(a.tasks) === JSON.stringify(b.tasks));

// The Status tab: one row per device the site profile binds (camera and arms) with its live state and its
// last-seen and state-change times from the telemetry device history, then base registration, network uplink,
// storage and temperatures. A device excluded in Device participation reads Not monitored.
function Health() {
  const monitor = useMonitorReading();
  const last = useLastObservation();
  const history = useDeviceHistory();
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
  // Sensor temperatures in °C. Each bar shows its reading against 0 to 100 °C; a row above 70 °C is marked hot.
  const temperatures = Object.entries(
    (m?.system?.temperatures_c as Record<string, number> | undefined) ?? {},
  ).filter(([, v]) => Number.isFinite(v));
  return (
    <div className="health">
      {!monitor && last && <small className="label">Last observation · <Time at={last.updated_unix_s} style="time-seconds" /></small>}
      <dl className="health-list">
        {rows.map(([k, v, tone]) => {
          const name = deviceIds[k], stamp = name ? history?.devices[name] : undefined;
          const monitoring = name && included(name);
          const state = name && deviceState(history, name);
          return <div key={k}>
            <dt>{k}</dt>
            <dd className={"mono " + (name && !monitoring ? "faint" : name && state !== "Online" ? state === "No signal" ? "tone-danger" : "tone-warn" : tone)}>
              {name && !monitoring ? ready ? "Not monitored" : "Checking settings…" : name && !monitor && state === "Online" ? "Last observed online" : name && state !== "Online" ? state : v}
              {name && <small className="device-last-seen"><Stamp label="Last seen" at={stamp?.last_seen}/></small>}
              {monitoring && name && <small className="device-last-seen"><Stamp label={state === "Stale" ? "Last observed" : name.startsWith("arm_") ? "Link state since" : "State since"} at={state === "Stale" ? stamp?.observed_at : stamp?.state_since}/></small>}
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
// The Instruments window on Spatial: tabs for Status, Arms, Task and Trends (one chart, picked by source and
// metric). The tab, source and metric are saved in the browser. Dragging a tab onto the scene, or the detach
// button, opens it as its own window (`detach`); while detached, the tab says where it went and offers to dock it
// (`dock`). A window docked from elsewhere arrives as a `dozo-dock` event that selects its tab here.
// - `catalog`: the monitoring sources and metric names.
// - `isDetached`: whether a tab or chart is open as its own window.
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
          <DeviceSelect catalog={catalog} value={source} label="Instrument monitoring source" onChange={chooseSource} />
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
// A Simulation Computer chart fed by the shared archive reader, which polls only while a chart is mounted.
function ResearchHistoryChart({id}: {id:string}) {
  const {rows, live, error} = useResearchArchive();
  return <ResearchChart key={id} id={id} rows={rows} live={live} unavailable={!!error}/>;
}
// The chart for a metric ID: a device's own measurements, a Simulation Computer metric (`rtx-`), or an Onboard
// Computer metric.
function HistoryChart({id}: {id: string}) {
  const device = instanceForMetric(id);
  if (device) return <InstanceMeasurements key={device} id={device}/>;
  if (id.startsWith("rtx-")) return <ResearchHistoryChart id={id}/>;
  return <WorkcellHistoryChart id={id}/>;
}
// An Onboard Computer chart. It is live only while the Onboard Computer and the device behind the metric are
// included in Device participation; otherwise it keeps the last samples and reads as paused.
function WorkcellHistoryChart({id}: {id: string}) {
  const {included, ready} = useDeviceParticipation();
  const armsEnabled = included("arm_A") || included("arm_B");
  const arm = arms.find(key => id === key || id.startsWith(key + "-"));
  // The device behind the metric: an arm's own series, the camera's, both arms' feedback and voltage, or the
  // age chart that covers arms and camera alike. Host metrics need no device.
  const sensorEnabled = arm ? included(arm)
    : ["camera","depth","cloud","gaps","camera-age"].includes(id) ? included("camera")
    : ["feedback","voltage"].includes(id) ? armsEnabled : id === "age" ? armsEnabled || included("camera") : true;
  const live = useHostLive();
  const enabled = included("workcell") && sensorEnabled;
  return <Chart id={id} rows={useSamples()} live={live && enabled} paused={ready && !enabled} unavailable={!!useHostError()} />;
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
// The Depth camera page. It polls the monitor at the live rate while the camera is included; a denied read shows
// an access message and an excluded camera says how to include it.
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
// The 3D Spatial view with the current monitor reading, the last accepted observation and the shared point-cloud
// memory. A monitor access denial remounts it, so no private geometry survives.
function WorkcellScene(props: SceneProps) {
  const monitor = useMonitorReading();
  const {pending, denied} = useMonitorReadStatus();
  const last = useLastObservation();
  const cloudMemory = useSpatialCloudMemory();
  return <React.Suspense fallback={<SceneLoading {...props} />}>
    <Scene key={denied ? "denied" : "workcell"} monitor={monitor} monitorPending={pending} lastObservation={last} cloudMemory={cloudMemory ?? undefined} {...props} />
  </React.Suspense>;
}

// The signed-in shell and router. It resolves the page from the address, applies the guards (an unknown or
// uninstalled page is not found; an account without a workspace reaches only Account & access, the User guide
// and Notifications; Spatial, Depth camera, Monitoring and panel windows need workcell access), and renders a
// solo panel window (`?panel=<id>`), a page from `researchPages`, or Spatial with its instrument windows. It owns
// the Spatial arrangement: open windows and their positions, detached Instruments tabs, the expanded panel and
// the panels menu.
function Workbench() {
  const catalog = useMonitoringSources();
  const [panelSource, setPanelSource] = useState(() => loadSetting("dozo.panels.source", "all"));
  const panelGroups = [
    {name:"Workspace", ids:workspacePanels},
    ...metricGroups(catalog, panelSource).map(group => ({name:group.name, ids:group.metrics.map(id => "plot-" + id)})),
  ].filter(group => group.ids.length);
  const panelName = (id:string) => panels[id] ?? catalog.names[id.slice(5)] ?? "Device readings";
  // The address the page was resolved from; the history listeners below replace it on every navigation.
  const [address, setAddress] = useState(() => new URL(location.href));
  const viewQuery = address.search;
  const located = routeFromLocation(address.hash, viewQuery);
  // Without a workcell a Spatial or depth camera bookmark opens Monitoring.
  const routed = (located === "depth" || located === "spatial") && !workcellConfigured ? "monitoring" : located;
  // A page of a research component that is not installed does not exist here.
  const page = routed && routeAvailable(routed, site.research_components, workcellConfigured) ? routed : null;
  const [layout, setLayout] = useState<Layout[]>(readLayout),
    [menu, showMenu] = useState<"panels" | null>(null),
    [expanded, expand] = useState(""),
    [hud, setHud] = useState(true),
    [full, setFull] = useState(!!document.fullscreenElement),
    [fullError, setFullError] = useState("");
  const mayObserve = useWorkcellAccess();
  const identity=useAuth();
  useEffect(() => {
    // The 404 page titles itself.
    const label = page && navRoute(page, workcellConfigured).label;
    if (label) document.title = (label === "Overview" ? "Training" : label) + " · DOZO";
  }, [page]);
  // Pages and panel windows that show workcell measurements.
  const physicalRoute = page === "spatial" || page === "depth" || page === "monitoring" || new URLSearchParams(location.search).has("panel");
  const { ref, width } = useWidth();
  // Panels detached from Instruments in this session, and the one that just landed.
  const [loose, setLoose] = useState<string[]>([]),
    [landed, setLanded] = useState("");
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null),
    [statusbar, setStatusbar] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    // Without a workcell there is no Spatial page and no arrangement to keep.
    if (new URLSearchParams(location.search).has("panel") || !workcellConfigured) return;
    saveSetting(layoutKey, layout);
    const positions = loadSetting<Record<string, Layout>>(
      "dozo.window.positions",
      {},
    );
    for (const panel of layout) positions[panel.i] = panel;
    saveSetting("dozo.window.positions", positions);
  }, [layout]);
  // The highlight on a window that just moved or docked fades after 1.4 s.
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
    // Escape closes the panels menu and the expanded panel, unless a dialog or an open list handles the key.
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
  // Open or close a window. Its detached mark is cleared either way.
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
  // Open an Instruments tab or chart as its own window: at the drop cell when dragged (`at`, grid column and
  // row), otherwise where a newly opened window goes (or where it already is); then raise and highlight it.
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
  // Store the positions the grid reports after a drag or resize; the scene entry is kept as it was.
  const saveWindows = (items: Layout[]) =>
    setLayout((old) => [
      ...old.filter((p) => p.i === "scene"),
      ...items.map((p) => ({ ...p })),
    ]);
  // Return a window to Instruments: save the tab (and a chart's metric, with the source reset to all) for
  // Instruments to read, close the window, reopen Instruments if needed, and tell a mounted Instruments to switch.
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
  // A panel opened in its own browser window (`?panel=<id>`) shows only that panel, without the shell.
  const solo = new URLSearchParams(location.search).get("panel");
  const spatial = page === "spatial";
  // The body of a panel. The world gets the page's toolbar and status bar slots only on Spatial itself, and keeps
  // its controls clear of windows along the bottom rows or the upper right while the instruments are shown.
  // In a solo window, detaching from Instruments opens another browser window instead.
  const content = (id: string) =>
    id === "scene" ? (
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
  const glyph = (id: string) => (
    <Icon name={panelIcons[id.replace(/^plot-/, "")] ?? "activity"} size={15} />
  );
  // A chart window is titled with its metric path; other panels with their name.
  const name = (id: string) =>
    id.startsWith("plot-") && !isDevicePanel(id) ? <ChartPath id={id.slice(5)} /> : panelName(id);
  // For a metric both computers report, a picker that switches the chart between the Onboard Computer and the
  // Simulation Computer. A solo window navigates to the other panel; on Spatial the window keeps its place.
  const chartHostSwitch = (id:string) => {
    if (!id.startsWith("plot-") || !workcellConfigured) return null;
    const metric = id.slice(5).replace(/^rtx-/, "");
    if (!Object.hasOwn(spatialMetricNames,metric) || !Object.hasOwn(spatialMetricNames,"rtx-" + metric)) return null;
    const selected = id.startsWith("plot-rtx-") ? "research" : "workcell";
    return <Select className="chart-host-switch" aria-label="Chart monitoring source" value={selected} onValueChange={value => {
      if (value === selected) return;
      const next = "plot-" + (value === "research" ? "rtx-" : "") + metric;
      if (solo) {
        const url = new URL(location.href);
        url.searchParams.set("panel",next);
        navigateInApp(url);
        return;
      }
      // Both computers can show the same metric side by side. Swapping sources exchanges the two windows' IDs,
      // so both stay open.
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
  // A window's title bar, which is also its drag handle (buttons, selects and links excepted): source picker,
  // name, Dock for a detached Instruments tab or chart, separate browser window, expand and close.
  const title = (id: string) => {
    const detached = loose.includes(id) && (id.startsWith("plot-") || instrumentTabs.includes(id));
    return (
      <div className="panel-title">
        <span className="panel-grip" aria-hidden="true">
          <Icon name="grip" stroke={3.5} />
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
            // A plain click opens a sized popup without an opener. A modified click, or a blocked popup, falls
            // back to the link, which opens a new tab.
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
  // A window. Pressing on it raises it above the others; while it is expanded its grid place shows a note.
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
  // The instrument overlay's size sets the grid width and the row height.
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
  // Saved windows that reach below the overlay (after the browser window shrank) make it scroll instead of clipping.
  const scrollWindows = instruments.some(p => (p.y + p.h) * (rowHeight + 8) - 8 > overlaySize.height + 1);
  // Fullscreen for the whole document. Where the browser refuses (an embedded frame, some phones), point to the
  // browser's own command.
  const fullscreen = async () => {
    try {
      setFullError("");
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      setFullError("Use your browser’s fullscreen command.");
    }
  };
  // The floating assistant window needs a signed-in account with an active workspace.
  const assistant = identity.status === "signed-in" && identity.workspace &&
    <React.Suspense fallback={null}><AssistantWindow page={page} /></React.Suspense>;
  // An unknown address, or a page this installation does not include.
  if (!page) return <div className="app"><ConnectedNav active={null}/>{assistant}
    <main className="app-main" tabIndex={-1}><NotFoundPage /></main></div>;
  // Signed in without a workspace grant: only Account & access, the User guide and Notifications work.
  if (page!=="access" && page!=="handbook" && page!=="notifications" && identity.status==="signed-in" && !identity.workspace) return <div className="app"><ConnectedNav active={page}/>
    <main className="app-main" tabIndex={-1}><EmptyState icon="folder" title="No workspace assigned"
      action={<a className="btn" href="./#access">Account & access</a>}>Ask a platform administrator for a workspace grant.</EmptyState></main></div>;
  // `?error-preview=<kind>` shows an error page inside the shell for review.
  const preview = new URLSearchParams(viewQuery).get("error-preview");
  if (preview) return <div className="app"><ConnectedNav active={page}/>{assistant}
    <main className="app-main" tabIndex={-1}><ErrorPreview kind={preview} /></main></div>;
  // Workcell measurements need the workcell workspace or an administrator (or an installation without accounts).
  if (physicalRoute && !mayObserve) return <div className="app"><ConnectedNav active={page}/>{assistant}
    <main className="app-main" tabIndex={-1}><ForbiddenPage user={identity.user} workspace={identity.workspace}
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
  // Keep the Training reader and its active measurements across views. World transfer
  // also shares its page with the Scene editor so the current scene draft stays mounted.
  // Studies remounts whenever its query changes, so each address opens a fresh view; Simulation remounts when it
  // switches between runs and the Scene editor (`studio`); other pages keep their instance and read `viewQuery`.
  const pageKey = routeById[page].hash;
  const LocalPage = researchPages[pageKey];
  // Reset layout: the default windows, nothing detached, instruments shown, saved window positions forgotten.
  const resetLayout = () => {
    setLayout(defaultLayout());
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
          <div className="panel-source"><DeviceSelect catalog={catalog} value={panelSource} label="Panel monitoring source" onChange={value => {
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
      <main className="app-main" tabIndex={-1}>
        {spatial && (
          <header className="spatial-head">
            <h1>Spatial</h1>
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
            <PageBoundary key={pageKey}>
              <LocalPage viewQuery={viewQuery} key={pageKey === "studies" ? viewQuery : pageKey === "simulation" ? new URLSearchParams(viewQuery).get("studio") : undefined} />
            </PageBoundary>
            <PrefetchPages />
          </React.Suspense>
        )}
        {page === "depth" && <PageBoundary key="depth"><WorkcellDepth /></PageBoundary>}
        {page === "monitoring" && <PageBoundary key="monitoring"><MonitoringPage chart={id => <HistoryChart id={id} />} /></PageBoundary>}
        <div
          className="flight-deck"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("application/x-dozo-panel"))
              e.preventDefault();
          }}
          onDrop={(e) => {
            // A dropped Instruments tab opens as a window at the drop cell: 12 columns across the overlay and
            // rows of `rowHeight` plus the 8 px margin.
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
          // The deck stays in the document on every page because its width observer (useWidth) attaches once,
          // on mount; only Spatial fills and shows it.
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
                <Grid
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
                  // Dropping a chart or Instruments tab window on the Instruments tab bar docks it; any other
                  // drop saves the new arrangement.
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
                </Grid>
              )}
            </div>
          )}
          {spatial && open("scene") && <div className="spatial-statusbar" ref={setStatusbar} />}
        </div>
        {expanded && (
          // An expanded panel is a modal dialog with a resize handle. Return to layout (focused first), Escape or a
          // click on the backdrop closes it.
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
              <WindowResize />
            </section>
          </div>
        )}
      </main>
    </div></HistoryProvider>
  );
}
// Pages by URL hash; routes that share a hash share one entry and one mounted page. Spatial, Monitoring and
// Depth camera are rendered by Workbench itself, and Settings is a dialog (settings/SettingsHost.tsx).
const researchPages: Partial<Record<RouteId, React.ComponentType<{ viewQuery: string }>>> = {
  access: AccessPage,
  integrations: IntegrationsPage,
  simulation: SimulationPage,
  runs: RunHistoryPage,
  studies: StudiesPage,
  rsi: RsiPage,
  compute: ComputePage,
  notifications: NotificationsPage,
  data: DataWorkspace,
  training: TrainingWorkspace,
  benchmarks: BenchmarksPage,
  compare: ComparePage,
  arena: ArenaPage,
  hardware: HardwarePage,
  checkpoints: CheckpointsPage,
  assistant: AssistantPage,
  handbook: HandbookPage,
  start: GettingStartedPage,
  jobs: JobsPage,
  home: HomePage,
};

// Before the first render: open a `#settings` address as the Settings dialog over its page, and keep ordinary
// workbench links inside this document (appNavigation.ts).
normalizeSettingsLink();
installAppNavigation();

/**
 * The signed-in application, loaded lazily by AuthEntry.tsx and remounted when the account, workspace or role
 * changes. Provides toasts, Device participation, the shared Hardware status and the shared monitor reader to
 * every page, and mounts the run notices, the Settings dialog and the navigation confirmations beside the
 * workbench.
 */
export default function Application() {
  const { workspace } = useAuth();
  return <ToastProvider workspace={workspace}><DeviceParticipationProvider><LabStatusProvider><MonitorProvider>
    <RunNotices />
    <SettingsHost />
    <NavigationConfirmations />
    <Workbench />
  </MonitorProvider></LabStatusProvider></DeviceParticipationProvider></ToastProvider>;
}
