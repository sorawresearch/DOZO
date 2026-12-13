// The newest segment of a streaming telemetry chart. Timeline in Charts.tsx draws the recorded history on the
// uPlot canvas with `historyPath` and calls `drawTail` from its draw hook, so the segment that a new sample
// adds can be revealed on an SVG overlay without redrawing the canvas every frame. Reads no server data.
import uPlot from "uplot";

const linear = uPlot.paths.linear!();
const svgNamespace = "http://www.w3.org/2000/svg";

// Keep the plotted history on the canvas. Only the most recent measured segment
// lives on the SVG overlay, so revealing its stroke needs no per-frame canvas draw.
// A series has a tail when its last two samples are both measured; a gap (null) at either end leaves the
// whole series on the canvas.
function hasTail(plot: uPlot, series: number, index: number) {
  return index > 0 && index === plot.data[0].length - 1
    && plot.data[series][index - 1] != null && plot.data[series][index] != null;
}

/**
 * uPlot path builder for live series: a linear path that stops one sample short when the series has a tail,
 * so the canvas never paints the segment the overlay owns. Archived charts use uPlot's default path instead.
 */
export const historyPath: uPlot.Series.PathBuilder = (plot, series, first, last) =>
  linear(plot, series, first, hasTail(plot, series, last) && last > first ? last - 1 : last);

/**
 * Draw the last measured segment of every visible series as an SVG line over the plot.
 * - `plot`: the chart; the overlay (`svg.chart-tail`, `aria-hidden`) is created once inside `plot.over` and
 *   reused, and its lines are replaced on every call.
 * - `colors`: one resolved CSS color per data series, in series order (index 0 is uPlot series 1).
 * - `animate`: true when the redraw follows exactly one appended sample. The stroke then grows from the previous
 *   point to the new one, unless the tab is hidden or the user prefers reduced motion.
 * The positions are CSS pixels inside the plotting area, which is the box `plot.over` covers.
 */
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
      // A unit path length lets a dash offset of 1 hide the stroke and 0 show it, whatever the segment's length.
      line.setAttribute("pathLength", "1");
      line.setAttribute("stroke-dasharray", "1");
    }
    segments.push(line);
  }
  overlay.replaceChildren(...segments);
  if (moving) {
    for (const segment of segments) {
      // The fast motion step and easing from theme.css (--dur-fast, --ease). The Web Animations API cannot read
      // CSS custom properties, so these values repeat the tokens and change with them; reduced motion is
      // checked above because the token's 0 ms does not reach this call.
      segment.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {duration: 150, easing: "cubic-bezier(0.2, 0, 0, 1)"});
    }
  }
}
