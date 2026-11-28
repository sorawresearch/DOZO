import { useEffect, useRef, useState } from "react";
import { site } from "../site";
import { Select } from "../ui/Select";
import { VideoPlayer } from "../ui/VideoPlayer";
import { vlaRunsPath, type VlaDetail } from "./vlaApi";

/** One decoded image stays visible as the next observation arrives. Each episode owns its buffer. */
function EpisodeImage({ frame }: { frame?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, show] = useState("");
  const [delayed, markDelayed] = useState(false);
  const latest = useRef(frame);
  const read = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    let pending = false, attempted: string | undefined;
    read.current = async () => {
      if (pending) return;
      pending = true;
      try {
        // Inference can publish faster than the browser decodes. Coalesce waiting frames.
        while (!controller.signal.aborted && latest.current && attempted !== latest.current) {
          const target = attempted = latest.current;
          let image: ImageBitmap | undefined;
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(site.ui.action_timeout_ms)]);
            const response = await fetch(target, {signal});
            signal.throwIfAborted();
            if (!response.ok) {
              if ([401, 403, 404, 410].includes(response.status)) {
                if (canvas.current) canvas.current.width = 0;
                show("");
              }
              throw new Error("Frame unavailable.");
            }
            image = await createImageBitmap(await response.blob());
            signal.throwIfAborted();
            const surface = canvas.current, context = surface?.getContext("2d");
            if (!surface || !context) return;
            if (surface.width !== image.width) surface.width = image.width;
            if (surface.height !== image.height) surface.height = image.height;
            context.drawImage(image, 0, 0);
            show(target);
            markDelayed(false);
          } catch {
            if (!controller.signal.aborted) markDelayed(true);
          } finally {
            image?.close();
          }
        }
      } finally {
        pending = false;
      }
    };
    return () => controller.abort();
  }, []);
  useEffect(() => { latest.current = frame; read.current(); }, [frame]);
  return <>
    <canvas ref={canvas} aria-label="Live simulator observation" role="img" data-frame-source={visible || undefined}
      style={{display:visible ? undefined : "none"}} />
    {(delayed || !visible || !frame) && <p className="label" role="status">
      {visible ? "Last simulator observation. Waiting for the next frame."
        : delayed ? "Camera frame unavailable. Waiting for the next observation." : "Waiting for a simulator observation."}
    </p>}
  </>;
}

/** Use only the current run's native observation and published episode recordings. */
export function RolloutCamera({ run }: { run: VlaDetail }) {
  const [selectedReplay, selectReplay] = useState("");
  const report = run.benchmark;
  const active = run.state === "running" || run.state === "starting";
  const episode = report?.active_episode;
  const prefix = vlaRunsPath + "/" + run.id;
  const frame = episode?.frame_url;
  const expectedFrame = episode?.frame_sha256 &&
    [prefix, "live-frame", encodeURIComponent(episode.task_id), episode.initial_state,
      episode.step, episode.frame_sha256 + ".png"].join("/");
  const recordings = (report?.tasks ?? []).flatMap(task =>
    (task.trials ?? []).flatMap(trial => {
      const url = trial.replay && run.artifact_links[trial.replay];
      return url?.startsWith(prefix + "/files/replays/")
        ? [{ url, label: task.label + " · initial state " + trial.initial_state }]
        : [];
    })
  );
  const recording = recordings.find(item => item.url === selectedReplay) ?? recordings.at(-1);

  return (
    <figure className="tl-rollout-camera" aria-label="Rollout camera">
      <figcaption>
        <strong>{active ? "Live simulator camera" : "Episode replay"}</strong>
        {active && episode ? (
          <span className="label">{episode.label} · initial state {episode.initial_state}</span>
        ) : !active && recording && (
          recordings.length > 1 ? (
            <Select aria-label="Recorded episode" value={recording.url} onValueChange={selectReplay}>
              {recordings.map(item => <option key={item.url} value={item.url}>{item.label}</option>)}
            </Select>
          ) : <span className="label">{recording.label}</span>
        )}
      </figcaption>
      {active ? (
        <EpisodeImage key={JSON.stringify([run.id, episode?.task_id, episode?.initial_state])}
          frame={frame && frame === expectedFrame ? frame : undefined} />
      ) : recording ? (
        <VideoPlayer key={recording.url} src={recording.url} aria-label="Recorded simulator episode" muted />
      ) : (
        <p className="label" role="status">No episode replay was published for this run.
        </p>
      )}
    </figure>
  );
}
