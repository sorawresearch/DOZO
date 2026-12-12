import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { ECharts, EChartsCoreOption } from "echarts/core";
import { useUiScale } from "./useUiScale";

export type PlotTheme = {
  color: (variable: string) => string;
  scale: number;
  width: number;
  height: number;
};

type Props = {
  label: string;
  height: number;
  className?: string;
  option: (theme: PlotTheme) => EChartsCoreOption;
  onClick?: (dataIndex: number, seriesIndex: number) => void;
  onInspect?: (x: number | null) => void;
  chartRef?: RefObject<ECharts | null>;
};

/** One SVG instance per mounted report. Keep its host across polls and container resizes. */
export function ResearchPlot({ label, className, height, option, onClick, onInspect, chartRef }: Props) {
  const scale = useUiScale();
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);
  const [failed, setFailed] = useState(false);
  const click = useEffectEvent((index: number, series: number) => onClick?.(index, series));
  const inspect = useEffectEvent((x: number | null) => onInspect?.(x));
  const draw = useEffectEvent(() => {
    const el = host.current, instance = chart.current;
    if (!el || !instance || !el.clientWidth || !el.clientHeight) return;
    const width = el.clientWidth, height = el.clientHeight;
    if (instance.getWidth() !== width || instance.getHeight() !== height)
      instance.resize({ width, height, silent: true });
    const style = getComputedStyle(el);
    const color = (name: string) => style.getPropertyValue(name.startsWith("var(") ? name.slice(4, -1) : name).trim();
    instance.setOption({
      animation: false,
      textStyle: { fontFamily: color("--sans"), fontSize: 12 * scale, color: color("--muted") },
      ...option({ color, width, height, scale }),
    }, { notMerge: true, silent: true });
    // The labelled host already represents the entire graphic to a screen reader.
    el.querySelector("svg")?.setAttribute("aria-hidden", "true");
  });

  useEffect(() => {
    const el = host.current;
    if (!el || failed) return;
    let stopped = false;
    let create: typeof import("./plotEngine").createPlot | undefined;
    function layout() {
      if (stopped || !create || !el?.clientWidth || !el.clientHeight) return;
      if (!chart.current) {
        const instance = chart.current = create(el);
        if (chartRef) chartRef.current = instance;
        instance.on("click", event => {
          if (event.componentType === "series" && event.seriesIndex != null) click(event.dataIndex, event.seriesIndex);
        });
        instance.on("updateAxisPointer", event => {
          const x = (event as { axesInfo?: { value: number }[] }).axesInfo?.[0]?.value;
          inspect(typeof x === "number" && Number.isFinite(x) ? x : null);
        });
        instance.getZr().on("globalout", () => inspect(null));
      }
      draw();
    }
    import("./plotEngine").then(module => {
      create = module.createPlot;
      layout();
    }, () => { if (!stopped) setFailed(true); });
    const size = new ResizeObserver(layout);
    size.observe(el);
    return () => {
      stopped = true;
      size.disconnect();
      chart.current?.dispose();
      chart.current = null;
      if (chartRef) chartRef.current = null;
    };
  }, [failed, chartRef]);
  useEffect(() => { draw(); }, [option, scale]);

  if (failed) return <p role="alert">Chart unavailable. <button className="text-btn" onClick={() => setFailed(false)}>Retry</button></p>;
  return <div ref={host} className={className} role="img" aria-label={label}
    style={{ width: "100%", minWidth: 0, height: Math.round(height * scale) }} />;
}
