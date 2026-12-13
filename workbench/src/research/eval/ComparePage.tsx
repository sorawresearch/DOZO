// Compare checkpoints: two or three saved policy checkpoints side by side. Source: design/prototype/Compare.dc.html.
// Reads the VLA run registry (GET /api/training/vla?view=registry), each selected checkpoint's training report and
// the report of its newest benchmark attempt per suite (GET /api/training/vla/runs/{id}), each checkpoint's
// recorded configuration file, and Model arena's lab results (GET /api/arena) to verify that two scores share an
// evaluation protocol. All reads are scoped to the active workspace. The operator adds and removes checkpoints,
// picks a suite, reads the summary (with deltas only where conditions match), task bars, configuration diff and
// synchronized replays of the same task from the same initial state, and copies a link. Read-only.
import { routeHref } from "../../routes";
import { LoadingState } from "../../ui/LoadingState";
import type { TooltipComponentOption } from "echarts/components";
import { VideoPlayer } from "../../ui/VideoPlayer";
import { Select } from "../../ui/Select";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Banner, EmptyState, Icon, PageHeader, PanelPending, ResearchPlot, Segmented, useToast } from "../../ui";
import { resource } from "../api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { arenaPath, type Arena } from "../arena/arenaApi";
import { labValue } from "../arena/arenaModel";
import { labCohorts, latestLabMeasurements } from "../arena/labResults";
import { vlaRunsPath, type ActionEvaluation, type BenchmarkTask, type VlaDetail, type VlaRun } from "../vlaApi";
import {
  COMPARE_LIMIT,
  checkpointName,
  formatDelta,
  formatMetric,
  headlineKey,
  isNum,
  latestBenchmarks,
  manageRunsHref,
  pageHref,
  readParam,
  selectionColor,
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

/** The most checkpoints one comparison holds (COMPARE_LIMIT, shared with the Checkpoints page's picker). */
const MAX = COMPARE_LIMIT;
/** One summary value: a number, null or undefined when the finished record lacks it, "Not run" when the checkpoint
 * has no attempt on the suite, or "Running" while the attempt has not produced the value yet. */
type Cell = number | null | undefined | "Not run" | "Running";
/** The evaluation condition a value was measured under: a verified protocol ID, or the held-out frame and
 * normalization digests (plus hardware for timing). Undefined when it cannot be established. */
type Scope = string | undefined;
/** One summary row: a value and scope per selected checkpoint, in selection order. `suiteId` names the suite the
 * values come from (absent for held-out evaluation rows); `headline` marks a suite's headline score. */
type SummaryRow = { label: string; spec: MetricSpec; values: Cell[]; scopes: Scope[]; suiteId?: string; headline?: boolean };

// Values remain inspectable even when a historical report cannot establish a fair comparison.
/** Whether at least two values were measured under one known condition, so a best value and deltas are fair. */
function sameScope(scopes: Scope[]) {
  return scopes.length > 1 && !!scopes[0] && scopes.every(scope => scope === scopes[0]);
}

/**
 * The Compare checkpoints page. The selection comes from `?runs=` (first is Primary), else an automatic pair.
 * Side effects: polls the registry, the selected runs' reports and, when needed, Model arena; writes `runs` and
 * `suite` (and the replay task and start) to the URL with `replaceState`; Copy link writes to the clipboard.
 */
export default function ComparePage() {
  const toast = useToast();
  // Incremented by the Retry of a failed first registry read.
  const [revision, setRevision] = useState(0);
  const { data: index, error } = useCheckpointRegistry(revision);
  const checkpoints = useMemo(() => vlaCheckpoints(index), [index]);
  const latest = useMemo(() => latestBenchmarks(index?.runs ?? []), [index]);
  // Only null allows an automatic choice. Clearing the last chip is an explicit selection.
  const [selection, setIds] = useState<string[] | null>(() => {
    const linked = readParam("runs").split(",").filter(Boolean).slice(0, MAX);
    return linked.length ? linked : null;
  });
  const ids = selection ?? [];
  const [suiteParam, setSuite] = useState(readParam("suite"));
  const [onlyDiff, setOnlyDiff] = useState(true);

  // Linked IDs that are not saved policy checkpoints here (another workspace, Trash, a dynamics model, a typo) are
  // reported, not compared.
  const selected = ids.map((id) => checkpoints.find((c) => c.id === id)).filter((c): c is VlaRun => !!c);
  const missing = index ? ids.filter((id) => !checkpoints.some((c) => c.id === id)) : [];

  const benchRuns = latest.filter((r) => ids.includes(r.parent_id || ""));
  // Latest has at most one attempt per checkpoint and suite. Only wait for
  // Arena if at least two saved checkpoints completed the same suite.
  const candidates = useMemo(() => {
    if (selection !== null || checkpoints.length < 2 || !index) return [];
    const available = new Set(checkpoints.map(c => c.id));
    const metrics = new Map(index.suites.map(s => [s.id, headlineKey(s.kind, s.headline_metric)]));
    const completed = latest.flatMap(run => {
      const metric = run.suite && metrics.get(run.suite);
      if (!metric || run.state !== "completed" || !run.parent_id || !available.has(run.parent_id)
        || (suiteParam && run.suite !== suiteParam)) return [];
      return [{run, metric}];
    });
    return new Set(completed.map(({run}) => run.suite)).size < completed.length ? completed : [];
  }, [selection, checkpoints, index, latest, suiteParam]);
  const choosingPair = candidates.length > 0;
  // Model arena's lab results carry the protocol identity of each benchmark run. Read only while choosing a pair or
  // when the selection has benchmark attempts to label.
  const protocols = usePoll<Pick<Arena, "lab" | "lab_snapshot_ready">>(choosingPair || benchRuns.length ? arenaPath : null, site.ui.library_poll_ms);
  const lab = protocols.data?.lab ?? [];
  const byRun = useMemo(() => new Map(lab.map(row => [row.run_id, row])), [lab]);

  // The automatic pair: two checkpoints whose newest completed attempts share a verified protocol, else the two
  // newest checkpoints. Waits for the Arena read (or its failure or delay) only when such a pair is possible.
  useEffect(() => {
    if (selection !== null || !index || !checkpoints.length) return;
    if (choosingPair && (!protocols.data || protocols.data.lab_snapshot_ready === false) && !protocols.error && !protocols.delayed) return;
    // Match only attempts that Compare will display. An older verified run cannot
    // stand in for a newer incomplete attempt. Never select a pair by score.
    if (choosingPair && protocols.data && protocols.data.lab_snapshot_ready !== false) {
      const eligible = candidates.flatMap(({run, metric}) => {
        const row = byRun.get(run.id);
        return row?.comparable && row.protocol_id && isNum(row.value) && row.checkpoint === run.parent_id
          && row.suite === run.suite && row.metric === metric ? [row] : [];
      });
      for (const group of labCohorts(eligible).values()) {
        if (group.length < 2) continue;
        setIds(group.slice(0, 2).map(row => row.checkpoint));
        setSuite(group[0].suite);
        return;
      }
    }
    setIds(checkpoints.slice(0, 2).map(c => c.id));
  }, [selection, index, checkpoints, choosingPair, candidates, protocols.data, protocols.error, protocols.delayed, byRun]);

  // The checkpoints' own training reports, and the reports of their newest benchmark attempts.
  const { details: trained, pending: trainedPending, refreshing: trainedRefreshing, error: trainedError } = useRunDetails(selected);
  const { details: benches, pending, refreshing: benchRefreshing, error: benchError } = useRunDetails(benchRuns);
  // One hook per possible slot (COMPARE_LIMIT is three), so the hook count never changes with the selection.
  const configA = useConfiguration(trained[ids[0]]);
  const configB = useConfiguration(trained[ids[1]]);
  const configC = useConfiguration(trained[ids[2]]);
  const configs = Object.fromEntries([configA, configB, configC].flatMap(c => c ? [c] : []));

  // Suites with an attempt by any selected checkpoint. The linked suite wins, else the first in registry order.
  const suites = (index?.suites ?? []).filter((s) => benchRuns.some((r) => r.suite === s.id));
  const suite = suites.find((s) => s.id === suiteParam) ?? suites[0];
  /** A checkpoint's newest attempt on a suite (default: the selected suite) and its report once read. */
  const benchFor = (run: VlaRun, suiteId = suite?.id) => {
    const r = benchRuns.find((b) => b.parent_id === run.id && b.suite === suiteId);
    return r ? { run: r, detail: benches[r.id] } : undefined;
  };

  // Wait for the registry so a linked selection is not cleared from the URL before it can be resolved.
  useEffect(() => {
    if (index) writeParams({ runs: ids.join(","), suite: suiteParam });
  }, [ids, suiteParam, !!index]);

  // Selection order: the first is Primary, the second Compare, as on the Training page.
  const color = (r: VlaRun) => selectionColor(Math.max(0, ids.indexOf(r.id)));
  // Reasons the arena gave for unranked results, collected while the summary rows render and listed below them.
  // The list must render after the rows, because the rows fill this set.
  const unranked = new Set<string>();
  const remove = (id: string) => setIds(ids.filter((x) => x !== id));

  /** The fine-tuned model's held-out evaluation from its training report. */
  const evaluation = (r: VlaRun): ActionEvaluation | undefined => trained[r.id]?.report?.evaluation?.adapted;
  // Held-out values are comparable when they scored every validation sample of the same dataset digest under the
  // same normalization.
  const frameScopes = selected.map(r => {
    const report = trained[r.id]?.report;
    if (report?.dataset_sha256 && report.normalization_sha256 && evaluation(r)?.samples === report.validation_samples)
      return report.dataset_sha256 + "/" + report.normalization_sha256;
  });
  const protocolStatus = protocols.error ? "Protocol unavailable" :
    !protocols.data || protocols.data.lab_snapshot_ready === false ? "Checking protocol…" : "Protocol unverified";
  /** The verified protocol of each checkpoint's attempt on a suite, from Model arena; undefined when unverified. */
  function suiteScopes(suite: { id: string }) {
    return selected.map(run => {
      const result = byRun.get(benchFor(run, suite.id)?.run.id ?? "");
      return result?.comparable ? result.protocol_id ?? undefined : undefined;
    });
  }
  /** One value per selected checkpoint from its newest attempt on `suite`; "errors" reads the report's error count. */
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
  /** Timing also needs the same hardware: extend each scope with the training report's hardware. */
  function timingScopes(scopes: Scope[]) {
    return scopes.map((scope, i) => {
      const hardware = trained[selected[i].id]?.report?.hardware;
      return scope && hardware ? scope + "/" + hardware : undefined;
    });
  }

  // Summary rows: each suite's headline score, then the held-out evaluation, then the selected suite's details.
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
  // The MAE row borrows a non-fraction spec (key translation_rmse) only for its formatting and "lower is better".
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
    // Action error and gripper accuracy are only comparable when every scored sample decoded to a valid action.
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
  // The errors row borrows the steps spec for whole-number formatting and "lower is better".
  if (suite)
    rows.push({ suiteId: suite.id, label: "Episode errors · " + suite.label, spec: { key: "mean_episode_steps", label: "Errors", higher: false }, scopes: currentScopes, values: benchmarkValues(suite.id, "errors") });

  /** Copy an absolute link to this selection and suite; when the clipboard refuses, the toast shows the link. */
  async function copyLink() {
    const href = new URL(pageHref("compare", { runs: ids.join(","), suite: suiteParam }), location.href).href;
    try {
      await navigator.clipboard.writeText(href);
      toast({ tone: "success", title: "Link copied", body: "It opens these checkpoints in Compare." });
    } catch {
      toast({ tone: "warn", title: "Could not copy the link", body: href });
    }
  }

  // Column count for the summary and diff grids (`--n` in eval.css).
  const n = Math.max(selected.length, 1);
  const waiting = <PanelPending label="Loading comparison checkpoints…" error={error && "Could not load the checkpoint registry. " + error} retry={() => setRevision(r => r + 1)} />;
  const panel = (title: string) => (
    <section className="card ev-card ev-detail" aria-label={title} key={title}>
      <h2 className="h2">{title}</h2>
      {waiting}
    </section>
  );
  return (
    <div className="page ev-page">
      <PageHeader title="Compare checkpoints">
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
          <option value="">{selected.length >= MAX ? `Up to ${MAX} checkpoints` : "+ Add checkpoint"}</option>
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
          <button className="btn" onClick={copyLink} disabled={!selected.length} title={selected.length ? undefined : "Choose checkpoints to compare first."}>
            <Icon name="link" size={14} />
            Copy link
          </button>
        </div>
      </PageHeader>

      {(trainedRefreshing || benchRefreshing) && <span className="label" role="status">Showing the last measured reports while newer results load.</span>}
      {error && index && <Banner tone="danger">Could not load the checkpoint registry. {error}</Banner>}
      {(trainedError || benchError) && <Banner tone="warn">Some records could not be read. {[trainedError, benchError].filter(Boolean).join(" · ")}</Banner>}
      {missing.length > 0 && <Banner tone="warn">Not a saved checkpoint, left out: {missing.join(", ")}</Banner>}

      {!index || choosingPair ? (
        // Keep the panels mounted until the initial selection is ready.
        <>
          {panel("Summary")}
          {panel("Results by task")}
          <div className="ev-split">
            <ConfigDiff pending selected={[]} color={color} configs={configs} trained={trained} onlyDiff={onlyDiff} setOnlyDiff={setOnlyDiff} waiting={waiting} />
            {panel("Same task, same start")}
          </div>
        </>
      ) : checkpoints.length < 2 ? (
        <div className="card">
          <EmptyState icon="compare" title="Nothing to compare yet" action={<a className="btn primary" href={routeHref("trainingRuns")}>Open Manage runs</a>}>
            Compare needs at least two fine-tuned policies. Fine-tune one under Foundation models or Manage runs.
            State-dynamics models are compared by their curves on the <a href={routeHref("metrics")}>Training</a> page.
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
              Compare shows the newest attempt per checkpoint and suite, including unranked runs. At equal times, the attempt that records the exact weights comes first.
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
                  // Highlight a best value only when every measured value shares one condition and they differ.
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
                        // A delta against the first checkpoint needs both values measured under the same condition.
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
                                {protocol ? "Protocol " + protocol.slice(0, 12) : result
                                  ? (unranked.add(result.reason || "Protocol unverified"), "Unranked")
                                  : protocolStatus}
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
            {unranked.size > 0 && <p className="label ev-selection-rule">Unranked · {[...unranked].join(" ")}</p>}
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

/** Looks up a checkpoint's newest attempt on the selected suite and its report. */
type BenchFor = (run: VlaRun) => { run: VlaRun; detail?: VlaDetail } | undefined;

/**
 * The selected suite's headline metric per task as grouped bars, one bar per checkpoint in its selection color,
 * with a text reading per task below the chart. Partial results (fewer episodes than planned) are drawn faded and
 * labeled "(partial)". Fractions share a 0–100% axis; other metrics share 0 to the highest observed value.
 * @param comparable Whether the first and last checkpoints share a verified protocol; only then each task shows
 *   the change from the first to the last checkpoint.
 * @param pending Whether reports are still loading, to show a loading state instead of "No task results".
 */
function TaskBars({ suite, kind, selected, color, benchFor, comparable, pending }: { pending: boolean; comparable: boolean; suite: { id: string; label: string; headline_metric?: "translation_rmse" }; kind: string; selected: VlaRun[]; color: (r: VlaRun) => string; benchFor: BenchFor }) {
  const spec = specOf(headlineKey(kind, suite.headline_metric));
  const results = selected.map((r) => benchFor(r)?.detail?.benchmark).filter((b) => !!b);
  const tasks = taskColumns(results);
  const observed = results.flatMap(result => result.tasks.map(task => task.metrics[spec.key])).filter(isNum);
  const ceiling = spec.fraction ? 1 : Math.max(0, ...observed);
  const axis = spec.fraction ? "0–100%" : "0–" + formatMetric(ceiling, spec) + " native controller units";
  // Width of the value axis labels in px at the base scale; the reading labels below are inset to match.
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
                grid: { left: left * scale, right: 0, top: 10 * scale, bottom: 10 * scale, outerBoundsMode: "none" },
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

/**
 * Each checkpoint's recorded configuration file, read until it succeeds and then not polled.
 * Only a configuration link under the run's own resource path is followed.
 * @returns undefined without a report or while the file loads; otherwise the run ID with the parsed configuration,
 *   or "unavailable" when the report links none or the read failed.
 */
function useConfiguration(detail?: VlaDetail): readonly [string, Record<string, unknown> | "unavailable"] | undefined {
  const href = detail?.artifact_links?.configuration;
  const url = detail && href?.startsWith(resource(vlaRunsPath, detail.id) + "/") ? href : null;
  const {data, error} = usePoll<Record<string, unknown>>(url, site.ui.library_poll_ms, 0, false);
  if (!detail) return;
  if (data) return [detail.id, data];
  if (!url || error) return [detail.id, "unavailable"];
}

/**
 * Flatten a configuration into dotted keys with string values. Nested objects with more than 12 keys, and arrays,
 * are kept whole as JSON so a large table does not flood the diff. A top-level value that is not an object of at
 * most 12 keys has no key to be listed under, so it yields no rows.
 */
function flatten(value: unknown, prefix = "", out: Record<string, string> = {}) {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length <= 12) {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? prefix + "." + k : k, out);
  } else if (prefix) out[prefix] = typeof value === "string" ? value : JSON.stringify(value);
  return out;
}
/** Training report fields shown first in the configuration diff, with their labels. */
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

/**
 * The configuration diff: selected training report fields, then the flattened configuration file, one column per
 * checkpoint. Changed rows are tinted; "Only differences" hides equal rows.
 * @param waiting Replaces the empty message while the page has no selection yet (shows the registry read state).
 * @param pending Whether the training reports are still loading.
 */
function ConfigDiff({
  selected,
  color,
  configs,
  trained,
  onlyDiff,
  setOnlyDiff,
  pending,
  waiting,
}: {
  waiting?: ReactNode;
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
    <section className="card ev-card" aria-labelledby="diff-title" style={{ ["--n" as string]: Math.max(1, selected.length) }}>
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
      {waiting ?? (!shown.length && <p className="label ev-pad" style={{ paddingTop: 12 }}>{loading ? "Reading configurations…" : onlyDiff && complete && keys.length ? "The recorded configurations are identical." : "No comparable configuration fields to show."}</p>)}
      {selected.some((r) => configs[r.id] === "unavailable") && <p className="label ev-pad">Some configuration files could not be read.</p>}
    </section>
  );
}

/** One recorded trial of a benchmark task. */
type Trial = NonNullable<BenchmarkTask["trials"]>[number];

/**
 * Replays of the same task from the same initial state, one per checkpoint, played in step. The task and initial
 * state are chosen with selects and kept in the URL (`task`, `start`) when they differ from the first option.
 * Only simulation suites record rollouts. A replay link is used only when it lies under its benchmark run's own
 * resource path.
 */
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
  // The control step shown by the shared scrubber, in the lead episode's steps.
  const [step, setStep] = useState(0);
  // Seeks requested before a video knew its duration, applied when its metadata loads.
  const beforeMount = useRef(new Map<string, number>());
  const pendingSeeks = useRef(new WeakMap<HTMLVideoElement, number>());

  useEffect(() => {
    writeParams({ task: task && task.id !== tasks[0]?.id ? task.id : "", start: state !== undefined && state !== states[0] ? String(state) : "" });
    beforeMount.current.clear();
    setStep(0);
  }, [task?.id, state]);

  /** Seek a video to a fraction (0–1) of its duration, or queue the seek until its metadata loads. */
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
  /** Move every replay to control step `s`. A shorter episode clamps at its last frame. */
  function seek(s: number) {
    setStep(s);
    cells.forEach((c, i) => {
      const v = videos.current[i];
      if (!c.src || !c.trial?.steps) return;
      const fraction = Math.min(1, s / c.trial.steps);
      if (v) seekVideo(v, fraction);
      else beforeMount.current.set(c.src, fraction);
    });
  }
  /** Apply `update` to every replay except the lead, which carries the visible player controls. */
  function followers(update: (video: HTMLVideoElement, index: number) => void) {
    videos.current.forEach((v, j) => { if (v && j !== lead) update(v, j); });
  }
  /** A trial's outcome class: missing, error, success or fail. */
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
                        if (!el || !c.src) return;
                        const fraction = beforeMount.current.get(c.src);
                        if (fraction === undefined) return;
                        beforeMount.current.delete(c.src);
                        seekVideo(el, fraction);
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
