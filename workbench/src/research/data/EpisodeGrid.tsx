import { Select } from "../../ui/Select";
// The Episodes tab of a dataset version: every source run as a card or table row with a scrubbable frame preview,
// filters by split, outcome and label status, and the "Modalities in this version" coverage table. It reads no API
// itself: the inspector passes the manifest and the episode index (useEpisodes), and the cards load their images
// straight from the run archive. Opening an episode shows its transitions in the Pairs tab.
import { useRef, useState } from "react";
import { EmptyState, Icon, Segmented, Skeleton, type IconName } from "../../ui";
import {
  cameraNames,
  frameUrl,
  outcomeView,
  runMedia,
  seconds,
  splitName,
  taskName,
  type DatasetDetail,
  type Episode,
} from "../api";
import { ChartMark } from "../ChartReading";
import { frameKind } from "./media";
import { plural } from "../../ui/plural";

/** Episodes per page of the grid or list. */
const PAGE = 12;
/** Text and status color of each label state. An episode without a label record reads as `none`. */
const annotationView = {
  labeled: ["Labeled", "var(--success)"],
  review: ["Needs review", "var(--warn)"],
  none: ["Unlabeled", "var(--faint)"],
} as const;

/**
 * The episode browser of a dataset version.
 *
 * Filters apply in the browser to the loaded episode list and return the pager to its first page. Label status, the
 * annotation filter and the count of runs without frames need the episode index, so they are hidden or shown as "—"
 * when `indexed` is false.
 *
 * @param detail The version manifest; its schema feeds the coverage table.
 * @param episodes The version's episodes, or undefined while they load (skeleton cards are shown).
 * @param indexed Whether the episode index answered, as opposed to the manifest fallback without media or labels.
 * @param openPair Opens one run in the Pairs tab.
 */
export function EpisodeGrid({
  detail,
  episodes,
  indexed,
  openPair,
}: {
  detail: DatasetDetail;
  episodes?: Episode[];
  indexed: boolean;
  openPair: (runId: string) => void;
}) {
  const [camera, setCamera] = useState("cam_high");
  const [split, setSplit] = useState(""),
    [outcome, setOutcome] = useState(""),
    [annotation, setAnnotation] = useState(""),
    [layout, setLayout] = useState<"grid" | "list">("grid"),
    [offset, setOffset] = useState(0);
  // Offer only the known cameras that at least one episode recorded; a card without the chosen camera shows its first one.
  const cameras = Object.keys(cameraNames).filter((c) => episodes?.some((e) => e.media?.cameras.includes(c)));
  // A missing outcome becomes "", which the filter lists as "No outcome recorded".
  const outcomes = Array.from(new Set((episodes ?? []).map((e) => e.outcome ?? "")));
  const shown = (episodes ?? []).filter(
    (e) =>
      (!split || e.split === split) &&
      (!outcome || (e.outcome ?? "") === outcome) &&
      (!annotation || (e.annotation?.status ?? "none") === annotation),
  );
  const page = shown.slice(offset, offset + PAGE);
  // Only the index knows which runs lack frames; the manifest fallback has no media record.
  const noFrames = indexed ? shown.filter((e) => e.media?.reason).length : null;
  /** Wrap a filter setter so a new filter value also returns to the first page. */
  const filter = (set: (v: string) => void) => (value: string) => {
    set(value);
    setOffset(0);
  };
  return (
    <>
      <div className="ds-toolbar">
        {cameras.length > 1 && (
          <Segmented
            label="Camera"
            value={camera}
            onChange={setCamera}
            options={cameras.map((c) => [c, cameraNames[c]] as const)}
          />
        )}
        <Select className="btn ds-select" aria-label="Split" value={split} onValueChange={filter(setSplit)}>
          <option value="">Split · All</option>
          <option value="train">Training</option>
          <option value="validation">Validation</option>
        </Select>
        <Select className="btn ds-select" aria-label="Outcome" value={outcome} onValueChange={filter(setOutcome)}>
          <option value="">Outcome · All</option>
          {outcomes.map((o) => (
            <option key={o} value={o}>
              {outcomeView(o || null).text}
            </option>
          ))}
        </Select>
        {indexed && (
          <Select className="btn ds-select" aria-label="Annotation" value={annotation} onValueChange={filter(setAnnotation)}>
            <option value="">Annotation · All</option>
            <option value="none">Unlabeled</option>
            <option value="labeled">Labeled</option>
            <option value="review">Needs review</option>
          </Select>
        )}
        <span className="spacer" />
        <span className="label ds-hide-sm">Hover a card to scrub · click to open its pairs</span>
        <Segmented
          label="Layout"
          value={layout}
          onChange={setLayout}
          options={[
            ["grid", <Icon key="g" name="grid" size={14} label="Grid view" />],
            ["list", <Icon key="l" name="list" size={14} label="List view" />],
          ]}
        />
      </div>
      {!episodes && (
        <section className="ds-episodes" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="card ds-ecard">
              <Skeleton height={140} />
              <Skeleton width="60%" />
            </div>
          ))}
        </section>
      )}
      {episodes && !shown.length && <EmptyState icon="search" title="No episodes match these filters." />}
      {layout === "grid" ? (
        <section className="ds-episodes" aria-label="Episodes">
          {page.map((e) => (
            <EpisodeCard key={e.run_id} detail={detail} episode={e} camera={camera} open={() => openPair(e.run_id)} />
          ))}
        </section>
      ) : (
        <section className="card ds-table-card" aria-label="Episodes">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Episode</th>
                  <th>Outcome</th>
                  <th>Split</th>
                  <th className="num">Duration</th>
                  <th className="num">Transitions</th>
                  <th>Frames</th>
                  <th>Annotation</th>
                </tr>
              </thead>
              <tbody>
                {page.map((e) => {
                  const o = outcomeView(e.outcome);
                  const [text, color] = annotationView[e.annotation?.status ?? "none"];
                  return (
                    <tr key={e.run_id}>
                      <td>
                        <button className="text-btn mono" onClick={() => openPair(e.run_id)}>
                          {e.run_id}
                        </button>
                      </td>
                      <td className={"ds-tone-" + o.tone}>{o.text}</td>
                      <td>{splitName(e.split)}</td>
                      <td className="num mono">{seconds(e.duration_s)}</td>
                      <td className="num mono">{e.sample_count.toLocaleString()}</td>
                      <td className="label">{mediaText(e)}</td>
                      <td>
                        <span className="ds-inline" style={{ color }}>
                          <span className="dot" style={{ background: color }} />
                          {indexed ? text : "—"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <div className="ds-pager">
        <span className="mono label">
          {shown.length ? offset + 1 + "–" + Math.min(shown.length, offset + PAGE) : 0} of {plural(shown.length, "episode")}
          {noFrames ? " · " + noFrames + " without recorded frames" : ""}
        </span>
        <button className="btn" disabled={offset === 0} onClick={() => setOffset(offset - PAGE)}>
          Previous
        </button>
        <button className="btn" disabled={offset + PAGE >= shown.length} onClick={() => setOffset(offset + PAGE)}>
          Next
        </button>
      </div>
      <Modalities detail={detail} episodes={episodes} indexed={indexed} />
    </>
  );
}

/** A short description of what an episode recorded: camera count, a replay video, one image, none, or unknown without the index. */
function mediaText(e: Episode) {
  if (!e.media) return "Unknown";
  if (e.media.reason) return "No frames";
  if (e.media.cameras.length)
    return e.media.cameras.length + (e.media.cameras.length === 1 ? " camera" : " cameras");
  return e.media.replay ? "Replay video" : "1 image";
}

/**
 * One episode card: a frame preview with outcome, split, duration and media pills, then the run ID, label status,
 * instruction and transition count. The whole preview is a button that opens the episode's pairs.
 *
 * Moving a mouse or pen across the preview scrubs it: per-step frames follow the pointer, and a replay video (or, for an
 * unindexed run, a replay the archive may have) is mounted while the pointer stays over the preview and seeks to the
 * pointer's position. Touch input does not scrub, so a tap only opens the episode.
 *
 * @param detail The version manifest, whose ID addresses the per-step frames.
 * @param episode The episode to show.
 * @param camera The camera chosen above the grid; the card falls back to its first recorded camera.
 * @param open Opens the episode in the Pairs tab.
 */
function EpisodeCard({
  detail,
  episode: e,
  camera,
  open,
}: {
  detail: DatasetDetail;
  episode: Episode;
  camera: string;
  open: () => void;
}) {
  const kind = frameKind(e);
  const [step, setStep] = useState(0);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  // Pointer position across the preview, 0 to 1. A ref, so the video's loadedmetadata handler reads the latest value.
  const fraction = useRef(0);
  const cam = e.media?.cameras.includes(camera) ? camera : e.media?.cameras[0] || "cam_high";
  // Per-step frames follow the scrub position. Otherwise the run's recorded frame is the poster when the run has a
  // still or the index is unavailable; a replay-only run has no poster.
  const poster = kind === "steps" ? frameUrl(detail.id, e.run_id, step, cam)
    : !e.media || e.media.still ? runMedia(e.run_id, "frame") : undefined;
  // A failed poster hides the preview, except for a replay run, whose video can still load on hover. A per-step frame
  // that fails never sets `failed`: one missing step does not mean the run has no frames.
  const missing = kind === "none" || (failed && kind !== "video");
  const o = outcomeView(e.outcome);
  const [text, color] = annotationView[e.annotation?.status ?? "none"];
  /** Scrub the preview to the pointer's horizontal position. Touch is ignored so scrolling the grid does not scrub. */
  function scrub(event: React.PointerEvent<HTMLElement>) {
    if (event.pointerType === "touch") return;
    const box = event.currentTarget.getBoundingClientRect();
    fraction.current = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    // Steps run from 0 to sample_count; the last one is the final next state.
    if (kind === "steps") setStep(Math.round(fraction.current * e.sample_count));
    else if (kind === "video" || (kind === "unknown" && !failed)) setHover(true);
    // A mounted video seeks here; a video that is still loading applies `fraction` in its loadedmetadata handler.
    const v = video.current;
    if (v?.duration) v.currentTime = fraction.current * v.duration;
  }
  const icon: IconName = o.tone === "success" ? "ok" : o.tone === "danger" ? "fail" : "dot";
  return (
    <article className="card ds-ecard">
      <button
        className="ds-media"
        aria-label={"Open pairs of episode " + e.run_id}
        onClick={open}
        onPointerLeave={() => {
          setHover(false);
          fraction.current = 0;
          setStep(0);
        }}
        onPointerMove={missing ? undefined : scrub}
      >
        {missing ? (
          <span className="ds-noframe">
            <Icon name="ban" size={20} />
            {e.media?.reason || "No recorded frames for this run"}
          </span>
        ) : hover && (kind === "video" || kind === "unknown") ? (
          <video ref={video} src={runMedia(e.run_id, "replay")} poster={failed ? undefined : poster} muted playsInline preload="metadata"
            onLoadedMetadata={({currentTarget}) => { currentTarget.currentTime = fraction.current * currentTarget.duration; }} />
        ) : poster && !failed ? (
          <img src={poster} alt="" loading="lazy" draggable={false} onError={() => kind !== "steps" && setFailed(true)} />
        ) : (
          <span className="ds-noframe"><Icon name="play" size={20} />Replay available</span>
        )}
        <span className={"ds-pill ds-tl ds-tone-" + o.tone}>
          <Icon name={icon} size={11} stroke={2.2} />
          {o.text}
        </span>
        <span className="ds-pill ds-tr">{splitName(e.split)}</span>
        {e.duration_s != null && <span className="ds-pill ds-br">{seconds(e.duration_s)}</span>}
        <span className="ds-pill ds-bl">
          <Icon name="camera" size={11} stroke={2} />
          {kind === "steps" ? "frame " + step + " / " + e.sample_count : mediaText(e)}
        </span>
      </button>
      <div className="ds-ecard-body">
        <div className="ds-inline">
          <span className="mono ds-ecard-id">{e.run_id}</span>
          {/* Label status comes from the episode index; the manifest fallback (media null) knows no labels. */}
          {e.annotation !== undefined && e.media !== null && (
            <span className="ds-inline ds-small" style={{ color }}>
              <span className="dot" style={{ background: color, width: 6, height: 6 }} />
              {text}
            </span>
          )}
        </div>
        <span className="ds-clamp">{e.instruction ?? taskName(e.task)}</span>
        <span className="mono label">
          {plural(e.sample_count, "transition")} · {e.simulator}
        </span>
      </div>
    </article>
  );
}

/**
 * The "Modalities in this version" table: each recorded stream, its type and format, and how many of the version's
 * `run_count` episodes have it. State and action signals are pinned in the version, so they always cover every
 * episode. Camera frames, replays and stills stay in the run archive and are counted from the episode index, so those
 * rows appear only when `indexed` is true. A coverage of null means it cannot be counted and reads "—".
 *
 * @param detail The version manifest: run count, features and the channel schema (units, action features).
 * @param episodes The episode index, or undefined while it loads.
 * @param indexed Whether the episode index answered.
 */
function Modalities({ detail, episodes, indexed }: { detail: DatasetDetail; episodes?: Episode[]; indexed: boolean }) {
  const n = detail.run_count;
  const schema = typeof detail.schema === "object" ? detail.schema : {};
  const units = Array.isArray(schema.units) ? Array.from(new Set(schema.units as string[])).join(", ") : "";
  const actions = Array.isArray(schema.action_features) ? (schema.action_features as string[]) : null;
  const count = (test: (e: Episode) => boolean) => (episodes ?? []).filter(test).length;
  // Rows: icon, modality name, type, format note, episodes covered (null when it cannot be counted).
  const rows: [IconName, string, string, string, number | null][] = [];
  if (indexed) {
    for (const c of Object.keys(cameraNames))
      rows.push(["video", c, "Image sequence", "PNG per control step · run archive", count((e) => !!e.media?.cameras.includes(c))]);
    rows.push(["video", "replay", "Video", "MP4 · run archive", count((e) => !!e.media?.replay)]);
    rows.push(["image", "observation.png", "Image", "PNG · initial overhead view · run archive", count((e) => !!e.media?.still)]);
  }
  rows.push(["joint", "state", "Signal", detail.features.length + " × float · " + units + " · pinned", n]);
  if (actions) rows.push(["gripper", "action", "Signal", actions.length + " × float · command target · pinned", n]);
  // Instructions are counted only when every episode's facts are loaded; a legacy capture would otherwise count as missing.
  rows.push(["language", "instruction", "Text", "Recorded in the first observation", indexed && episodes?.every(e => e.facts_loaded !== false) ? count((e) => !!e.instruction) : null]);
  rows.push(["edit", "annotations", "Labels", "outcome · quality · segments · boxes", indexed ? count((e) => !!e.annotation) : null]);
  // Hide streams no episode recorded, but always list state, instruction and annotations so their absence shows.
  const visible = rows.filter((r) => r[4] !== 0 || ["state", "instruction", "annotations"].includes(r[1]));
  return (
    <section className="card ds-table-card" aria-labelledby="modalities-title">
      <div className="card-head">
        <h2 id="modalities-title">Modalities in this version</h2>
        <span className="label">
          What each episode recorded, and what is missing. Frames and videos stay in the run archive; they are not pinned.
        </span>
      </div>
      {!indexed && (
        <div className="ds-pad-x ds-pad-b">
          <span className="label">This Simulation Computer does not index recorded media, so camera coverage is unavailable.</span>
        </div>
      )}
      <div className="table-scroll">
        <table className="data-table ds-modalities">
          <thead>
            <tr>
              <th>Modality</th>
              <th>Type</th>
              <th>Format</th>
              <th>Coverage</th>
              <th className="num">Episodes</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(([icon, name, type, format, have]) => (
              <tr key={name}>
                <td>
                  <span className="ds-inline">
                    <Icon name={icon} size={15} className="ds-faint" />
                    <span className="mono">{name}</span>
                  </span>
                </td>
                <td className="ds-muted">{type}</td>
                <td className="mono label">{format}</td>
                <td>
                  <ChartMark className="progress ds-coverage" reading={name + " · " + (have == null ? "Coverage unavailable"
                    : `${have} of ${n} episodes recorded · ${n - have} missing`)}>
                    <span
                      style={{
                        width: have == null || !n ? 0 : (100 * have) / n + "%",
                        background: have === n ? "var(--text)" : "var(--warn)",
                      }}
                    />
                  </ChartMark>
                </td>
                <td className={"num mono" + (have != null && have < n ? " ds-warn" : "")}>
                  {have == null ? "—" : have + " / " + n}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
