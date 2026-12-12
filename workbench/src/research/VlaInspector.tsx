import { Select } from "../ui/Select";
// Selected run in Manage runs. Source: design/prototype/Job.dc.html and Feedback.dc.html.
import { useState, type ReactNode } from "react";
import { usePoll } from "../data";
import {
  Banner,
  Dialog,
  Icon,
  Skeleton,
  StatusBadge,
  useToast,
  type IconName,
} from "../ui";
import { resource } from "./api";
import { studioHref } from "../studio/sceneApi";
import { useResearchSettings } from "./ResearchSettings";
import { TrainingMetrics } from "./TrainingMetrics";
import { numberLabel, fractionLabel } from "./format";
import { ActionEvaluationPanel, TaskBenchmarkPanel, benchmarkScoreLabel, benchmarkScoreText, trialOutcome } from "./VlaEvaluation";
import { clockLabel, utcLabel } from "./trainingMetricSeries";
import { stageLabels, suitesForRun, vlaRunsPath, type VlaDetail, type VlaIndex } from "./vlaApi";
import type { useTrainingPanels } from "./TrainingPanel";

export const shortId = (id: string) => id.replace(/^(vla|train)-/, "").slice(-6);

/** A value in Run details with a copy button. */
export function DetailRows({
  rows,
}: {
  rows: [string, ReactNode, string?][];
}) {
  const toast = useToast();
  return (
    <dl className="tl-kv">
      {rows.map(([key, value, copy]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd className="mono">{value}</dd>
          {copy && (
            <button
              type="button"
              className="btn icon-btn tl-copy"
              aria-label={"Copy " + key}
              onClick={() =>
                navigator.clipboard
                  .writeText(copy)
                  .then(() => toast({ tone: "success", title: "Copied", body: key }))
                  .catch(() => toast({ tone: "warn", title: "Copy unavailable", body: copy }))
              }
            >
              <Icon name="copy" size={13} />
            </button>
          )}
        </div>
      ))}
    </dl>
  );
}

export type LineageItem = {
  kind: string;
  icon: IconName;
  name: ReactNode;
  meta?: ReactNode;
  current?: boolean;
  href?: string;
  onClick?: () => void;
};
/** Inputs a run was built from, then what was built from it. */
export function Lineage({ items }: { items: LineageItem[] }) {
  return (
    <section className="card tl-panel" aria-label="Lineage">
      <header className="tl-panel-head">
        <h2 className="h2">Lineage</h2>
        <span className="label">Every step keeps the exact inputs it was built from</span>
      </header>
      <ol className="tl-lineage">
        {items.map((item, i) => {
          const body = (
            <>
              <span className="label">
                <Icon name={item.icon} size={13} /> {item.kind}
              </span>
              <span className="tl-lineage-name">{item.name}</span>
              {item.meta && <span className="mono label">{item.meta}</span>}
            </>
          );
          return (
            <li key={i} aria-current={item.current ? "step" : undefined}>
              {item.href ? (
                <a href={item.href} target="_blank" rel="noreferrer">
                  {body}
                </a>
              ) : item.onClick ? (
                <button type="button" onClick={item.onClick}>
                  {body}
                </button>
              ) : (
                <div>{body}</div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Log lines derived from a run's own records, newest first. */
export function LogCard({
  source,
  lines,
  download,
}: {
  source: string;
  lines: { text: string; tone?: "success" | "warn" | "danger" }[];
  download?: string | (() => void);
}) {
  return (
    <section className="card tl-log" aria-label="Log">
      <header className="tl-panel-head">
        <span className="tl-panel-icon">
          <Icon name="terminal" size={16} />
        </span>
        <h2 className="h2">Log</h2>
        <span className="mono label">{source}</span>
        <span className="spacer" />
        {typeof download === "function" ? (
          <button type="button" className="btn" onClick={download}>
            <Icon name="download" size={14} />
            Download log (JSON)
          </button>
        ) : download && (
          <a className="btn" href={download} download>
            <Icon name="download" size={14} />
            Download
          </a>
        )}
      </header>
      {lines.length ? (
        <pre className="mono" tabIndex={0}>
          {lines.map((line, i) => (
            <span key={i} className={line.tone ? "t-" + line.tone : undefined}>
              {line.text}
              {"\n"}
            </span>
          ))}
        </pre>
      ) : (
        <p className="tl-empty">No log lines recorded yet.</p>
      )}
    </section>
  );
}

/** Asks before stopping an active run. */
export function CancelRunDialog({
  open,
  subject,
  body,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  subject: string;
  body: string;
  busy: boolean;
  error?: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Cancel this run?"
      subtitle={subject}
      icon="warn"
      tone="warn"
      alert
      compact
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} autoFocus>
            Keep running
          </button>
          <button type="button" className="btn danger" disabled={busy} onClick={onConfirm}>
            {busy && <Icon name="running" size={14} stroke={2.2} />}
            {busy ? "Sending…" : "Confirm cancellation"}
          </button>
        </>
      }
    >
      <p>{body}</p>
      {error && <Banner tone="danger">{error}</Banner>}
    </Dialog>
  );
}

export function InspectorSkeleton({ error }: { error?: string }) {
  return (
    <section className="card tl-head-card" aria-busy={!error}>
      {error ? (
        <Banner tone="danger">{error}</Banner>
      ) : (
        <>
          <span className="label" role="status">
            Loading run
          </span>
          <Skeleton width={260} height={20} />
          <div className="tl-skeleton-row">
            {[60, 50, 65, 45].map((w) => (
              <span key={w}>
                <Skeleton width={w + "%"} />
                <Skeleton width={w + 20 + "%"} height={24} />
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

export function VlaInspector({
  id,
  index,
  panels,
  select,
  launch,
}: {
  id: string;
  index: VlaIndex | null;
  panels: ReturnType<typeof useTrainingPanels>;
  select: (id: string) => void;
  launch: (parent: string, suite?: string) => void;
}) {
  const config = useResearchSettings();
  const toast = useToast();
  const [details, setDetails] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false),
    [cancelling, setCancelling] = useState(false),
    [cancelError, setCancelError] = useState("");
  const [revision, refresh] = useState(0);
  const summary = index?.runs.find((r) => r.id === id);
  const pollInterval = (summary?: { state: string }) =>
    !summary || summary.state === "running" || summary.state === "starting"
      ? config.ui.jobs_poll_ms
      : config.ui.detail_poll_ms;
  const { data: run, error } = usePoll<VlaDetail>(
    resource(vlaRunsPath, id),
    pollInterval(summary),
    revision,
  );
  // A benchmark always belongs to a specific trained checkpoint. Show its newest child
  // in that checkpoint’s monitor and let the run library retain older repeats.
  const [preferredSuite, setSuite] = useState("");
  const children =
    index?.runs
      .filter((r) => r.kind === "benchmark" && r.parent_id === id)
      .sort((a, b) => b.created_at - a.created_at) || [];
  const compatibleSuites = suitesForRun(index?.suites ?? [], summary && summary.kind !== "benchmark" ? summary : index?.runs.find(r => r.id === summary?.parent_id));
  const suite = compatibleSuites.find(s => s.id === preferredSuite)?.id || children[0]?.suite || compatibleSuites[0]?.id;
  const child = children.find((r) => r.suite === suite);
  const { data: parent } = usePoll<VlaDetail>(
    run?.parent_id &&
      (panels.visible("metrics") || panels.visible("evaluation"))
      ? resource(vlaRunsPath, run.parent_id)
      : null,
    config.ui.detail_poll_ms,
  );
  const { data: bench, error: benchError } = usePoll<VlaDetail>(
    run && run.kind !== "benchmark" && child && panels.visible("benchmarks")
      ? resource(vlaRunsPath, child.id)
      : null,
    pollInterval(child),
  );
  if (!run) return <InspectorSkeleton error={error} />;
  const active = run.state === "running" || run.state === "starting";
  async function cancel() {
    if (!index || cancelling || !run) return;
    setCancelling(true);
    setCancelError("");
    try {
      const response = await fetch(resource(vlaRunsPath, id) + "/cancel", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Workcell-Action": "train",
          "X-Dozo-Config": config.revision,
          "X-Dozo-VLA-Config": index.revision,
        },
        body: "{}",
      });
      if (!response.ok)
        throw Error(
          (await response.json().catch(() => ({}))).error ||
            "Cancel request failed (HTTP " + response.status + ")",
        );
      setConfirmCancel(false);
      toast({ tone: "neutral", title: "Cancellation requested", body: run.label + " · " + shortId(id) });
      refresh((v) => v + 1);
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : String(e));
    } finally {
      setCancelling(false);
    }
  }
  const foundation = run.kind === "foundation";
  const training = run.kind !== "benchmark";
  const stageName = foundation && run.stage ? stageLabels[run.stage] : "Fine-tuning";
  const parentId = training ? run.id : run.parent_id;
  // A completed run may publish its detail just before the next library poll.
  // Only offer its checkpoint once the same parent is selectable in both snapshots.
  const canBenchmark =
    !foundation && index?.operator &&
    parentId &&
    (!training || (run.has_checkpoint && run.state === "completed")) &&
    index.runs.some(
      (r) =>
        r.id === parentId &&
        r.kind !== "benchmark" &&
        suitesForRun(index.suites, r).length > 0 &&
        r.has_checkpoint &&
        r.state === "completed",
    );
  const trainingRun = training ? run : parent;
  const offline = run.benchmark?.kind === "offline";
  const last = run.history[run.history.length - 1];
  const total = foundation ? run.requested_steps : run.report?.steps;
  const lossKey = foundation ? run.metrics?.find(metric => metric.featured && metric.key.includes("loss"))?.key : "train_loss";
  const links = Object.entries(run.artifact_links || {}).filter(
    ([, href]) =>
      typeof href === "string" && href.startsWith(vlaRunsPath + "/" + id + "/"),
  );
  const link = (key: string) => links.find(([k]) => k === key)?.[1];
  const recipe = index?.recipes.find((r) => r.id === run.recipe);
  const suiteInfo = index?.suites.find((s) => s.id === run.suite);
  const parentRun = index?.runs.find((r) => r.id === run.parent_id);

  // Progress: optimizer steps for training, scored episodes for a benchmark.
  let progress: { done: number; total: number; left: string; right: string } | null = null;
  const { episodes, planned_episodes } = run.benchmark ?? {};
  if (training && last && total) {
    const rate = last.elapsed_s && last.step ? last.elapsed_s / last.step : null;
    const remaining = active && rate ? (total - last.step) * rate : null;
    progress = {
      done: last.step,
      total,
      left: `step ${numberLabel(last.step)} / ${numberLabel(total)}`,
      right:
        Math.round((100 * last.step) / total) +
        "%" +
        (remaining != null ? ` · about ${clockLabel(remaining)} left` : "") +
        (last.samples_per_second
          ? ` at ${numberLabel(last.samples_per_second, 1)} samples/s`
          : ""),
    };
  } else if (!training && planned_episodes && episodes != null) {
    progress = {
      done: episodes,
      total: planned_episodes,
      left: `${episodes} / ${planned_episodes} episodes`,
      right: Math.round((100 * episodes) / planned_episodes) + "%",
    };
  }

  const lineage: LineageItem[] = training
    ? [
        ...(run.scene_input ? [{
          kind: "Scene recording", icon: "data" as const,
          name: run.scene_input.run_id, meta: run.scene_input.scene_id,
          href: studioHref(run.scene_input.scene_id, run.scene_input.run_id),
        }] : []),
        {
          kind: "Training data",
          icon: "data",
          name: run.report?.dataset_sha256
            ? "dataset " + run.report.dataset_sha256.slice(0, 8)
            : (run.dataset_id ?? recipe?.label ?? "Registered with the recipe"),
          meta:
            run.report?.training_samples != null
              ? `${numberLabel(run.report.training_samples)} train · ${numberLabel(run.report.validation_samples)} held out`
              : undefined,
          href: link("dataset"),
        },
        {
          kind: "Parent checkpoint",
          icon: "checkpoint",
          name: run.report?.model ? run.report.model + " · base" : foundation ? "Official recipe initialization" : "Published base weights",
          meta: [run.report?.base_revision?.slice(0, 8), run.report?.dtype].filter(Boolean).join(" · ") || undefined,
        },
        {
          kind: "This run",
          icon: "curve",
          name: shortId(id) + (last ? " · step " + numberLabel(last.step) : ""),
          meta: run.config_revision ? "settings " + run.config_revision.slice(0, 8) : undefined,
          current: true,
        },
        ...(foundation ? [] : children.length
          ? Array.from(new Map([...children].reverse().map((c) => [c.suite, c])).values()).map(
              (c): LineageItem => ({
                kind: "Benchmark",
                icon: "gauge",
                name: index?.suites.find((s) => s.id === c.suite)?.label ?? c.label,
                meta: `${c.state} · ${utcLabel(c.created_at)}`,
                onClick: () => select(c.id),
              }),
            )
          : [{ kind: "Benchmark", icon: "gauge" as const, name: "Not evaluated yet", meta: "Run benchmark scores this checkpoint" }]),
      ]
    : [
        {
          kind: "Parent checkpoint",
          icon: "checkpoint",
          name: parentRun ? parentRun.label + " · " + shortId(parentRun.id) : (run.parent_id ?? "—"),
          meta: parentRun ? utcLabel(parentRun.created_at) : undefined,
          onClick: run.parent_id ? () => select(run.parent_id!) : undefined,
        },
        {
          kind: "This run",
          icon: "gauge",
          name: (suiteInfo?.label ?? run.label) + " · " + shortId(id),
          meta: run.benchmark ? benchmarkScoreText(run.benchmark) : run.state,
          current: true,
        },
      ];

  const logLines: { text: string; tone?: "success" | "warn" | "danger" }[] = [];
  if (run.error) logLines.push({ text: run.error, tone: "danger" });
  if (training) {
    if (run.has_checkpoint)
      logLines.push({
        text: `${utcLabel(run.updated_at)}  checkpoint saved` + (!foundation && last ? `  step ${last.step}` : ""),
        tone: "success",
      });
    for (const row of run.history.slice(-200).reverse())
      logLines.push({
        text: [
          row.recorded_at ? utcLabel(row.recorded_at) + " UTC" : row.elapsed_s != null && "+" + clockLabel(row.elapsed_s),
          "step " + row.step,
          lossKey && row[lossKey] != null && lossKey + " " + numberLabel(row[lossKey]),
          row.token_accuracy != null && "token_acc " + numberLabel(row.token_accuracy),
          row.grad_norm != null && "grad_norm " + numberLabel(row.grad_norm, 2),
          row.learning_rate != null && "lr " + row.learning_rate.toExponential(1),
          row.samples_per_second != null &&
            numberLabel(row.samples_per_second, 1) + " samples/s",
        ]
          .filter(Boolean)
          .join("  "),
      });
    logLines.push({ text: `${utcLabel(run.created_at)}  run created  ${run.recipe ?? ""}` });
  } else if (run.benchmark) {
    if (offline) {
      for (const task of run.benchmark.tasks) logLines.push({
        text: task.label + " · " + (task.samples ?? 0) + " samples · " + benchmarkScoreLabel(run.benchmark) + " " + benchmarkScoreText(run.benchmark, task),
      });
    }
    for (const task of run.benchmark.tasks)
      for (const trial of task.trials ?? []) {
        const [outcome, , tone] = trialOutcome(trial);
        logLines.push({
          text: `${task.label} · initial state ${trial.initial_state} · ${outcome.toLowerCase()} · ${trial.steps} steps${trial.termination ? " · " + trial.termination : ""}`,
          tone: tone === "success" ? "success" : tone === "danger" ? undefined : "warn",
        });
      }
    logLines.reverse();
  }

  const modelPanels = (
    <>
      <Lineage items={lineage} />
      {trainingRun && panels.visible("metrics") && (
        <TrainingMetrics
          fromParent={!training}
          definitions={trainingRun.metrics ?? index?.metrics ?? []}
          rows={trainingRun.history}
          close={() => panels.toggle("metrics")}
        />
      )}
      {!foundation && trainingRun && panels.visible("evaluation") && (
        <ActionEvaluationPanel run={trainingRun} close={() => panels.toggle("evaluation")} />
      )}
    </>
  );

  return (
    <article className="tl-inspector" aria-label="VLA run details">
      <section className="card tl-head-card">
        <div className="tl-head-row">
          <div className="tl-ident">
            <span className="label">
              {foundation ? stageName : training ? "Model fine-tuning" : "Checkpoint benchmark"}
              {training ? recipe && " · " + recipe.label : suiteInfo && " · " + suiteInfo.label}
            </span>
            <div className="tl-name">
              <span className="mono">
                {run.label} · {shortId(id)}
              </span>
              <StatusBadge status={run.cancel_requested && active ? "warning" : run.state} label={run.cancel_requested && active ? "Cancelling" : undefined} />
            </div>
            <span className="mono label">
              started {utcLabel(run.created_at)} UTC · id {id.replace(/^vla-/, "").slice(0, 8)}
              {run.parent_id && (
                <>
                  {" · "}
                  <button type="button" className="text-btn tl-inline" onClick={() => select(run.parent_id!)}>
                    Parent checkpoint <Icon name="arrow-right" size={12} />
                  </button>
                </>
              )}
            </span>
          </div>
          <button type="button" className="btn" onClick={() => setDetails(true)}>
            <Icon name="file" size={14} />
            Run details
          </button>
          {active && index?.operator && (
            <button
              type="button"
              className="btn danger-outline"
              disabled={run.cancel_requested}
              onClick={() => setConfirmCancel(true)}
            >
              <Icon name="stop" size={14} />
              {run.cancel_requested ? "Cancellation pending" : "Cancel run"}
            </button>
          )}
        </div>
        {progress && (
          <div className="tl-progress">
            <div className="mono label">
              <span>{progress.left}</span>
              <span>{progress.right}</span>
            </div>
            <div
              className="progress"
              role="progressbar"
              aria-label={training ? "Training progress" : "Benchmark progress"}
              aria-valuemin={0}
              aria-valuemax={progress.total}
              aria-valuenow={progress.done}
            >
              <span style={{ width: Math.min(100, (100 * progress.done) / progress.total) + "%" }} />
            </div>
          </div>
        )}
        <div className="stat-grid tl-facts">
          {(training
            ? [
                ["Logged steps", run.history.length ? numberLabel(last.step) : "—"],
                ["Latest loss", numberLabel(lossKey ? last?.[lossKey] : null)],
                [
                  "Peak VRAM",
                  last?.peak_vram_gib != null ? (
                    <>
                      {numberLabel(last.peak_vram_gib, 1)} <span className="label">GiB</span>
                    </>
                  ) : (
                    "—"
                  ),
                ],
                [
                  "Checkpoint",
                  <span className="tl-fact-text">
                    <Icon name="checkpoint" size={16} />
                    {run.has_checkpoint
                      ? "Saved" + (!foundation && last ? " · step " + numberLabel(last.step) : "")
                      : active
                        ? "Pending"
                        : "Unavailable"}
                  </span>,
                ],
              ]
            : [
                [
                  benchmarkScoreLabel(run.benchmark),
                  benchmarkScoreText(run.benchmark),
                ],
                [offline ? "Held-out episodes" : "Scored episodes", numberLabel(run.benchmark?.episodes)],
                [offline ? "Held-out samples" : "Actions", numberLabel(run.benchmark?.samples)],
                ["Errors", numberLabel(run.benchmark?.errors)],
              ]
          ).map(([label, value]) => (
            <div key={label as string}>
              <span className="label">{label}</span>
              <span className="stat-value">{value}</span>
            </div>
          ))}
        </div>
        {(error || run.error) && <Banner tone="danger">{error || run.error}</Banner>}
        {run.output_warnings?.map((warning) => <Banner key={warning} tone="warn">{warning}</Banner>)}
        {run.metrics_warning && <Banner tone="warn">Partial training history · {run.metrics_warning}</Banner>}
      </section>
      {training && modelPanels}
      {(!foundation || compatibleSuites.length > 0) && panels.visible("benchmarks") && (
        <TaskBenchmarkPanel
          key={training ? child?.id || suite : run.id}
          selected={run}
          suiteSelector={
            training && compatibleSuites.length ? (
              <Select
                className="input tl-select"
                aria-label="Suite"
                value={suite}
                onValueChange={setSuite}
              >
                {compatibleSuites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label}
                  </option>
                ))}
              </Select>
            ) : undefined
          }
          benchmarkRun={training ? (bench ?? null) : run}
          linkedRun={training ? child : run}
          loadError={training ? benchError : undefined}
          select={select}
          close={() => panels.toggle("benchmarks")}
          launch={
            canBenchmark
              ? () => launch(parentId!, training ? suite : run.suite || undefined)
              : undefined
          }
        />
      )}
      {!training && modelPanels}
      <LogCard
        source={foundation ? "Native training log" : training ? "metrics · per-step record" : offline ? "actions · held-out predictions" : "episodes · trial record"}
        lines={logLines}
        download={foundation ? link("training-log") : training ? link("metrics") : link(offline ? "actions" : "episodes")}
      />
      <CancelRunDialog
        open={confirmCancel}
        subject={`${run.label} · ${shortId(id)}${last ? " · step " + numberLabel(last.step) : ""}`}
        body={
          training
            ? "The GPU runner stops this training run. Measurements recorded so far stay in the run record."
            : "The GPU runner stops this benchmark. Trials scored so far stay in the run record."
        }
        busy={cancelling}
        error={cancelError}
        onConfirm={cancel}
        onClose={() => {
          setConfirmCancel(false);
          setCancelError("");
        }}
      />
      <Dialog
        open={details}
        onClose={() => setDetails(false)}
        title="Run details"
        footer={
          <>
            {link("manifest") && (
              <a className="btn" href={link("manifest")} download>
                <Icon name="download" size={14} />
                Manifest
              </a>
            )}
            {link("checkpoint/adapter_model.safetensors") && (
              <a className="btn" href={link("checkpoint/adapter_model.safetensors")} download>
                <Icon name="download" size={14} />
                Download checkpoint
              </a>
            )}
          </>
        }
      >
        <span className="cap">Job lineage</span>
        <DetailRows
          rows={[
            ["Run", id, id],
            ...(foundation ? [
              ["Model", run.model_id ?? run.label],
              ["Stage", stageName],
              ["Training dataset", run.dataset_id ?? "—"],
            ] as [string, ReactNode][] : []),
            [training ? "Recipe" : "Suite", (run.recipe || run.suite) ?? "—"],
            ...(foundation && run.report?.source_revision
              ? [["Trainer revision", run.report.source_revision, run.report.source_revision] as [string, ReactNode, string]] : []),
            ...Object.entries(run.parameters ?? {}).map(([key, value]): [string, ReactNode] => [key.replaceAll("_", " "), String(value)]),
            ...(run.report?.model
              ? ([["Initialization", run.report.model + (run.report.base_revision ? " @ " + run.report.base_revision.slice(0, 12) : "")]] as [string, ReactNode][])
              : []),
            ...(run.parent_id
              ? ([
                  [
                    "Parent checkpoint",
                    <button
                      type="button"
                      className="text-btn tl-inline mono"
                      onClick={() => {
                        select(run.parent_id!);
                        setDetails(false);
                      }}
                    >
                      {run.parent_id}
                    </button>,
                    run.parent_id,
                  ],
                ] as [string, ReactNode, string][])
              : []),
            ...(run.report?.dataset_sha256
              ? ([["Dataset fingerprint", run.report.dataset_sha256, run.report.dataset_sha256]] as [string, ReactNode, string][])
              : []),
            ...(run.report?.hardware
              ? ([["Device", run.report.hardware + (run.gpu_index != null ? " · GPU " + run.gpu_index : "")]] as [string, ReactNode][])
              : []),
            ...(run.gpu_indices ? [["Requested GPUs", run.gpu_indices.join(", ") + (run.parallelism ? " · " + run.parallelism : "")] as [string, ReactNode]] : []),
            ...(run.wall_time_s ? [["Wall time limit", run.wall_time_s + " s"] as [string, ReactNode]] : []),
            ...(run.termination_reason ? [["Termination", run.termination_reason] as [string, ReactNode]] : []),
            ["Settings revision", run.config_revision || "—", run.config_revision || undefined],
            ["Submitted", utcLabel(run.created_at) + " UTC"],
            ...(training && last?.recorded_at ? [["Last optimizer step saved", utcLabel(last.recorded_at) + " UTC"] as [string, ReactNode]] : []),
            ["Last update", utcLabel(run.updated_at) + " UTC"],
          ]}
        />
        {links.length > 0 && (
          <>
            <span className="cap">Run files</span>
            <ul className="tl-files">
              {links.map(([label, href]) => (
                <li key={label}>
                  <a href={href} target="_blank" rel="noreferrer">
                    <Icon name="file" size={14} />
                    <span className="mono">{label.replaceAll("_", " ")}</span>
                    <Icon name="external" size={13} />
                  </a>
                </li>
              ))}
            </ul>
          </>
        )}
      </Dialog>
    </article>
  );
}
