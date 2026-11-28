import { useEffect, useRef, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { displayMetric } from "./api";

// Choose precision from the tick spacing so two nearby joint angles have distinct labels.
function tickLabels(ticks: (number | null)[]) {
  // The log scale supplies null for minor ticks whose labels should be hidden.
  const shown = ticks.filter(
    (tick): tick is number => typeof tick === "number" && Number.isFinite(tick),
  );
  const step = shown.length > 1 ? Math.abs(shown[1] - shown[0]) : 1;
  const magnitude = Math.max(0, ...shown.map(Math.abs));
  const significant =
    step > 0 && magnitude > 0
      ? Math.max(
          2,
          Math.min(
            15,
            2 +
              Math.floor(Math.log10(magnitude)) -
              Math.floor(Math.log10(step)),
          ),
        )
      : 3;
  return ticks.map((n) =>
    n == null || !Number.isFinite(n)
      ? ""
      : n === 0
        ? "0"
        : Math.abs(n) < 0.001
          ? n.toExponential(significant - 1)
          : String(Number(n.toPrecision(significant))),
  );
}

/** Each series shares x coordinates. Null values represent absent measurements. */
export function SignalPlot({
  data,
  series,
  xLabel,
  description,
  wholeTicks = false,
  defaultIndex,
  height = 166,
  trainingStyle = false,
  logY = false,
  raw,
  unit,
}: {
  data: uPlot.AlignedData;
  series: readonly string[];
  xLabel: string;
  description: string;
  wholeTicks?: boolean;
  defaultIndex?: number;
  height?: number;
  trainingStyle?: boolean;
  logY?: boolean;
  raw?: uPlot.AlignedData;
  unit?: string;
}) {
  // Polling replaces run objects while keeping the labels. Rebuild the uPlot
  // instance only when its shape or appearance changes, preserving hover during polling.
  const seriesKey = JSON.stringify(series);
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<uPlot | null>(null);
  const [themeChange, themeChanged] = useState(0);
  const [hover, point] = useState<number | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const currentHidden = useRef(hidden);
  // Colours come from the theme tokens, so redraw when the theme changes.
  useEffect(() => {
    const changed = () => themeChanged((value) => value + 1);
    const observer = new MutationObserver(changed);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("dozo-preferences", changed);
    return () => {
      observer.disconnect();
      window.removeEventListener("dozo-preferences", changed);
    };
  }, []);
  useEffect(() => {
    if (!host.current) return;
    const el = host.current,
      style = getComputedStyle(el);
    const color = (token: string) => style.getPropertyValue(token).trim();
    const axis = {
      stroke: color("--muted"),
      grid: {
        stroke: color("--chart-grid"),
        width: 1,
      },
      ticks: { stroke: color("--rule") },
      font: "11px 'JetBrains Mono', monospace",
    };
    const plot = new uPlot(
      {
        width: Math.max(1, el.clientWidth),
        height,
        legend: { show: false },
        scales: {
          y: { distr: logY ? 3 : 1 },
          x: {
            time: false,
            range: (_p, min, max) =>
              min === max ? [min - 0.5, max + 0.5] : [min, max],
          },
        },
        padding: trainingStyle ? [10, 15, 0, 4] : undefined,
        axes: [
          {
            ...axis,
            label: trainingStyle ? undefined : xLabel,
            labelSize: 20,
            size: 29,
            values: (_p, ticks) =>
              ticks.map((t) =>
                wholeTicks && !Number.isInteger(t) ? "" : displayMetric(t),
              ),
          },
          {
            ...axis,
            size: trainingStyle ? 54 : 88,
            values: (_p, ticks) => tickLabels(ticks),
          },
        ],
        cursor: { y: false, drag: { x: false, y: false } },
        series: [
          {},
          ...series.map((label, i) => ({
            label,
            show: !currentHidden.current.has(label),
            stroke: color(i === 0 ? "--series-1" : "--series-2"),
            width: trainingStyle ? 1.65 : 2,
            points: { size: 4 },
          })),
        ],
        hooks: { setCursor: [(p) => point(p.cursor.idx ?? null)] },
      },
      [[], ...series.map(() => [])],
      el,
    );
    chart.current = plot;
    const observer = new ResizeObserver(() =>
      plot.setSize({ width: Math.max(1, el.clientWidth), height }),
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      plot.destroy();
      chart.current = null;
    };
  }, [seriesKey, xLabel, wholeTicks, height, trainingStyle, logY, themeChange]);
  useEffect(() => {
    chart.current?.setData(data);
  }, [
    data,
    seriesKey,
    xLabel,
    wholeTicks,
    height,
    trainingStyle,
    logY,
    themeChange,
  ]);
  const index =
    hover != null && hover < data[0].length
      ? hover
      : (defaultIndex ?? data[0].length - 1);
  function toggle(i: number) {
    const label = series[i];
    const next = new Set(currentHidden.current);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    currentHidden.current = next;
    chart.current?.setSeries(i + 1, { show: !next.has(label) });
    setHidden(next);
  }
  return (
    <div className="r-loss">
      <div className="r-losslegend">
        <span>
          {xLabel} {displayMetric(data[0][index])}
        </span>
        {series.map((label, i) => (
          <button
            key={label}
            aria-label={label}
            aria-pressed={!hidden.has(label)}
            onClick={() => toggle(i)}
          >
            <span>{label}</span>{" "}
            <b>
              {displayMetric(data[i + 1][index])}
              {data[i + 1][index] != null && unit ? " " + unit : ""}
            </b>
            {raw && raw[i + 1][index] != null && (
              <small>raw {displayMetric(raw[i + 1][index])}</small>
            )}
          </button>
        ))}
      </div>
      <div className="r-plot" ref={host} role="img" aria-label={description} />
    </div>
  );
}
