// The chart host behind the shared ResearchPlot: study, comparison, evaluation and assistant charts drawn by
// ECharts with the SVG renderer (plotEngine.ts). ui/index.tsx loads this module on demand, so import the plot from
// "../ui". Colors, the text face and the interface scale come from theme.css at each draw. Nothing here reads the
// server; callers build the option from data they already hold.
import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import type { ECharts, EChartsCoreOption } from "echarts/core";
import { createPlot } from "./plotEngine";
import { useUiScale } from "./useUiScale";

/** What an option builder receives at each draw. */
export type PlotTheme = {
  /** The computed value of a theme token, named "--series-1" or "var(--series-1)". ECharts cannot read CSS
   *  variables, so a report resolves every color it sets through this. */
  color: (variable: string) => string;
  /** The interface scale (useUiScale): 1 at the base step, 0.9375 to 1.125 across the theme.css steps, and more
   *  with a larger browser font size. Multiply px font sizes, symbol sizes, line widths and paddings by it. */
  scale: number;
  /** The chart's current width in CSS px, for layout that depends on room, such as label density. */
  width: number;
  /** The chart's current height in CSS px. */
  height: number;
};

/** The props of ResearchPlot (and of its lazy wrapper in ui/index.tsx). */
export type PlotProps = {
  /** The accessible name of the chart (the host is role="img" and the SVG is hidden): say what it shows and,
   *  where the reading matters, the key values. */
  label: string;
  /** The height in px at the base scale; the host is `height` times the interface scale. The width fills the
   *  container. */
  height: number;
  /** Classes on the host element. */
  className?: string;
  /** Builds the complete ECharts option. It runs at every draw (mount, resize, scale change and each new
   *  `option`), so memoize it with the data it depends on; a new function every render redraws every render.
   *  Its keys override the defaults (the series palette in order, the text face at 12px muted, no animation), and
   *  a `tooltip` object is merged over the shared tooltip style. */
  option: (theme: PlotTheme) => EChartsCoreOption;
  /** Called with the data index and series index of a clicked series item. */
  onClick?: (dataIndex: number, seriesIndex: number) => void;
  /** The x value under the axis pointer as it moves, or null when the pointer leaves the chart or the value is not a
   *  finite number. Needs an axis pointer in the option (for example tooltip trigger "axis"). */
  onInspect?: (x: number | null) => void;
  /** Receives the ECharts instance while it exists and null after unmount, for a report that works with the chart
   *  itself, such as the SVG export of research/LossPlot.tsx (through CurvePlot in research/SignalPlot.tsx). */
  chartRef?: RefObject<ECharts | null>;
};

/**
 * One SVG instance per mounted report. Keep its host across polls and container resizes.
 * The instance is created once the host first has a size and disposed on unmount. Each draw replaces the whole
 * option (notMerge), so a series the report drops disappears, and animation stays off so a poll never replays a
 * transition. The SVG is aria-hidden: the labeled host stands for the whole graphic.
 */
export function ResearchPlot({ label, className, height, option, onClick, onInspect, chartRef }: PlotProps) {
  const scale = useUiScale();
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const click = useEffectEvent((index: number, series: number) => onClick?.(index, series));
  const inspect = useEffectEvent((x: number | null) => onInspect?.(x));
  const draw = useEffectEvent(() => {
    const el = host.current, instance = chart.current;
    // A host without a size (a hidden tab, a collapsed panel) waits for the ResizeObserver to draw.
    if (!el || !instance || !el.clientWidth || !el.clientHeight) return;
    const width = el.clientWidth, height = el.clientHeight;
    if (instance.getWidth() !== width || instance.getHeight() !== height)
      instance.resize({ width, height, silent: true });
    const style = getComputedStyle(el);
    // Accept a token as "--name" or "var(--name)".
    const color = (name: string) => style.getPropertyValue(name.startsWith("var(") ? name.slice(4, -1) : name).trim();
    const config = option({ color, width, height, scale });
    const { tooltip } = config;
    instance.setOption({
      animation: false,
      darkMode: true,
      // The series take --series-1 to --series-6 in their fixed order (theme.css), which holds no status color; a primary
      // series and the first compared one take the first two. A report's own `color` replaces the palette.
      color: [1, 2, 3, 4, 5, 6].map(i => color("--series-" + i)),
      textStyle: { fontFamily: color("--sans"), fontSize: 12 * scale, color: color("--muted") },
      ...config,
      // Preserve each report's formatter, pointer and choice of inline or floating readings.
      ...(tooltip != null && typeof tooltip === "object" && !Array.isArray(tooltip) && {
        tooltip: {
          confine: true, renderMode: "richText", transitionDuration: 0,
          backgroundColor: color("--popover"), borderColor: color("--stroke"), borderWidth: 1,
          borderRadius: 7 * scale, padding: [8 * scale, 10 * scale],
          shadowBlur: 14 * scale, shadowOffsetY: 4 * scale, shadowColor: "rgba(0,0,0,0.28)",
          textStyle: { color: color("--text"), fontSize: 12 * scale },
          ...tooltip,
        },
      }),
    }, { notMerge: true, silent: true });
    // The labeled host already represents the entire graphic to a screen reader.
    el.querySelector("svg")?.setAttribute("aria-hidden", "true");
  });

  // Create the chart on the first layout with a size, then redraw on every size change.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let stopped = false;
    function layout() {
      if (stopped || !el?.clientWidth || !el.clientHeight) return;
      if (!chart.current) {
        const instance = chart.current = createPlot(el);
        if (chartRef) chartRef.current = instance;
        instance.on("click", event => {
          if (event.componentType === "series" && event.seriesIndex != null) click(event.dataIndex, event.seriesIndex);
        });
        instance.on("updateAxisPointer", event => {
          const x = (event as { axesInfo?: { value: number }[] }).axesInfo?.[0]?.value;
          inspect(typeof x === "number" && Number.isFinite(x) ? x : null);
        });
        // Leaving the chart clears the reading.
        instance.getZr().on("globalout", () => inspect(null));
      }
      draw();
    }
    const size = new ResizeObserver(layout);
    size.observe(el);
    return () => {
      stopped = true;
      size.disconnect();
      chart.current?.dispose();
      chart.current = null;
      if (chartRef) chartRef.current = null;
    };
  }, [chartRef]);
  // Redraw for a new option or interface scale.
  useEffect(() => { draw(); }, [option, scale]);

  return <div ref={host} className={className} role="img" aria-label={label}
    style={{ width: "100%", minWidth: 0, height: Math.round(height * scale) }} />;
}
