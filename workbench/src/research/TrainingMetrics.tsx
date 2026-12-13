// The Training metrics panel of a GPU run in Training → Manage runs, and the persistence-baseline table of a
// numerical run. Both render rows the caller already polled from `/api/training/vla/runs/{id}` (VlaInspector)
// or `/api/training/jobs/{id}` (JobInspector); this module makes no requests. The operator filters charts by
// metric group, switches the horizontal axis between step and elapsed time, hides, reorders (drag or arrow
// buttons) and expands charts. Hidden and ordered metric keys persist in this browser's localStorage.
import { Select } from "../ui/Select";
import { usePhone } from "../ui/usePhone";
import { useMemo, useState, type ReactNode } from "react";
import { loadSetting, saveSetting } from "../data";
import { Dialog, Icon } from "../ui";
import { fractionLabel } from "./format";
import { displayMetric } from "./api";
import { TrainingChart } from "./LossPlot";
import { TrainingPanel } from "./TrainingPanel";
import type { MetricDefinition, Step } from "./vlaApi";
import { plural } from "../ui/plural";

/**
 * One metric of one run as a TrainingChart card.
 *
 * - `metric`: the definition to draw; a `fraction` unit is plotted in percent.
 * - `rows`: the run's logged history. Rows without a finite x on the chosen axis are skipped; a missing value is a gap.
 * - `time`: plot against `elapsed_s` (seconds) instead of `step`.
 * - `height`: plot height in px at the base UI scale (112 in the grid, 300 in the expanded dialog).
 * - `bare`: drop the card border and padding, for the dialog.
 * - `title`, `actions`: header content supplied by the caller (drag handle, expand and hide buttons).
 *
 * With no finite value on the chosen axis the plot is hidden and a one-line note takes its place.
 */
function MetricCurve({
  metric,
  rows,
  time,
  height = 112,
  bare = false,
  title,
  actions,
}: {
  metric: MetricDefinition;
  rows: Step[];
  time: boolean;
  height?: number;
  bare?: boolean;
  title: ReactNode;
  actions?: ReactNode;
}) {
  const unit = metric.unit === "fraction" ? "%" : metric.unit;
  const series = useMemo(() => [{
    label: metric.label,
    points: rows.flatMap(row => {
      const x = time ? row.elapsed_s : row.step;
      if (x == null || !Number.isFinite(x)) return [];
      const v = row[metric.key];
      const shown = v == null || !Number.isFinite(v) ? null : metric.unit === "fraction" ? 100 * v : v;
      return [{ x, shown }];
    }),
  }], [rows, metric, time]);
  const empty = !series[0].points.some(p => p.shown != null);
  return (
    <TrainingChart
      title={title}
      caption={[metric.label, unit].filter(Boolean).join(" · ")}
      actions={actions}
      series={series}
      xLabel={time ? "Elapsed (s)" : "Step"}
      wholeTicks={!time}
      unit={unit}
      height={height}
      hidePlot={empty}
      bare={bare}
      description={
        metric.label +
        (unit ? " (" + unit + ")" : "") +
        " by " +
        (time ? "elapsed time" : "training step")
      }
    >
      {empty && <p className="tc-empty">No measurements on this axis.</p>}
    </TrainingChart>
  );
}

/**
 * A saved list of metric keys from localStorage (`dozo.training.metrics.hidden` or `.order`). Anything that is not
 * an array of strings, including a value from an older format or disabled storage, reads as an empty list.
 */
function readPreference(field: string): string[] {
  const value = loadSetting<unknown>("dozo.training.metrics." + field, []);
  return Array.isArray(value)
    ? value.filter((key) => typeof key === "string")
    : [];
}

/**
 * Per-step charts of one run, with group filter, hiding, ordering and an expanded view.
 *
 * - `rows`: the run's logged history (`VlaDetail.history`); each row has `step`, optional `elapsed_s`, and metric keys.
 * - `definitions`: the metric catalog for the run (its own `metrics`, or the registry's when the run publishes none).
 *   Only definitions with at least one finite value in `rows` get a chart.
 * - `close`: hides this panel; the Manage runs panel chooser brings it back.
 * - `fromParent`: the rows belong to the parent checkpoint of a benchmark run; the title says "Parent training metrics".
 *
 * Side effects: toggling or moving a chart writes `dozo.training.metrics.hidden` / `.order` to localStorage, shared
 * by every run in this browser. The group, axis and expanded chart are local state and reset when the panel remounts.
 */
export function TrainingMetrics({
  rows,
  definitions,
  close,
  fromParent = false,
}: {
  fromParent?: boolean;
  rows: Step[];
  definitions: MetricDefinition[];
  close: () => void;
}) {
  // "featured" is the default view; "" means every measured metric; any other value is a metric group name.
  const [group, setGroup] = useState("featured");
  const [customizing, customize] = useState(false);
  const [hidden, hide] = useState<string[]>(() => readPreference("hidden"));
  const [order, reorder] = useState<string[]>(() => readPreference("order"));
  const [dragging, drag] = useState<string | null>(null);
  const [time, setTime] = useState(false);
  const [focus, setFocus] = useState<MetricDefinition | null>(null);
  const measured = definitions.filter((m) =>
    rows.some((r) => Number.isFinite(r[m.key])),
  );
  const groups = [...new Set(measured.map((m) => m.group))];
  const featured = measured.filter((m) => m.featured);
  // Fall back to All metrics when the run has no featured metric or the chosen group has no measured member,
  // so the Select never shows a value without an option.
  const current =
    group === "featured" && featured.length
      ? "featured"
      : groups.includes(group)
        ? group
        : "";
  // The saved order first, then the catalog order for keys never moved. Keys without measurements drop out, but
  // their saved position is kept in `order` until the next move rewrites it.
  const available = [
    ...new Set([...order, ...definitions.map((m) => m.key)]),
  ].filter((key) => measured.some((m) => m.key === key));
  const visible = available
    .map((key) => measured.find((m) => key === m.key)!)
    .filter(
      (m) =>
        !hidden.includes(m.key) &&
        (current === "featured" ? m.featured : !current || current === m.group),
    );
  /** Show or hide one chart and save the hidden set for this browser. */
  function toggle(key: string) {
    const next = hidden.includes(key)
      ? hidden.filter((k) => k !== key)
      : [...hidden, key];
    hide(next);
    saveSetting("dozo.training.metrics.hidden", next);
  }
  /**
   * Move `key` into the position `target` holds and save the full visible order. Both keys must be measured;
   * a stale drag (the run changed under it) is ignored.
   */
  function move(key: string, target: string) {
    if (
      key === target ||
      !available.includes(key) ||
      !available.includes(target)
    )
      return;
    const next = available.filter((k) => k !== key);
    next.splice(available.indexOf(target), 0, key);
    reorder(next);
    saveSetting("dozo.training.metrics.order", next);
  }
  // The Time button stays disabled until the trainer records elapsed seconds; until then a Time choice draws Step.
  const elapsedRecorded = rows.some((r) => Number.isFinite(r.elapsed_s));
  const timeAxis = time && elapsedRecorded;
  return (
    <TrainingPanel
      title={fromParent ? "Parent training metrics" : "Training metrics"}
      caption={
        rows.length ? (
          <span className="mono">{plural(rows.length, "step")} logged</span>
        ) : undefined
      }
      close={close}
      tools={
        measured.length > 0 && (
          <>
            <Select
              className="input tl-select"
              aria-label="Metric group"
              value={current}
              onValueChange={setGroup}
            >
              {featured.length > 0 && (
                <option value="featured">Featured metrics</option>
              )}
              <option value="">All metrics ({measured.length})</option>
              {groups.map((g) => (
                <option key={g}>{g}</option>
              ))}
            </Select>
            <div className="seg" role="group" aria-label="Chart horizontal axis">
              <button
                type="button"
                aria-pressed={!timeAxis}
                onClick={() => setTime(false)}
              >
                Step
              </button>
              <button
                type="button"
                aria-pressed={timeAxis}
                disabled={!elapsedRecorded}
                onClick={() => setTime(true)}
              >
                Time
              </button>
            </div>
            <button
              type="button"
              className="btn"
              aria-label="Customize metric charts"
              onClick={() => customize(true)}
            >
              <Icon name="sliders" size={14} />
              Customize
            </button>
          </>
        )
      }
    >
      {!measured.length ? (
        <p className="tl-empty">
          Training metrics appear after the trainer writes its first
          measurements.
        </p>
      ) : (
        <>
          {!visible.length && (
            <p className="tl-empty">
              All charts in this group are hidden. Use Customize to show them
              again.
            </p>
          )}
          <div className="tl-chart-grid">
            {visible.map((m) => (
              <div
                className={"tl-chart" + (dragging === m.key ? " moving" : "")}
                key={m.key}
                onDragOver={(e) => {
                  if (dragging) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragging) move(dragging, m.key);
                  drag(null);
                }}
              >
                <MetricCurve
                  metric={m}
                  rows={rows}
                  time={timeAxis}
                  title={
                    <h3
                      className="tc-path tl-drag"
                      draggable
                      title="Drag to reorder"
                      onDragStart={(e) => {
                        drag(m.key);
                        e.dataTransfer.setData("text/plain", m.key);
                      }}
                      onDragEnd={() => drag(null)}
                    >
                      <Icon name="grip" stroke={3.5} size={14} />
                      <span className="tc-faint">{m.group}/</span>
                      {m.key}
                    </h3>
                  }
                  actions={
                    <span className="tl-chart-actions">
                      <button
                        type="button"
                        className="btn icon-btn"
                        aria-label={"Expand " + m.label}
                        title={"Expand " + m.label}
                        onClick={() => setFocus(m)}
                      >
                        <Icon name="expand" size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn icon-btn"
                        aria-label={"Hide " + m.label}
                        title={"Hide " + m.label}
                        onClick={() => toggle(m.key)}
                      >
                        <Icon name="eye-off" size={13} />
                      </button>
                    </span>
                  }
                />
              </div>
            ))}
          </div>
        </>
      )}
      <Dialog
        open={customizing}
        onClose={() => customize(false)}
        title="Metric charts"
        icon="sliders"
        footer={
          <button type="button" className="btn primary" onClick={() => customize(false)}>
            Done
          </button>
        }
      >
        <p>
          Choose charts and their reading order. The selected metric group
          filters the visible charts.
        </p>
        <ul className="tl-order">
          {available.map((key, i) => {
            const metric = measured.find((m) => m.key === key)!;
            return (
              <li key={key}>
                <label>
                  <input
                    type="checkbox"
                    checked={!hidden.includes(key)}
                    onChange={() => toggle(key)}
                  />
                  {metric.label}
                </label>
                <span className="label mono" aria-hidden="true">
                  {metric.key}
                </span>
                <button
                  type="button"
                  className="btn icon-btn"
                  aria-label={"Move " + metric.label + " up"}
                  disabled={i === 0}
                  onClick={() => move(key, available[i - 1])}
                >
                  <Icon name="arrow-up" size={14} />
                </button>
                <button
                  type="button"
                  className="btn icon-btn"
                  aria-label={"Move " + metric.label + " down"}
                  disabled={i === available.length - 1}
                  onClick={() => move(key, available[i + 1])}
                >
                  <Icon name="arrow-down" size={14} />
                </button>
              </li>
            );
          })}
        </ul>
      </Dialog>
      <Dialog
        open={!!focus}
        onClose={() => setFocus(null)}
        title={focus?.label ?? ""}
        subtitle={
          focus &&
          `${focus.group}/${focus.key} · ${plural(
            rows.filter((r) => Number.isFinite(r[focus.key])).length,
            "recorded value",
          )}`
        }
        wide
      >
        {focus && (
          <>
            <p>{focus.description}</p>
            <MetricCurve
              metric={focus}
              rows={rows}
              time={timeAxis}
              height={300}
              bare
              title={<span className="tc-path">{focus.label}</span>}
            />
          </>
        )}
      </Dialog>
    </TrainingPanel>
  );
}

/**
 * A numerical run's final losses against the persistence baseline (predicting that the next state equals the
 * current one), for the training and validation splits. JobInspector passes normalized MSE from the job's latest
 * epoch metrics (`Job.metrics`).
 *
 * - `train`, `validation`: the fitted model's losses; null or undefined reads "—".
 * - `trainBase`, `validationBase`: the persistence losses on the same splits.
 *
 * Loss reduction is 1 − model / baseline in percent, shown only when the baseline is positive. On a phone the
 * table is transposed (metrics as rows, splits as columns) so the three numbers of a split stay in one column.
 */
export function BaselineComparison({
  train,
  validation,
  trainBase,
  validationBase,
}: {
  train?: number | null;
  validation?: number | null;
  trainBase?: number | null;
  validationBase?: number | null;
}) {
  const phone = usePhone();
  const metrics = ["Model loss", "Persistence loss", "Loss reduction"];
  const splits = ["Training", "Validation"];
  function values(fitted?: number | null, baseline?: number | null) {
    return [
      displayMetric(fitted),
      displayMetric(baseline),
      baseline != null && fitted != null && baseline > 0 ? fractionLabel(1 - fitted / baseline) : "—",
    ];
  }
  const losses = [values(train, trainBase), values(validation, validationBase)];
  const columns = phone ? splits : metrics;
  const rows = phone ? metrics : splits;
  return (
    <table className="data-table tl-baseline">
      <thead>
        <tr>
          <th scope="col">{phone ? "Metric" : "Split"}</th>
          {columns.map(column => <th key={column} scope="col" className="num">{column}</th>)}
        </tr>
      </thead>
      <tbody>
        {rows.map((name, row) => (
          <tr key={name}>
            <th scope="row">{name}</th>
            {columns.map((column, col) => (
              <td key={column} className="num">{phone ? losses[col][row] : losses[row][col]}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
