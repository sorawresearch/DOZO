import uPlot from "uplot";

const linear = uPlot.paths.linear!();
const svgNamespace = "http://www.w3.org/2000/svg";

// Keep the plotted history on the canvas. Only the most recent measured segment
// lives on the SVG overlay, so revealing its stroke needs no per-frame canvas draw.
function hasTail(plot: uPlot, series: number, index: number) {
  return index > 0 && index === plot.data[0].length - 1
    && plot.data[series][index - 1] != null && plot.data[series][index] != null;
}

export const historyPath: uPlot.Series.PathBuilder = (plot, series, first, last) =>
  linear(plot, series, first, hasTail(plot, series, last) && last > first ? last - 1 : last);

export function drawTail(plot: uPlot, colors: string[], animate: boolean) {
  let overlay = plot.over.querySelector<SVGSVGElement>(".chart-tail");
  if (!overlay) {
    overlay = document.createElementNS(svgNamespace, "svg");
    overlay.classList.add("chart-tail");
    overlay.setAttribute("aria-hidden", "true");
    plot.over.prepend(overlay);
  }
  const last = plot.data[0].length - 1;
  const segments: SVGLineElement[] = [];
  const moving = animate && !document.hidden && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (let series = 1; series < plot.series.length; series++) {
    if (!plot.series[series].show || !hasTail(plot, series, last)) continue;
    const values = plot.data[series];
    const line = document.createElementNS(svgNamespace, "line");
    line.setAttribute("x1", String(plot.valToPos(plot.data[0][last - 1], "x")));
    line.setAttribute("x2", String(plot.valToPos(plot.data[0][last], "x")));
    line.setAttribute("y1", String(plot.valToPos(values[last - 1]!, "y")));
    line.setAttribute("y2", String(plot.valToPos(values[last]!, "y")));
    line.setAttribute("stroke", colors[series - 1]);
    if (moving) {
      line.setAttribute("pathLength", "1");
      line.setAttribute("stroke-dasharray", "1");
    }
    segments.push(line);
  }
  overlay.replaceChildren(...segments);
  if (moving) {
    for (const segment of segments) {
      segment.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {duration: 180, easing: "ease-out"});
    }
  }
}
