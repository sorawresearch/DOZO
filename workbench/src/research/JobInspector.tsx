// A numerical training job in Manage runs. Source: design/prototype/Job.dc.html.
import { useState, type ReactNode } from "react";
import { usePoll } from "../data";
import { Banner, Dialog, Icon, StatusBadge, useToast } from "../ui";
import {
  displayMetric,
  jobsPath,
  recordHref,
  resource,
  submit,
  type Dataset,
  type Job,
  type Metrics,
  type Recipe,
} from "./api";
import { useResearchSettings } from "./ResearchSettings";
import { NumericalInference } from "./NumericalInference";
import { downloadText } from "./eval/evalData";
import { LossPlot } from "./LossPlot";
import { TrainingPanel, type useTrainingPanels } from "./TrainingPanel";
import { BaselineComparison } from "./TrainingMetrics";
import { numberLabel } from "./format";
import { utcLabel } from "./trainingMetricSeries";
import {
  CancelRunDialog,
  DetailRows,
  InspectorSkeleton,
  Lineage,
  LogCard,
  shortId,
} from "./VlaInspector";

type JobEvent = {
  event: string;
  attempt: number;
  epoch: number;
  at: number;
  worker: string | null;
  detail: string | null;
};

export function JobInspector({
  id,
  versions,
  recipes,
  canRun,
  fineTune,
  panels,
  changed,
  select,
}: {
  id: string;
  versions: Dataset[];
  recipes: Recipe[];
  canRun: boolean;
  fineTune: (j: Job) => void;
  panels: ReturnType<typeof useTrainingPanels>;
  changed: (id: string) => void;
  select?: (id: string) => void;
}) {
  const config = useResearchSettings();
  const toast = useToast();
  const [showDetails, setDetails] = useState(false);
  const [inspectPrediction, setPrediction] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const base = resource(jobsPath, id),
    [rev, refresh] = useState(0),
    [busy, setBusy] = useState(false),
    [failed, fail] = useState("");
  const { data: j, error } = usePoll<Job & { history: Metrics[]; events?: JobEvent[] }>(
    base,
    config.ui.jobs_poll_ms,
    rev,
  );
  if (!j) return <InspectorSkeleton error={error} />;
  const version = versions.find((v) => v.id === j.version_id),
    recipe = recipes.find((r) => r.id === j.recipe);
  async function action(op: "cancel" | "retry") {
    setBusy(true);
    fail("");
    try {
      const job = await submit<Job>(base + "/" + op, "train", {}, config.revision);
      setConfirmCancel(false);
      toast({
        tone: op === "retry" ? "accent" : "neutral",
        title: op === "retry" ? "Job queued again" : "Cancellation requested",
        body: (recipe?.label || j!.recipe) + " · " + shortId(job.id),
      });
      changed(job.id);
      refresh((n) => n + 1);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const active = j.state === "queued" || j.state === "running",
    epochs = j.history || [];
  const datasetName = version ? version.name + " · v" + version.version : j.version_id;
  const log: { at: number; text: string; tone?: "success" | "warn" | "danger" }[] = [];
  if (j.error && !j.events?.some((event) => event.detail === j.error)) log.push({ at: j.updated_at, text: j.error, tone: "danger" });
  if (j.has_checkpoint)
    log.push({ at: j.updated_at, text: `${utcLabel(j.updated_at)}  checkpoint saved  epoch ${j.epoch}`, tone: "success" });
  for (const row of [...epochs].reverse())
    log.push({
      at: row.recorded_at ?? j.created_at,
      text: `${row.recorded_at ? utcLabel(row.recorded_at) + " UTC  " : ""}epoch ${row.epoch}  train_loss ${displayMetric(row.train_loss)}  validation_loss ${displayMetric(row.validation_loss)}`,
    });
  if (j.events?.length) {
    for (const event of [...j.events].reverse()) {
      const worker = event.worker ? ` · ${event.worker}` : "";
      const detail = event.detail ? ` · ${event.detail}` : "";
      log.push({
        at: event.at,
        text: `${utcLabel(event.at)} UTC  ${event.event.replace(/_/g, " ")} · attempt ${event.attempt} · epoch ${event.epoch}${worker}${detail}`,
        tone: event.event === "failed" ? "danger" : undefined,
      });
    }
  } else {
    log.push({ at: j.created_at, text: `${utcLabel(j.created_at)}  job submitted  ${j.recipe}` });
  }
  log.sort((a, b) => b.at - a.at);
  return (
    <article className="tl-inspector" aria-label="Job details">
      <section className="card tl-head-card">
        <div className="tl-head-row">
          <div className="tl-ident">
            <span className="label">
              Numerical model · {j.compute_device || "CPU"} · {j.mode === "fine-tune" ? "Fine-tune" : "From scratch"}
            </span>
            <div className="tl-name">
              <span className="mono">
                {recipe?.label || j.recipe} · {shortId(id)}
              </span>
              <StatusBadge status={j.state} />
            </div>
            <span className="mono label">
              submitted {utcLabel(j.created_at)} UTC · {datasetName}
            </span>
          </div>
          <button type="button" className="btn" onClick={() => setDetails(true)}>
            <Icon name="file" size={14} />
            Run details
          </button>
          {recipe?.inference_available && j.state === "completed" && j.has_checkpoint && (
            <button type="button" className="btn" onClick={() => setPrediction(true)}>
              <Icon name="play" size={14} /> Run inference
            </button>
          )}
          {canRun && active && (
            <button
              type="button"
              className="btn danger-outline"
              disabled={busy}
              onClick={() => setConfirmCancel(true)}
            >
              <Icon name="stop" size={14} />
              Cancel job
            </button>
          )}
          {canRun && !j.checkpoint_card?.trashed && ["failed", "cancelled"].includes(j.state) && (
            <button type="button" className="btn" disabled={busy} onClick={() => action("retry")}>
              <Icon name="retry" size={14} />
              Retry job
            </button>
          )}
          {canRun && j.state === "completed" && j.has_checkpoint && (
            <button type="button" className="btn" onClick={() => fineTune(j)}>
              <Icon name="branch" size={14} />
              Fine-tune
            </button>
          )}
        </div>
        <div className="tl-progress">
          <div className="mono label">
            <span>
              epoch {j.epoch} / {j.epochs}
            </span>
            <span>{Math.round((100 * j.epoch) / Math.max(1, j.epochs))}%</span>
          </div>
          <div
            className="progress"
            role="progressbar"
            aria-label="Training progress"
            aria-valuemin={0}
            aria-valuemax={j.epochs}
            aria-valuenow={j.epoch}
          >
            <span style={{ width: Math.min(100, (100 * j.epoch) / Math.max(1, j.epochs)) + "%" }} />
          </div>
        </div>
        <div className="stat-grid tl-facts">
          {(
            [
              ["Epoch", j.epoch + " / " + j.epochs],
              ["Train loss", displayMetric(j.metrics?.train_loss)],
              ["Validation loss", displayMetric(j.metrics?.validation_loss)],
              ["Learning rate", String(j.learning_rate)],
            ] as const
          ).map(([label, value]) => (
            <div key={label}>
              <span className="label">{label}</span>
              <span className="stat-value">{value}</span>
            </div>
          ))}
        </div>
        {j.launch_settings && <p className="tl-text">
          Settings: {j.launch_settings.workspace_revision ? "workspace defaults " + j.launch_settings.workspace_revision.slice(0, 12) : "site defaults"}
          {Object.keys(j.launch_settings.overrides).length ? ", changed for this run: " + Object.entries(j.launch_settings.overrides)
            .map(([key, value]) => key.replace(/_/g, " ") + " " + (typeof value === "object" ? JSON.stringify(value) : String(value))).join(", ")
            : ", nothing changed for this run"}.
        </p>}
        {(error || failed || j.error) && (
          <Banner tone="danger">{error || failed || j.error}</Banner>
        )}
      </section>
      <Lineage
        items={[
          {
            kind: "Dataset version",
            icon: "data",
            name: datasetName,
            meta: "fp " + j.dataset_digest.slice(0, 8),
            href: recordHref("data", { version: j.version_id }),
          },
          {
            kind: "Parent checkpoint",
            icon: "checkpoint",
            name: j.parent_job_id ? shortId(j.parent_job_id) : "From scratch",
            meta: j.parent_job_id ? "fine-tuned from this job" : "random initialization",
            onClick: j.parent_job_id && select ? () => select(j.parent_job_id!) : undefined,
          },
          {
            kind: "This run",
            icon: "curve",
            name: shortId(id) + " · epoch " + j.epoch,
            meta: (j.compute_device || "CPU") + " worker",
            current: true,
          },
        ]}
      />
      {panels.visible("metrics") && (
        <TrainingPanel
          title="Training metrics"
          caption={<span className="mono">{epochs.length} epochs logged</span>}
          close={() => panels.toggle("metrics")}
        >
          {epochs.length ? (
            <LossPlot history={epochs} caption={recipe?.loss_label} />
          ) : (
            <p className="tl-empty">
              {j.state === "queued"
                ? "Waiting for a worker to start this job."
                : "No epochs have been recorded."}
            </p>
          )}
        </TrainingPanel>
      )}
      {panels.visible("evaluation") && (
        <TrainingPanel
          title="Prediction evaluation"
          caption="Normalized MSE on the saved splits; persistence predicts the current state"
          close={() => panels.toggle("evaluation")}
        >
          <div className="table-scroll">
            <BaselineComparison
              train={j.metrics?.train_loss}
              validation={j.metrics?.validation_loss}
              trainBase={j.metrics?.train_persistence_loss}
              validationBase={j.metrics?.validation_persistence_loss}
            />
          </div>
          <p className="label tl-foot">
            {j.metrics
              ? numberLabel(j.metrics.train_samples) +
                " training · " +
                numberLabel(j.metrics.validation_samples) +
                " validation samples"
              : "No epoch measurements yet"}
          </p>
        </TrainingPanel>
      )}
      <LogCard
        source="Epoch record and attempt history"
        lines={log}
        download={() => downloadText(
          j.id + "-log.json",
          JSON.stringify({
            job_id: j.id,
            recipe: j.recipe,
            version_id: j.version_id,
            dataset_digest: j.dataset_digest,
            state: j.state,
            updated_at: j.updated_at,
            error: j.error,
            events: j.events ?? null,
            history: j.history,
          }, null, 2),
          "application/json",
        )}
      />
      {inspectPrediction && <NumericalInference job={j} onClose={() => setPrediction(false)} />}
      <CancelRunDialog
        open={confirmCancel}
        subject={`${recipe?.label || j.recipe} · ${shortId(id)} · epoch ${j.epoch}`}
        body="The worker stops this job. Epochs recorded so far stay in the job record."
        busy={busy}
        error={failed}
        onConfirm={() => action("cancel")}
        onClose={() => setConfirmCancel(false)}
      />
      <Dialog
        open={showDetails}
        onClose={() => setDetails(false)}
        title="Run details"
        footer={
          j.has_checkpoint && (
            <a className="btn" href={base + "/checkpoint"} download>
              <Icon name="download" size={14} />
              Download checkpoint
            </a>
          )
        }
      >
        <span className="cap">Job lineage</span>
        <DetailRows
          rows={[
            [
              "Job",
              <a target="_top" href={recordHref("training", { job: id })}>
                {id}
              </a>,
              id,
            ],
            [
              "Dataset",
              <a target="_top" href={recordHref("data", { version: j.version_id })}>
                {datasetName}
              </a>,
            ],
            [
              "Initialization",
              j.parent_job_id ? (
                <a target="_top" href={recordHref("training", { job: j.parent_job_id })}>
                  Fine-tune · {j.parent_job_id}
                </a>
              ) : (
                "From scratch"
              ),
            ],
            ["Device", j.gpu_index != null ? "GPU " + j.gpu_index : j.compute_device || "CPU"],
            ["Last epoch saved", j.metrics?.recorded_at ? utcLabel(j.metrics.recorded_at) + " UTC" : "Unrecorded"],
            ["Dataset fingerprint", j.dataset_digest, j.dataset_digest],
            [
              "Settings revision",
              j.config_revision ? (
                <a
                  href={resource("/api/research/config", j.config_revision)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {j.config_revision}
                </a>
              ) : (
                "Unrecorded (legacy)"
              ),
              j.config_revision || undefined,
            ],
            ["Submitted", utcLabel(j.created_at) + " UTC"],
          ] as [string, ReactNode, string?][]}
        />
      </Dialog>
    </article>
  );
}
