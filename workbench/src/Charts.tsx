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
  loadSetting,
  saveSetting,
  type Metric,
} from "./data";

import { ChartPath, charts, rtxMetrics, type Channel, type RtxRow, type Spec } from "./chartSpecs";
import { useThemeKey } from "./ui/useThemeKey";
export { useThemeKey } from "./ui/useThemeKey";

// Keep arm identities consistent across charts, including sample age where the camera is first.
function seriesToken(label: string, index: number) {
  if (label === "Arm A") return "--series-1";
  if (label === "Arm B") return "--series-2";
  if (label === "Camera") return "--series-3";
  return "--series-" + ((index % 6) + 1);
}

function measurement(value: unknown, unit: string) {
  if (unit === "pts" || unit === "MHz") return fmt(value, 0);
  if (unit === "V" || unit === "s") return fmt(value, 2);
  if (unit === "MiB/s" && typeof value === "number" && value > 0 && value < 0.1)
    return value < 0.001 ? "<0.001" : fmt(value, 3);
  return fmt(value);
}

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
