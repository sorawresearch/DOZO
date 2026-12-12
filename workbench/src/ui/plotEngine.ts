// Only loaded by analysis panels. Live telemetry keeps its incremental uPlot renderer.
import { init, use } from "echarts/core";
import { BarChart, CustomChart, HeatmapChart, LineChart, ScatterChart } from "echarts/charts";
import { GridComponent, MarkAreaComponent, MarkLineComponent, TooltipComponent, VisualMapComponent } from "echarts/components";
import { LabelLayout } from "echarts/features";
import { SVGRenderer } from "echarts/renderers";

use([SVGRenderer, GridComponent, TooltipComponent, LabelLayout, MarkAreaComponent, MarkLineComponent,
  VisualMapComponent, LineChart, ScatterChart, BarChart, HeatmapChart, CustomChart]);

export function createPlot(host: HTMLElement) {
  return init(host, undefined, { renderer: "svg" });
}
