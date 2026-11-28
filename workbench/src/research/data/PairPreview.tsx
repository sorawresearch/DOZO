import { Select } from "../../ui/Select";
// One training sample: observation and instruction in, action out, then the next observation.
import { useState } from "react";
import { Banner, Icon, Segmented } from "../../ui";
import {
  cameraNames,
  displayMetric,
  recordHref,
  seconds,
  splitName,
  taskName,
  type DatasetDetail,
  type Episode,
} from "../api";
import { FrameView, frameKind, frameNote, sampleAt, useEpisodeFacts, useEpisodeRows } from "./media";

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
  const [previewRun, setPreviewRun] = useState("");
  function seek(index: number) {
    if (episode) setPreviewRun(episode.run_id);
    setIndex(index);
  }
  const [camera, setCamera] = useState("cam_high");
  const k = Math.min(index, (episode?.sample_count ?? 1) - 1);
  const { rows, error } = useEpisodeRows(detail.id, episode?.run_id, episode?.sample_count ?? 0, k);
  if (!episode) return null;
  const sample = sampleAt(rows, k);
  const schema = typeof detail.schema === "object" ? detail.schema : {};
  const units = (Array.isArray(schema.units) ? schema.units : []) as string[];
  const commands = (Array.isArray(schema.action_features) ? schema.action_features : []) as string[];
  const cameras = episode.media?.cameras ?? [];
  const wrist = cameras.find((c) => c !== camera && c !== "cam_high") ?? null;
  const scale = sample?.action ? Math.max(1e-9, ...sample.action.map(Math.abs)) : 1;
  const note = frameNote(episode);
  return (
    <section className="card ds-pad ds-pair" aria-label="Pair preview">
      <div className="ds-toolbar">
        <h2 className="h2">Pair preview</h2>
        <span className="label ds-grow">
          What one training sample looks like: observation and instruction in, action out, then the frame that followed.
        </span>
        <a className="btn" href={recordHref("augmentation", { version: detail.id })} target="_top">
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
                {e.run_id} · {e.sample_count} transitions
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
              {sample.action.map((v, i) => (
                <div className="ds-actionrow" key={i}>
                  <span className="mono label ds-clip" title={commands[i]}>
                    {commands[i] ?? "a" + i}
                  </span>
                  <span className="ds-actionbar">
                    <span
                      style={{
                        left: v >= 0 ? "50%" : 50 - (50 * Math.abs(v)) / scale + "%",
                        width: (50 * Math.abs(v)) / scale + "%",
                      }}
                    />
                  </span>
                  <span className="mono ds-num">{displayMetric(v)}</span>
                </div>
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
