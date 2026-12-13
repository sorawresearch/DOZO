// Streaming telemetry charts drawn with uPlot: the chart card (Timeline) for Onboard Computer and Simulation
// Computer metrics, its recorded-history dialog, and the Simulation Computer card on the Simulation page.
// Live samples come from the caller (spatial/workcellReadings.tsx for main.tsx and camera/Camera.tsx); the
// history dialog and RtxTelemetry read useHostTelemetry, which polls GET /api/telemetry (Onboard Computer) or
// GET /api/sim/telemetry (Simulation Computer). Names, units and channels come from chartSpecs.tsx, line
// colors from the --series-* tokens in theme.css, and every time follows Settings → Time zone (ui/time.tsx).
import { useHostTelemetry } from "./hostTelemetry";
import { site, siteLabels } from "./site";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { drawTail, historyPath } from "./chartTail";
import { Dialog, Icon, Time, formatAt, useTimeFormat } from "./ui";
import { Select } from "./ui/Select";
import uPlot from "uplot";
import { useUiScale } from "./ui/useUiScale";
import "uplot/dist/uPlot.min.css";
import {
  fmt,
  loadSetting,
  saveSetting,
  type Metric,
} from "./data";

import { ChartPath, charts, rtxMetrics, type Channel, type RtxRow, type Spec } from "./chartSpecs";

// The same signal keeps its overview color in a single-metric panel and in history.
// Returns the name of a theme.css custom property. Signals without a fixed color take --series-1 to --series-6
// by channel position, in that order, so adjacent lines stay distinguishable; VRAM capacity uses the neutral
// --series-base so the used amount stands out against it.
function seriesToken(id: string, label: string, index: number) {
  if (label === "GPU") return "--series-2";
  if (label === "Host RAM" || label === "Shared RAM" || id === "memory") return "--series-3";
  if (id === "rtx-vram") return label === "Total" ? "--series-base" : "--series-4";
  if (label === "VRAM" || label === "Disk busy" || id === "busy") return "--series-4";
  if (label === "Arm A") return "--series-1";
  if (label === "Arm B") return "--series-2";
  if (label === "Camera") return "--series-3";
  return "--series-" + ((index % 6) + 1);
}

// A reading as text with the precision its unit needs: whole points and MHz, hundredths of volts and seconds,
// and small nonzero transfer rates down to a thousandth of a MiB/s before they read "<0.001".
function measurement(value: unknown, unit: string) {
  if (unit === "pts" || unit === "MHz") return fmt(value, 0);
  if (unit === "V" || unit === "s") return fmt(value, 2);
  if (unit === "MiB/s" && typeof value === "number" && value > 0 && value < 0.1)
    return value < 0.001 ? "<0.001" : fmt(value, 3);
  return fmt(value);
}

// The sample under the pointer: its time (seconds since the epoch), one value per channel, and whether the
// tooltip goes on the left because the pointer is in the right half of the plot.
type Hover = {
  time: number;
  values: (number | null | undefined)[];
  onLeft: boolean;
};

// A channel's latest measured value, its sample time (seconds since the epoch), and its change since the first
// measured sample in the window (null when the window holds only one).
type Reading = {value: number; at: number; delta: number | null};

// Null rows stay null in the graph. Each legend remembers the last measured
// value for its own channel, including zero, until its query is cleared.
// Returns one Reading (or undefined) per channel. When the current window has no finite value for a channel,
// a live chart keeps that channel's previous reading, without a change, as long as it is not newer than the
// window's last row; an archived window shows only what it holds.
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

// A sample time with seconds in the shared format (seconds since the epoch).
function ObservedTime({at}: {at:number}) {
  return <Time at={at} style="time-seconds" />;
}

// One chart card: header with name, unit, freshness and a legend of the latest readings, the uPlot plot, a
// pointer tooltip, and the History dialog for a live chart.
// - `id`: the chart ID from chartSpecs.tsx ("rtx-" for the Simulation Computer). It keys the colors, the
//   saved hidden series (`dozo.chart.hidden.<id>`) and the `data-chart` attribute.
// - `rows`: samples in time order (`time` in seconds). Rows that persist between updates keep their object
//   identity, so a new sample is appended instead of rebuilding the plot.
// - `live`: the source is delivering now; otherwise the newest measurement is labeled with its time.
// - `gapAfter`: seconds without a sample after which the line breaks (default three telemetry intervals).
// - `archived`: a recorded window in the History dialog: no animated tail, no History button, no carry-over.
// - `paused`: the device is excluded from monitoring; the header says so.
// The plot is an image labeled with the metric and unit and described by the legend, whose buttons show or hide
// each series (`aria-pressed`). The tooltip is for pointers only; the legend carries the readings for keyboard
// and screen reader users.
function Timeline<T extends { time: number }>({
  id,
  spec,
  rows,
  live,
  gapAfter = site.telemetry.interval_s * 3,
  archived = false,
  paused = false,
  unavailable = false,
}: {
  id: string;
  spec: Spec<T>;
  rows: T[];
  live: boolean;
  gapAfter?: number;
  archived?: boolean;
  paused?: boolean;
  /** The last telemetry read failed. The reader retries with backoff. */
  unavailable?: boolean;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const legendId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const data = useRef<[number[], ...(number | null)[][]]>([[], ...spec.channels.map(() => [])]);
  const priorRows = useRef<T[]>([]);
  const reveal = useRef(false);
  const scale = useUiScale();
  const [hover, setHover] = useState<Hover | null>(null);
  // Tick labels follow Settings → Time zone without the " UTC" suffix; the tooltip and legend times carry it
  // when UTC is chosen. The ref lets the axis formatter read the current choice without rebuilding the plot.
  const time = useTimeFormat();
  const utc = useRef(time.utc);
  utc.current = time.utc;
  const setting = "dozo.chart.hidden." + id;
  const readHidden = () => {
    const saved = loadSetting<string[]>(setting, []);
    return Array.isArray(saved)
      ? saved.filter((name) => spec.channels.some(([s]) => s === name))
      : [];
  };
  // Hidden series are saved per chart in the browser and shared with every view of the same chart.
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

  // Build the uPlot instance once per chart, scale and mode; data updates below reuse it. Colors and fonts are
  // read from the computed theme tokens because uPlot draws on a canvas.
  useEffect(() => {
    const el = ref.current!;
    const css = getComputedStyle(el);
    const tone = (name: string) => css.getPropertyValue(name).trim();
    const axisFont = 12 * scale + "px " + tone("--mono");
    const axis = {
      font: axisFont,
      stroke: tone("--muted"),
      border: { show: true, stroke: tone("--stroke"), width: 1 },
      ticks: { show: false },
    };
    const surface = tone("--surface");
    const colors = spec.channels.map(([label], i) => tone(seriesToken(id, label, i)));
    const p = new uPlot(
      {
        width: Math.max(90, el.clientWidth),
        height: Math.max(48, el.clientHeight),
        padding: [8 * scale, 32 * scale, 0, 0],
        legend: { show: false },
        scales: spec.unit === "%" ? { y: { range: [0, 100] } } : {},
        cursor: {
          y: false,
          drag: { x: false, y: false },
          points: { size: 8 * scale, width: 1, stroke: surface, fill: (_, i) => colors[i - 1] },
        },
        axes: [
          {
            ...axis,
            size: 22 * scale,
            space: 70 * scale,
            grid: { show: false },
            // The next round time can fall beyond a narrow plot. Keep every tick inside its window.
            splits: (_u, _axis, min, max, increment) => {
              const step = Math.max(1, Math.ceil(increment));
              const first = Math.ceil(min / step) * step;
              if (first > max) return [(min + max) / 2];
              return Array.from({ length: Math.floor((max - first) / step) + 1 }, (_, i) => first + i * step);
            },
            values: (_u, ticks) => ticks.map(t => formatAt(t, "time-seconds", { utc: utc.current, zone: false })),
          },
          {
            ...axis,
            // Fit the widest tick label, so neither "100%" nor "0.000" is clipped at the canvas edge.
            size: (u: uPlot, values: string[] | null) => {
              u.ctx.save();
              u.ctx.font = axisFont;
              const widest = Math.max(0, ...(values ?? []).map(v => u.ctx.measureText(v).width));
              u.ctx.restore();
              return Math.max(spec.unit === "%" ? 40 * scale : 32 * scale, Math.ceil(widest + 14 * scale));
            },
            space: 28 * scale,
            grid: { stroke: tone("--chart-grid"), width: 1 },
            ...(spec.unit === "%"
              ? {
                  // Percentage endpoints stay meaningful even when a dashboard tile is short.
                  splits: (u: uPlot) => {
                    const height = u.bbox.height / uPlot.pxRatio;
                    return height >= 112 * scale ? [0, 25, 50, 75, 100] : height >= 50 * scale ? [0, 50, 100] : [0, 100];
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
            width: 1.75 * scale,
            pxAlign: false,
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
                ctx.arc(x, y, 3.5 * scale * uPlot.pxRatio, 0, 2 * Math.PI);
                ctx.fillStyle = colors[k - 1];
                ctx.strokeStyle = surface;
                ctx.lineWidth = 1.5 * scale * uPlot.pxRatio;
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
              // The tooltip is placed from the card's --cursor-x; set it directly to avoid a render per pointer move.
              el.parentElement?.style.setProperty("--cursor-x", x + el.offsetLeft + "px");
              const time = u.data[0][index],
                onLeft = x > el.clientWidth / 2;
              // Re-render only when the hovered sample or the tooltip side changes.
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
  }, [id, spec, scale, archived]);
  // Relabel the time axis in place when the time zone changes.
  useEffect(() => { plot.current?.redraw(false, true); }, [time.utc]);
  useEffect(() => {
    const p = plot.current;
    p?.batch(() =>
      spec.channels.forEach(([name], i) => {
        const show = !hidden.includes(name);
        if (p.series[i + 1].show !== show) p.setSeries(i + 1, { show });
      }),
    );
  }, [spec, hidden]);
  // Apply new rows to the plot's columns in place. A live window slides: when the new rows start inside the
  // previous ones, drop the samples that left the window and append only the new ones.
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
      // A null point midway breaks the line across a gap instead of drawing through missing samples.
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
    // Animate the new tail only when the retained rows gained exactly one sample (old ones may have left the window).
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
  // Stale: something was measured, but the source stopped delivering or no channel has a value in the newest row.
  const stale = !archived && Number.isFinite(measuredAt) && (!live || measuredAt !== lastRow);
  return (
    <div
      className="chart"
      data-chart={id}
      data-freshness={stale ? "stale" : archived ? "archive" : rows.length && live ? "live" : "waiting"}
      data-series-count={spec.channels.length}
      data-sample-count={rows.length}
      data-empty={!Number.isFinite(measuredAt) || allHidden || undefined}
    >
      <div className="chart-head">
        <div className="chart-name">
          <ChartPath id={id} />
          <span className="chart-unit">
            {paused && <>Not monitored · </>}{stale ? <span className="chart-stale">Last measured <ObservedTime at={measuredAt}/></span> : <>{spec.name} · {spec.unit}</>}
          </span>
        </div>
        {!archived && <button type="button" className="chart-history-button" aria-label={"Browse " + spec.name + " history"} title="Browse recorded history" onClick={() => setHistoryOpen(true)}><Icon name="clock" size={13}/>History</button>}
        <dl className="chart-readouts" id={legendId} aria-label={spec.name + " legend"}>
          {spec.channels.map(([label], i) => {
            const reading = readings[i];
            // A reading older than the newest row shows its own time, unless the header already shows it as stale.
            const prior = !!reading && reading.at !== lastRow && reading.at !== (stale ? measuredAt : null);
            const change = reading?.delta == null ? "" : measurement(Math.abs(reading.delta), spec.unit);
            return (
              <div key={label} data-hidden={hidden.includes(label)}>
                <dt>
                  <button
                    type="button"
                    aria-pressed={!hidden.includes(label)}
                    aria-label={label}
                    aria-describedby={legendId + "-" + i}
                    title={(hidden.includes(label) ? "Show " : "Hide ") + label}
                    onClick={() => toggle(label)}
                  >
                    <i
                      style={{ backgroundColor: `var(${seriesToken(id, label, i)})` }}
                    />
                    {label}
                  </button>
                </dt>
                <dd id={legendId + "-" + i} title={reading ? "Measured " + time.full(reading.at) : "No measurement"}>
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
      <div className="plot" ref={ref} role="img" aria-label={spec.name + " (" + spec.unit + ")"} aria-describedby={legendId}>
      </div>
      {!Number.isFinite(measuredAt) && !allHidden && (
        <span className="chart-empty">
          {archived ? "No recorded samples in this window" : unavailable ? "Telemetry unavailable · retrying" : rows.length ? "No measurements for these signals" : "Waiting for samples"}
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
          <ObservedTime at={hover.time} />
          {spec.channels.map(([label], i) =>
            hidden.includes(label) ? null : (
              <span key={label}>
                <i
                  style={{ backgroundColor: `var(${seriesToken(id, label, i)})` }}
                />
                {label}
                <b>
                  {hover.values[i] == null ? "—" : measurement(hover.values[i], spec.unit) + " " + spec.unit}
                </b>
              </span>
            ),
          )}
        </output>
      )}
    </div>
  );
}

/**
 * The value of a datetime-local input (`YYYY-MM-DDTHH:MM:SS`) in the Settings time zone, and back to seconds.
 * `utc` is the saved Time zone preference; local time uses the browser's offset at that instant.
 */
function zonedInput(epoch: number, utc: boolean) {
  const date = new Date(epoch * 1000);
  return new Date(date.getTime() - (utc ? 0 : date.getTimezoneOffset() * 60000)).toISOString().slice(0, 19);
}
const zonedSeconds = (value: string, utc: boolean) => Date.parse(value + (utc ? "Z" : "")) / 1000;

// Recorded history of one chart: a window of `site.telemetry.chart_window_s` seconds ending at a chosen time,
// read from the telemetry archive (useHostTelemetry with `before`), within `site.telemetry.retention_s` of now.
// The end time is typed in the Settings time zone; Show stays disabled for an invalid or out-of-range time,
// and the arrows step by one window.
function HistoryDialog<T extends { time: number }>({id, spec, close}: {id: string; spec: Spec<T>; close: () => void}) {
  const time = useTimeFormat();
  const localInput = (epoch: number) => zonedInput(epoch, time.utc);
  const [end, setEnd] = useState(() => Math.floor(Date.now() / 1000));
  const [draft, setDraft] = useState(() => localInput(end));
  // A changed time zone rewrites the chosen end in the new zone.
  const shown = useRef(time.utc);
  useEffect(() => {
    if (shown.current === time.utc) return;
    shown.current = time.utc;
    setDraft(zonedInput(end, time.utc));
  }, [time.utc, end]);
  const {data, error} = useHostTelemetry<T>(id.startsWith("rtx-") ? "research" : "workcell", false, end);
  const now = Math.floor(Date.now() / 1000), window = site.telemetry.chart_window_s;
  const earliest = now - site.telemetry.retention_s;
  const chosen = zonedSeconds(draft, time.utc);
  const select = (t: number) => { setEnd(t); setDraft(localInput(t)); };
  const title = spec.name + " history";
  return <Dialog open wide title={title} icon="clock" onClose={close}>
    <div className="history-window">
      <label>Window ending · {time.utc ? "UTC" : "local time"}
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
    <p className="label">{time(end-window, "seconds", { zone: false })} – {time.full(end)} · {data ? data.samples.length + " recorded samples" : error || "Loading history…"}</p>
    {data && <Timeline id={id} spec={spec} rows={data.samples} live={!!data.samples.length} archived />}
  </Dialog>;
}

/**
 * A live chart card for an Onboard Computer metric from `charts` in chartSpecs.tsx. Used by the Spatial
 * instruments, the Monitoring page and the depth camera page.
 * - `id`: a key of `charts`; the card remounts when it changes.
 * - `rows`: telemetry samples in time order (seconds since the epoch).
 * - `live`: the source is delivering and the device is monitored.
 * - `paused`: the device is excluded in Device participation; the last samples stay visible.
 * - `unavailable`: the last telemetry read failed and is being retried with backoff.
 */
export const Chart = memo(function Chart({
  id,
  rows,
  live,
  paused,
  unavailable,
}: {
  id: string;
  rows: Metric[];
  paused?: boolean;
  live: boolean;
  unavailable?: boolean;
}) {
  return (
    <Timeline key={id} id={id} spec={charts[id]} rows={rows} live={live} paused={paused} unavailable={unavailable} />
  );
});

/**
 * A live chart card for a Simulation Computer metric. `id` is `rtx-` followed by a key of `rtxMetrics`; the
 * other props are as for `Chart`. Used where a panel can show either computer (Spatial windows, Monitoring).
 */
export function ResearchChart({id, rows, live, unavailable}: {id:string; rows:RtxRow[]; live:boolean; unavailable?: boolean}) {
  return <Timeline id={id} spec={rtxMetrics[id.slice(4)]} rows={rows} live={live} unavailable={unavailable} />;
}

const noRtxRows: RtxRow[] = [];

// Used and total VRAM read only from samples that report both, so the readout never pairs two different samples.
const vramCapacity: Channel<RtxRow>[] = [
  ["Used", row => row.vram_total_mib != null ? row.vram_used_mib : null],
  ["Total", row => row.vram_used_mib != null ? row.vram_total_mib : null],
];

/**
 * The Simulation Computer card on the Simulation page: a metric picker, the latest VRAM use, and the chart of
 * the chosen metric. Reads GET /api/sim/telemetry through useHostTelemetry. The picked metric is not saved;
 * the card opens on utilization. A failed read keeps the last samples on screen and marks the chart
 * unavailable while the reader retries.
 */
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
              : !rows.length
                ? "Awaiting samples"
                : "VRAM not reported"}
        </span>
      </div>
      <Timeline
        key={metric}
        id={"rtx-" + metric}
        spec={rtxMetrics[metric]}
        rows={rows}
        live={fresh}
        unavailable={!!error}
      />
    </section>
  );
}
