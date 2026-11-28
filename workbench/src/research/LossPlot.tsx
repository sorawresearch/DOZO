// Training charts. Source: design/prototype/Chart.dc.html.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { displayMetric, type Metrics } from "./api";
import { seriesColors, valueLabel } from "./trainingMetricSeries";
import "./trainingMetricBrowser.css";

/** Bumps when the global theme changes, so canvas colours can be read again. */
export function useThemeVersion() {
  const [version, bump] = useState(0);
  useEffect(() => {
    const changed = () => bump((n) => n + 1);
    window.addEventListener("dozo-preferences", changed);
    const observer = new MutationObserver(changed);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => {
      window.removeEventListener("dozo-preferences", changed);
      observer.disconnect();
    };
  }, []);
  return version;
}

// Choose precision from the tick spacing so two nearby values get distinct labels.
function tickLabels(ticks: (number | null)[]) {
  const shown = ticks.filter(
    (tick): tick is number => typeof tick === "number" && Number.isFinite(tick),
  );
  const step = shown.length > 1 ? Math.abs(shown[1] - shown[0]) : 1;
  const magnitude = Math.max(0, ...shown.map(Math.abs));
  const digits =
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
          ? n.toExponential(digits - 1)
          : Math.abs(n) >= 10000
            ? Number((n / 1000).toPrecision(digits)) + "k"
            : String(Number(n.toPrecision(digits))),
  );
}

export type ChartSeries = { label: string; color?: string };

type Column = ArrayLike<number | null | undefined>;
function lastIndex(values: Column) {
  for (let i = values.length - 1; i >= 0; i--)
    if (values[i] != null && Number.isFinite(values[i])) return i;
  return -1;
}
function firstIndex(values: Column) {
  for (let i = 0; i < values.length; i++)
    if (values[i] != null && Number.isFinite(values[i])) return i;
  return -1;
}

/**
 * One metric over steps or time, for one or two runs. The header reads the hovered
 * sample, or the latest one with its change since the first; each reading toggles its trace.
 */
export function TrainingChart({
  title,
  caption,
  actions,
  series,
  data,
  raw,
  xLabel,
  unit = "",
  height = 112,
  logY = false,
  wholeTicks = false,
  description,
  bare = false,
  hidePlot = false,
  children,
}: {
  title: ReactNode;
  caption?: ReactNode;
  actions?: ReactNode;
  series: readonly ChartSeries[];
  data: uPlot.AlignedData;
  raw?: uPlot.AlignedData;
  xLabel: string;
  unit?: string;
  height?: number;
  logY?: boolean;
  wholeTicks?: boolean;
  description: string;
  bare?: boolean;
  hidePlot?: boolean;
  children?: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const theme = useThemeVersion();
  const [hover, setHover] = useState<number | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const hiddenNow = useRef(hidden);
  hiddenNow.current = hidden;
  const colors = series.map((s, i) => s.color ?? seriesColors[i] ?? "--series-3");
  const shape = JSON.stringify([series.map((s) => s.label), colors]);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const css = getComputedStyle(el);
    const token = (name: string) => css.getPropertyValue(name).trim();
    const axis = {
      stroke: token("--faint"),
      grid: { stroke: token("--chart-grid"), width: 1 },
      ticks: { show: false },
      font: "10px " + (token("--mono") || "monospace"),
    };
    const chart = new uPlot(
      {
        width: Math.max(1, el.clientWidth),
        height,
        legend: { show: false },
        padding: [8, 10, 0, 0],
        scales: {
          y: { distr: logY ? 3 : 1 },
          x: {
            time: false,
            range: (_u, min, max) =>
              min === max ? [min - 0.5, max + 0.5] : [min, max],
          },
        },
        axes: [
          {
            ...axis,
            size: 22,
            gap: 4,
            values: (_u, ticks) =>
              tickLabels(ticks).map((label, i) =>
                wholeTicks && !Number.isInteger(ticks[i]) ? "" : label,
              ),
          },
          { ...axis, size: 46, gap: 4, values: (_u, ticks) => tickLabels(ticks) },
        ],
        cursor: { y: false, drag: { x: false, y: false }, points: { size: 7 } },
        series: [
          {},
          ...series.map((s, i) => ({
            label: s.label,
            show: !hiddenNow.current.has(s.label),
            stroke: token(colors[i]) || token("--accent"),
            width: 1.5,
            points: { size: 5 },
          })),
        ],
        hooks: { setCursor: [(u) => setHover(u.cursor.idx ?? null)] },
      },
      [[], ...series.map(() => [])] as uPlot.AlignedData,
      el,
    );
    plot.current = chart;
    const observer = new ResizeObserver(() =>
      chart.setSize({ width: Math.max(1, el.clientWidth), height }),
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      chart.destroy();
      plot.current = null;
    };
  }, [shape, height, logY, wholeTicks, theme]);
  useEffect(() => {
    plot.current?.setData(data);
  }, [data, shape, height, logY, wholeTicks, theme]);
  function toggle(i: number) {
    const label = series[i].label;
    const next = new Set(hidden);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    plot.current?.setSeries(i + 1, { show: !next.has(label) });
    setHidden(next);
  }
  const hovering = hover != null && hover < data[0].length;
  return (
    <article className={"tc-card" + (bare ? " bare" : "")}>
      <header className="tc-head">
        <div className="tc-title">
          {title}
          {caption && <span className="tc-caption">{caption}</span>}
        </div>
        <div className="tc-values">
          {hovering && (
            <span className="tc-x">
              {xLabel.toLowerCase()} {displayMetric(data[0][hover])}
            </span>
          )}
          {series.map((s, i) => {
            const column = data[i + 1] ?? [];
            const at = hovering ? hover : lastIndex(column);
            const first = firstIndex(column);
            const value = at >= 0 ? column[at] : null;
            const change =
              !hovering && at > first && first >= 0
                ? (column[at] as number) - (column[first] as number)
                : null;
            const measured = raw && at >= 0 ? raw[i + 1]?.[at] : null;
            return (
              <button
                type="button"
                key={s.label}
                className="tc-value"
                aria-label={s.label}
                aria-pressed={!hidden.has(s.label)}
                title={(hidden.has(s.label) ? "Show " : "Hide ") + s.label}
                onClick={() => toggle(i)}
              >
                <i className="dot" style={{ background: `var(${colors[i]})` }} />
                {valueLabel(value, unit)}
                {change != null && change !== 0 && (
                  <span className="tc-faint">
                    {change > 0 ? "▲" : "▼"}
                    {valueLabel(Math.abs(change), unit)}
                  </span>
                )}
                {hovering && raw && measured != null && measured !== value && (
                  <span className="tc-faint">raw {valueLabel(measured, unit)}</span>
                )}
              </button>
            );
          })}
        </div>
        {actions}
      </header>
      <div
        className="tc-plot"
        ref={host}
        role="img"
        aria-label={description}
        style={{ height, display: hidePlot ? "none" : undefined }}
      />
      {children}
    </article>
  );
}

const losses = [
  { label: "Training loss", color: "--series-1" },
  { label: "Validation loss", color: "--series-2" },
];
/** Epoch loss curves of a numerical job. */
export function LossPlot({
  history,
  caption,
}: {
  history: Metrics[];
  caption?: string;
}) {
  const data = useMemo<uPlot.AlignedData>(
    () => [
      history.map((m) => m.epoch),
      history.map((m) => m.train_loss),
      history.map((m) => m.validation_loss),
    ],
    [history],
  );
  return (
    <TrainingChart
      title={
        <span className="tc-path">
          <span className="tc-faint">loss/</span>train · validation
        </span>
      }
      caption={caption ?? "Normalized mean squared error per epoch"}
      xLabel="Epoch"
      wholeTicks
      height={180}
      description="Epoch loss curves, normalized mean squared error"
      series={losses}
      data={data}
    />
  );
}
