// Metrics explorer: the "Training curves" section of the Training page. It charts every metric the Primary run
// publishes, overlaid with the Compare run when one is selected. The runs arrive as MetricRun series that
// TrainingWorkspace polls through useMetricRun (`/api/training/vla/runs/{id}` or `/api/training/jobs/{id}`);
// this module makes no requests of its own. The operator filters metrics by text or /regex/, browses them by
// group in the tree, switches Step/Time, Linear/Log and smoothing (saved per browser), and opens one chart in an
// expanded view with summary statistics and a copyable deep link. The open group and chart live in the page URL
// (the `group` and `chart` parameters), so the parent owns them and passes `navigate`.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { loadSetting, saveSetting } from "../data";
import { EmptyState, Icon, Skeleton, useToast } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { displayMetric, recordHref } from "./api";
import { TrainingChart } from "./LossPlot";
import {
  chartUnit,
  defaultMetricOptions,
  prepareMetricSeries,
  runLabel,
  seriesColors,
  type MetricChartOptions,
  type MetricRun,
} from "./trainingMetricSeries";
import type { MetricDefinition } from "./vlaApi";
import "./trainingMetricBrowser.css";

export type { MetricRun, MetricChartOptions } from "./trainingMetricSeries";

/** localStorage key of the shared chart options (axis, scale, smoothing) for every metric chart in this browser. */
const chartPreference = "dozo.training.metric-chart";
/**
 * The saved chart options and a setter that also persists them. A missing, malformed or out-of-range saved
 * value falls back field by field to the default (step axis, linear scale, no smoothing); smoothing must lie in
 * 0–0.95, the range of the slider.
 */
export function useMetricChartOptions(): [
  MetricChartOptions,
  (options: MetricChartOptions) => void,
] {
  const [options, setOptions] = useState<MetricChartOptions>(() => {
    const saved = loadSetting<Partial<MetricChartOptions>>(chartPreference, {});
    return {
      axis: saved?.axis === "time" ? "time" : "step",
      scale: saved?.scale === "log" ? "log" : "linear",
      smoothing:
        typeof saved?.smoothing === "number" &&
        saved.smoothing >= 0 &&
        saved.smoothing <= 0.95
          ? saved.smoothing
          : 0,
    };
  });
  return [
    options,
    (value) => {
      setOptions(value);
      saveSetting(chartPreference, value);
    },
  ];
}

/**
 * Props of MetricChartControls: `series` are the selected runs (Primary first), `options` the current chart
 * options, `onChange` receives the complete next options, and `legend` shows the run color key (off in the
 * explorer toolbar, where each chart carries its own legend).
 */
type ControlsProps = {
  series: MetricRun[];
  options: MetricChartOptions;
  onChange: (options: MetricChartOptions) => void;
  legend?: boolean;
};

/** Whether the Primary run logged elapsed seconds; the Time axis is offered only then. */
function hasTime(series: MetricRun[]) {
  return (
    series[0]?.history.some((row) => Number.isFinite(row.elapsed_s)) ?? false
  );
}

/** Step/Time, Linear/Log, smoothing and the run key, shared by every chart below it. */
export function MetricChartControls({
  series,
  options,
  onChange,
  legend = true,
}: ControlsProps) {
  const time = hasTime(series);
  // A saved Time choice reads as the step axis for a run that did not record elapsed time; the saved option is kept.
  const horizontal = options.axis === "time" && time ? "time" : "step";
  const step = series[0]?.axis === "epoch" ? "Epoch" : "Step";
  return (
    <div className="tm-controls">
      <div className="seg" role="group" aria-label="Horizontal axis">
        <button
          type="button"
          aria-pressed={horizontal === "step"}
          onClick={() => onChange({ ...options, axis: "step" })}
        >
          {step}
        </button>
        <button
          type="button"
          aria-pressed={horizontal === "time"}
          disabled={!time}
          // The title gives the reason while disabled: the runs are still loading, or this run has no elapsed time.
          title={
            time
              ? "Elapsed trainer time in seconds"
              : !series.length ? "Waiting for the time axis." : "Elapsed time was not recorded for this run."
          }
          onClick={() => onChange({ ...options, axis: "time" })}
        >
          Time
        </button>
      </div>
      <div className="seg" role="group" aria-label="Vertical scale">
        {(["linear", "log"] as const).map((scale) => (
          <button
            key={scale}
            type="button"
            aria-pressed={options.scale === scale}
            onClick={() => onChange({ ...options, scale })}
          >
            {scale === "linear" ? "Linear" : "Log"}
          </button>
        ))}
      </div>
      <label
        className="tm-smoothing"
        title="Exponential moving average per run. Zero shows the raw samples."
      >
        Smoothing
        <input
          type="range"
          min="0"
          max="0.95"
          step="0.05"
          value={options.smoothing}
          onChange={(event) =>
            onChange({ ...options, smoothing: Number(event.currentTarget.value) })
          }
        />
        <output className="mono">
          {options.smoothing === 0 ? "off" : options.smoothing.toFixed(2)}
        </output>
      </label>
      {legend && (
        <div className="tm-key" aria-label="Run colors">
          {series.map((run, i) => (
            <span key={run.id} title={runLabel(run, i)}>
              <i className="dot" style={{ background: `var(${seriesColors[i]})` }} />
              <span className="mono">{run.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Chart entries for one metric across `series`, memoized on the inputs. Resolves the effective axis (time only
 * when the Primary run recorded it) and the x-axis label: "Elapsed (s)", "Epoch" for numerical jobs, else "Step".
 */
function useChartData(
  series: MetricRun[],
  metric: MetricDefinition,
  options: MetricChartOptions = defaultMetricOptions,
) {
  return useMemo(() => {
    const axis = options.axis === "time" && hasTime(series) ? "time" : "step";
    const result = prepareMetricSeries(series, metric, { ...options, axis });
    const xLabel =
      axis === "time"
        ? "Elapsed (s)"
        : series[0]?.axis === "epoch"
          ? "Epoch"
          : "Step";
    return { ...result, xLabel, axis };
  }, [series, metric, options]);
}
/** The series, x-axis label and axis mode useChartData derives for one metric. */
type ChartData = ReturnType<typeof useChartData>;

/** The metric's `group/key` path in monospace, with the group faint, as the explorer and tree name it. */
function metricPath(metric: MetricDefinition) {
  return (
    <span className="tc-path">
      <span className="tc-faint">{metric.group}/</span>
      {metric.key}
    </span>
  );
}

/**
 * Notes under a chart: why nothing is drawn (no data, or only nonpositive samples on a log scale), how many
 * nonpositive samples the log scale omits, and whether the Compare run could not be overlaid because its metric,
 * unit or step axis differs from the Primary run's.
 */
function ChartNotes({
  result,
  options,
}: {
  result: ChartData;
  options: MetricChartOptions;
}) {
  const filtered = options.scale === "log" && result.nonpositive > 0;
  return (
    <>
      {!result.hasData && (
        <p className="tc-empty">
          {filtered
            ? "No positive measurements on the log scale."
            : "No measurements on this axis."}
        </p>
      )}
      {result.hasData && filtered && (
        <p className="tc-note">
          Log scale omits {result.nonpositive} nonpositive{" "}
          {result.nonpositive === 1 ? "sample" : "samples"}.
        </p>
      )}
      {result.entries.slice(1).some((row) => !row.compatible) && (
        <p className="tc-note">
          Comparison unavailable for this metric, unit or step axis.
        </p>
      )}
    </>
  );
}

/**
 * TrainingChart for one metric with the shared options applied: log scale, EMA smoothing and whole-number ticks
 * on the step axis. `bare` (the expanded view) captions with the unit only, because the heading already shows the path.
 * `height` is the plot height in px at the base UI scale.
 */
function MetricChart({
  metric,
  options,
  result,
  height,
  title,
  actions,
  bare,
}: {
  metric: MetricDefinition;
  options: MetricChartOptions;
  result: ChartData;
  height: number;
  title: ReactNode;
  actions?: ReactNode;
  bare?: boolean;
}) {
  const unit = chartUnit(metric);
  const description =
    metric.label +
    (unit ? " (" + unit + ")" : "") +
    " by " +
    (result.axis === "time" ? "elapsed time" : result.xLabel.toLowerCase());
  return (
    <TrainingChart
      title={title}
      caption={bare ? unit : metricPath(metric)}
      actions={actions}
      series={result.entries}
      smoothing={options.smoothing}
      xLabel={result.xLabel}
      unit={unit}
      height={height}
      hidePlot={!result.hasData}
      logY={options.scale === "log"}
      wholeTicks={result.axis === "step"}
      description={description}
      bare={bare}
    >
      <ChartNotes result={result} options={options} />
    </TrainingChart>
  );
}

/**
 * A small chart whose title opens the expanded view.
 *
 * - `series`: the selected runs, Primary first.
 * - `metric`: the definition to draw.
 * - `options`: shared chart options; defaults to raw samples on a linear step axis.
 * - `onOpen`: called by the title button; the explorer navigates to the chart's deep link.
 * - `height`: plot height in px at the base UI scale (200 in the explorer grid).
 */
export function MetricChartCard({
  series,
  metric,
  options = defaultMetricOptions,
  onOpen,
  height = 150,
}: {
  series: MetricRun[];
  metric: MetricDefinition;
  options?: MetricChartOptions;
  onOpen: () => void;
  height?: number;
}) {
  const result = useChartData(series, metric, options);
  const unit = chartUnit(metric);
  return (
    <MetricChart
      metric={metric}
      options={options}
      result={result}
      height={height}
      title={
        <button
          type="button"
          className="tc-open"
          onClick={onOpen}
          aria-label={`Open ${metric.label} chart`}
        >
          <span className="tc-label">{metric.label}</span>
          {unit && <span className="tc-faint">({unit})</span>}
          <Icon name="expand" size={12} />
        </button>
      }
    />
  );
}

/**
 * One metric at full width above the grid: description, a larger chart, and Samples/Latest/Min/Max per run from
 * the raw (unsmoothed) values. "Copy chart link" copies the Training deep link (`view=metrics`, `job`, `compare`,
 * `group`, `chart`); when the clipboard is refused the link appears in a read-only field to copy by hand.
 * Escape closes the view unless a modal dialog is open, so Escape in a dialog only closes that dialog.
 */
function ExpandedChart({
  series,
  metric,
  options,
  close,
}: {
  series: MetricRun[];
  metric: MetricDefinition;
  options: MetricChartOptions;
  close: () => void;
}) {
  const toast = useToast();
  const result = useChartData(series, metric, options);
  const [manual, setManual] = useState(false);
  // "none" pins the link to no comparison; an empty value would let the reader pick the first compatible run.
  const shareUrl = recordHref("training", {
    view: "metrics",
    job: series[0].id,
    compare: series[1]?.id || "none",
    group: metric.group,
    chart: metric.key,
  });
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]"))
        close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl);
      toast({ tone: "success", title: "Chart link copied", body: metric.label });
    } catch {
      setManual(true);
    }
  }
  return (
    <section className="card tm-expanded" aria-label={metric.label}>
      <div className="tm-expanded-head">
        <div className="tm-expanded-title">
          <h2 className="mono">{metricPath(metric)}</h2>
          <span className="label">{metric.description}</span>
        </div>
        <button type="button" className="btn" onClick={copyLink}>
          <Icon name="link" size={14} />
          Copy chart link
        </button>
        <button
          type="button"
          className="btn icon-btn bordered"
          aria-label={"Close " + metric.label}
          onClick={close}
          autoFocus
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      {manual && (
        <input
          className="input mono"
          type="url"
          readOnly
          value={shareUrl}
          aria-label="Chart link"
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
      <MetricChart
        metric={metric}
        options={options}
        result={result}
        height={260}
        bare
        title={<span className="tc-path">{metric.label}</span>}
      />
      <div className="table-scroll">
        <table className="data-table tm-stats">
          <caption className="label">
            Recorded samples{chartUnit(metric) ? " · " + chartUnit(metric) : ""}
          </caption>
          <thead>
            <tr>
              {["Run", "Samples", "Latest", "Min", "Max"].map((col, i) => (
                <th key={col} scope="col" className={i ? "num" : ""}>
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.entries.map(({ run, label, points }, i) => {
              let last: number | null = null,
                min = Infinity,
                max = -Infinity,
                count = 0;
              for (const { raw } of points)
                if (raw !== null) {
                  last = raw;
                  min = Math.min(min, raw);
                  max = Math.max(max, raw);
                  count++;
                }
              return (
                <tr key={run.id}>
                  <th scope="row" className="mono">
                    <i
                      className="dot"
                      style={{ background: `var(${seriesColors[i]})` }}
                    />{" "}
                    {label}
                  </th>
                  <td className="num">{count}</td>
                  <td className="num">{displayMetric(last)}</td>
                  <td className="num">{displayMetric(min)}</td>
                  <td className="num">{displayMetric(max)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * A predicate for the metric filter. `/pattern/flags` is a regular expression (case-insensitive unless flags other
 * than `g` are given; `g` is removed because a global regex keeps `lastIndex` between `test` calls); anything else is a
 * case-insensitive substring match. An invalid expression is returned as its Error, which the explorer shows.
 */
function matcher(term: string): ((value: string) => boolean) | Error {
  const regex = /^\/(.+)\/([a-z]*)$/.exec(term);
  if (regex)
    try {
      const pattern = new RegExp(regex[1], regex[2].replace("g", "") || "i");
      return (value) => pattern.test(value);
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  const lower = term.toLowerCase();
  return (value) => value.toLowerCase().includes(lower);
}

/**
 * Props of TrainingMetricBrowser.
 *
 * - `pending`: a loading message while the runs are read. Meanwhile the tree shows it with no counts, the main
 *   column a placeholder card, and the empty state stays hidden.
 * - `series`: the Primary run, then the Compare run if any. The metric catalog comes from the Primary run.
 * - `group`: the group in the URL, matched case-insensitively; "" is All metrics.
 * - `chart`: the metric key of the expanded chart in the URL; "" when none is open.
 * - `navigate`: writes the next `group` and `chart` to the page URL.
 */
type BrowserProps = {
  pending?: string;
  series: MetricRun[];
  group: string;
  chart: string;
  navigate: (group: string, chart: string) => void;
};
/**
 * The metrics explorer: a filter field and the shared chart controls, a group tree, the expanded chart when the
 * URL names one, and a grid of metric cards. A search term overrides the selected group and searches group, key,
 * label and description; clearing it returns to the group in the URL.
 */
export function TrainingMetricBrowser({
  pending,
  series,
  group,
  chart,
  navigate,
}: BrowserProps) {
  const [options, setOptions] = useMetricChartOptions();
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const catalog = series[0]?.metrics ?? [];
  const groups = [...new Set(catalog.map((metric) => metric.group))];
  // The catalog's spelling of the URL group; undefined when this run has no such group (a link from another run).
  const active = groups.find(
    (name) => name.toLowerCase() === group.toLowerCase(),
  );
  const term = search.trim();
  const test = matcher(term);
  const invalid = test instanceof Error ? test.message : "";
  const matches = invalid
    ? []
    : catalog.filter((metric) =>
        [metric.group, metric.key, metric.label, metric.description].some(
          (value) => (test as (v: string) => boolean)(value),
        ),
      );
  const visible = term
    ? matches
    : group
      ? matches.filter((metric) => metric.group === active)
      : matches;
  const chosen = catalog.find((metric) => metric.key === chart);
  /** Select a group ("" for All metrics): clear the filter, unfold the group in the tree and close any expanded chart. */
  function openGroup(name: string) {
    setSearch("");
    if (name) setExpanded((previous) => ({ ...previous, [name]: true }));
    navigate(name, "");
  }
  const heading = term ? "Search results" : (active ?? (group || "All metrics"));
  return (
    <section className="tm-browser" aria-label="Metrics explorer">
      <div className="tm-toolbar">
        <label className="search tm-search">
          <Icon name="search" size={16} />
          <input
            aria-label="Filter metrics"
            type="search"
            placeholder="Filter metrics by name or tag"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
          <span className="mono tm-regex" title="Wrap the filter in slashes for a regular expression">
            /regex/
          </span>
        </label>
        <MetricChartControls
          series={series}
          options={options}
          onChange={setOptions}
          legend={false}
        />
      </div>
      <div className="tm-layout">
        <nav className="card tm-tree" aria-label="Metric groups">
          <button
            type="button"
            className="tm-node"
            aria-current={!group && !term ? "page" : undefined}
            disabled={!!pending}
            onClick={() => openGroup("")}
          >
            <Icon name="down" size={12} stroke={2} />
            <span>All metrics</span>
            <small>{pending ? "—" : catalog.length}</small>
          </button>
          {pending && <LoadingState label={pending} />}
          {groups.map((name) => {
            const members = matches.filter((metric) => metric.group === name);
            if (!members.length) return null;
            // An explicit fold choice wins; otherwise a group is open while filtering or when it is the selected group.
            const open = expanded[name] ?? (Boolean(term) || active === name);
            return (
              <div key={name} role="group" aria-label={name}>
                <div className="tm-node-row">
                  <button
                    type="button"
                    className="tm-fold"
                    aria-label={(open ? "Collapse " : "Expand ") + name}
                    aria-expanded={open}
                    onClick={() => setExpanded({ ...expanded, [name]: !open })}
                  >
                    <Icon name={open ? "down" : "right"} size={12} stroke={2} />
                  </button>
                  <button
                    type="button"
                    className="tm-node"
                    aria-label={name}
                    aria-current={active === name && !term ? "page" : undefined}
                    onClick={() => openGroup(name)}
                  >
                    <span>{name}</span>
                    <small>{members.length}</small>
                  </button>
                </div>
                {open &&
                  members.map((metric) => (
                    <button
                      type="button"
                      key={metric.key}
                      className="tm-node tm-leaf"
                      aria-current={chart === metric.key ? "true" : undefined}
                      onClick={() => navigate(name, metric.key)}
                    >
                      <Icon name="dot" size={12} />
                      <span>{metric.key}</span>
                    </button>
                  ))}
              </div>
            );
          })}
        </nav>
        <div className="tm-main">
          <div className="tm-heading">
            <h2 className={!term && active ? "mono" : undefined}>{heading}</h2>
            {!pending && <span className="label">
              {visible.length} {visible.length === 1 ? "metric" : "metrics"}
              {series.length > 1 && " · " + series.map((s) => s.label).join(" vs ")}
            </span>}
          </div>
          {pending && <div className="card tr-loading" aria-busy="true"><Skeleton height={140} /></div>}
          {chart && chosen && (
            <ExpandedChart
              key={chosen.key}
              metric={chosen}
              series={series}
              options={options}
              close={() => navigate(group, "")}
            />
          )}
          {!pending && chart && !chosen && (
            <div className="banner tone-warn" role="status">
              <Icon name="warn" size={14} stroke={2} />
              <span className="banner-body">
                This metric is unavailable for the selected run.
              </span>
              <button
                type="button"
                className="text-btn tone-warn"
                onClick={() => navigate(group, "")}
              >
                Back to metrics
              </button>
            </div>
          )}
          {visible.length > 0 && (
            <div className="tm-grid">
              {visible.map((metric) => (
                <MetricChartCard
                  key={metric.key}
                  metric={metric}
                  series={series}
                  options={options}
                  height={200}
                  onOpen={() => navigate(active ?? metric.group, metric.key)}
                />
              ))}
            </div>
          )}
          {!pending && visible.length === 0 && (
            <div className="card tm-none">
              <EmptyState
                icon="bars"
                title={
                  invalid
                    ? "Invalid regular expression"
                    : term
                      ? "No metrics match this filter"
                      : group && !active
                        ? "Group unavailable for this run"
                        : "No metrics recorded yet"
                }
                action={
                  term ? (
                    <button type="button" className="btn" onClick={() => setSearch("")}>
                      Clear filter
                    </button>
                  ) : undefined
                }
              >
                {invalid ||
                  (term
                    ? `Searched ${catalog.length} metric definitions for “${term}”.`
                    : "Charts appear when the trainer publishes metric definitions and its first logged step.")}
              </EmptyState>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
