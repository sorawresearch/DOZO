import { useState } from "react";
import { Banner, Dialog, Icon } from "../../ui";
import { NumericalInference } from "../NumericalInference";
import { timestamp } from "../api";
import { manageRunsHref, pageHref } from "./evalData";
import { checkpointPath as path, checkpointTitle as name, inferenceJob, formatScore, metricLabel, type Scores, type Card, type Catalog, type Checkpoint } from "./checkpointData";

function ScoreList({ scores, scene }: { scores: Scores; scene?: boolean }) {
  const entries = Object.entries(scores);
  return entries.length ? (
    <dl className="ck-metrics">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>
            {metricLabel(key)}
            {scene &&
              (key === "translation_rmse"
                ? " (m)"
                : key === "rotation_rmse"
                  ? " (rad)"
                  : "")}
          </dt>
          <dd>{formatScore(key, value)}</dd>
        </div>
      ))}
    </dl>
  ) : (
    <p className="label">No metrics recorded.</p>
  );
}

export function CheckpointDetails({
  item,
  catalog,
  dataset,
  onReload,
  onClose,
}: {
  item: Checkpoint;
  catalog: Catalog;
  dataset: string;
  onReload: () => void;
  onClose: () => void;
}) {
  const [inference, setInference] = useState(false);
  const [base, setBase] = useState(item),
    [tags, setTags] = useState(item.card.tags.join(", ")),
    [star, setStar] = useState(item.card.starred);
  const [busy, setBusy] = useState(false),
    [error, fail] = useState(""),
    [confirmTrash, setConfirm] = useState(false),
    [purge, setPurge] = useState(false),
    [confirmation, setConfirmation] = useState(""),
    [discard, setDiscard] = useState(false);
  const parts = tags
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const dirty =
    JSON.stringify(parts) !== JSON.stringify(base.card.tags) ||
    star !== base.card.starred;
  const stale =
    item.card.revision !== base.card.revision || item.digest !== base.digest;
  function reset(r: Checkpoint) {
    setBase(r);
    setTags(r.card.tags.join(", "));
    setStar(r.card.starred);
    setConfirm(false);
    setPurge(false);
    setConfirmation("");
    fail("");
  }
  function close() {
    if (!busy) {
      if (dirty) setDiscard(true);
      else onClose();
    }
  }
  async function save(changes: Partial<Card> | "purge") {
    setBusy(true);
    fail("");
    try {
      const resp = await fetch(path + "/" + item.id, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Workcell-Action": "train",
          "X-Dozo-Config": catalog.revision,
        },
        body: JSON.stringify({
          digest: base.digest,
          revision: base.card.revision,
          ...(changes === "purge"
            ? { action: "purge", confirmation, bytes: base.bytes }
            : { changes }),
        }),
      });
      const result = await resp.json();
      if (!resp.ok)
        throw new Error(result.error || "Checkpoint update failed.");
      onReload();
      onClose();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
      onReload();
    } finally {
      setBusy(false);
    }
  }
  if (item.archive_error) {
    return <Dialog open title={name(item)} subtitle={item.id} icon="checkpoint" onClose={close}>
      <Banner tone="warn">{item.archive_error} Downloads and changes are unavailable until the archive is verified.</Banner>
      {discard && <button className="btn" onClick={onClose}>Discard label edits and close</button>}
    </Dialog>;
  }
  const job = inferenceJob(item);
  if (inference && job) {
    return <NumericalInference job={job} onClose={() => setInference(false)} />;
  }
  return (
    <Dialog
      open
      title={name(item)}
      subtitle={item.id}
      icon="checkpoint"
      wide
      onClose={close}
      footer={
        <>
          {!item.card.trashed && catalog.operator && !confirmTrash && (
            <button
              className="btn"
              disabled={
                busy ||
                dirty ||
                ["starting", "running", "queued"].includes(item.state)
              }
              onClick={() => setConfirm(true)}
            >
              <Icon name="trash" size={14} />
              Move to Trash
            </button>
          )}
          {catalog.operator &&
            item.card.trashed &&
            !item.card.purged &&
            !purge && (
              <button
                className="btn"
                disabled={busy || stale}
                onClick={() => void save({ trashed: false })}
              >
                Restore checkpoint
              </button>
            )}
          {catalog.operator &&
            item.card.trashed &&
            !item.card.purged &&
            !purge && (
              <button
                className="btn"
                disabled={busy || stale || !!item.purge_blocked}
                onClick={() => setPurge(true)}
              >
                Delete weights permanently
              </button>
            )}
          {catalog.operator && !item.card.trashed && (
            <button
              className="btn primary"
              disabled={!dirty || busy || stale || confirmTrash}
              onClick={() => void save({ tags: parts, starred: star })}
            >
              Save labels
            </button>
          )}
        </>
      }
    >
      {error && <Banner tone="danger">{error}</Banner>}
      {stale && (
        <Banner
          tone="warn"
          action={
            <button className="btn sm" onClick={() => reset(item)}>
              Load latest
            </button>
          }
        >
          This checkpoint changed after you opened it.
        </Banner>
      )}
      {discard && (
        <Banner
          tone="warn"
          action={
            <>
              <button className="btn sm" onClick={() => setDiscard(false)}>
                Keep editing
              </button>{" "}
              <button className="btn sm" onClick={onClose}>
                Discard changes
              </button>
            </>
          }
        >
          Close without saving your labels?
        </Banner>
      )}
      {item.card.purged && (
        <Banner tone="info">
          Weights permanently deleted on {timestamp(item.card.purged_at!)}.{" "}
          {item.card.removed_bytes?.toLocaleString()} logical bytes removed.
          Training and evaluation records remain available.
        </Banner>
      )}
      {item.card.trashed && !item.card.purged && item.purge_blocked && (
        <Banner tone="info">{item.purge_blocked}</Banner>
      )}
      {purge && (
        <section className="ck-purge" aria-label="Permanent weight deletion">
          <h3>Delete {item.files.length} {item.files.length === 1 ? "file" : "files"} permanently?</h3>
          <p>
            The checkpoint contains {item.bytes?.toLocaleString()} bytes. This
            removes the stored weights and retains the run history.{" "}
            {item.kind === "dynamics" &&
              "SQLite can reuse the released storage."}
          </p>
          <label className="field">
            <span>Type the full checkpoint ID</span>
            <code>{item.id}</code>
            <input
              className="input"
              aria-label="Confirm checkpoint ID"
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              autoComplete="off"
            />
          </label>
          <div className="ck-fields">
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setPurge(false);
                setConfirmation("");
              }}
            >
              Cancel deletion
            </button>
            <button
              className="btn danger"
              disabled={
                busy ||
                stale ||
                confirmation !== item.id ||
                !!item.purge_blocked
              }
              onClick={() => void save("purge")}
            >
              Permanently delete weights
            </button>
          </div>
        </section>
      )}
      {confirmTrash && (
        <Banner
          tone="warn"
          action={
            <>
              <button className="btn sm" onClick={() => setConfirm(false)}>
                Cancel
              </button>{" "}
              <button
                className="btn danger sm"
                disabled={busy || stale}
                onClick={() => void save({ trashed: true })}
              >
                Confirm Trash
              </button>
            </>
          }
        >
          Move this checkpoint to Trash? This hides its downloads and prevents
          new training or evaluation. Stored weights and completed run records
          are retained for restoration.
        </Banner>
      )}
      <div className="ck-fields">
        <label className="field">
          <span>Tags</span>
          <input
            className="input"
            aria-label="Checkpoint tags"
            placeholder="Separate tags with commas"
            value={tags}
            disabled={!catalog.operator || item.card.trashed || busy}
            onChange={(e) => setTags(e.target.value)}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={star}
            disabled={!catalog.operator || item.card.trashed || busy}
            onChange={(e) => setStar(e.target.checked)}
          />{" "}
          Favorite checkpoint
        </label>
      </div>
      <section>
        <h3 className="h3">Source</h3>
        <p className="label">
          {dataset} · {item.base_model || item.parent_id || "From scratch"} ·{" "}
          {item.state}
        </p>
        <a
          className="btn sm"
          href={manageRunsHref(item.id)}
        >
          Open training run
        </a>{" "}
        {job && (
          <button className="btn sm" onClick={() => setInference(true)}>Run inference</button>
        )}{" "}
        {(item.kind !== "foundation" || !!item.benchmark_suites?.length) && !item.card.trashed && item.state === "completed" && (
          <a
            className="btn sm"
            href={item.kind === "adapter" || item.kind === "foundation" ? manageRunsHref(item.id)
              : pageHref("training", { view: "runs", job: item.id, launch: "new" })}
          >
            {item.kind === "adapter" || item.kind === "foundation"
              ? "Run benchmark"
              : "Fine-tune from checkpoint"}
          </a>
        )}
      </section>
      <section>
        <h3 className="h3">Files</h3>
        <p className="label">
          {item.bytes === null
            ? "Package incomplete"
            : item.bytes.toLocaleString() + " bytes"}{" "}
          · {item.files.length} {item.files.length === 1 ? "file" : "files"}
        </p>
        {item.files.map((f) => (
          <div className="ck-file" key={f.name}>
            {f.url ? (
              <a href={f.url} download>
                {f.name}
              </a>
            ) : (
              <span>{f.name}</span>
            )}
            <span className="label" title={f.sha256}>
              {f.bytes === null
                ? "Unavailable"
                : f.bytes.toLocaleString() + " B"}
            </span>
          </div>
        ))}
      </section>
      <details open>
        <summary>Training metrics</summary>
        <ScoreList scores={item.metrics} />
      </details>
      <details open>
        <summary>Saved benchmarks ({item.benchmarks.length})</summary>
        {!!item.unverified_benchmarks && <p className="label">{item.unverified_benchmarks} historical evaluation(s) recorded the run ID without a checkpoint digest. Their results are available in Benchmarks.</p>}
        {item.benchmarks.map((b) => (
          <section key={b.id} className="ck-benchmark">
            <a href={manageRunsHref(b.id)}>
              {b.label}
            </a>
            <div className="label">
              {timestamp(b.saved_at)} · {b.episodes ?? "—"} episodes ·{" "}
              {b.samples ?? "—"} samples
            </div>
            <ScoreList
              scores={b.metrics}
              scene={b.suite === "scene-heldout-actions"}
            />
          </section>
        ))}
        {!item.benchmarks.length && (
          <p className="label">No completed benchmark for this checkpoint.</p>
        )}
      </details>
    </Dialog>
  );
}
