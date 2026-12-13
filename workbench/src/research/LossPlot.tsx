import { useMemo, useRef, useState, type ReactNode } from "react";
import type { ECharts } from "echarts/core";
import { displayMetric, type Metrics } from "./api";
import { CurvePlot, type Trace } from "./SignalPlot";
import { traceColor, valueLabel } from "./trainingMetricSeries";
import "./trainingMetricBrowser.css";

function readings({ points }: Trace) {
  const byX = new Map<number, Trace["points"]>();
  let first: number | undefined, last: number | undefined;
  for (const point of points) {
    const group = byX.get(point.x);
    if (group) group.push(point);
    else byX.set(point.x, [point]);
    if (point.shown != null) {
      first ??= point.shown;
      last = point.shown;
    }
  }
  return { byX, first, last };
}

// React owns the legend and caption. Carry them into the standalone vector file.
function exportSvg(chart: ECharts, description: string, series: readonly Trace[], hidden: ReadonlySet<string>) {
  const style = getComputedStyle(chart.getDom());
  // Clone the painted DOM so the XML serializer escapes quoted font names.
  const svg = chart.getDom().querySelector("svg")!.cloneNode(true) as SVGSVGElement;
  svg.removeAttribute("aria-hidden");
  const ns = "http://www.w3.org/2000/svg";
  const sheet = document.createElementNS(ns, "svg");
  const background = document.createElementNS(ns, "rect");
  background.setAttribute("width", "100%");
  background.setAttribute("height", "100%");
  background.setAttribute("fill", style.getPropertyValue("--surface").trim());
  sheet.append(background);
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = "13px sans-serif";
  let width = chart.getWidth() + 24, y = 22;
  function label(text: string, x: number) {
    const node = document.createElementNS(ns, "text");
    node.setAttribute("x", String(x));
    node.setAttribute("y", String(y));
    node.setAttribute("fill", style.getPropertyValue("--text").trim());
    node.setAttribute("font-family", "sans-serif");
    node.setAttribute("font-size", "13");
    node.textContent = text;
    sheet.append(node);
    width = Math.max(width, Math.ceil(measure.measureText(text).width) + x + 24);
    y += 20;
  }
  label(description, 12);
  series.forEach((s, i) => {
    if (hidden.has(s.label)) return;
    const line = document.createElementNS(ns, "path");
    line.setAttribute("d", "M12 " + (y - 4) + "h24");
    line.setAttribute("stroke", style.getPropertyValue(traceColor(s, i)).trim());
    line.setAttribute("stroke-width", "2");
    if (s.style === "dashed" || s.style === "dotted")
      line.setAttribute("stroke-dasharray", s.style === "dashed" ? "6 3" : "2 2");
    sheet.append(line);
    label(s.label, 44);
  });
  svg.setAttribute("x", "12");
  svg.setAttribute("y", String(y - 8));
  sheet.append(svg);
  const height = y + chart.getHeight() + 4;
  sheet.setAttribute("width", String(width));
  sheet.setAttribute("height", String(height));
  sheet.setAttribute("viewBox", "0 0 " + width + " " + height);
  return new XMLSerializer().serializeToString(sheet);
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
  smoothing = 0,
  xLabel,
  unit = "",
  height: baseHeight = 112,
  logY = false,
  wholeTicks = false,
  description,
  namedLegend = false,
  bare = false,
  hidePlot = false,
  children,
}: {
  title: ReactNode;
  caption?: ReactNode;
  actions?: ReactNode;
  series: readonly Trace[];
  smoothing?: number;
  xLabel: string;
  unit?: string;
  height?: number;
  logY?: boolean;
  wholeTicks?: boolean;
  description: string;
  namedLegend?: boolean;
  bare?: boolean;
  hidePlot?: boolean;
  children?: ReactNode;
}) {
  const plot = useRef<ECharts | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const data = useMemo(() => series.map(readings), [series]);
  const hasIntervals = useMemo(() => series.some(s => !hidden.has(s.label) &&
    s.points.some(p => p.shown != null && p.low != null && p.high != null && p.low <= p.high)), [series, hidden]);
  function toggle(label: string) {
    const next = new Set(hidden);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    setHover(null);
    setHidden(next);
  }
  function saveChart() {
    if (!plot.current) return;
    const settings = [description, logY && "log scale", smoothing > 0 && "EMA " + smoothing].filter(Boolean);
    const svg = exportSvg(plot.current, settings.join(" · "), series, hidden);
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    link.href = url;
    link.download = description.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 100) + ".svg";
    link.click();
    URL.revokeObjectURL(url);
  }
  const coordinate = <span className="tc-x" title={hover == null ? "Latest reading and change since the first measurement" : xLabel}>
    {hover != null ? xLabel.toLowerCase() + " " + displayMetric(hover) :
      xLabel + (namedLegend ? " · latest vs first" : " · latest")}
  </span>;
  return (
    <article className={"tc-card" + (bare ? " bare" : "")}>
      <header className="tc-head">
        <div className="tc-title">
          {title}
          {caption && <span className="tc-caption">{caption}</span>}
        </div>
        {namedLegend && coordinate}
        <div className={namedLegend ? "tc-values tc-legend" : "tc-values"}>
          {!namedLegend && coordinate}
          {series.map((s, i) => {
            const { byX, first, last } = data[i];
            const points = hover != null ? byX.get(hover) : undefined;
            const value = hover == null ? valueLabel(last, unit) : points?.map(p => valueLabel(p.shown, unit)).join(" · ") ?? "—";
            const reading = value === "—" ? "No measurement" : value + (unit && unit !== "%" ? " " + unit : "");
            const change = hover == null && last != null && first != null ? last - first : null;
            return (
              <button
                type="button"
                key={s.label}
                className="tc-value"
                aria-label={s.label}
                aria-description={(hover == null ? "Latest" : xLabel + " " + displayMetric(hover)) + " · " + reading}
                aria-pressed={!hidden.has(s.label)}
                title={(hidden.has(s.label) ? "Show " : "Hide ") + s.label}
                onClick={() => toggle(s.label)}
              >
                {namedLegend ? <>
                  <i className="tc-swatch" style={{ borderTopStyle: s.style ?? "solid", borderColor: "var(" + traceColor(s, i) + ")" }} />
                  <span className="tc-name">{s.label}</span>
                </> : <i className="dot" style={{ background: `var(${traceColor(s, i)})` }} />}
                {value}
                {change != null && change !== 0 && (
                  <span className="tc-faint">
                    {change > 0 ? "▲" : "▼"}
                    {valueLabel(Math.abs(change), unit)}
                  </span>
                )}
                {smoothing > 0 && points?.some(p => p.raw != null && p.raw !== p.shown) && (
                  <span className="tc-faint">raw {points.map(p => valueLabel(p.raw, unit)).join(" · ")}</span>
                )}
              </button>
            );
          })}
        </div>
        {!hidePlot && (bare || namedLegend) && (
          <button type="button" className="text-btn" onClick={saveChart} disabled={series.every(s => hidden.has(s.label))}
            aria-label={"Download SVG of " + description}>SVG</button>
        )}
        {actions}
      </header>
      {!hidePlot && <CurvePlot series={series} hidden={hidden} description={description} height={baseHeight}
        shadePrimary={!hasIntervals} wholeTicks={wholeTicks} logY={logY} onInspect={setHover} chartRef={plot} />}
      {hasIntervals && <span className="tc-note">Shading shows the intervals reported by the study.</span>}
      {children}
    </article>
  );
}

const losses = [
  { label: "Training loss", color: "--series-1" },
  { label: "Validation loss", color: "--series-2" },
];
/** Epoch loss curves of a numerical training run: training and validation loss per completed epoch. */
export function LossPlot({
  history,
  caption,
}: {
  history: Metrics[];
  caption?: string;
}) {
  const series = useMemo(() => losses.map((line, i) => ({
    ...line,
    points: history.map(m => ({ x: m.epoch, shown: i === 0 ? m.train_loss : m.validation_loss })),
  })), [history]);
  return (
    <TrainingChart
      title={
        <span className="tc-path">
          <span className="tc-faint">loss/</span>train · validation
        </span>
      }
      caption={caption ?? "Normalized mean squared error per epoch"}
      namedLegend
      xLabel="Epoch"
      wholeTicks
      height={180}
      description="Epoch loss curves, normalized mean squared error"
      series={series}
    />
  );
}
