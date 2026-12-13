import { Select } from "../../ui/Select";
// The Pairs tab of a dataset version: one training sample at a time, laid out as observation and instruction in,
// action out, then the next observation. The operator picks an episode and steps or scrubs through its transitions.
// Transitions come a page at a time from GET /api/data/versions/{id}/preview (useEpisodeRows); frames come from the
// run archive through FrameView. Nothing here writes.
import { ChartMark } from "../ChartReading";
import { useState } from "react";
import { Banner, Icon, Segmented } from "../../ui";
import {
  cameraNames,
  channelStrings,
  displayMetric,
  recordHref,
  seconds,
  splitName,
  taskName,
  type DatasetDetail,
  type Episode,
} from "../api";
import { FrameView, frameKind, frameNote, sampleAt, useEpisodeFacts, useEpisodeRows } from "./media";
import { plural } from "../../ui/plural";

/**
 * One transition of an episode as a training pair.
 *
 * Transition k pairs the observation at state k (camera frame, instruction and measured state) with the commanded
 * action, and shows the frame of state k + 1 after it. Per-step episodes also show a second, wrist camera. A replay
 * episode loads its video only after the operator opens it or moves the playhead.
 *
 * @param detail The version manifest: features, units and action names come from its schema.
 * @param episodes The version's episodes. Renders nothing when the list is empty.
 * @param runId The episode chosen elsewhere (for example from the Episodes tab), or null. Without one, the first
 *   episode with per-step frames opens, else the first episode.
 * @param onRun Reports the episode the operator picks, so the inspector keeps it across tabs.
 */
export function PairPreview({
  detail,
  episodes,
  runId,
  onRun,
}: {
  detail: DatasetDetail;
  episodes: Episode[];
  runId: string | null;
  onRun: (id: string) => void;
}) {
  const episode = useEpisodeFacts(detail.id, episodes.find((e) => e.run_id === runId) ?? episodes.find((e) => frameKind(e) === "steps") ?? episodes[0]);
  const [index, setIndex] = useState(0);
  // The run whose replay video the operator opened; "" until then. Picking another episode closes it again.
  const [previewRun, setPreviewRun] = useState("");
  /** Move to transition `index`. Stepping or scrubbing counts as asking for the replay, so it also opens the video. */
  function seek(index: number) {
    if (episode) setPreviewRun(episode.run_id);
    setIndex(index);
  }
  const [camera, setCamera] = useState("cam_high");
  // Clamp to the last transition: the episode can change while the index is kept.
  const k = Math.min(index, (episode?.sample_count ?? 1) - 1);
  const { rows, error } = useEpisodeRows(detail.id, episode?.run_id, episode?.sample_count ?? 0, k);
  // Every hook runs above this return, so an empty episode list does not change the hook order.
  if (!episode) return null;
  const sample = sampleAt(rows, k);
  const units = channelStrings(detail, "units");
  const commands = channelStrings(detail, "action_features");
  const actionUnits = channelStrings(detail, "action_units");
  const cameras = episode.media?.cameras ?? [];
  // The second view is the first recorded camera that is neither the chosen one nor `cam_high`.
  const wrist = cameras.find((c) => c !== camera && c !== "cam_high") ?? null;
  // Action bars share one scale: the largest finite |value| of this transition. The floor avoids dividing by zero.
  const scale = sample?.action ? Math.max(1e-9, ...sample.action.filter(Number.isFinite).map(Math.abs)) : 1;
  const note = frameNote(episode);
  return (
    <section className="card ds-pad ds-pair" aria-label="Pair preview">
      <div className="ds-toolbar">
        <h2 className="h2">Pair preview</h2>
        <span className="label ds-grow">
          What one training sample looks like: observation and instruction in, action out, then the frame that followed.
        </span>
        {/* Opens this version's Augmentation tab. `_top` leaves an embedded copy of the page; in the top window the */}
        {/* shared link handler still navigates in place. */}
        <a className="btn" href={recordHref("data", { version: detail.id, tab: "augmentation" })} target="_top">
          <Icon name="wand" size={14} />
          Original ↔ augmented
        </a>
      </div>
      <div className="ds-toolbar">
        <label className="ds-picker">
          <span className="label">Episode</span>
          <Select
            className="input"
            value={episode.run_id}
            onValueChange={(value) => {
              onRun(value);
              setPreviewRun("");
              setIndex(0);
            }}
          >
            {episodes.map((e) => (
              <option key={e.run_id} value={e.run_id}>
                {e.run_id} · {plural(e.sample_count, "transition")}
              </option>
            ))}
          </Select>
        </label>
        {cameras.length > 1 && (
          <Segmented
            label="Camera"
            value={camera}
            onChange={setCamera}
            options={cameras.map((c) => [c, cameraNames[c] ?? c] as const)}
          />
        )}
      </div>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="ds-pairrow">
        <figure className="ds-pairframe">
          <FrameView
            versionId={detail.id}
            episode={episode}
            camera={camera}
            frame={k}
            rows={rows}
            replayOpened={previewRun === episode.run_id}
            openReplay={() => setPreviewRun(episode.run_id)}
            label={"Observation at transition " + (k + 1)}
          >
            <span className="ds-pill ds-tl">t = {k}</span>
          </FrameView>
          <figcaption className="label">observation · {cameraNames[camera] ?? camera}</figcaption>
        </figure>
        {/* Only per-step episodes have a frame per camera and step; a replay or a still has a single view. */}
        {wrist && frameKind(episode) === "steps" && (
          <figure className="ds-pairframe">
            <FrameView versionId={detail.id} episode={episode} camera={wrist} frame={k} rows={rows} label={"Wrist view at transition " + (k + 1)} />
            <figcaption className="label">observation · {cameraNames[wrist]}</figcaption>
          </figure>
        )}
        <div className="ds-pairbox">
          <span className="label ds-inline">
            <Icon name="language" size={13} />
            instruction
          </span>
          <span className="ds-instruction">
            {episode.instruction ?? <span className="ds-muted">{episode.facts_loaded === false ? "Reading recorded instruction…" : "No instruction recorded · task " + taskName(episode.task)}</span>}
          </span>
          <span className="label ds-inline">
            <Icon name="joint" size={13} />
            state · measured
          </span>
          <div className="mono ds-values">
            {sample
              ? detail.features.map((f, i) => (
                  <span key={f}>
                    {f} <b>{displayMetric(sample.state[i])}</b> {units[i] ?? ""}
                  </span>
                ))
              : "Loading transition"}
          </div>
        </div>
        <div className="ds-arrow ds-accent" aria-hidden="true">
          <Icon name="arrow-right" size={22} />
          <span className="mono">policy</span>
        </div>
        <div className="ds-pairbox ds-actionbox">
          <span className="label ds-inline ds-accent">
            <Icon name="gripper" size={13} />
            action · command target
          </span>
          {!sample ? (
            <span className="label">Loading transition</span>
          ) : sample.action ? (
            <>
              {/* Each bar grows from the center line, right for a positive and left for a negative value, as a share */}
              {/* of `scale`. A non-finite value draws no bar and reads "No measurement". */}
              {sample.action.map((v, i) => (
                <ChartMark className="ds-actionrow" key={i}
                  reading={`Transition ${k + 1} · ${commands[i] ?? "a" + i} · ${Number.isFinite(v) ? [v, actionUnits[i]].filter(x => x != null).join(" ") : "No measurement"}`}>
                  <span className="mono label ds-clip">
                    {commands[i] ?? "a" + i}
                  </span>
                  <span className="ds-actionbar">
                    {Number.isFinite(v) && <span
                      style={{
                        left: v >= 0 ? "50%" : 50 - (50 * Math.abs(v)) / scale + "%",
                        width: (50 * Math.abs(v)) / scale + "%",
                      }}
                    />}
                  </span>
                  <span className="mono ds-num">{displayMetric(v)}</span>
                </ChartMark>
              ))}
              <span className="label">Bars are scaled to the largest |value| in this command.</span>
            </>
          ) : (
            <span className="label">This channel records measured states only; there is no commanded action.</span>
          )}
        </div>
        <div className="ds-arrow ds-faint" aria-hidden="true">
          <Icon name="arrow-right" size={22} />
        </div>
        {/* State k + 1: the observation that followed the action. */}
        <figure className="ds-pairframe">
          <FrameView
            versionId={detail.id}
            episode={episode}
            camera={camera}
            frame={k + 1}
            rows={rows}
            replayOpened={previewRun === episode.run_id}
            openReplay={() => setPreviewRun(episode.run_id)}
            label={"Next observation after transition " + (k + 1)}
          >
            <span className="ds-pill ds-tl">t = {k + 1}</span>
          </FrameView>
          <figcaption className="label">next.observation · {cameraNames[camera] ?? camera}</figcaption>
        </figure>
      </div>
      {note && <span className="label">{note}</span>}
      <div className="ds-scrubber">
        <button className="btn icon-btn bordered" aria-label="Previous transition" disabled={k <= 0} onClick={() => seek(k - 1)}>
          <Icon name="left" size={14} />
        </button>
        {/* The slider and the readout count transitions from 1; `k` stays 0-based. */}
        <input
          type="range"
          min={1}
          max={episode.sample_count}
          value={k + 1}
          aria-label="Transition"
          onChange={(e) => seek(Number(e.target.value) - 1)}
        />
        <button
          className="btn icon-btn bordered"
          aria-label="Next transition"
          disabled={k >= episode.sample_count - 1}
          onClick={() => seek(k + 1)}
        >
          <Icon name="right" size={14} />
        </button>
        <span className="mono ds-small">
          transition {k + 1}{" "}
          <span className="ds-faint">
            / {episode.sample_count} · {splitName(episode.split)}
            {sample ? " · " + seconds(sample.t_s) : ""}
          </span>
        </span>
      </div>
    </section>
  );
}
