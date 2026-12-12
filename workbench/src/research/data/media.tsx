import { Select } from "../../ui/Select";
// Recorded frames for dataset episodes. Frames are read from the run archive; they are not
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

export type FrameKind = "steps" | "video" | "still" | "none" | "unknown";

export function frameKind(episode: Episode): FrameKind {
  const m = episode.media;
  if (!m) return "unknown";
  if (m.step_frames) return "steps";
  if (m.replay) return "video";
  if (m.still) return "still";
  return "none";
}

/** Per-source facts and media. Hosts without the episode index fall back to the manifest. */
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

/** A legacy capture may only have episode timing and language in its pinned native shard. */
export function useEpisodeFacts(versionId: string, episode: Episode | undefined) {
  const config = useResearchSettings();
  const path = episode?.facts_loaded === false
    ? resource(versionsPath, versionId) + "/episodes?run_id=" + encodeURIComponent(episode.run_id) : null;
  const {data} = usePoll<{episodes: Episode[]}>(path, config.ui.versions_poll_ms, 0, false);
  return episode && data?.episodes[0]?.run_id === episode.run_id ? {...episode, ...data.episodes[0]} : episode;
}

export type SampleWindow = {offset:number; total:number; preview:Sample[]};

/** Fetch one page around the playhead. Abandon an unneeded page when scrubbing or navigating away. */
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

export function sampleAt(rows: SampleWindow | undefined, k: number) {
  return rows?.preview[k - rows.offset];
}

/** Each transition records both endpoint times, including the next state across a page boundary. */
export function stateTime(rows: SampleWindow | undefined, k: number) {
  const current = sampleAt(rows, k);
  if (current) return current.t_s;
  const previous = sampleAt(rows, k - 1);
  return previous ? previous.t_s + previous.dt_s : null;
}

/** Media box with an optional overlay. Its aspect follows the recorded image once loaded. */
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
  const src =
    kind === "steps"
      ? frameUrl(versionId, episode.run_id, frame, cam)
      : kind === "video"
        ? runMedia(episode.run_id, "replay")
        : kind === "still" || kind === "unknown"
          ? runMedia(episode.run_id, "frame")
          : "";
  useEffect(() => setFailed(""), [src]);
  // The replay has no per-frame timestamps; place it by simulated time within the episode.
  const t0 = episode.start_s ?? stateTime(rows, 0),
    tN = t0 != null && episode.duration_s != null ? t0 + episode.duration_s : stateTime(rows, episode.sample_count),
    tk = stateTime(rows, frame);
  const fraction = t0 != null && tN != null && tk != null && tN > t0
    ? Math.max(0, Math.min(1, (tk - t0) / (tN - t0))) : null;
  const seekFrame = useCallback((player: HTMLVideoElement) => {
    if (fraction !== null && Number.isFinite(player.duration)) player.currentTime = fraction * player.duration;
  }, [fraction]);
  useEffect(() => { if (video.current) seekFrame(video.current); }, [seekFrame]);
  function loaded(w: number, h: number) {
    if (!w || !h) return;
    setSize((old) => (old && old.w === w && old.h === h ? old : { w, h }));
    onSize?.({ w, h });
  }
  const missing = kind === "none" || failed;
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

export function frameNote(episode: Episode) {
  const kind = frameKind(episode);
  if (kind === "video") return "Replay position estimated from simulated time; this channel has no per-frame timestamps.";
  if (kind === "still") return "Only one image was recorded for this run.";
  if (kind === "unknown") return "This host does not index recorded media; showing the run's latest frame.";
  return null;
}

/** The latest version, or the one named by ?version=. Used by annotation and augmentation. */
export function useVersionChoice(page: "annotation" | "augmentation") {
  const config = useResearchSettings();
  const { data, error } = usePoll<{ operator: boolean; versions: Dataset[] }>(versionsPath, config.ui.versions_poll_ms);
  const [chosen, setChosen] = useState(() => new URLSearchParams(location.search).get("version") || "");
  const versions = data?.versions ?? [];
  const version = versions.find((v) => v.id === chosen) ?? (chosen ? undefined : versions[0]);
  // A publication in another tab must not retarget the mounted editor on the next poll.
  useEffect(() => {
    if (!chosen && version) {
      setChosen(version.id);
      rememberSelection(page, version.id);
    }
  }, [chosen, version?.id, page]);
  function select(id: string) {
    setChosen(id);
    rememberSelection(page, id);
  }
  // A linked version is read at once. The list confirms it, or names the newest version when there is no link.
  return { data, error, versions, version, select, missing: !!data && !!chosen && !version,
    id: version?.id ?? (data ? "" : chosen), pending: !data && !error };
}

export function VersionPicker({
  versions,
  value,
  onChange,
}: {
  versions: Dataset[];
  value?: string;
  onChange: (id: string) => void;
}) {
  return (
    <label className="ds-picker">
      <span className="sr-only">Dataset version</span>
      <Select className="input" value={value ?? ""} onValueChange={onChange}>
        {!value && <option value="">Choose a version</option>}
        {versions.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name} · v{v.version}
          </option>
        ))}
      </Select>
    </label>
  );
}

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

/** Page header with the description under the title, as in the data prototypes. */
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
