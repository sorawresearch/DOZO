import { Select } from "../../ui/Select";
// Recorded frames for dataset episodes, shared by the Episodes, Pairs, Annotation and Augmentation views of a
// dataset version, plus the header and split bar of the Datasets pages. Episode facts come from
// GET /api/data/versions/{id}/episodes, pages of transitions from GET /api/data/versions/{id}/preview, and images
// from the run archive: per-step camera PNGs through /api/data/versions/{id}/sources/{run}/frames/{step}/{camera}
// and episode-level media through /api/runs/{run}/{frame|replay}. Frames are read from the run archive; they are not
// part of a pinned version, so every view says when a run has none.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { usePoll } from "../../data";
import { Icon } from "../../ui";
import { useResearchSettings } from "../ResearchSettings";
import {
  frameUrl,
  rememberSelection,
  resource,
  runMedia,
  versionsPath,
  type Dataset,
  type DatasetDetail,
  type Episode,
  type Sample,
} from "../api";

/**
 * How an episode's images can be shown, read from the episode index's `media` record:
 * - `steps`: one PNG per measured state and camera, addressed by step through `frameUrl`.
 * - `video`: one replay video for the whole episode, without per-frame times.
 * - `still`: a single recorded image of the run.
 * - `none`: the index says the run recorded no frames; `media.reason` says why.
 * - `unknown`: the Simulation Computer does not index media (`media` is null), so views try the run's latest frame.
 */
export type FrameKind = "steps" | "video" | "still" | "none" | "unknown";

/** Classify an episode by its richest recorded media: per-step frames, then a replay video, then a single still. */
export function frameKind(episode: Episode): FrameKind {
  const m = episode.media;
  if (!m) return "unknown";
  if (m.step_frames) return "steps";
  if (m.replay) return "video";
  if (m.still) return "still";
  return "none";
}

/**
 * The episodes of a dataset version, one per source run, with their facts, media and label status.
 *
 * Polls GET /api/data/versions/{id}/episodes?view=registry every `ui.versions_poll_ms`. While that read fails (for
 * example on a Simulation Computer without the episode index), the episodes are derived from the manifest's `sources`
 * with unknown media, duration, instruction and annotation. A failed refresh keeps the last successful index.
 *
 * @param detail The version manifest (GET …/manifest), or null/undefined while it loads. Only the fallback needs it.
 * @param revision Bump to force an immediate re-read, for example after a label save.
 * @param id The version to read. Defaults to `detail.id`; pass it to start the index read before the manifest answers.
 * @returns `episodes` (undefined until the index or the fallback is available), `indexed` (true once the index has
 *   answered; media, labels and coverage are only meaningful then) and the read `error` ("" when none).
 */
export function useEpisodes(detail: DatasetDetail | null | undefined, revision = 0, id = detail?.id) {
  const config = useResearchSettings();
  const { data, error } = usePoll<{ episodes: Episode[]; operator: boolean }>(
    // The index needs the version's id only, so it is read beside the manifest.
    id ? resource(versionsPath, id) + "/episodes?view=registry" : null,
    config.ui.versions_poll_ms,
    revision,
  );
  const fallback: Episode[] | undefined =
    detail && error
      ? detail.sources.map((s) => ({
          run_id: s.run_id,
          split: s.split,
          sample_count: s.sample_count,
          simulator: s.simulator,
          task: s.task,
          method: s.method,
          model: s.model,
          outcome: s.outcome ?? null,
          duration_s: null,
          instruction: null,
          media: null,
          annotation: null,
        }))
      : undefined;
  return { episodes: data?.episodes ?? fallback, indexed: !!data, error };
}

/**
 * Fill in the timing and language of one episode when the index left them out.
 *
 * A legacy capture keeps its episode timing and instruction only in its pinned native shard, so the registry view marks
 * it `facts_loaded: false`. For such an episode this reads GET /api/data/versions/{id}/episodes?run_id={run} once (no
 * polling) and merges the answer over the indexed episode. Any other episode is returned as it is.
 *
 * @param versionId The dataset version that holds the episode.
 * @param episode The selected episode, or undefined when there is none.
 * @returns The episode, merged with its loaded facts once they arrive. The merge is a new object, so callers must not
 *   compare it by identity with entries of the episode list.
 */
export function useEpisodeFacts(versionId: string, episode: Episode | undefined) {
  const config = useResearchSettings();
  const path = episode?.facts_loaded === false
    ? resource(versionsPath, versionId) + "/episodes?run_id=" + encodeURIComponent(episode.run_id) : null;
  const {data} = usePoll<{episodes: Episode[]}>(path, config.ui.versions_poll_ms, 0, false);
  // Merge only an answer about this run; an empty answer leaves the indexed facts.
  return episode && data?.episodes[0]?.run_id === episode.run_id ? {...episode, ...data.episodes[0]} : episode;
}

/**
 * One page of transitions from GET /api/data/versions/{id}/preview?run_id=…: `preview[i]` is transition `offset + i`
 * of the episode, and `total` is the episode's transition count.
 */
export type SampleWindow = {offset:number; total:number; preview:Sample[]};

/**
 * Fetch the page of transitions that holds the playhead, for readouts, the timeline and the replay position.
 *
 * Pages are `dataset.preview_page_size` transitions long and start at multiples of it, so scrubbing inside a page
 * reuses one read. The page is read once (no polling) and retried until it answers. Moving to another page changes
 * the URL, which aborts the read still in flight for the old page, so scrubbing or navigating away abandons it.
 *
 * @param versionId The dataset version.
 * @param runId The episode's run; undefined skips the read.
 * @param count The episode's transition count; 0 skips the read.
 * @param frame The playhead as a measured-state index. It is clamped to the last transition, so the final next state
 *   reads the last page.
 * @returns `rows` (undefined until the page answers) and the read `error` ("" when none).
 */
export function useEpisodeRows(versionId: string, runId: string | undefined, count: number, frame: number) {
  const settings = useResearchSettings();
  // The page size is a workspace default: no page is requested before it is known.
  const limit = settings.ready ? settings.dataset.preview_page_size : 0;
  const offset = Math.floor(Math.max(0, Math.min(frame, count - 1)) / limit) * limit;
  const query = new URLSearchParams({run_id:runId ?? "", offset:String(offset), limit:String(limit)});
  const path = runId && count && limit ? resource(versionsPath, versionId) + "/preview?" + query : null;
  const {data, error} = usePoll<SampleWindow>(path, settings.ui.detail_poll_ms, 0, false);
  return {rows:data ?? undefined, error};
}

/** Transition `k` of the episode when the loaded page holds it, else undefined. */
export function sampleAt(rows: SampleWindow | undefined, k: number) {
  return rows?.preview[k - rows.offset];
}

/**
 * Simulated time in seconds of measured state `k`, or null when neither neighboring transition is loaded.
 *
 * State k starts transition k. When transition k is not on the loaded page (the final next state, or the first state
 * of the next page), its time is the previous transition's start plus its `dt_s`. Each transition records both
 * endpoint times, so this also covers the next state across a page boundary.
 */
export function stateTime(rows: SampleWindow | undefined, k: number) {
  const current = sampleAt(rows, k);
  if (current) return current.t_s;
  const previous = sampleAt(rows, k - 1);
  return previous ? previous.t_s + previous.dt_s : null;
}

/**
 * One recorded image of an episode in a media box, with optional overlays (pills, the annotation editor) drawn over it.
 *
 * The source follows {@link frameKind}: a per-step camera frame, the run's replay video placed by simulated time, or
 * the run's single recorded frame. The replay video is fetched only after the operator opens it (`openReplay`); until
 * then the box shows the run's still, when there is one, under a "Load recorded frame" button. The box starts at 4:3
 * and takes the recorded image's aspect once it loads, so normalized overlay coordinates line up with the image.
 *
 * @param versionId Dataset version that serves the per-step frames.
 * @param episode The episode to show.
 * @param camera Preferred camera; falls back to the episode's first recorded camera, then `cam_high`.
 * @param frame Measured-state index to show, 0 to `sample_count`.
 * @param rows The loaded transition page, used to place the replay video in time.
 * @param onSize Called with the natural image size (pixels) each time an image or video loads.
 * @param replayOpened Whether the operator has opened the replay video.
 * @param openReplay Opens the replay video; its button shows only for a video episode not opened yet.
 * @param children Overlays, rendered only over a loaded image, never over a missing frame or a pending replay.
 * @param label Accessible name of the frame group.
 */
export function FrameView({
  versionId,
  episode,
  camera,
  frame,
  rows,
  onSize,
  replayOpened,
  openReplay,
  children,
  label,
}: {
  versionId: string;
  episode: Episode;
  camera: string;
  frame: number;
  rows?: SampleWindow;
  onSize?: (size: { w: number; h: number }) => void;
  replayOpened?: boolean;
  openReplay?: () => void;
  children?: ReactNode;
  label: string;
}) {
  const kind = frameKind(episode);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const cam = episode.media?.cameras.includes(camera) ? camera : episode.media?.cameras[0] || "cam_high";
  // `unknown` tries the run's latest frame, which the archive may not have; `none` has no source at all.
  const src =
    kind === "steps"
      ? frameUrl(versionId, episode.run_id, frame, cam)
      : kind === "video"
        ? runMedia(episode.run_id, "replay")
        : kind === "still" || kind === "unknown"
          ? runMedia(episode.run_id, "frame")
          : "";
  // A new source gets a fresh chance to load.
  useEffect(() => setFailed(""), [src]);
  // The replay has no per-frame timestamps; place it by simulated time within the episode.
  // The episode starts at its recorded start time, else at the first loaded state, and ends at start plus duration,
  // else at the final state's time. `fraction` stays null until those times are known.
  const t0 = episode.start_s ?? stateTime(rows, 0),
    tN = t0 != null && episode.duration_s != null ? t0 + episode.duration_s : stateTime(rows, episode.sample_count),
    tk = stateTime(rows, frame);
  const fraction = t0 != null && tN != null && tk != null && tN > t0
    ? Math.max(0, Math.min(1, (tk - t0) / (tN - t0))) : null;
  const seekFrame = useCallback((player: HTMLVideoElement) => {
    if (fraction !== null && Number.isFinite(player.duration)) player.currentTime = fraction * player.duration;
  }, [fraction]);
  // Seek again whenever the playhead moves; the first seek happens on loadedmetadata, once the duration is known.
  useEffect(() => { if (video.current) seekFrame(video.current); }, [seekFrame]);
  /** Record the natural size of a loaded image or video, which sets the box's aspect and is reported to `onSize`. */
  function loaded(w: number, h: number) {
    // A zero size comes from a video before its metadata or a broken image.
    if (!w || !h) return;
    // Keep the same object when the size is unchanged, so the box does not re-render.
    setSize((old) => (old && old.w === w && old.h === h ? old : { w, h }));
    onSize?.({ w, h });
  }
  // A load failure is shown like a run without frames, with the failure as the reason.
  const missing = kind === "none" || failed;
  // A video episode waits for the operator before the replay is requested.
  const awaitingReplay = kind === "video" && !replayOpened;
  return (
    <div
      className="ds-frame"
      style={{ aspectRatio: size ? size.w + " / " + size.h : "4 / 3" }}
      role="group"
      aria-label={label}
    >
      {awaitingReplay && <>
        {episode.media?.still && <img src={runMedia(episode.run_id, "frame")} alt="Episode preview" draggable={false} />}
        <button type="button" className="btn ds-load-replay" onClick={openReplay}>Load recorded frame</button>
      </>}
      {!missing && !awaitingReplay && (kind === "video" ? (
        <video
          ref={video}
          src={src}
          muted
          playsInline
          preload="metadata"
          onLoadedMetadata={({currentTarget}) => {
            loaded(currentTarget.videoWidth, currentTarget.videoHeight);
            seekFrame(currentTarget);
          }}
          onError={() => setFailed("The replay video could not be loaded.")}
        />
      ) : (
        <img
          src={src}
          alt=""
          draggable={false}
          onLoad={(e) => loaded(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
          onError={() => setFailed(kind === "steps" ? "This frame could not be loaded." : "No recorded frames for this run")}
        />
      ))}
      {missing && (
        <span className="ds-noframe">
          <Icon name="ban" size={20} />
          {failed || episode.media?.reason || "No recorded frames for this run"}
        </span>
      )}
      {!missing && !awaitingReplay && children}
    </div>
  );
}

/**
 * The caption that says how the shown image relates to the playhead: an estimated replay position, a single image,
 * or a guessed latest frame. Null for per-step frames, which match the playhead exactly, and for runs without frames.
 */
export function frameNote(episode: Episode) {
  const kind = frameKind(episode);
  if (kind === "video") return "Replay position estimated from simulated time; this channel has no per-frame timestamps.";
  if (kind === "still") return "Only one image was recorded for this run.";
  if (kind === "unknown") return "This Simulation Computer does not index recorded media; showing the run's latest frame.";
  return null;
}

/**
 * A dataset's training/validation split as a two-part bar with a label under each end. The part widths are
 * proportional to the two values (flex-grow), so any common unit works.
 *
 * @param train Training share: a count, or a percentage with `suffix="%"`.
 * @param validation Validation share in the same unit.
 * @param suffix Appended to each formatted value, for example "%". Empty by default.
 */
export function SplitBar({ train, validation, suffix = "" }: { train: number; validation: number; suffix?: string }) {
  return (
    <div className="ds-split">
      <div className="ds-splitbar" aria-hidden="true">
        <span style={{ flexGrow: train }} />
        <span style={{ flexGrow: validation }} />
      </div>
      <div className="mono label ds-splitlabels">
        <span>{train.toLocaleString() + suffix} training</span>
        <span className="ds-accent">{validation.toLocaleString() + suffix} validation</span>
      </div>
    </div>
  );
}

/**
 * Page header of the Datasets list and the dataset builder, on the shared `.page-header` layout that `PageHeader`
 * uses. Unlike `PageHeader`, `title` may be a ready-made heading node (the builder adds the dataset name under its
 * h1), and the description line under the title is a `.label` span.
 *
 * @param title Text for the h1, or a node that already contains the page's h1.
 * @param sub Description line under the title.
 * @param back Optional back button: its click handler and accessible label.
 * @param children Page tools, aligned to the right of the title.
 */
export function DataHeader({
  title,
  sub,
  back,
  children,
}: {
  title: ReactNode;
  sub?: ReactNode;
  back?: { onClick: () => void; label: string };
  children?: ReactNode;
}) {
  return (
    <header className="page-header">
      {back && (
        <button type="button" className="icon-btn bordered" onClick={back.onClick} aria-label={back.label}>
          <Icon name="left" />
        </button>
      )}
      <div className="page-title">
        {typeof title === "string" ? <h1>{title}</h1> : title}
        {sub && <span className="label ds-sub">{sub}</span>}
      </div>
      {children && <div className="page-tools ds-tools-row">{children}</div>}
    </header>
  );
}
