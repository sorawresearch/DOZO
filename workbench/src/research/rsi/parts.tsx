// Visual parts shared by the RSI list and line pages: the generation track and its legend, the decision chip,
// signed numbers, the folding of quiet generations, and the gain and calibration charts. They render data the
// pages already read (the list rows of GET /api/rsi/lines and the line detail); nothing here sends a request.
import type { CustomSeriesOption } from "echarts/charts";
import type { TooltipComponentOption } from "echarts/components";
import { ChartInspector } from "../../ui/ChartInspector";
import { ResearchPlot, type PlotTheme } from "../../ui";
import type { ReactNode } from "react";
import { formatNumber } from "../studies/api";
import { outcomeLabel, type RsiGeneration, type RsiLine, type RsiLineDetail, type RsiOutcome, type RsiRevisionKind } from "./api";
import { plural } from "../../ui/plural";

/** What happened in one generation slot of a track. */
export type Slot = "promote" | "reject" | "none" | "rollback" | "waiting" | "running" | "failed" | "open";

/** Operator words for each slot, used by the legend and by the track's readings. */
export const slotLabel: Record<Slot, string> = {
  promote: "Promoted or approved", reject: "Rejected", none: "No change", rollback: "Rolled back",
  waiting: "Awaiting an editor", running: "Running", failed: "Failed", open: "Not run yet",
};

// A skipped generation proposed nothing the gate checked, so it reads as no change.
const fromOutcome: Record<RsiOutcome, Slot> = { promote: "promote", reject: "reject", skip: "none", none: "none", rollback: "rollback" };

/**
 * The track of a list row. A row carries only its revisions, so a generation that wrote a promoted, approved
 * or rolled back revision shows that, one whose rejection adjusted the artifact shows a rejection, and the rest
 * show no change. The generation that waits for an editor, runs or failed is marked over that.
 * Returns one slot per planned generation (empty for an unreadable row, whose counts are null); generations
 * not reached yet are `open`.
 */
export function rowSlots(row: RsiLine): Slot[] {
  const planned = row.generations ?? 0, done = row.generation ?? 0;
  // Several revisions can share a generation (a manual rollback is written at the start of the next one), so
  // the strongest kind wins: a rollback over a promotion over an adjustment. Superseded revisions do not count.
  const rank: Partial<Record<RsiRevisionKind, [number, Slot]>> = {
    rollback: [3, "rollback"], promote: [2, "promote"], approve: [2, "promote"], adjust: [1, "reject"],
  };
  const best = new Map<number, [number, Slot]>();
  for (const revision of row.revisions) {
    const value = rank[revision.kind];
    if (value && !revision.superseded && (best.get(revision.generation)?.[0] ?? 0) < value[0]) best.set(revision.generation, value);
  }
  const slots: Slot[] = Array.from({ length: planned }, (_, g) => (g < done ? best.get(g)?.[1] ?? "none" : "open"));
  // Only one live marker: a pending approval first, then a failure, then a running generation at `done`.
  if (row.pending && row.pending.generation < planned) slots[row.pending.generation] = "waiting";
  else if (row.state === "failed" && done < planned) slots[done] = "failed";
  else if (row.active_run && done < planned) slots[done] = "running";
  return slots;
}

/**
 * The track of a line from its generation records, which carry the verdicts a list row lacks: a declined
 * promotion shows as a rejection and a completed generation without a verdict that waits for an editor as
 * `waiting`. A generation whose run has not been read into the line shows as running, or failed when the line
 * failed. Returns one slot per planned generation.
 */
export function lineSlots(detail: RsiLineDetail): Slot[] {
  const planned = detail.line.settings.generations;
  const slots: Slot[] = Array.from({ length: planned }, () => "open");
  for (const row of detail.generations) {
    // A record past the plan cannot be drawn on a track of `planned` slots.
    if (row.generation >= planned) continue;
    if (!row.completed) slots[row.generation] = detail.line.state === "failed" ? "failed" : "running";
    else if (row.verdict == null && detail.pending?.generation === row.generation) slots[row.generation] = "waiting";
    else if (row.verdict === "decline") slots[row.generation] = "reject";
    else slots[row.generation] = row.decision ? fromOutcome[row.decision.outcome] : "none";
  }
  // The next generation may have an active run before its folder is listed; mark it without overwriting a record.
  const next = detail.line.generation;
  if (detail.active_run && next < planned && slots[next] === "open") slots[next] = "running";
  if (detail.line.state === "failed" && next < planned && slots[next] === "open") slots[next] = "failed";
  return slots;
}

/**
 * A row of generation slots. With labels, each slot is numbered below (every few when there are many).
 * `label` names the track for assistive technology; ChartInspector gives pointer and keyboard users a reading
 * of each slot ("g3 · Rejected").
 */
export function Track({ slots, labels, label }: { slots: Slot[]; labels?: boolean; label: string }) {
  const every = slots.length > 32 ? 8 : slots.length > 16 ? 4 : 1;
  // The gap shrinks as slots multiply and never takes more than a quarter of the row in total.
  const gap = slots.length > 40 ? 1 : slots.length > 16 ? 2 : labels ? 4 : 3;
  return (
    <ChartInspector label={label} items={slots} describe={(slot, g) => `g${g} · ${slotLabel[slot]}`}>
      <div className={"rsi-track" + (labels ? " labelled" : "")}
        style={{ gap: `min(${gap}px, ${25 / Math.max(slots.length, 1)}%)` }}>
        {slots.map((slot, g) => (
          <span key={g} className="rsi-slot" data-slot={slot}>
            <i />{labels && <b className="mono">{g % every === 0 || g === slots.length - 1 ? "g" + g : ""}</b>}
          </span>
        ))}
      </div>
    </ChartInspector>
  );
}

/** A key for the listed slots, in the given order; `children` adds further keys after them. */
export function TrackLegend({ slots, children }: { slots: Slot[]; children?: ReactNode }) {
  return (
    <div className="rsi-legend label">
      {slots.map((slot) => <span key={slot}><i className="rsi-key" data-slot={slot} />{slotLabel[slot]}</span>)}
      {children}
    </div>
  );
}

// The chip tones follow the slot colors in rsi.css (accent promotes, warn rolls back), so a decision reads the
// same in the track and the table; the label always names the outcome, so color is never the only cue.
const outcomeTone: Record<RsiOutcome, string> = { promote: "accent", reject: "neutral", skip: "faint", none: "faint", rollback: "warn" };
/** A gate outcome as a labeled chip, with " · g<generation>" when given; `children` append a qualifier. */
export function Decision({ outcome, generation, children }: { outcome: RsiOutcome; generation?: number; children?: ReactNode }) {
  return (
    <span className={"rsi-decision tone-" + outcomeTone[outcome]}>
      {outcomeLabel[outcome] ?? outcome}{generation != null ? " · g" + generation : ""}{children}
    </span>
  );
}

/** Signed number with a real minus sign (formatNumber precision); zero has no sign and a missing value is "—". */
export const signed = (value: number | null | undefined) =>
  value == null ? "—" : (value > 0 ? "+" : value < 0 ? "−" : "") + formatNumber(Math.abs(value));

/** Generation rows newest first, with each run of consecutive generations that proposed nothing folded into one. */
export type GenerationGroup = { kind: "one"; row: RsiGeneration } | { kind: "quiet"; rows: RsiGeneration[] };
/**
 * Fold the generation table: a quiet generation is completed, settled automatically and had no candidate. Each
 * run of two or more consecutive quiet generations becomes one group whose rows stay newest first. The input
 * order does not matter; it is copied and sorted.
 */
export function groupGenerations(rows: RsiGeneration[]): GenerationGroup[] {
  const groups: GenerationGroup[] = [];
  for (const row of [...rows].sort((a, b) => b.generation - a.generation)) {
    const quiet = row.completed && row.verdict === "auto" && row.decision?.outcome === "none";
    // Join the open group only when this generation directly precedes its oldest row; a gap starts a new group.
    const last = groups[groups.length - 1];
    if (quiet && last?.kind === "quiet" && last.rows[last.rows.length - 1].generation === row.generation + 1) last.rows.push(row);
    else groups.push(quiet ? { kind: "quiet", rows: [row] } : { kind: "one", row });
  }
  // A single quiet generation reads better as its own row.
  return groups.map((group) => (group.kind === "quiet" && group.rows.length === 1 ? { kind: "one", row: group.rows[0] } : group));
}

/**
 * Share the per-generation readout between pointer users and screen readers: the chart tooltip shows the same
 * strings this visually hidden list announces.
 */
function PlotReadings({ label, readings }: { label: string; readings: string[] }) {
  return <ol className="visually-hidden" aria-label={label}>
    {readings.map((reading, index) => <li key={index}>{reading}</li>)}
  </ol>;
}

/**
 * Shared ECharts axes, grid and tooltip for a per-generation chart: a category axis of `labels` ("g3") and a
 * value axis. The tooltip shows `readings[dataIndex]`, the same text PlotReadings lists. Sizes scale with the
 * theme's `scale` so the chart follows the root font size; colors come from theme tokens.
 */
function generationAxes({ color, scale }: PlotTheme, labels: string[], readings: string[]) {
  const axisLabel = { color: color("--muted"), fontSize: 11 * scale, margin: 9 * scale, hideOverlap: true };
  const tooltip: TooltipComponentOption = {
    trigger: "axis", renderMode: "richText", confine: true,
    backgroundColor: color("--surface-raised"), borderColor: color("--stroke"),
    textStyle: { color: color("--text"), fontSize: 12 * scale },
    axisPointer: { type: "shadow", shadowStyle: { color: color("--rule-soft") } },
    formatter: (params) => readings[(Array.isArray(params) ? params[0] : params)?.dataIndex] ?? "",
  };
  return {
    tooltip,
    grid: { left: 6 * scale, right: 12 * scale, top: 14 * scale, bottom: 4 * scale, outerBoundsMode: "same" },
    xAxis: {
      type: "category" as const, data: labels, axisTick: { show: false },
      axisLine: { lineStyle: { color: color("--stroke") } },
      axisLabel: { ...axisLabel, showMinLabel: true, showMaxLabel: true },
    },
    yAxis: {
      type: "value" as const, axisLabel, splitLine: { lineStyle: { color: color("--rule") } },
    },
  };
}

/**
 * Measured paired gain per generation, with the proposer's forecast and its 95% interval. One bar per completed
 * generation with a decision record, oldest first; the bar color follows the slot (accent promoted, warn rolled
 * back, an outlined bar awaiting approval, faded when rejected or unchanged). The value axis is symmetric around
 * zero and rounded up to a tenth, so positive and negative gains compare at a glance.
 */
export function GainChart({ detail }: { detail: RsiLineDetail }) {
  const gains = new Map(detail.gains.map((row) => [row.generation, row.measured_gain]));
  const rows = [...detail.generations].sort((a, b) => a.generation - b.generation).flatMap(({ generation, decision, verdict, completed }) => {
    // A generation still running, or one whose decision record has not been copied, has nothing to plot.
    if (!completed || !decision) return [];
    const slot = detail.pending?.generation === generation ? "waiting" : verdict === "decline" ? "reject" : fromOutcome[decision.outcome];
    const status = slot === "waiting" ? "Awaiting approval" : verdict === "decline" ? "Declined" : outcomeLabel[decision.outcome];
    return [{ label: "g" + generation, slot, status, gain: gains.get(generation), forecast: decision.proposal?.predicted_gain,
      interval: decision.proposal?.interval }];
  });
  if (!rows.length) return <p className="label">The chart appears once a generation is recorded.</p>;
  const readings = rows.map(({ label, status, gain, forecast, interval }) =>
    `${label} · ${status}\nMeasured  ${signed(gain)}\nForecast  ${signed(forecast)}\n95% interval  ${interval ? interval.map(signed).join(" to ") : "—"}`);
  const extent = Math.max(...rows.flatMap(({ gain, forecast, interval }) =>
    [gain ?? 0, forecast ?? 0, ...interval ?? []].map(Math.abs)));
  // All-zero data still gets a visible ±0.2 scale.
  const bound = Math.ceil(extent * 10) / 10 || 0.2;
  return <>
    <ResearchPlot className="rsi-gain" height={214} label={`Measured paired gain and forecast for ${plural(rows.length, "generation")}`}
      option={(theme) => {
        const { color, scale, width } = theme;
        const axes = generationAxes(theme, rows.map((row) => row.label), readings);
        // Pixels per category; interval caps, markers and the status line under a label all shrink with it.
        const spacing = Math.max(2, (width - 64 * scale) / rows.length);
        const cap = Math.min(5 * scale, spacing * 0.3);
        const intervals: CustomSeriesOption = {
          type: "custom", name: "95% forecast interval", silent: true, tooltip: { show: false }, z: 3,
          encode: { x: 0, y: [1, 2] },
          data: rows.flatMap(({ label, interval }) => interval ? [[label, ...interval]] : []),
          renderItem: (_, api) => {
            const [x, low] = api.coord([api.value(0), api.value(1)]);
            const high = api.coord([api.value(0), api.value(2)])[1];
            const line = (x1: number, y1: number, x2: number, y2: number) => ({
              type: "line" as const, shape: { x1, y1, x2, y2 }, style: { stroke: color("--text"), lineWidth: 1.4 * scale },
            });
            return { type: "group", children: [line(x, low, x, high), line(x - cap, low, x + cap, low), line(x - cap, high, x + cap, high)] };
          },
        };
        return {
          ...axes,
          // A generation without a measured gain names its status under its label when there is room for it.
          xAxis: { ...axes.xAxis, axisLabel: { ...axes.xAxis.axisLabel, lineHeight: 15 * scale,
            formatter: (label: string, i: number) => spacing >= 74 * scale && rows[i].gain == null ? label + "\n" + rows[i].status : label } },
          yAxis: { ...axes.yAxis, min: -bound, max: bound, interval: bound / 2, axisLabel: { ...axes.yAxis.axisLabel, formatter: signed } },
          series: [
            // "-" is ECharts' missing value: a generation without a measured gain draws no bar rather than a zero.
            { type: "bar", name: "Measured", barWidth: "58%", barMaxWidth: 36 * scale,
              data: rows.map(({ gain, slot }) => ({
                value: gain ?? "-",
                itemStyle: {
                  color: color(slot === "promote" ? "--accent" : slot === "waiting" ? "--warn-dim" : slot === "rollback" ? "--warn" : "--text"),
                  opacity: slot === "reject" || slot === "none" ? 0.3 : 1,
                  borderColor: color("--warn"), borderWidth: slot === "waiting" ? 1.5 * scale : 0,
                  borderRadius: (gain ?? 0) < 0 ? [0, 0, 4, 4] : [4, 4, 0, 0],
                },
              })) },
            // A measured gain of exactly zero has no bar height, so a flat mark shows it was measured.
            { type: "scatter", name: "Measured zero", silent: true, tooltip: { show: false },
              symbol: "rect", symbolSize: [Math.min(24 * scale, spacing * 0.58), 2 * scale],
              itemStyle: { color: color("--text") },
              data: rows.map(({ label, gain }) => [label, gain === 0 ? 0 : "-"]) },
            intervals,
            { type: "scatter", name: "Forecast", z: 4, symbolSize: Math.min(9 * scale, spacing * 0.7),
              itemStyle: { color: color("--surface"), borderColor: color("--text"), borderWidth: 1.5 * scale, opacity: 1 },
              data: rows.map(({ label, forecast }) => [label, forecast ?? "-"]) },
          ],
        };
      }} />
    <PlotReadings label="Gain readings" readings={readings} />
  </>;
}

/**
 * Predicted and observed deployment success over generations, on a fixed 0 to 1 scale. `rows` must not be empty
 * (the line page shows a note instead). Predicted is a dashed `--series-1` line with diamonds and observed a solid
 * `--series-2` line with circles, so the two differ in more than color.
 */
export function CalibrationChart({ rows }: { rows: RsiLineDetail["calibration"]["generations"] }) {
  const byGeneration = new Map(rows.map((row) => [row.generation, row]));
  // Every generation between the first and last record gets a column; a missing one reads "No record" and
  // breaks both lines instead of joining across it.
  const first = Math.min(...byGeneration.keys()), last = Math.max(...byGeneration.keys());
  const generations = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const readings = generations.map((generation) => {
    const row = byGeneration.get(generation);
    return `g${generation} · ${row ? row.cases + " cases" : "No record"}\nPredicted  ${formatNumber(row?.predicted)}\nObserved  ${formatNumber(row?.observed)}`;
  });
  return <>
    <ResearchPlot className="rsi-calibration" height={158} label={`Predicted and observed deployment success over ${plural(rows.length, "generation")}`}
      option={(theme) => {
        const { color, scale, width } = theme;
        const axes = generationAxes(theme, generations.map((g) => "g" + g), readings);
        const size = Math.min(7 * scale, Math.max(3, (width - 50 * scale) / generations.length * 0.6));
        return {
          ...axes,
          yAxis: { ...axes.yAxis, min: 0, max: 1, interval: 0.25 },
          series: (["predicted", "observed"] as const).map((key, index) => ({
            type: "line", name: index ? "Observed" : "Predicted", connectNulls: false,
            symbol: index ? "circle" : "diamond", symbolSize: index ? size : size * 1.5,
            showAllSymbol: true, lineStyle: { type: index ? "solid" : "dashed", width: 2 * scale },
            itemStyle: { color: color(index ? "--series-2" : "--series-1") },
            data: generations.map((g) => byGeneration.get(g)?.[key] ?? "-"),
          })),
        };
      }} />
    <PlotReadings label="Calibration readings" readings={readings} />
  </>;
}
