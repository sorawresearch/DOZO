// One saved checkpoint: its latest evaluation, every saved evaluation, where it came from and its files.
// Checkpoints renders this page when the URL carries `?checkpoint=<id>#checkpoints`. It reads the checkpoint
// catalog (GET /api/training/checkpoints, workspace-scoped) and dataset versions to name the training data.
// From here the operator can manage the checkpoint's card (tags, favorite, Trash, permanent deletion), open it in
// Compare checkpoints, start a benchmark (policies) or fine-tune from it and view its curves (dynamics models).
import { useState } from "react";
import { routeHref } from "../../routes";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, EmptyState, Icon, PageHeader, PanelPending, Time } from "../../ui";
import { recordHref } from "../api";
import { CheckpointDetails, ScoreList } from "./CheckpointDetails";
import { RunBenchmark } from "./RunBenchmark";
import {
  bytes, checkpointPath as path, checkpointTitle as name, compareBlocker, datasetLabel, evaluationText, performance, scoreUnit,
  type Catalog,
} from "./checkpointData";
import { checkpointHref, compareHref, evaluationHeadline, pageHref, runPageHref, useVersions } from "./evalData";

/** The description line under the page title, by checkpoint kind. */
const kinds = { adapter: "OpenVLA adapter", foundation: "Foundation checkpoint", dynamics: "Dynamics model" };

/**
 * The page of one saved checkpoint.
 * @param id The full checkpoint ID from the URL. While the catalog loads the header shows its last six characters;
 *   when the loaded catalog has no such checkpoint in this workspace the page says so and links back.
 * Side effects: polls the catalog at the library interval; Manage and Run benchmark open dialogs that write.
 */
export function CheckpointPage({ id }: { id: string }) {
  // Incremented to force a fresh catalog read: after a card write, or from the Retry of a failed first read.
  const [refresh, reload] = useState(0);
  const { data, error } = usePoll<Catalog>(path, site.ui.library_poll_ms, refresh);
  const { data: versions } = useVersions();
  const [managing, manage] = useState(false);
  const [benchmark, runBenchmark] = useState(false);
  const r = data?.checkpoints.find((c) => c.id === id);
  const back = { href: routeHref("checkpoints"), label: "Back to Checkpoints" };
  if (!data || !r)
    return (
      <div className="page ev-page">
        <PageHeader title={"Checkpoint " + id.slice(-6)} back={back} />
        {data ? (
          <EmptyState icon="checkpoint" title="Checkpoint unavailable"
            action={<a className="btn" href={routeHref("checkpoints")}>Open Checkpoints</a>}>
            This workspace has no saved checkpoint {id}.
          </EmptyState>
        ) : <PanelPending label="Loading the checkpoint…" error={error} retry={() => reload((n) => n + 1)} />}
      </div>
    );
  const score = performance(r);
  const policy = r.kind !== "dynamics";
  // An OpenVLA adapter is always offered a benchmark; a foundation checkpoint only when a suite fits its model and
  // fine-tuning dataset (`benchmark_suites`, which the server empties while it is in Trash).
  const benchmarkable = policy && (r.kind === "adapter" || !!r.benchmark_suites?.length);
  // Benchmarks and fine-tunes need finished weights outside Trash.
  const ready = r.state === "completed" && !r.card.trashed;
  const dataset = datasetLabel(r, versions?.versions);
  // Checkpoints fine-tuned from this one (only dynamics models record a parent checkpoint).
  const children = data.checkpoints.filter((c) => c.parent_id === r.id);
  const origin = r.parent_id
    ? <a href={checkpointHref(r.parent_id)}>Checkpoint {r.parent_id.slice(-6)}</a>
    : r.base_model ? <>Published {r.base_model} weights</> : "From scratch";
  return (
    <div className="page ev-page ck-page">
      <PageHeader title={name(r)} description={kinds[r.kind]} back={back}>
        <button className="btn" onClick={() => manage(true)} aria-label={"Manage " + name(r)}>Manage</button>
        {policy && !compareBlocker(r) && (
          <a className="btn" href={compareHref([r.id])}><Icon name="compare" size={14} />Compare</a>
        )}
        {r.kind === "dynamics" && <a className="btn" href={recordHref("training", { view: "metrics", job: r.id })}>View in Training</a>}
        {r.kind === "dynamics" && ready && (
          <a className="btn primary" href={pageHref("training", { view: "runs", job: r.id, launch: "new" })}>Fine-tune from checkpoint</a>
        )}
        {benchmarkable && (
          <button className="btn primary" disabled={!ready || !data.operator} onClick={() => runBenchmark(true)}>
            <Icon name="gauge" size={14} />Run benchmark
          </button>
        )}
      </PageHeader>
      {/* The disabled Run benchmark button's reason, in the same order as its conditions. */}
      {benchmarkable && (!ready || !data.operator) && (
        <p className="label ck-why">
          {!data.operator ? "Workspace editor access is required to run a benchmark."
            : r.card.trashed ? "Restore this checkpoint from Trash to run a benchmark."
            : "A benchmark can run after training completes."}
        </p>
      )}
      {r.archive_error && <Banner tone="warn">{r.archive_error}</Banner>}
      <section className="ev-stats" aria-label="Checkpoint summary">
        <div className="ev-stat">
          <span className="label">Performance</span>
          <span className={"ev-stat-value" + (score ? "" : " faint")}>
            {score?.value ?? "Not evaluated"}{score?.unit && <span className="label"> {score.unit}</span>}
          </span>
          <span className="ev-stat-sub">
            {score ? <>{score.metric} · {score.source} · <Time at={score.when} /></>
              : benchmarkable ? "No saved benchmark yet" : "No recorded metric"}
          </span>
        </div>
        <div className="ev-stat">
          <span className="label">Started from</span>
          <span className="ev-stat-title">{origin}</span>
          <span className="ev-stat-sub">{r.recipe}</span>
        </div>
        <div className="ev-stat">
          <span className="label">Training data</span>
          <span className="ev-stat-title">{dataset}</span>
          <span className="ev-stat-sub">
            <a href={runPageHref(r.id)}>Training run {r.id.slice(-6)}</a> · {r.state}
          </span>
        </div>
        <div className="ev-stat">
          <span className="label">Stored size</span>
          <span className="ev-stat-title">{bytes(r.bytes)}</span>
          <span className="ev-stat-sub">
            {r.files.length} {r.files.length === 1 ? "file" : "files"} · saved <Time at={r.saved_at} />
          </span>
        </div>
      </section>
      {policy && (
        <section className="card ev-card ev-detail" aria-labelledby="ck-evaluations">
          <div className="ev-detail-head">
            <h2 id="ck-evaluations" className="h2">Evaluations</h2>
            <span className="label">Benchmarks run on these exact weights, newest first</span>
          </div>
          {r.benchmarks.length ? (
            <div className="table-scroll">
              <table className="data-table" aria-label="Saved evaluations">
                <thead>
                  <tr><th>Benchmark</th><th className="num">Score</th><th className="num">Scored</th><th className="num">Saved</th><th>Run</th></tr>
                </thead>
                <tbody>
                  {r.benchmarks.map((b, i) => {
                    const { spec } = evaluationHeadline(b);
                    const unit = spec.fraction ? "" : scoreUnit(spec.key, b.suite);
                    return (
                      <tr key={b.id}>
                        <td>{b.suite_label ?? b.suite}{i === 0 && <span className="chip">Latest</span>}</td>
                        <td className="num"><span className="mono">{evaluationText(b)}</span> {spec.label}{unit && " · " + unit}</td>
                        <td className="num">{b.episodes != null ? b.episodes + (b.episodes === 1 ? " episode" : " episodes") : b.samples != null ? b.samples + (b.samples === 1 ? " frame" : " frames") : "Unreported"}</td>
                        <td className="num"><Time at={b.saved_at} /></td>
                        <td><a href={runPageHref(b.id)}>Run {b.id.slice(-6)}</a></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="label">No saved benchmark for this checkpoint.</p>
          )}
          {!!r.unverified_benchmarks && (
            <p className="label">
              {r.unverified_benchmarks} older {r.unverified_benchmarks === 1 ? "evaluation names" : "evaluations name"} this
              run without the weights' digest, so {r.unverified_benchmarks === 1 ? "it is" : "they are"} not listed here.{" "}
              <a href={routeHref("benchmarks")}>Open Benchmarks</a>
            </p>
          )}
        </section>
      )}
      <section className="card ev-card ev-detail" aria-labelledby="ck-training">
        <div className="ev-detail-head">
          <h2 id="ck-training" className="h2">Training measurements</h2>
          <span className="label">Recorded by the training run when it saved these weights</span>
        </div>
        <ScoreList scores={r.metrics} />
        {!!children.length && (
          <p className="label">
            Fine-tuned from this checkpoint:{" "}
            {children.map((c, i) => <span key={c.id}>{i > 0 && " · "}<a href={checkpointHref(c.id)}>{name(c)}</a></span>)}
          </p>
        )}
      </section>
      <section className="card ev-card ev-detail" aria-labelledby="ck-files">
        <div className="ev-detail-head">
          <h2 id="ck-files" className="h2">Files</h2>
          <span className="label">{r.bytes === null ? "Package incomplete" : bytes(r.bytes)}</span>
        </div>
        {r.files.map((f) => (
          <div className="ck-file" key={f.name}>
            {f.url ? <a href={f.url} download>{f.name}</a> : <span>{f.name}</span>}
            <span className="label" title={"SHA-256 " + f.sha256}>{bytes(f.bytes)}</span>
          </div>
        ))}
      </section>
      {managing && (
        <CheckpointDetails key={r.id} item={r} catalog={data} dataset={dataset}
          onReload={() => reload((n) => n + 1)} onClose={() => manage(false)} />
      )}
      {benchmark && <RunBenchmark checkpoint={r.id} close={() => runBenchmark(false)} />}
    </div>
  );
}
