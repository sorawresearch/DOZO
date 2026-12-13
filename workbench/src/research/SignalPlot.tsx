import { useCallback, useState, type RefObject } from "react";
import type { ECharts } from "echarts/core";
import type { CustomSeriesOption, LineSeriesOption, ScatterSeriesOption } from "echarts/charts";
import { ResearchPlot, type PlotTheme } from "../ui";
import { displayMetric } from "./api";
import { traceColor } from "./trainingMetricSeries";

export type Sample = {
  x: number;
  shown: number | null;
  raw?: number | null;
  low?: number | null;
  high?: number | null;
};
export type Trace = { label: string; color?: string; style?: "solid" | "dashed" | "dotted"; points: Sample[] };

// A band is drawn only across consecutive complete intervals. Using the two recorded
// bounds directly also works for negative values and intervals that straddle zero.
function intervalBand(points: Sample[], color: string): CustomSeriesOption | null {
  const data: number[][] = [];
  const segments = new Map<number, number[][]>();
  let segment: number[][] | undefined;
  for (const { x, shown, low, high } of points) {
    if (shown == null || low == null || high == null || low > high) {
      segment = undefined;
      continue;
    }
    if (!segment) {
      segment = [];
      segments.set(data.length, segment);
    }
    const point = [x, low, high];
    segment.push(point);
    data.push(point);
  }
  if (!data.length) return null;
  return {
    type: "custom", data, encode: { x: 0, y: [1, 2] }, silent: true, clip: true,
    tooltip: { show: false }, z: 1,
    renderItem({ dataIndex }, api) {
      const rows = segments.get(dataIndex);
      if (!rows) return;
      const top = rows.map(([x, , hi]) => api.coord([x, hi]));
      const bottom = rows.map(([x, lo]) => api.coord([x, lo])).reverse();
      if (rows.length === 1) return {
        type: "line", shape: { x1: top[0][0], x2: bottom[0][0], y1: top[0][1], y2: bottom[0][1] },
        style: { stroke: color, lineWidth: 3, opacity: 0.55 },
      };
      return { type: "polygon", shape: { points: top.concat(bottom) }, style: { fill: color, opacity: 0.16 } };
    },
  };
}

const axisNumber = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 15 });
function tickLabel(value: number) {
  const magnitude = Math.abs(value);
  return magnitude !== 0 && (magnitude < 0.001 || magnitude >= 1e7)
    ? value.toExponential() : axisNumber.format(value);
}

export function CurvePlot({ series, hidden, description, height, logY, wholeTicks, shadePrimary, onInspect, chartRef }: {
  series: readonly Trace[];
  hidden: ReadonlySet<string>;
  description: string;
  height: number;
  logY?: boolean;
  wholeTicks?: boolean;
  shadePrimary?: boolean;
  onInspect: (x: number | null) => void;
  chartRef?: RefObject<ECharts | null>;
}) {
  const option = useCallback(({ color, width, height: plotHeight, scale }: PlotTheme) => {
    const lines: (LineSeriesOption | CustomSeriesOption | ScatterSeriesOption)[] = [];
    series.forEach((trace, i) => {
      if (hidden.has(trace.label)) return;
      const stroke = color(traceColor(trace, i)) || color("--accent");
      const band = intervalBand(trace.points, stroke);
      if (band) lines.push(band);
      if (trace.points.length > 16) {
        // A sparse observation between gaps has no line segment of its own.
        const isolated = trace.points.flatMap(({ x, shown }, j, points) =>
          shown != null && points[j - 1]?.shown == null && points[j + 1]?.shown == null ? [[x, shown]] : []);
        if (isolated.length) lines.push({ type: "scatter", data: isolated, silent: true,
          tooltip: { show: false }, symbolSize: 5 * scale, itemStyle: { color: stroke, opacity: 1 } });
      }
      // A subtle wash identifies the primary run. Keep signed and logarithmic curves unfilled.
      const shade = i === 0 && shadePrimary && !logY && trace.points.every(p => p.shown == null || p.shown >= 0);
      lines.push({
        type: "line", name: trace.label, smooth: false, connectNulls: false,
        data: trace.points.map(({ x, shown }) => [x, shown]),
        lineStyle: { color: stroke, width: 2 * scale, type: trace.style, join: "round" }, itemStyle: { color: stroke },
        areaStyle: shade ? {
          opacity: 0.15, color: {
            type: "linear", x: 0, y: 0, x2: 0, y2: 1,
            colorStops: [{ offset: 0, color: stroke }, { offset: 1, color: "transparent" }],
          },
        } : undefined,
        symbol: "circle", symbolSize: 5 * scale, showSymbol: trace.points.length <= 16,
        emphasis: { disabled: true }, z: 3,
      });
    });
    const axis = {
      axisLine: { show: true, onZero: false, lineStyle: { color: color("--stroke") } },
      axisTick: { show: false },
      axisLabel: { color: color("--muted"), fontSize: 11 * scale, fontFamily: color("--mono"),
        hideOverlap: true, margin: 8 * scale, formatter: tickLabel },
    };
    return {
      grid: { left: 3 * scale, top: 10 * scale, bottom: 5 * scale, right: 10 * scale, outerBoundsMode: "same" },
      xAxis: { ...axis, type: "value", scale: true, minInterval: wholeTicks ? 1 : undefined,
        splitNumber: Math.max(2, Math.min(12, Math.floor((width / scale - 40) / 86))),
        splitLine: { show: false }, axisLabel: { ...axis.axisLabel,
          formatter: (n: number) => wholeTicks && !Number.isInteger(n) ? "" : tickLabel(n) } },
      yAxis: { ...axis, type: logY ? "log" : "value", scale: true,
        splitNumber: Math.max(2, Math.min(7, Math.round((plotHeight / scale - 30) / 30))),
        axisTick: { show: true, length: 4 * scale, lineStyle: { color: color("--stroke") } },
        splitLine: { lineStyle: { color: color("--chart-grid") } },
      },
      tooltip: { trigger: "axis", showContent: false, renderMode: "richText",
        axisPointer: { axis: "x", snap: true, lineStyle: { color: color("--faint"), type: "dashed" } } },
      series: lines,
    };
  }, [series, hidden, wholeTicks, logY, shadePrimary]);
  if (series.every(trace => hidden.has(trace.label))) return (
    <p className="tc-empty">All curves are hidden. Select a reading to show its curve.</p>
  );
  return <ResearchPlot label={description} height={height} className="tc-plot" chartRef={chartRef}
    option={option} onInspect={onInspect} />;
}

/** Page of recorded transitions. The last state has no outgoing command. */
export function SignalPlot({ series, xLabel, description }: {
  series: Trace[];
  xLabel: string;
  description: string;
}) {
  const [hover, point] = useState<number | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const x = hover ?? series[0].points.at(-1)?.x;
  function toggle(label: string) {
    const next = new Set(hidden);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    point(null);
    setHidden(next);
  }
  return (
    <div className="r-loss">
      <div className="r-losslegend">
        <span>{xLabel} {displayMetric(x)}</span>
        {series.map(({ label, points }, i) => {
          const value = displayMetric(points.find(p => p.x === x)?.shown);
          return <button key={label} aria-label={label} aria-description={value === "—" ? "No measurement" : value}
            type="button" aria-pressed={!hidden.has(label)}
            onClick={() => toggle(label)} style={{ color: "var(" + traceColor(series[i], i) + ")" }}>
            {label} <b>{value}</b>
          </button>;
        })}
      </div>
      <CurvePlot series={series} hidden={hidden} description={description} height={166} onInspect={point} />
    </div>
  );
}
