// The Manage dialog of one saved checkpoint, opened from Checkpoints and from a checkpoint's page, and the metric
// list both pages share. Editors can set tags and the favorite star, move the checkpoint to Trash, restore it and
// permanently delete its weights; every change is a PUT to /api/training/checkpoints/{id} that carries the loaded
// weights' digest and card revision, so a change made elsewhere in the meantime is rejected rather than overwritten.
// Viewers see the same dialog read-only. A completed dynamics model can also run inference or start a fine-tune.
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
import { useState } from "react";
import { useToast, Banner, Dialog, Icon, Time } from "../../ui";
import { NumericalInference } from "../NumericalInference";
import { checkpointHref, pageHref, runPageHref } from "./evalData";
import { bytes, checkpointPath as path, checkpointTitle as name, inferenceJob, formatScore, metricLabel, type Scores, type Card, type Catalog, type Checkpoint } from "./checkpointData";

/**
 * A definition list of recorded measurements, in the order the record lists them. Keys ending in `_at` render as
 * times in the shared format; other values go through `formatScore`.
 * @param scores Metric values by key; an empty record shows "No metrics recorded."
 * @param scene Label translation and rotation RMSE with meters and radians, for scores from the scene held-out
 *   action suite.
 */
export function ScoreList({ scores, scene }: { scores: Scores; scene?: boolean }) {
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
          <dd>{/_at$/.test(key) ? <Time at={value} /> : formatScore(key, value)}</dd>
        </div>
      ))}
    </dl>
  ) : (
    <p className="label">No metrics recorded.</p>
  );
}

/**
 * The Manage dialog of one checkpoint.
 * @param item The checkpoint as the latest catalog poll lists it. The dialog keeps the version it opened with as
 *   its edit base and warns when a newer card revision or different weights arrive.
 * @param catalog The catalog response: `operator` gates every control, `revision` is sent as `X-Dozo-Config`.
 * @param dataset The training data label the caller already resolved (`datasetLabel`).
 * @param onReload Forces a fresh catalog read; called after every write, successful or not.
 * @param onClose Closes the dialog; called after a successful write and when the operator confirms discarding edits.
 */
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
  const toast = useToast();
  // `base` is the card the edits apply to. It stays fixed while polls replace `item`, until Load latest.
  const [base, setBase] = useState(item),
    [tags, setTags] = useState(item.card.tags.join(", ")),
    [star, setStar] = useState(item.card.starred);
  const [busy, setBusy] = useState(false),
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
  const release = useDraftNavigationGuard(dirty, "Discard unsaved checkpoint changes?", undefined, busy);
  function finish() { release(); onClose(); }
  // The catalog moved past the edit base: another tab or editor changed the card, or the weights changed.
  // Every write button is disabled until the operator loads the latest version.
  const stale =
    item.card.revision !== base.card.revision || item.digest !== base.digest;
  /** Start over from `r`: its tags and star, with no pending Trash or deletion confirmation. */
  function reset(r: Checkpoint) {
    setBase(r);
    setTags(r.card.tags.join(", "));
    setStar(r.card.starred);
    setConfirm(false);
    setPurge(false);
    setConfirmation("");
  }
  /** Close unless a write is in flight; with unsaved tag or star edits, ask first through the discard banner. */
  function close() {
    if (!busy) {
      if (dirty) setDiscard(true);
      else onClose();
    }
  }
  /**
   * Write a card change, or purge the weights, against the edit base.
   * The request sends the base digest and revision; a purge also sends the typed confirmation and the byte count
   * the operator was shown. On success the catalog reloads and the dialog closes. On failure the server's message
   * appears as a toast and the catalog reloads, so a stale-revision rejection shows the change banner.
   */
  async function save(changes: Partial<Card> | "purge") {
    setBusy(true);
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
      finish();
    } catch (e) {
      toast({ tone: "danger", title: e instanceof Error ? e.message : String(e) });
      onReload();
    } finally {
      setBusy(false);
    }
  }
  // An unverified archive offers no downloads or edits: show only the reason.
  if (item.archive_error) {
    return <Dialog open title={name(item)} subtitle={item.id} icon="checkpoint" onClose={close}>
      <Banner tone="warn">{item.archive_error} Downloads and changes are unavailable until the archive is verified.</Banner>
      {discard && <button className="btn" onClick={finish}>Discard label edits and close</button>}
    </Dialog>;
  }
  const job = inferenceJob(item);
  // Run inference replaces this dialog with the prediction tester; closing it returns here.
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
          {/* A run that is still writing weights cannot go to Trash, and unsaved label edits must be saved first. */}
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
          {/* The reason a purge is blocked shows as a banner in the body. */}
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
              Save tags
            </button>
          )}
        </>
      }
    >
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
              <button className="btn sm" onClick={finish}>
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
          Weights permanently deleted on <Time at={item.card.purged_at} />.{" "}
          {bytes(item.card.removed_bytes ?? null)} of logical bytes removed.
          Training and evaluation records remain available.
        </Banner>
      )}
      {item.card.trashed && !item.card.purged && item.purge_blocked && (
        <Banner tone="info">{item.purge_blocked}</Banner>
      )}
      {/* Permanent deletion asks for the full checkpoint ID before the danger button enables. */}
      {purge && (
        <section className="ck-purge" aria-label="Permanent weight deletion">
          <h3>Delete {item.files.length} {item.files.length === 1 ? "file" : "files"} permanently?</h3>
          <p>
            The checkpoint contains {bytes(item.bytes)}. This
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
          {dataset} · {item.parent_id ? "Checkpoint " + item.parent_id.slice(-6) : item.base_model ? "Published " + item.base_model + " weights" : "From scratch"} ·{" "}
          {item.state}
        </p>
        <a className="btn sm" href={checkpointHref(item.id)}>Open checkpoint page</a>{" "}
        <a className="btn sm" href={runPageHref(item.id)}>Open training run</a>{" "}
        {job && (
          <button className="btn sm" onClick={() => setInference(true)}>Run inference</button>
        )}{" "}
        {item.kind === "dynamics" && !item.card.trashed && item.state === "completed" && (
          <a className="btn sm" href={pageHref("training", { view: "runs", job: item.id, launch: "new" })}>
            Fine-tune from checkpoint
          </a>
        )}
      </section>
    </Dialog>
  );
}
