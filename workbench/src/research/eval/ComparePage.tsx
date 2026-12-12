import { routeHref } from "../../routes";
import { LoadingState } from "../../ui/LoadingState";
import { ResearchPlot } from "../../ui/ResearchPlot";
import type { TooltipComponentOption } from "echarts/components";
import { VideoPlayer } from "../../ui/VideoPlayer";
import { Select } from "../../ui/Select";
// Two or three checkpoints side by side. Source: design/prototype/Compare.dc.html.
import { useEffect, useMemo, useRef, useState } from "react";
import { Banner, EmptyState, Icon, PageHeader, PanelPending, Segmented, useToast } from "../../ui";
import { resource } from "../api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { arenaPath, type Arena } from "../arena/arenaApi";
import { labValue } from "../arena/arenaModel";
import { labCohorts, latestLabMeasurements } from "../arena/labResults";
import { vlaRunsPath, type ActionEvaluation, type BenchmarkTask, type VlaDetail, type VlaRun } from "../vlaApi";
import {
  checkpointName,
  formatDelta,
  formatMetric,
  headlineKey,
  isNum,
  latestBenchmarks,
  manageRunsHref,
  pageHref,
  readParam,
  seriesColor,
  specOf,
  taskColumns,
  useRunDetails,
  useCheckpointRegistry,
  vlaCheckpoints,
  writeParams,
  type MetricKey,
  type MetricSpec,
} from "./evalData";
import "./eval.css";

const MAX = 3;
const pendingPanels = ["Summary", "Results by task", "Configuration diff", "Same task, same start"];
type Cell = number | null | undefined | "Not run" | "Running";
type Scope = string | undefined;
type SummaryRow = { label: string; spec: MetricSpec; values: Cell[]; scopes: Scope[]; suiteId?: string; headline?: boolean };

// Values remain inspectable even when a historical report cannot establish a fair comparison.
function sameScope(scopes: Scope[]) {
  return scopes.length > 1 && !!scopes[0] && scopes.every(scope => scope === scopes[0]);
}

export default function ComparePage() {
  const toast = useToast();
  const [revision, setRevision] = useState(0);
  const { data: index, error } = useCheckpointRegistry(revision);
  const checkpoints = useMemo(() => vlaCheckpoints(index), [index]);
  const [ids, setIds] = useState(() => readParam("runs").split(",").filter(Boolean).slice(0, MAX));
  const [suiteParam, setSuite] = useState(readParam("suite"));
  const [onlyDiff, setOnlyDiff] = useState(true);

  // Without a link, start from the two newest checkpoints.
  useEffect(() => {
    if (!ids.length && checkpoints.length) setIds(checkpoints.slice(0, 2).map((c) => c.id));
  }, [checkpoints.length]);
  const selected = ids.map((id) => checkpoints.find((c) => c.id === id)).filter((c): c is VlaRun => !!c);
  const missing = index ? ids.filter((id) => !checkpoints.some((c) => c.id === id)) : [];

  const benchRuns = latestBenchmarks(index?.runs ?? []).filter((r) => ids.includes(r.parent_id || ""));
  const { details: trained, pending: trainedPending, refreshing: trainedRefreshing, error: trainedError } = useRunDetails(selected);
  const { details: benches, pending, refreshing: benchRefreshing, error: benchError } = useRunDetails(benchRuns);
  const configA = useConfiguration(trained[ids[0]]);
  const configB = useConfiguration(trained[ids[1]]);
  const configC = useConfiguration(trained[ids[2]]);
  const configs = Object.fromEntries([configA, configB, configC].flatMap(c => c ? [c] : []));

  const suites = (index?.suites ?? []).filter((s) => benchRuns.some((r) => r.suite === s.id));
  const suite = suites.find((s) => s.id === suiteParam) ?? suites[0];
  const benchFor = (run: VlaRun, suiteId = suite?.id) => {
    const r = benchRuns.find((b) => b.parent_id === run.id && b.suite === suiteId);
    return r ? { run: r, detail: benches[r.id] } : undefined;
  };

  useEffect(() => {
    if (index) writeParams({ runs: ids.join(","), suite: suiteParam });
  }, [ids, suiteParam, !!index]);

  const color = (r: VlaRun) => seriesColor(r.id, checkpoints);
  const remove = (id: string) => setIds(ids.filter((x) => x !== id));

  const evaluation = (r: VlaRun): ActionEvaluation | undefined => trained[r.id]?.report?.evaluation?.adapted;
  const frameScopes = selected.map(r => {
    const report = trained[r.id]?.report;
    if (report?.dataset_sha256 && report.normalization_sha256 && evaluation(r)?.samples === report.validation_samples)
      return report.dataset_sha256 + "/" + report.normalization_sha256;
  });
  // Use the same sealed report, frame/episode identities and workspace scope as the Arena ranks.
  const protocols = usePoll<Pick<Arena, "lab" | "lab_snapshot_ready">>(benchRuns.length ? arenaPath : null, site.ui.library_poll_ms);
  const lab = protocols.data?.lab ?? [];
  const byRun = new Map(lab.map(row => [row.run_id, row]));
  const protocolStatus = protocols.error ? "Protocol unavailable" :
    !protocols.data || protocols.data.lab_snapshot_ready === false ? "Checking protocol…" : "Protocol unverified";
  function suiteScopes(suite: { id: string }) {
    return selected.map(run => {
      const result = byRun.get(benchFor(run, suite.id)?.run.id ?? "");
      return result?.comparable ? result.protocol_id ?? undefined : undefined;
    });
  }
  function benchmarkValues(suite: string, key: MetricKey | "errors"): Cell[] {
    return selected.map(run => {
      const attempt = benchFor(run, suite);
      if (!attempt) return "Not run";
      const result = attempt.detail?.benchmark;
      const value = key === "errors" ? result?.errors : result?.metrics?.[key];
      if (isNum(value)) return value;
      if (attempt.run.state === "running" || attempt.run.state === "starting") return "Running";
    });
  }
  function timingScopes(scopes: Scope[]) {
    return scopes.map((scope, i) => {
      const hardware = trained[selected[i].id]?.report?.hardware;
      return scope && hardware ? scope + "/" + hardware : undefined;
    });
  }

  const rows: SummaryRow[] = [];
  for (const s of index?.suites ?? []) {
    if (!benchRuns.some((r) => r.suite === s.id)) continue;
    const spec = specOf(headlineKey(s.kind, s.headline_metric));
    rows.push({
      label: (spec.label + " · ") + s.label,
      spec,
      suiteId: s.id, headline: true,
      scopes: suiteScopes(s),
      values: benchmarkValues(s.id, spec.key),
    });
  }
  const evalRows: [string, keyof ActionEvaluation, MetricSpec][] = [
    ["Token accuracy · held-out frames", "token_accuracy", specOf("token_accuracy")],
    ["Normalized action MAE", "action_mae", { key: "translation_rmse", label: "MAE", higher: false }],
    ["Gripper accuracy · held-out", "gripper_accuracy", specOf("gripper_accuracy")],
    ["Inference · held-out", "inference_ms", specOf("mean_inference_ms")],
  ];
  for (const [label, key, spec] of evalRows) {
    const values = selected.map(r => evaluation(r)?.[key] as number | undefined);
    if (!values.some(isNum)) continue;
    let scopes = frameScopes;
    if (key === "action_mae" || key === "gripper_accuracy")
      scopes = scopes.map((scope, i) => evaluation(selected[i])?.samples === evaluation(selected[i])?.valid_samples ? scope : undefined);
    if (key === "inference_ms") scopes = timingScopes(scopes);
    rows.push({ label, spec, values, scopes });
  }
  const currentScopes = suite ? suiteScopes(suite) : [];
  if (suite?.kind === "simulation") {
    rows.push({ suiteId: suite.id, label: "Mean episode steps · " + suite.label, spec: specOf("mean_episode_steps"), scopes: currentScopes, values: benchmarkValues(suite.id, "mean_episode_steps") });
    // The simulation benchmark does not record the hardware used for inference.
    rows.push({ suiteId: suite.id, label: "Mean inference · " + suite.label, spec: specOf("mean_inference_ms"), scopes: [], values: benchmarkValues(suite.id, "mean_inference_ms") });
  }
  if (suite)
    rows.push({ suiteId: suite.id, label: "Episode errors · " + suite.label, spec: { key: "mean_episode_steps", label: "Errors", higher: false }, scopes: currentScopes, values: benchmarkValues(suite.id, "errors") });

  async function copyLink() {
    const href = new URL(pageHref("compare", { runs: ids.join(","), suite: suiteParam }), location.href).href;
    try {
      await navigator.clipboard.writeText(href);
      toast({ tone: "success", title: "Link copied", body: "It opens these checkpoints in Compare." });
    } catch {
      toast({ tone: "warn", title: "Could not copy the link", body: href });
    }
  }

  const n = Math.max(selected.length, 1);
  const panel = (title: string) => (
    <section className="card ev-card ev-detail" aria-label={title} key={title}>
      <h2 className="h2">{title}</h2>
      <PanelPending label="Loading comparison checkpoints…" error={error && "Could not load the checkpoint registry. " + error} retry={() => setRevision(r => r + 1)} />
    </section>
  );
  return (
    <div className="page ev-page">
      <PageHeader title="Compare">
        {selected.map((r) => (
          <span className="ev-chip" key={r.id}>
            <span className="dot" style={{ background: color(r) }} />
            <span className="mono">{checkpointName(r)}</span>
            <button className="icon-btn" aria-label={"Remove " + checkpointName(r) + " from comparison"} onClick={() => remove(r.id)}>
              <Icon name="close" size={12} stroke={2} />
            </button>
          </span>
        ))}
        <label className="visually-hidden" htmlFor="add-checkpoint">
          Add checkpoint
        </label>
        <Select
          id="add-checkpoint"
          value=""
          disabled={selected.length >= MAX || checkpoints.length <= selected.length}
          onValueChange={(value) => value && setIds([...ids.filter((id) => checkpoints.some((c) => c.id === id)), value])}
        >
          <option value="">{selected.length >= MAX ? "Three at most" : "+ Add checkpoint"}</option>
          {checkpoints
            .filter((c) => !ids.includes(c.id))
            .map((c) => (
              <option key={c.id} value={c.id}>
                {checkpointName(c)}
              </option>
            ))}
        </Select>
        <div className="ev-tools">
          {suites.length > 1 && <Segmented label="Suite" value={suite!.id} onChange={setSuite} options={suites.map((s) => [s.id, s.label] as const)} />}
          <button className="btn" onClick={copyLink} disabled={!selected.length}>
            <Icon name="link" size={14} />
            Copy link
          </button>
        </div>
      </PageHeader>

      {(trainedRefreshing || benchRefreshing) && <span className="label" role="status">Showing the last measured reports while newer results load.</span>}
      {error && index && <Banner tone="danger">Could not load the checkpoint registry. {error}</Banner>}
      {(trainedError || benchError) && <Banner tone="warn">Some records could not be read. {[trainedError, benchError].filter(Boolean).join(" · ")}</Banner>}
      {missing.length > 0 && <Banner tone="warn">Not a saved checkpoint, left out: {missing.join(", ")}</Banner>}

      {!index ? (
        // The four panels are on screen before the registry names the checkpoints.
        <>
          {pendingPanels.slice(0, 2).map(panel)}
          <div className="ev-split">{pendingPanels.slice(2).map(panel)}</div>
        </>
      ) : checkpoints.length < 2 ? (
        <div className="card">
          <EmptyState icon="compare" title="Nothing to compare yet" action={<a className="btn primary" href={routeHref("jobs")}>Open Manage runs</a>}>
            Compare needs at least two fine-tuned policies. Fine-tune one under Foundation models or Manage runs.
            State-dynamics models are compared under <a href={routeHref("metrics")}>Training → Metrics</a>.
          </EmptyState>
        </div>
      ) : selected.length < 2 ? (
        <div className="card">
          <EmptyState icon="compare" title="Pick another checkpoint">
            Add a second checkpoint with Add checkpoint to see them side by side.
          </EmptyState>
        </div>
      ) : (
        <>
          {rows.some(row => row.values.filter(isNum).length > 1 && !sameScope(row.scopes.filter((_, i) => isNum(row.values[i])))) && (
            <Banner>Raw scores are shown for different or unverified evaluation conditions. Deltas require matching held-out frames and normalization, or the same completed simulation protocol. Timing also requires matching hardware.</Banner>
          )}
          <section className="card ev-card ev-compare-summary" aria-label="Summary">
            {benchRuns.length > 0 && <p className="label ev-selection-rule">
              Compare shows the newest attempt per checkpoint and suite, including unranked runs. Ties follow registry order.
              {" "}Model arena ranks the latest verified result per checkpoint within each protocol.
            </p>}
            <div className="table-scroll">
              <div style={{ ["--n" as string]: n }} role="table" aria-label="Summary, differences against the first checkpoint">
                <div className="ev-grid" role="row">
                  <span className="h2" role="columnheader">
                    Summary
                  </span>
                  {selected.map((r) => (
                    <span className="ev-head-cell" role="columnheader" key={r.id}>
                      <span>
                        <span className="dot" style={{ background: color(r) }} />
                        {checkpointName(r)}
                      </span>
                      <span className="label">
                        {r.state === "completed" ? "completed" : r.state} · {trained[r.id]?.report?.training_samples ?? "—"} training samples
                      </span>
                    </span>
                  ))}
                </div>
                {rows.map((row) => {
                  const nums = row.values.filter(isNum);
                  const best = sameScope(row.scopes.filter((_, i) => isNum(row.values[i]))) && new Set(nums).size > 1 ? (row.spec.higher ? Math.max(...nums) : Math.min(...nums)) : undefined;
                  const ref = row.values[0];
                  // Show an alternative only when a displayed protocol covers every selected checkpoint.
                  const sources = selected.map(r => row.suiteId ? benchFor(r, row.suiteId)?.run : r);
                  const cohorts = labCohorts(row.headline ? lab.filter(result =>
                    result.suite === row.suiteId && result.metric === row.spec.key && result.comparable &&
                    result.protocol_id && row.scopes.includes(result.protocol_id)) : []);
                  const ranked = Array.from(cohorts.values(), latestLabMeasurements)
                    .find(group => selected.every(run => group.has(run.id)));
                  return (
                    <div className="ev-grid" role="row" key={row.label}>
                      <span className="muted" role="rowheader">
                        {row.label}
                        {row.headline && <a className="ev-source" href={pageHref("arena", { tab: "lab:" + row.suiteId })}>Model arena ↗</a>}
                      </span>
                      {row.values.map((v, i) => {
                        const d = i > 0 && sameScope([row.scopes[0], row.scopes[i]]) && isNum(v) && isNum(ref) ? formatDelta(v, ref, row.spec) : null;
                        const text = typeof v === "string" ? v : formatMetric(v, row.spec);
                        const source = sources[i];
                        const result = source && byRun.get(source.id);
                        const other = ranked?.get(selected[i].id);
                        const protocol = row.scopes[i];
                        return (
                          <span className={"val" + (isNum(v) && v === best ? " best" : "")} role="cell" key={i} aria-label={d ? text + " " + d.text : text}>
                            <span className="ev-short-id" aria-hidden="true">{selected[i].id.slice(-6)}</span>
                            <span>{text}</span>
                            {d && (
                              <span className={"delta " + (d.better ? "delta-up" : "delta-down")} title={d.better ? "Better than the first checkpoint" : "Worse than the first checkpoint"}>
                                {d.text}
                              </span>
                            )}
                            {source && <a className="ev-source" href={manageRunsHref(source.id)} title={source.id}>
                              Run {source.id.slice(-6)}
                            </a>}
                            {row.headline && source && isNum(v) && (
                              <span className="ev-protocol" title={protocol}>
                                {protocol ? "Protocol " + protocol.slice(0, 12) : result ? "Unranked · " + (result.reason || "Protocol unverified") : protocolStatus}
                              </span>
                            )}
                            {other && other.run_id !== source?.id && <a className="ev-source" href={manageRunsHref(other.run_id)} title={other.run_id}>
                              Arena {labValue(other.value, other.unit)} · Run {other.run_id.slice(-6)}
                            </a>}
                          </span>
                        );
                      })}
                    </div>
                  );
                })}
                {!rows.length && <p className="label ev-pad">{pending || trainedPending ? "Reading reports…" : "No benchmark or held-out evaluation recorded for these checkpoints."}</p>}
              </div>
            </div>
          </section>

          {suite && <TaskBars pending={pending} comparable={sameScope([currentScopes[0], currentScopes.at(-1)])} suite={suite} kind={suite.kind} selected={selected} color={color} benchFor={benchFor} />}

          <div className="ev-split">
            <ConfigDiff pending={trainedPending} selected={selected} color={color} configs={configs} trained={trained} onlyDiff={onlyDiff} setOnlyDiff={setOnlyDiff} />
            {suite && <Replays pending={pending} suite={suite} selected={selected} color={color} benchFor={benchFor} />}
          </div>
        </>
      )}
    </div>
  );
}

type BenchFor = (run: VlaRun) => { run: VlaRun; detail?: VlaDetail } | undefined;

function TaskBars({ suite, kind, selected, color, benchFor, comparable, pending }: { pending: boolean; comparable: boolean; suite: { id: string; label: string; headline_metric?: "translation_rmse" }; kind: string; selected: VlaRun[]; color: (r: VlaRun) => string; benchFor: BenchFor }) {
  const spec = specOf(headlineKey(kind, suite.headline_metric));
  const results = selected.map((r) => benchFor(r)?.detail?.benchmark).filter((b) => !!b);
  const tasks = taskColumns(results);
  const observed = results.flatMap(result => result.tasks.map(task => task.metrics[spec.key])).filter(isNum);
  const ceiling = spec.fraction ? 1 : Math.max(0, ...observed);
  const axis = spec.fraction ? "0–100%" : "0–" + formatMetric(ceiling, spec) + " native controller units";
  const left = 60;
  const groups = tasks.map((task, i) => {
    const cells = selected.map(run => {
      const attempt = benchFor(run);
      const result = attempt?.detail?.benchmark?.tasks.find(t => t.id === task.id);
      const value = result?.metrics[spec.key];
      const partial = result && result.episodes < result.planned_episodes;
      const text = isNum(value) ? formatMetric(value, spec) + (partial ? " (partial)" : "") : attempt ? "Not scored" : "Not run";
      const count = result && isNum(value) && isNum(result.successes) ? ` (${result.successes} of ${result.episodes})` : "";
      return { value, partial, text, reading: checkpointName(run) + " · " + text + count };
    });
    const gain = comparable ? formatDelta(cells.at(-1)?.value, cells[0].value, spec) : null;
    const name = "T" + (i + 1);
    const reading = [name + " · " + task.label, ...cells.map(cell => cell.reading)].join("\n");
    return { task, name, cells, gain, reading };
  });
  return (
    <section className="card ev-card ev-detail" aria-labelledby="bars-title">
      <div className="ev-detail-head">
        <h2 id="bars-title" className="h2">
          {spec.label === "Success" ? "Task success" : spec.label} by task
        </h2>
        <span className="label">{suite.label}{observed.length > 0 && <> · bars share one {axis} axis</>}</span>
      </div>
      {!tasks.length ? (
        pending ? <LoadingState label="Reading reports…" /> : <p className="label">No task results in this suite yet.</p>
      ) : (
        <div className="table-scroll">
          <div style={{ minWidth: (left + groups.length * 144) / 16 + "rem", maxWidth: Math.max(420, left + groups.length * 228) / 16 + "rem" }}>
            <ResearchPlot height={172} label={spec.label + " by task · " + suite.label} option={({ color: token, scale }) => {
              const tooltip: TooltipComponentOption = {
                trigger: "axis", renderMode: "richText", confine: true,
                backgroundColor: token("--surface-raised"), borderColor: token("--stroke"),
                textStyle: { color: token("--text"), fontSize: 12 * scale },
                axisPointer: { type: "shadow", shadowStyle: { color: token("--rule-soft") } },
                formatter: params => groups[(Array.isArray(params) ? params[0] : params)?.dataIndex]?.reading ?? "",
              };
              return {
                tooltip,
                grid: { left: left * scale, right: 0, top: 10 * scale, bottom: 2 * scale, outerBoundsMode: "none" },
                xAxis: { type: "category", data: groups.map(group => group.name), axisTick: { show: false },
                  axisLabel: { show: false }, axisLine: { lineStyle: { color: token("--stroke") } } },
                yAxis: { type: "value", min: 0, max: ceiling || 1, interval: (ceiling || 1) / 4,
                  axisLabel: { color: token("--muted"), fontSize: 11 * scale,
                    formatter: (v: number) => ceiling > 0 || v === 0 ? formatMetric(v, spec, 0) : "" },
                  splitLine: { show: ceiling > 0, lineStyle: { color: token("--rule") } } },
                series: selected.map((run, index) => ({
                  type: "bar", name: checkpointName(run), barMaxWidth: 44 * scale,
                  itemStyle: { color: token(color(run)), borderRadius: [3, 3, 0, 0] },
                  data: groups.map(({ cells }) => {
                    const { value, partial } = cells[index];
                    return { value: isNum(value) ? value : "-", itemStyle: { opacity: partial ? 0.55 : 1 } };
                  }),
                })),
              };
            }} />
            <div className="ev-bar-labels" style={{ paddingLeft: left / 16 + "rem" }}>
              {groups.map(({ task, name, cells, gain, reading }) => (
                <div className="ev-bar-label" key={task.id} role="img" aria-label={reading + (gain ? " · " + gain.text : "")}>
                  <span className="mono">
                    {name}
                    {gain && <span className={gain.better ? "delta-up" : "delta-down"}> {gain.text}</span>}
                  </span>
                  <span>{task.label}</span>
                  <span className="ev-bar-values">
                    {cells.map((cell, i) => (
                      <span key={selected[i].id} title={cell.reading}>
                        <span className="dot" style={{ background: color(selected[i]) }} /> {cell.text}
                      </span>
                    ))}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {comparable && selected.length > 1 && <span className="label">The arrow and value beside each task ID show the change from the first to the last checkpoint, in {spec.fraction ? "percentage points" : "native controller units"}.</span>}
    </section>
  );
}

/** Each checkpoint's recorded configuration file, read once. */
function useConfiguration(detail?: VlaDetail): readonly [string, Record<string, unknown> | "unavailable"] | undefined {
  const href = detail?.artifact_links?.configuration;
  const url = detail && href?.startsWith(resource(vlaRunsPath, detail.id) + "/") ? href : null;
  const {data, error} = usePoll<Record<string, unknown>>(url, site.ui.library_poll_ms, 0, false);
  if (!detail) return;
  if (data) return [detail.id, data];
  if (!url || error) return [detail.id, "unavailable"];
}

function flatten(value: unknown, prefix = "", out: Record<string, string> = {}) {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length <= 12) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? prefix + "." + k : k, out);
  } else if (prefix) out[prefix] = typeof value === "string" ? value : JSON.stringify(value);
  return out;
}
const reportFields: [string, string][] = [
  ["model", "Base model"],
  ["method", "Method"],
  ["dataset_sha256", "Dataset digest"],
  ["training_samples", "Training samples"],
  ["validation_samples", "Validation samples"],
  ["steps", "Optimizer steps"],
  ["dtype", "Precision"],
  ["trainable_parameters", "Trainable parameters"],
  ["hardware", "Hardware"],
];

function ConfigDiff({
  selected,
  color,
  configs,
  trained,
  onlyDiff,
  setOnlyDiff,
  pending,
}: {
  pending: boolean;
  selected: VlaRun[];
  color: (r: VlaRun) => string;
  configs: Record<string, Record<string, unknown> | "unavailable">;
  trained: Record<string, VlaDetail>;
  onlyDiff: boolean;
  setOnlyDiff: (v: boolean) => void;
}) {
  const flat = selected.map((r) => {
    const report = (trained[r.id]?.report ?? {}) as Record<string, unknown>;
    const fromReport: Record<string, string> = {};
    for (const [k, label] of reportFields) if (report[k] != null) fromReport[label] = String(report[k]);
    const cfg = configs[r.id];
    return { ...fromReport, ...(cfg && cfg !== "unavailable" ? flatten(cfg) : {}) };
  });
  const keys = Array.from(new Set(flat.flatMap((f) => Object.keys(f))));
  const rows = keys.map((k) => ({ k, values: flat.map((f) => f[k]), same: flat.every((f) => f[k] === flat[0][k]) }));
  const shown = onlyDiff ? rows.filter((r) => !r.same) : rows;
  const loading = pending || selected.some((r) => !configs[r.id] && trained[r.id]);
  const complete = selected.length > 1 && selected.every(r => configs[r.id] && configs[r.id] !== "unavailable");
  return (
    <section className="card ev-card" aria-labelledby="diff-title" style={{ ["--n" as string]: selected.length }}>
      <div className="card-head">
        <h2 id="diff-title" style={{ flex: "1 1 0" }}>
          Configuration diff
        </h2>
        <label className="label" style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--muted)" }}>
          <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />
          Only differences
        </label>
      </div>
      <div className="ev-diff-row label" aria-hidden="true">
        <span>Setting</span>
        {selected.map((r) => (
          <span key={r.id} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span className="dot" style={{ background: color(r) }} />
            {r.id.slice(-6)}
          </span>
        ))}
      </div>
      <dl style={{ margin: 0 }}>
        {shown.map((row) => (
          <div className={"ev-diff-row" + (row.same ? "" : " changed")} key={row.k}>
            <dt className="muted">
              {row.k}
              {!row.same && <span className="visually-hidden"> (differs)</span>}
            </dt>
            {row.values.map((v, i) => (
              <dd className="mono" key={i} style={{ margin: 0 }}>
                <span className="visually-hidden">{checkpointName(selected[i])}: </span>
                {v ?? "—"}
              </dd>
            ))}
          </div>
        ))}
      </dl>
      {!shown.length && <p className="label ev-pad" style={{ paddingTop: 12 }}>{loading ? "Reading configurations…" : onlyDiff && complete && keys.length ? "The recorded configurations are identical." : "No comparable configuration fields to show."}</p>}
      {selected.some((r) => configs[r.id] === "unavailable") && <p className="label ev-pad">Some configuration files could not be read.</p>}
    </section>
  );
}

type Trial = NonNullable<BenchmarkTask["trials"]>[number];

function Replays({ suite, selected, color, benchFor, pending }: { pending: boolean; suite: { id: string; label: string; kind: string }; selected: VlaRun[]; color: (r: VlaRun) => string; benchFor: BenchFor }) {
  const results = selected.map((r) => benchFor(r)?.detail?.benchmark).filter((b) => !!b);
  const tasks = taskColumns(results).filter((t) => results.some((b) => b.tasks.find((x) => x.id === t.id)?.trials?.length));
  const [taskId, setTask] = useState(readParam("task"));
  const task = tasks.find((t) => t.id === taskId) ?? tasks[0];
  const trialsFor = (r: VlaRun) => benchFor(r)?.detail?.benchmark?.tasks.find((t) => t.id === task?.id)?.trials ?? [];
  const states = Array.from(new Set(selected.flatMap((r) => trialsFor(r).map((t) => t.initial_state)))).sort((a, b) => a - b);
  const [stateParam, setState] = useState(readParam("start"));
  const state = states.includes(Number(stateParam)) ? Number(stateParam) : states[0];
  const cells = selected.map((r) => {
    const trial: Trial | undefined = trialsFor(r).find((t) => t.initial_state === state);
    const links = benchFor(r)?.detail?.artifact_links ?? {};
    const prefix = resource(vlaRunsPath, benchFor(r)?.run.id ?? "") + "/";
    const src = trial?.replay && links[trial.replay]?.startsWith(prefix) ? links[trial.replay] : undefined;
    return { r, trial, src };
  });
  // The longest recorded episode drives the shared transport. Shorter trials hold their
  // final frame while later steps remain reachable with either the player or the scrubber.
  const playableSteps = cells.map((cell) => cell.src ? (cell.trial?.steps || 0) : 0);
  const maxSteps = Math.max(0, ...playableSteps);
  const lead = maxSteps ? playableSteps.indexOf(maxSteps) : cells.findIndex((cell) => cell.src);
  const videos = useRef<(HTMLVideoElement | null)[]>([]);
  const [step, setStep] = useState(0);
  const pendingSeeks = useRef(new WeakMap<HTMLVideoElement, number>());

  useEffect(() => {
    writeParams({ task: task && task.id !== tasks[0]?.id ? task.id : "", start: state !== undefined && state !== states[0] ? String(state) : "" });
    setStep(0);
  }, [task?.id, state]);

  function seekVideo(video: HTMLVideoElement, fraction: number) {
    if (Number.isFinite(video.duration)) {
      video.currentTime = fraction * video.duration;
    } else {
      pendingSeeks.current.set(video, fraction);
      // A shared scrub can be the first interaction with any of the recordings.
      if (video.preload === "none") {
        video.preload = "metadata";
        video.load();
      }
    }
  }
  function seek(s: number) {
    setStep(s);
    cells.forEach((c, i) => {
      const v = videos.current[i];
      if (v && c.trial?.steps) seekVideo(v, Math.min(1, s / c.trial.steps));
    });
  }
  function followers(update: (video: HTMLVideoElement, index: number) => void) {
    videos.current.forEach((v, j) => { if (v && j !== lead) update(v, j); });
  }
  const outcome = (t?: Trial) => (!t ? "missing" : t.status === "error" || t.error ? "error" : t.success ? "success" : "fail");
  return (
    <section className="card ev-card ev-detail" aria-labelledby="replay-title">
      <div className="ev-detail-head" style={{ alignItems: "center" }}>
        <h2 id="replay-title" className="h2" style={{ flex: "1 1 0" }}>
          Same task, same start
        </h2>
        {tasks.length > 0 && (
          <>
            <Select aria-label="Task" value={task?.id} onValueChange={setTask}>
              {tasks.map((t, i) => (
                <option key={t.id} value={t.id}>
                  T{i + 1} · {t.label}
                </option>
              ))}
            </Select>
            <Select aria-label="Initial state" value={state} onValueChange={setState}>
              {states.map((s) => (
                <option key={s} value={s}>
                  Initial state {s}
                </option>
              ))}
            </Select>
          </>
        )}
      </div>
      {suite.kind !== "simulation" || !tasks.length ? (
        suite.kind === "simulation" && pending ? <LoadingState label="Reading reports…" /> :
        <p className="label">{suite.kind !== "simulation" ? suite.label + " scores recorded frames, so it has no rollouts to replay." : "No recorded trials in this suite yet."}</p>
      ) : (
        <>
          <div className="ev-replays">
            {cells.map((c, i) => (
              <div className="ev-replay" key={c.r.id}>
                <div className="ev-replay-frame">
                  {c.trial && <span className={"ev-pill " + outcome(c.trial)}>{outcome(c.trial) === "success" ? "Success" : outcome(c.trial) === "error" ? "Error" : "Unsuccessful"}</span>}
                  {c.src ? (
                    <VideoPlayer
                      key={c.src}
                      linked={i !== lead}
                      ref={(el) => {
                        videos.current[i] = el;
                      }}
                      src={c.src}
                      muted
                      playsInline
                      onLoadedMetadata={({currentTarget}) => {
                        const fraction = pendingSeeks.current.get(currentTarget);
                        if (fraction !== undefined) {
                          pendingSeeks.current.delete(currentTarget);
                          seekVideo(currentTarget, fraction);
                        }
                      }}
                      aria-label={"Replay of " + checkpointName(c.r)}
                      onPlay={() => { if (i === lead) followers((v) => { void v.play().catch(() => undefined); }); }}
                      onPause={() => { if (i === lead) followers((v) => v.pause()); }}
                      onRateChange={(e) => { if (i === lead) followers((v) => { v.playbackRate = e.currentTarget.playbackRate; }); }}
                      onSeeking={(e) => {
                        const player = e.currentTarget;
                        if (i !== lead || !c.trial || !player.duration) return;
                        const frame = player.currentTime / player.duration * c.trial.steps;
                        followers((v, j) => {
                          const trial = cells[j]?.trial;
                          if (trial?.steps) seekVideo(v, Math.min(1, frame / trial.steps));
                        });
                      }}
                      onTimeUpdate={(e) => {
                        const v = e.currentTarget;
                        if (i === lead && c.trial && v.duration) setStep(Math.round((v.currentTime / v.duration) * c.trial.steps));
                      }}
                    />
                  ) : (
                    <span>{!c.trial ? (benchFor(c.r) ? "Not run from this start" : "Not evaluated on this suite") : "No replay recorded"}</span>
                  )}
                </div>
                <span className="label mono" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span className="dot" style={{ background: color(c.r) }} />
                  {c.r.id.slice(-6)}
                  {c.trial ? " · " + c.trial.steps + " steps" + (c.trial.termination ? " · " + c.trial.termination : "") : ""}
                </span>
              </div>
            ))}
          </div>
          <div className="ev-scrub">
            <input type="range" min={0} max={maxSteps} value={step} aria-label="Step" disabled={!maxSteps} onChange={(e) => seek(Number(e.target.value))} />
            <span className="label mono">step {step}</span>
          </div>
          {cells[0]?.r && benchFor(cells[0].r) && (
            <span className="label">
              Steps beyond a shorter episode hold its last frame.{" "}
              <a href={manageRunsHref(benchFor(cells[0].r)!.run.id)}>
                Open replay in Manage runs ↗
              </a>
            </span>
          )}
        </>
      )}
    </section>
  );
}
