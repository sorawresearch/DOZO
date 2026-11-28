import { useHostTelemetry } from "./hostTelemetry";
import { site, siteLabels } from "./site";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { drawTail, historyPath } from "./chartTail";
import { Dialog, Icon } from "./ui";
import { Select } from "./ui/Select";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import {
  fmt,
  joints,
  loadSetting,
  saveSetting,
  type Metric,
} from "./data";

type Channel<T = Metric> = [string, (m: T) => unknown];
type Spec<T = Metric> = { name: string; unit: string; channels: Channel<T>[] };
const sys = (label: string, key: string): Channel => [
  label,
  (m) => m.system[key],
];
export const charts: Record<string, Spec> = {
  utilization: {
    name: "System utilization",
    unit: "%",
    channels: [
      sys("CPU", "cpu_percent"),
      sys("GPU", "gpu_percent"),
      sys("Shared RAM", "ram_percent"),
      sys("Disk busy", "disk_busy_percent"),
    ],
  },
  cpu: { name: "CPU load", unit: "%", channels: [sys("CPU", "cpu_percent")] },
  gpu: { name: "GPU load", unit: "%", channels: [sys("GPU", "gpu_percent")] },
  memory: {
    name: "Shared memory",
    unit: "%",
    channels: [sys("Used", "ram_percent")],
  },
  network: {
    name: "Network",
    unit: "MiB/s",
    channels: [sys("Receive", "rx_mib_s"), sys("Transmit", "tx_mib_s")],
  },
  disk: {
    name: "Disk throughput",
    unit: "MiB/s",
    channels: [
      sys("Read", "disk_read_mib_s"),
      sys("Write", "disk_write_mib_s"),
    ],
  },
  storage: {
    name: "Free storage",
    unit: "GiB",
    channels: [sys("Free", "disk_free_gib")],
  },
  camera: {
    name: "Camera throughput",
    unit: "fps",
    channels: [
      ["Capture", (m) => m.rates.capture],
      ["Published", (m) => m.rates.publish],
    ],
  },
  depth: {
    name: "Valid depth",
    unit: "%",
    channels: [["Depth", (m) => m.depth_percent]],
  },
  cloud: {
    name: "Cloud size",
    unit: "pts",
    channels: [["Points", (m) => m.point_count]],
  },
  feedback: {
    name: "Joint feedback rate",
    unit: "Hz",
    channels: [
      ["Arm A", (m) => m.arms?.arm_A?.feedback_hz],
      ["Arm B", (m) => m.arms?.arm_B?.feedback_hz],
    ],
  },
  thermal: {
    name: "Temperatures",
    unit: "°C",
    channels: ["CPU", "GPU", "SoC"].map((key) => [
      key,
      (m) =>
        Object.entries(
          (m.system.temperatures_c as Record<string, number>) ?? {},
        )
          .filter(([name]) => name.toLowerCase().startsWith(key.toLowerCase()))
          .reduce<number | null>(
            (max, [, v]) => (max === null ? v : Math.max(max, v)),
            null,
          ),
    ]),
  },
  age: {
    name: "Sample age",
    unit: "s",
    channels: [
      ["Camera", (m) => m.camera_age_s],
      ["Arm A", (m) => m.arms?.arm_A?.age_s],
      ["Arm B", (m) => m.arms?.arm_B?.age_s],
    ],
  },
  voltage: {
    name: "Supply voltage",
    unit: "V",
    channels: [
      ["Arm A", (m) => m.arms?.arm_A?.voltage_v],
      ["Arm B", (m) => m.arms?.arm_B?.voltage_v],
    ],
  },
  gaps: {
    name: "Depth frame gaps",
    unit: "/s",
    channels: [["Gaps", (m) => m.rates.gaps]],
  },
  clock: {
    name: "GPU frequency",
    unit: "MHz",
    channels: [sys("GPU", "gpu_mhz")],
  },
  capacity: {
    name: "Memory capacity",
    unit: "GiB",
    channels: [
      sys("Available", "ram_available_gib"),
      sys("Swap used", "swap_used_gib"),
    ],
  },
  busy: {
    name: "Storage utilization",
    unit: "%",
    channels: [sys("Busy", "disk_busy_percent")],
  },
  "camera-age": {name:"Camera sample age", unit:"s", channels:[["Camera", row => row.camera_age_s]]},
  ...Object.fromEntries((["arm_A", "arm_B"] as const).flatMap(arm => {
    const label = arm === "arm_A" ? "Arm A" : "Arm B";
    return [
      [arm + "-feedback", {name:label + " feedback rate", unit:"Hz", channels:[[label, (m:Metric) => m.arms?.[arm]?.feedback_hz]]}],
      [arm + "-age", {name:label + " sample age", unit:"s", channels:[[label, (m:Metric) => m.arms?.[arm]?.age_s]]}],
      [arm + "-voltage", {name:label + " supply voltage", unit:"V", channels:[[label, (m:Metric) => m.arms?.[arm]?.voltage_v]]}],
    ];
  })),
  ...Object.fromEntries(
    (["arm_A", "arm_B"] as const).map((arm) => [
      arm,
      {
        name: arm.replace("_", " ") + " joints",
        unit: "°",
        channels: joints.map((key) => [
          key.toUpperCase(),
          (m: Metric) => m.arms?.[arm]?.joints_deg?.[key] ?? null,
        ]),
      },
    ]),
  ),
};
// Mono chart titles in the style of a metric path: a grey group, then the metric.
const paths: Record<string, string> = {
  utilization: "system/utilization",
  cpu: "system/cpu_load",
  gpu: "system/gpu_load",
  memory: "system/shared_memory",
  network: "system/network",
  disk: "system/disk_throughput",
  storage: "system/free_storage",
  thermal: "system/temperatures",
  clock: "system/gpu_frequency",
  capacity: "system/memory_capacity",
  busy: "system/storage_utilization",
  camera: "camera/throughput",
  depth: "camera/valid_depth",
  gaps: "camera/frame_gaps",
  cloud: "sensors/cloud_size",
  feedback: "sensors/joint_feedback_rate",
  age: "sensors/sample_age",
  voltage: "sensors/supply_voltage",
  arm_A: "motion/arm_a_joints",
  arm_B: "motion/arm_b_joints",
  "rtx-network": "simulation_computer/network",
  "rtx-disk": "simulation_computer/disk",
  "rtx-storage": "simulation_computer/storage",
  "rtx-utilization": "simulation_computer/utilization",
};
/** A metric path split into its grey group and its name. */
export function ChartPath({ id }: { id: string }) {
  const raw = paths[id] ?? id;
  const path = raw.startsWith("system/") ? siteLabels.workcell + "/" + raw.slice("system/".length)
    : id.startsWith("rtx-") ? siteLabels.research + "/" + id.slice(4)
    : raw === id ? id.replace(/^(arm_[AB]|camera)-/, "$1/") : raw,
    cut = path.lastIndexOf("/") + 1;
  return (
    <span className="chart-path">
      <span>{path.slice(0, cut)}</span>
      {path.slice(cut)}
    </span>
  );
}

// Keep arm identities consistent across charts, including sample age where the camera is first.
function seriesToken(label: string, index: number) {
  if (label === "Arm A") return "--series-1";
  if (label === "Arm B") return "--series-2";
  if (label === "Camera") return "--series-3";
  return "--series-" + ((index % 6) + 1);
}

/** Changes whenever the light or dark theme is applied, so canvases can redraw with the new tokens. */
export function useThemeKey() {
  const [key, setKey] = useState(() => document.documentElement.dataset.theme ?? "");
  useEffect(() => {
    const sync = () => setKey(document.documentElement.dataset.theme ?? "");
    const watch = new MutationObserver(sync);
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("dozo-preferences", sync);
    return () => {
      watch.disconnect();
      window.removeEventListener("dozo-preferences", sync);
    };
  }, []);
  return key;
}

function measurement(value: unknown, unit: string) {
  if (unit === "pts" || unit === "MHz") return fmt(value, 0);
  if (unit === "V" || unit === "s") return fmt(value, 2);
  if (unit === "MiB/s" && typeof value === "number" && value > 0 && value < 0.1)
    return value < 0.001 ? "<0.001" : fmt(value, 3);
  return fmt(value);
}

export type RtxRow = {
  disk_busy_percent?: number | null;
  time: number;
  rx_mib_s?: number | null; tx_mib_s?: number | null;
  disk_read_mib_s?: number | null; disk_write_mib_s?: number | null; disk_free_gib?: number | null;
  cpu_percent: number | null;
  gpu_percent: number | null;
  ram_percent: number | null;
  vram_percent: number | null;
  vram_used_mib: number | null;
  vram_total_mib: number | null;
};
const rtxSpec: Spec<RtxRow> = {
  name: siteLabels.research + " utilization",
  unit: "%",
  channels: [
    ["CPU", (row) => row.cpu_percent],
    ["GPU", (row) => row.gpu_percent],
    ["Host RAM", (row) => row.ram_percent],
    ["VRAM", (row) => row.vram_percent],
  ],
};

export const rtxMetrics: Record<string, Spec<RtxRow>> = {
  utilization: rtxSpec,
  cpu: {name:"CPU load", unit:"%", channels:[["CPU", row => row.cpu_percent]]},
  gpu: {name:"GPU load", unit:"%", channels:[["GPU", row => row.gpu_percent]]},
  memory: {name:"Memory utilization", unit:"%", channels:[["Host RAM", row => row.ram_percent], ["VRAM", row => row.vram_percent]]},
  vram: {name:"GPU memory", unit:"GiB", channels:[["Used", row => row.vram_used_mib == null ? null : row.vram_used_mib / 1024], ["Total", row => row.vram_total_mib == null ? null : row.vram_total_mib / 1024]]},
  busy: {name:"Storage utilization", unit:"%", channels:[["Disk busy", row => row.disk_busy_percent]]},
  network: {name:"Network throughput", unit:"MiB/s", channels:[["Receive", row => row.rx_mib_s], ["Transmit", row => row.tx_mib_s]]},
  disk: {name:"Disk throughput", unit:"MiB/s", channels:[["Read", row => row.disk_read_mib_s], ["Write", row => row.disk_write_mib_s]]},
  storage: {name:"Free storage", unit:"GiB", channels:[["Free", row => row.disk_free_gib]]},
};

const hms = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
type Hover = {
  time: number;
  values: (number | null | undefined)[];
  onLeft: boolean;
};

type Reading = {value: number; at: number; delta: number | null};

// Null rows stay null in the graph. Each legend remembers the last measured
// value for its own channel, including zero, until its query is cleared.
function useReadings<T extends {time: number}>(rows: T[], channels: Channel<T>[], archived = false) {
  const accepted = useRef<(Reading | undefined)[]>([]);
  const readings = useMemo(() => channels.map(([, read], channel) => {
    if (!rows.length) return;
    for (let i = rows.length - 1; i >= 0; i--) {
      const value = read(rows[i]);
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      for (let j = 0; j < i; j++) {
        const first = read(rows[j]);
        if (typeof first === "number" && Number.isFinite(first)) return {value, at:rows[i].time, delta:value - first};
      }
      return {value, at:rows[i].time, delta:null};
    }
    const prior = accepted.current[channel];
    if (!archived && prior && prior.at <= rows[rows.length - 1].time) return {...prior, delta:null};
  }), [rows, channels, archived]);
  useLayoutEffect(() => { accepted.current = readings; }, [readings]);
  return readings;
}

function ObservedTime({at}: {at:number}) {
  const when = new Date(at * 1000);
  return <time dateTime={when.toISOString()} title={when.toLocaleString()}>{hms.format(when)}</time>;
}

function Timeline<T extends { time: number }>({
  id,
  spec,
  rows,
  live,
  gapAfter = site.telemetry.interval_s * 3,
  archived = false,
  paused = false,
}: {
  id: string;
  spec: Spec<T>;
  rows: T[];
  live: boolean;
  gapAfter?: number;
  archived?: boolean;
  paused?: boolean;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const data = useRef<[number[], ...(number | null)[][]]>([[], ...spec.channels.map(() => [])]);
  const priorRows = useRef<T[]>([]);
  const reveal = useRef(false);
  const theme = useThemeKey();
  const [hover, setHover] = useState<Hover | null>(null);
  const setting = "dozo.chart.hidden." + id;
  const readHidden = () => {
    const saved = loadSetting<string[]>(setting, []);
    return Array.isArray(saved)
      ? saved.filter((name) => spec.channels.some(([s]) => s === name))
      : [];
  };
  const [hidden, setHidden] = useState<string[]>(readHidden);
  const hiddenNow = useRef(hidden);
  hiddenNow.current = hidden;
  useEffect(() => {
    // An expanded panel, a docked instrument and a separate browser window can show the same chart.
    const sameWindow = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; hidden: string[] }>)
        .detail;
      if (detail.id === id) setHidden(detail.hidden);
    };
    const otherWindow = (event: StorageEvent) => {
      if (!event.key || event.key === setting) setHidden(readHidden());
    };
    window.addEventListener("dozo-chart-legend", sameWindow);
    window.addEventListener("storage", otherWindow);
    return () => {
      window.removeEventListener("dozo-chart-legend", sameWindow);
      window.removeEventListener("storage", otherWindow);
    };
  }, [id, setting, spec]);

  // Colours come from the theme tokens, so the plot is rebuilt when the theme changes.
  useEffect(() => {
    const el = ref.current!;
    const css = getComputedStyle(el);
    const tone = (name: string) => css.getPropertyValue(name).trim();
    const axisFont = "10px " + tone("--mono");
    const axis = {
      font: axisFont,
      stroke: tone("--faint"),
      ticks: { show: false },
    };
    const surface = tone("--surface");
    const colors = spec.channels.map(([label], i) => tone(seriesToken(label, i)));
    const p = new uPlot(
      {
        width: Math.max(90, el.clientWidth),
        height: Math.max(48, el.clientHeight),
        padding: [8, 10, 0, 0],
        legend: { show: false },
        scales: spec.unit === "%" ? { y: { range: [0, 100] } } : {},
        cursor: {
          y: false,
          drag: { x: false, y: false },
          points: { size: 7, width: 1 },
        },
        axes: [
          {
            ...axis,
            size: 20,
            space: 70,
            grid: { show: false },
            values: (_u, ticks) =>
              ticks.map((t) => hms.format(t * 1000).slice(3)),
          },
          {
            ...axis,
            size: 40,
            space: 28,
            grid: { stroke: tone("--chart-grid"), width: 1 },
            ...(spec.unit === "%"
              ? {
                  // Percentage endpoints stay meaningful even when a dashboard tile is short.
                  splits: (u: uPlot) => {
                    const height = u.bbox.height / uPlot.pxRatio;
                    return height >= 112 ? [0, 25, 50, 75, 100] : height >= 50 ? [0, 50, 100] : [0, 100];
                  },
                  values: (_u: uPlot, ticks: number[]) =>
                    ticks.map((v) => v + "%"),
                }
              : {}),
          },
        ],
        series: [
          {},
          ...spec.channels.map(([label], i) => ({
            label,
            stroke: colors[i],
            ...(!archived && { paths: historyPath }),
            width: 1.5,
            spanGaps: false,
            points: { show: false },
          })),
        ],
        hooks: {
          // Mark the latest sample of each visible series, as the chart card does.
          draw: [
            (u) => {
              if (!archived) drawTail(u, colors, reveal.current);
              reveal.current = false;
              const ctx = u.ctx;
              u.series.forEach((s, k) => {
                if (!k || !s.show) return;
                const ys = u.data[k];
                let i = ys.length - 1;
                while (i >= 0 && ys[i] == null) i--;
                if (i < 0) return;
                const x = u.valToPos(u.data[0][i], "x", true),
                  y = u.valToPos(ys[i] as number, "y", true);
                ctx.beginPath();
                ctx.arc(x, y, 3.5 * devicePixelRatio, 0, 2 * Math.PI);
                ctx.fillStyle = colors[k - 1];
                ctx.strokeStyle = surface;
                ctx.lineWidth = 1.5 * devicePixelRatio;
                ctx.fill();
                ctx.stroke();
              });
            },
          ],
          setCursor: [
            (u) => {
              const index = u.cursor.idx;
              if (
                index == null ||
                (u.cursor.left ?? -1) < 0 ||
                u.data[0][index] == null
              ) {
                setHover(null);
                return;
              }
              const x = (u.cursor.left ?? 0) + u.over.offsetLeft;
              el.parentElement?.style.setProperty("--cursor-x", x + "px");
              const time = u.data[0][index],
                onLeft = x > el.clientWidth / 2;
              setHover((previous) =>
                previous?.time === time && previous.onLeft === onLeft
                  ? previous
                  : {
                      time,
                      onLeft,
                      values: spec.channels.map((_, k) => u.data[k + 1][index]),
                    },
              );
            },
          ],
        },
      },
      data.current,
      el,
    );
    spec.channels.forEach(([name], i) => {
      if (hiddenNow.current.includes(name)) p.setSeries(i + 1, { show: false });
    });
    plot.current = p;
    const ro = new ResizeObserver(() => {
      const width = Math.max(90, el.clientWidth), height = Math.max(48, el.clientHeight);
      if (p.width !== width || p.height !== height) p.setSize({width, height});
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      p.destroy();
      plot.current = null;
    };
  }, [spec, theme, archived]);
  useEffect(() => {
    const p = plot.current;
    p?.batch(() =>
      spec.channels.forEach(([name], i) => {
        const show = !hidden.includes(name);
        if (p.series[i + 1].show !== show) p.setSeries(i + 1, { show });
      }),
    );
  }, [spec, hidden]);
  useEffect(() => {
    const previous = priorRows.current;
    if (previous === rows) return;
    const columns = data.current, [times, ...values] = columns;
    const start = rows.length ? previous.indexOf(rows[0]) : -1;
    const retained = start < 0 ? 0 : previous.length - start;
    // An archive page can be replaced or corrected; retain only an identical prefix.
    let overlap = retained <= rows.length ? retained : 0;
    for (let i = 0; i < overlap; i++) {
      if (previous[start + i] !== rows[i]) overlap = 0;
    }
    if (!overlap) columns.forEach(column => { column.length = 0; });
    else if (start > 0) {
      const trim = times.indexOf(rows[0].time);
      columns.forEach(column => column.splice(0, trim));
    }
    for (let i = overlap; i < rows.length; i++) {
      const row = rows[i], previousTime = times.at(-1);
      if (previousTime != null && row.time - previousTime > gapAfter) {
        times.push((row.time + previousTime) / 2);
        values.forEach(series => series.push(null));
      }
      times.push(row.time);
      spec.channels.forEach(([, read], k) => {
        const value = read(row);
        values[k].push(typeof value === "number" && Number.isFinite(value) ? value : null);
      });
    }
    priorRows.current = rows;
    reveal.current = !archived && overlap > 0 && overlap + 1 === rows.length;
    plot.current?.setData(columns);
  }, [archived, gapAfter, rows, spec]);
  const allHidden = hidden.length === spec.channels.length;
  const toggle = (label: string) => {
    const next = hidden.includes(label)
      ? hidden.filter((name) => name !== label)
      : [...hidden, label];
    saveSetting(setting, next);
    window.dispatchEvent(
      new CustomEvent("dozo-chart-legend", { detail: { id, hidden: next } }),
    );
  };
  const readings = useReadings(rows, spec.channels, archived);
  const measuredAt = Math.max(...readings.map(reading => reading?.at ?? -Infinity));
  const lastRow = rows.at(-1)?.time;
  const stale = !archived && Number.isFinite(measuredAt) && (!live || measuredAt !== lastRow);
  return (
    <div
      className="chart"
      data-chart={id}
      data-freshness={stale ? "stale" : archived ? "archive" : rows.length && live ? "live" : "waiting"}
      data-series-count={spec.channels.length}
      data-sample-count={rows.length}
    >
      <div className="chart-head">
        <div className="chart-name">
          <ChartPath id={id} />
          <span className="chart-unit">
            {paused && <>Not monitored · </>}{stale ? <span className="chart-stale">Last measured <ObservedTime at={measuredAt}/></span> : <>{spec.name} · {spec.unit}</>}
          </span>
        </div>
        {!archived && <button type="button" className="chart-history-button" aria-label={"Browse " + spec.name + " history"} title="Browse recorded history" onClick={() => setHistoryOpen(true)}><Icon name="clock" size={13}/>History</button>}
        <dl className="chart-readouts" aria-label={spec.name + " legend"}>
          {spec.channels.map(([label], i) => {
            const reading = readings[i];
            const prior = !!reading && reading.at !== lastRow && reading.at !== (stale ? measuredAt : null);
            const change = reading?.delta == null ? "" : measurement(Math.abs(reading.delta), spec.unit);
            return (
              <div key={label} data-hidden={hidden.includes(label)}>
                <dt>
                  <button
                    type="button"
                    aria-pressed={!hidden.includes(label)}
                    aria-label={label}
                    title={(hidden.includes(label) ? "Show " : "Hide ") + label}
                    onClick={() => toggle(label)}
                  >
                    <i
                      style={{ backgroundColor: `var(${seriesToken(label, i)})` }}
                    />
                    {label}
                  </button>
                </dt>
                <dd title={reading ? "Measured " + new Date(reading.at * 1000).toLocaleString() : "No measurement"}>
                  {measurement(reading?.value, spec.unit)}
                  {reading && <small>{spec.unit}</small>}
                  {prior && <small className="chart-stale">Last <ObservedTime at={reading.at}/></small>}
                  {reading?.delta != null && !prior && !/^0(?:\.0+)?$/.test(change) && (
                    <small className="chart-delta" title={spec.unit === "%" ? "Change in percentage points over this window" : "Change over this window"}>
                      {(reading.delta >= 0 ? "▲" : "▼") +
                        change}
                    </small>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
      <div className="plot" ref={ref} />
      {!Number.isFinite(measuredAt) && !allHidden && (
        <span className="chart-empty">
          {archived ? "No recorded samples in this window" : rows.length ? "No measurements for these signals" : "Waiting for samples"}
        </span>
      )}
      {historyOpen && <HistoryDialog id={id} spec={spec} close={() => setHistoryOpen(false)} />}
      {allHidden && <span className="chart-empty">All series hidden</span>}
      {hover && rows.length > 0 && !allHidden && (
        <output
          className="chart-tooltip"
          data-left={hover.onLeft}
          aria-live="off"
        >
          <time>{hms.format(hover.time * 1000)}</time>
          {spec.channels.map(([label], i) =>
            hidden.includes(label) ? null : (
              <span key={label}>
                <i
                  style={{ backgroundColor: `var(${seriesToken(label, i)})` }}
                />
                {label}
                <b>
                  {measurement(hover.values[i], spec.unit)} {spec.unit}
                </b>
              </span>
            ),
          )}
        </output>
      )}
    </div>
  );
}

function localInput(epoch: number) {
  const date = new Date(epoch * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

function HistoryDialog<T extends { time: number }>({id, spec, close}: {id: string; spec: Spec<T>; close: () => void}) {
  const [end, setEnd] = useState(() => Math.floor(Date.now() / 1000));
  const [draft, setDraft] = useState(() => localInput(end));
  const {data, error} = useHostTelemetry<T>(id.startsWith("rtx-") ? "research" : "workcell", false, end);
  const now = Math.floor(Date.now() / 1000), window = site.telemetry.chart_window_s;
  const earliest = now - site.telemetry.retention_s;
  const chosen = Date.parse(draft) / 1000;
  const select = (t: number) => { setEnd(t); setDraft(localInput(t)); };
  const title = spec.name + " history";
  return <Dialog open wide title={title} icon="clock" onClose={close}>
    <div className="history-window">
      <label>Window ending · local time
        <input type="datetime-local" step="1" aria-label="Window ending" min={localInput(earliest)} max={localInput(now)}
          value={draft} onChange={e => setDraft(e.target.value)}/>
      </label>
      <button className="btn sm" disabled={!Number.isFinite(chosen) || chosen < earliest || chosen > now}
        onClick={() => select(chosen)}>Show</button>
      <button className="icon-btn" aria-label="Previous window" disabled={end-window < earliest}
        onClick={() => select(end-window)}><Icon name="left" size={15}/></button>
      <button className="icon-btn" aria-label="Next window" disabled={end >= now}
        onClick={() => select(Math.min(end+window,now))}><Icon name="right" size={15}/></button>
    </div>
    <p className="label">{new Date((end-window)*1000).toLocaleString()} – {new Date(end*1000).toLocaleString()} · {data ? data.samples.length + " recorded samples" : error || "Loading history…"}</p>
    {data && <Timeline id={id} spec={spec} rows={data.samples} live={!!data.samples.length} archived />}
  </Dialog>;
}

export const Chart = memo(function Chart({
  id,
  rows,
  live,
  paused,
}: {
  id: string;
  rows: Metric[];
  paused?: boolean;
  live: boolean;
}) {
  return (
    <Timeline key={id} id={id} spec={charts[id]} rows={rows} live={live} paused={paused} />
  );
});

export function ResearchChart({id, rows, live}: {id:string; rows:RtxRow[]; live:boolean}) {
  return <Timeline id={id} spec={rtxMetrics[id.slice(4)]} rows={rows} live={live} />;
}

const noRtxRows: RtxRow[] = [];

const vramCapacity: Channel<RtxRow>[] = [
  ["Used", row => row.vram_total_mib != null ? row.vram_used_mib : null],
  ["Total", row => row.vram_used_mib != null ? row.vram_total_mib : null],
];

export function RtxTelemetry() {
  const [metric, setMetric] = useState("utilization");
  const { data, error, fresh } = useHostTelemetry<RtxRow>("research");
  const rows = data?.samples ?? noRtxRows;
  const latest = rows.at(-1);
  const [used, total] = useReadings(rows, vramCapacity);
  return (
    <section className="card rtx-telemetry" aria-label={siteLabels.research + " telemetry"}>
      <div className="card-head">
        <Icon name="activity" size={16} />
        <h2>{siteLabels.research}</h2>
        <Select aria-label={siteLabels.research + " metric"} value={metric} onValueChange={setMetric}>
          {Object.entries(rtxMetrics).map(([key,spec]) => <option key={key} value={key}>{key === "utilization" ? "Utilization" : spec.name}</option>)}
        </Select>
        <span className="rtx-memory mono label">
          {used && total
            ? <>VRAM {fmt(used.value / 1024)} / {fmt(total.value / 1024)} GiB {(!fresh || used.at !== latest?.time) && <span className="chart-stale">· Last measured <ObservedTime at={used.at}/></span>}</>
            : error
              ? "Telemetry unavailable"
              : !fresh
                ? "Awaiting samples"
                : "VRAM unavailable"}
        </span>
      </div>
      <Timeline
        key={metric}
        id={"rtx-" + metric}
        spec={rtxMetrics[metric]}
        rows={rows}
        live={fresh}
      />
    </section>
  );
}
