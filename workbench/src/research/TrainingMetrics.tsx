import { Select } from "../ui/Select";
import { useMemo, useState, type ReactNode } from "react";
import type uPlot from "uplot";
import { loadSetting, saveSetting } from "../data";
import { Dialog, Icon } from "../ui";
import { displayMetric } from "./api";
import { TrainingChart } from "./LossPlot";
import { TrainingPanel } from "./TrainingPanel";
import type { MetricDefinition, Step } from "./vlaApi";

export function numberLabel(value: number | null | undefined, digits = 3) {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value !== 0 && Math.abs(value) < 0.001) return value.toExponential(2);
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}
export function fractionLabel(value: number | null | undefined) {
  return value == null || !Number.isFinite(value)
    ? "—"
    : numberLabel(value * 100, 1) + "%";
}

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
  const data = useMemo<uPlot.AlignedData>(() => {
    const points = rows.filter((r) =>
      Number.isFinite(time ? r.elapsed_s : r.step),
    );
    return [
      points.map((r) => Number(time ? r.elapsed_s : r.step)),
      points.map((r) => {
        const v = r[metric.key];
        if (v == null || !Number.isFinite(v)) return null;
        return metric.unit === "fraction" ? 100 * v : v;
      }),
    ];
  }, [rows, metric.key, metric.unit, time]);
  const empty = !data[1].some((v) => v != null);
  return (
    <TrainingChart
      title={title}
      caption={[metric.label, unit].filter(Boolean).join(" · ")}
      actions={actions}
      series={[{ label: metric.label }]}
      data={data}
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

function readPreference(field: string): string[] {
  const value = loadSetting<unknown>("dozo.training.metrics." + field, []);
  return Array.isArray(value)
    ? value.filter((key) => typeof key === "string")
    : [];
}

/** Per-step charts of one run, with group filter, hiding, ordering and an expanded view. */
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
  const current =
    group === "featured" && featured.length
      ? "featured"
      : groups.includes(group)
        ? group
        : "";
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
  function toggle(key: string) {
    const next = hidden.includes(key)
      ? hidden.filter((k) => k !== key)
      : [...hidden, key];
    hide(next);
    saveSetting("dozo.training.metrics.hidden", next);
  }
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
  const elapsedRecorded = rows.some((r) => Number.isFinite(r.elapsed_s));
  const timeAxis = time && elapsedRecorded;
  return (
    <TrainingPanel
      title={fromParent ? "Parent training metrics" : "Training metrics"}
      caption={
        rows.length ? (
          <span className="mono">{rows.length} steps logged</span>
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
          `${focus.group}/${focus.key} · ${
            rows.filter((r) => Number.isFinite(r[focus.key])).length
          } recorded values`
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
  const splits = [
    ["Training", train, trainBase],
    ["Validation", validation, validationBase],
  ] as const;
  return (
    <table className="data-table">
      <thead>
        <tr>
          <th scope="col">Split</th>
          <th scope="col" className="num">Model loss</th>
          <th scope="col" className="num">Persistence loss</th>
          <th scope="col" className="num">Loss reduction</th>
        </tr>
      </thead>
      <tbody>
        {splits.map(([name, fitted, baseline]) => (
          <tr key={name}>
            <th scope="row">{name}</th>
            <td className="num">{displayMetric(fitted)}</td>
            <td className="num">{displayMetric(baseline)}</td>
            <td className="num">
              {baseline != null && fitted != null && baseline > 0
                ? fractionLabel(1 - fitted / baseline)
                : "—"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
