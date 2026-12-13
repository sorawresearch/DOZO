import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import { SuggestionInput } from "../ui/SuggestionInput";
// Label episodes of a dataset version. Source: design/prototype/Annotate.dc.html.
// The Annotation tab of the dataset inspector: a queue of the version's episodes (To do, Review, Done) beside an
// editor with the frame canvas for boxes and keypoints, a timeline of subtask segments and box keyframes, and the
// episode-level labels (instruction, outcome, quality, tags and a note).
// Reads the manifest (GET /api/data/versions/{id}/manifest), the episode index (useEpisodes), the label list with its
// schema (GET …/annotations) and one episode's label record (GET …/annotations/{run}). Workspace editors save with
// PUT …/annotations/{run}, sending the revision they loaded; the server refuses a write over a newer revision.
// Labels are working data of the version and are frozen into the next dataset version created from it.
import { useCallback, useEffect, useRef, useState } from "react";
import { usePoll } from "../data";
import { readSnapshot } from "../responseCache";
import { Banner, Dialog, Icon, Segmented, Skeleton, Time, useToast, type IconName } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { useResearchSettings } from "./ResearchSettings";
import {
  cameraNames,
  channelStrings,
  outcomeView,
  put,
  resource,
  runMedia,
  frameUrl,
  seconds,
  taskName,
  versionsPath,
  type Box,
  type Dataset,
  type DatasetDetail,
  type Episode,
  type Label,
  type LabelRecord,
  type LabelSchema,
  type LabelStatus,
} from "./api";
import { FrameEditor, shownBoxes, type Selection, type Tool } from "./data/FrameEditor";
import { Timeline } from "./data/Timeline";
import { FrameView, frameKind, frameNote, stateTime, sampleAt, useEpisodeFacts, useEpisodeRows, useEpisodes } from "./data/media";
import "./data/data.css";
import { plural } from "../ui/plural";

/** The draft of an episode that has no saved labels yet. */
const blank: Label = { instruction: null, outcome: null, quality: null, tags: [], note: null, segments: [], boxes: [], points: [] };
/** Queue tabs: `todo` has no label record, `review` is flagged for review, `done` is labeled. */
type Queue = "todo" | "review" | "done";
/**
 * GET /api/data/versions/{id}/annotations: whether the caller may save (`operator`), the label schema with its
 * suggestions and limits, and the status and revision of every labeled episode. Unlabeled episodes are absent.
 */
type Listing = { operator: boolean; schema: LabelSchema; items: { run_id: string; status: LabelStatus; revision: string }[] };

/**
 * The Annotation tab of a dataset version. `onDirty` lets the version view ask before it leaves unsaved labels.
 *
 * Only one episode is edited at a time. Changing the episode or the queue with unsaved labels asks first, and the
 * shared navigation guard covers leaving the page, the account or the workspace.
 *
 * @param version The dataset version whose episodes are labeled.
 * @param onDirty Called with true while an episode has unsaved labels, and with false on unmount.
 */
export default function AnnotationWorkspace({ version, onDirty }: { version: Dataset; onDirty: (dirty: boolean) => void }) {
  const config = useResearchSettings();
  // Bumped after each save or skip so the episode index and the label list re-read at once.
  const [refresh, setRefresh] = useState(0);
  // A version's manifest is immutable, so it is read once rather than polled.
  const { data: detail, error: detailError } = usePoll<DatasetDetail>(
    resource(versionsPath, version.id) + "/manifest", config.ui.detail_poll_ms, 0, false,
  );
  const { episodes, indexed } = useEpisodes(detail, refresh, version.id);
  // Polled, so labels saved by another editor move episodes between the queues.
  const listing = usePoll<Listing>(resource(versionsPath, version.id) + "/annotations", config.ui.versions_poll_ms, refresh);
  const [queue, setQueue] = useState<Queue>("todo");
  // The episode the operator picked; null opens the first episode of the queue.
  const [runId, setRunId] = useState<string | null>(null);
  // The run whose labels have unsaved edits, or null. Only one episode is edited at a time.
  const [dirtyRun, setDirtyRun] = useState<string | null>(null);
  useDraftNavigationGuard(!!dirtyRun, "Discard unsaved labels?");
  useEffect(() => {
    onDirty(!!dirtyRun);
    return () => onDirty(false);
  }, [dirtyRun, onDirty]);
  // Queue membership follows the label list, not the episode index, so it updates on every list poll.
  const status = new Map(listing.data?.items.map((i) => [i.run_id, i.status]));
  const inQueue = (e: Episode, q: Queue) => {
    const s = status.get(e.run_id);
    return q === "todo" ? !s : q === "review" ? s === "review" : s === "labeled";
  };
  const counts = { todo: 0, review: 0, done: 0 };
  for (const e of episodes ?? []) for (const q of ["todo", "review", "done"] as Queue[]) if (inQueue(e, q)) counts[q]++;
  const list = (episodes ?? []).filter((e) => inQueue(e, queue));
  // Keep an in-progress edit attached to its actual episode if a peer changes the queue.
  const current = useEpisodeFacts(version?.id ?? "", episodes?.find((e) => e.run_id === dirtyRun) ?? list.find((e) => e.run_id === runId) ?? list[0]);
  const { ask, prompt } = useWorkbenchPrompt();
  /** Resolve true when nothing is unsaved, or when the operator agrees to discard the unsaved labels of `dirtyRun`. */
  async function confirmLeave() {
    return !dirtyRun || !!await ask({ title: "Discard unsaved labels?", description: dirtyRun, action: "Discard changes" });
  }
  /** Open another episode from the queue, after confirming that unsaved labels may be discarded. */
  async function choose(id: string) {
    if (id !== current?.run_id && await confirmLeave()) {
      setDirtyRun(null);
      setRunId(id);
    }
  }
  const [schemaOpen, setSchemaOpen] = useState(false);
  // Saving needs the label list's `operator` flag; while the list is missing or failed, the editor is read-only.
  const operator = !!listing.data?.operator;
  const total = detail?.run_count ?? 0;
  return (
    <section className="ds-tab-panel" aria-label="Annotation">
      {prompt}
      <div className="ds-tab-bar">
        <span className="label">Labels are saved with the next dataset version.</span>
        {detail && listing.data && (
          <div className="ds-progress" aria-label="Labeling progress">
            <div className="mono label ds-meter-row">
              <span>
                {counts.done + counts.review} / {total} labeled
              </span>
              {counts.review > 0 && <span className="ds-warn">{counts.review} need review</span>}
            </div>
            <div className="ds-stack" aria-hidden="true">
              <span style={{ flexGrow: counts.done, background: "var(--text)" }} />
              <span style={{ flexGrow: counts.review, background: "var(--warn)" }} />
              <span style={{ flexGrow: counts.todo }} />
            </div>
          </div>
        )}
        <button className="btn" disabled={!listing.data} onClick={() => setSchemaOpen(true)}>
          <Icon name="sliders" size={14} />
          Label schema
        </button>
        {listing.data && (
          <a className="btn" href={resource(versionsPath, version.id) + "/annotations/export"} download>
            <Icon name="download" size={14} />
            Export labels
          </a>
        )}
      </div>
      {detailError && <Banner tone="danger">{detailError}</Banner>}
      {listing.error && (
        <Banner tone="warn">
          Labels are unavailable: {listing.error}. This Simulation Computer may not serve annotations yet.
        </Banner>
      )}
      {listing.data && !operator && (
        <Banner tone="neutral" icon="lock">
          Read-only access. Workspace editors can save labels.
        </Banner>
      )}
      {(!detail || !episodes || (!listing.data && !listing.error)) && !detailError && (
        <div className="ds-annotate" aria-busy="true">
          <aside className="card ds-queue" aria-label="Episode queue">
            <Segmented label="Queue" value={queue} onChange={setQueue} options={[["todo", "To do"], ["review", "Review"], ["done", "Done"]]} />
            <div className="ds-queue-list ds-pad">
              <LoadingState label="Loading episodes…" />
            </div>
          </aside>
          <div className="card ds-pad">
            <Skeleton height={240} />
          </div>
        </div>
      )}
      {/* Wait for the label list: it decides which episode opens first, and switching after
          the editor mounted would drop edits already made. */}
      {detail && episodes && (listing.data || listing.error) && (
        <div className="ds-annotate">
          <aside className="card ds-queue" aria-label="Episode queue">
            <Segmented
              label="Queue"
              value={queue}
              onChange={async (next) => {
                if (next !== queue && await confirmLeave()) {
                  setDirtyRun(null);
                  setRunId(null);
                  setQueue(next);
                }
              }}
              options={[
                ["todo", <span key="t">To do <span className="mono label">{counts.todo}</span></span>],
                ["review", <span key="r">Review <span className="mono label">{counts.review}</span></span>],
                ["done", <span key="d">Done <span className="mono label">{counts.done}</span></span>],
              ]}
            />
            <div className="ds-queue-list">
              {list.map((e) => (
                <QueueItem key={e.run_id} versionId={detail.id} episode={e} status={status.get(e.run_id)} active={e.run_id === current?.run_id} onClick={() => choose(e.run_id)} />
              ))}
              {!list.length && <span className="label ds-pad">No episodes in this queue.</span>}
            </div>
          </aside>
          {/* Keyed by version and run, so another episode starts with a fresh draft, playhead and label record. */}
          {current && <Editor
            key={detail.id + "/" + current.run_id}
            detail={detail}
            episode={current}
            schema={listing.data?.schema}
            canSave={operator}
            labelsAvailable={!!listing.data}
            indexed={indexed}
            setDirtyRun={setDirtyRun}
            confirmLeave={confirmLeave}
            onSaved={(next) => {
              setDirtyRun(null);
              setRefresh((n) => n + 1);
              // "Next" opens the queue's next episode after this one in index order, wrapping to the first. The
              // `indexOf(current)` lookup expects `current` to be the index's own object (see useEpisodeFacts).
              const order = list.filter((e) => e.run_id !== current.run_id);
              if (next) {
                const after = order.find((e) => episodes!.indexOf(e) > episodes!.indexOf(current)) ?? order[0];
                if (after) setRunId(after.run_id);
              }
            }}
          />}
        </div>
      )}
      <Dialog open={schemaOpen} onClose={() => setSchemaOpen(false)} title="Label schema" icon="sliders" wide>
        {listing.data && <SchemaView schema={listing.data.schema} />}
      </Dialog>
    </section>
  );
}

/**
 * One episode in the queue: a thumbnail, the run ID and its label status. An open episode without labels reads
 * "In progress".
 *
 * @param versionId The dataset version, which addresses per-step frames.
 * @param episode The episode to list.
 * @param status Its label status from the label list; undefined when unlabeled.
 * @param active Whether this episode is open in the editor (sets `aria-current`).
 * @param onClick Opens the episode, after the caller confirms unsaved labels may be discarded.
 */
function QueueItem({ versionId, episode, status, active, onClick }: { versionId: string; episode: Episode; status?: LabelStatus; active: boolean; onClick: () => void }) {
  const kind = frameKind(episode);
  const [failed, setFailed] = useState(false);
  const text = status === "review" ? "Needs review" : status === "labeled" ? "Labeled" : "Unlabeled";
  const color = status === "review" ? "var(--warn)" : status === "labeled" ? "var(--success)" : active ? "var(--accent)" : "var(--faint)";
  // The thumbnail is the first step of the first camera, or the run's recorded frame; a failed load leaves the
  // striped placeholder.
  const src = kind === "steps" ? frameUrl(versionId, episode.run_id, 0, episode.media!.cameras[0]) : runMedia(episode.run_id, "frame");
  return (
    <button className="ds-qitem" aria-current={active ? "true" : undefined} onClick={onClick}>
      <span className="ds-qthumb">{kind !== "none" && !failed && <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} />}</span>
      <span className="ds-qtext">
        <span className="mono ds-small ds-clip">{episode.run_id}</span>
        <span className="ds-inline ds-xsmall" style={{ color }}>
          <span className="dot" style={{ background: color, width: 6, height: 6 }} />
          {active && !status ? "In progress" : text}
          {kind === "none" ? " · no frames" : ""}
        </span>
      </span>
    </button>
  );
}

/** Canvas tools: tool ID, icon, name and keyboard shortcut. The shortcut letters are handled in the editor's key listener. */
const tools: [Tool, IconName, string, string][] = [
  ["select", "crosshair", "Select", "V"],
  ["box", "bbox", "Box", "B"],
  ["point", "target", "Keypoint", "P"],
];
/** The usage hint shown beside the tool buttons for the active tool. */
const hints: Record<Tool, string> = {
  select: "click a box or keypoint · drag to move · drag a corner to resize · Alt+arrows nudge · Delete removes",
  box: "drag on the frame · held forward until the next keyframe",
  point: "click on the frame to place a keypoint on this frame",
};

/**
 * The label editor for one episode: the frame canvas, playback controls, the timeline and the label form.
 *
 * Frames are measured states 0 to `sample_count`; the last frame is the final next state. Boxes are keyframes held
 * until the same object's next keyframe, and keypoints belong to the frame they were placed on; both are normalized
 * to the frame (0 to 1, rounded to 1e-5). The draft is local until a save. Every change goes through `setDraft`,
 * which ignores edits while saving is not allowed, before the label record has loaded, and during a save.
 *
 * Keyboard: ←/→ step a frame (Shift: 10), Space plays, V/B/P pick a tool, S splits a segment, K keyframes a box,
 * Delete or Backspace removes the selection, and ⌘/Ctrl+Enter saves and opens the next episode.
 *
 * @param detail The version manifest (features and units feed the timeline signals).
 * @param episode The episode to label, with its facts loaded.
 * @param schema The label schema and limits; undefined when the label list is unavailable.
 * @param canSave Whether the caller may save labels (the label list's `operator`).
 * @param labelsAvailable Whether the label list loaded; without it the canvas is read-only.
 * @param indexed Whether the Simulation Computer indexes recorded media.
 * @param setDirtyRun Marks this run as having unsaved labels, or clears the mark with null.
 * @param confirmLeave Asks before discarding unsaved labels; resolves true when leaving is fine.
 * @param onSaved Called after a save or a skip; `next` asks the workspace to open the next episode of the queue.
 */
function Editor({
  detail,
  episode,
  schema,
  canSave,
  labelsAvailable,
  indexed,
  setDirtyRun,
  confirmLeave,
  onSaved,
}: {
  detail: DatasetDetail;
  episode: Episode;
  schema?: LabelSchema;
  canSave: boolean;
  labelsAvailable: boolean;
  indexed: boolean;
  setDirtyRun: (run: string | null) => void;
  confirmLeave: () => Promise<boolean>;
  onSaved: (next: boolean) => void;
}) {
  const config = useResearchSettings();
  const toast = useToast();
  const url = resource(versionsPath, detail.id) + "/annotations/" + encodeURIComponent(episode.run_id);
  const [record, setRecord] = useState<LabelRecord | null>(null);
  const [loadError, setLoadError] = useState("");
  const [draft, setDraftState] = useState<Label>(blank);
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [replayOpened, openReplay] = useState(false);
  const [tool, setTool] = useState<Tool>("box");
  const [camera, setCamera] = useState(episode.media?.cameras[0] ?? "cam_high");
  const [objectLabel, setObjectLabel] = useState(schema?.object_labels[0] ?? "object");
  const [selection, select] = useState<Selection>(null);
  const [segment, setSegment] = useState<number | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [newTag, setNewTag] = useState("");
  // Frames are measured states, one more than the transitions: the last frame is the final next state.
  const frames = episode.sample_count + 1;
  const { rows } = useEpisodeRows(detail.id, episode.run_id, episode.sample_count, frame);
  // Read this run's label record once, through the shared response cache. A read aborted by unmounting (the editor
  // is keyed by run) must not apply its answer or its error.
  useEffect(() => {
    const controller = new AbortController();
    readSnapshot<LabelRecord>(url, controller.signal).then(rec => {
      if (!controller.signal.aborted) {
        setRecord(rec);
        setDraftState(rec.label ?? blank);
      }
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : String(error));
    });
    return () => controller.abort();
  }, [url]);
  /**
   * Apply one edit to the draft and mark this run as having unsaved labels. Edits are ignored for a read-only caller,
   * before the label record has loaded (or when it failed to load) and while a save is in flight.
   */
  const setDraft = useCallback(
    (change: (d: Label) => Label) => {
      if (!canSave || !record || busy) return;
      setDirtyRun(episode.run_id);
      setDraftState(change);
    },
    [setDirtyRun, episode.run_id, canSave, record, busy],
  );
  // Object labels used in this draft, in first-use order.
  const objects = Array.from(new Set([...draft.boxes.map((b) => b[5]), ...draft.points.map((p) => p[3])]));
  // Object colors take the data series in a stable order: the schema's object labels first, then labels found only in
  // this draft. The six series repeat for a seventh object.
  const palette = Array.from(new Set([...(schema?.object_labels ?? []), ...objects]));
  const colors = (label: string) => `var(--series-${(Math.max(0, palette.indexOf(label)) % 6) + 1})`;
  /** Move the playhead to frame `f`, clamped to the episode. Moving counts as asking for the replay video. */
  const go = useCallback((f: number) => {
    openReplay(true);
    setFrame(Math.min(frames - 1, Math.max(0, f)));
  }, [frames]);
  /** Start or pause playback; playing also opens the replay video. */
  function togglePlayback() {
    openReplay(true);
    setPlaying(p => !p);
  }

  /**
   * Write `label`'s keyframe at the current frame, replacing a keyframe of that object already here. Coordinates are
   * rounded to 1e-5, the box is clipped at the frame's right and bottom edges, and keyframes stay sorted by frame.
   */
  function setBox(label: string, [x, y, w, h]: [number, number, number, number]) {
    const r = (v: number) => Math.round(v * 1e5) / 1e5;
    setDraft((d) => ({
      ...d,
      boxes: [...d.boxes.filter((b) => !(b[0] === frame && b[5] === label)), [frame, r(x), r(y), r(Math.min(w, 1 - x)), r(Math.min(h, 1 - y)), label] as Box].sort(
        (a, b) => a[0] - b[0],
      ),
    }));
  }
  /**
   * K: turn the box held at this frame (of the selected box's object, else of the current object label) into a
   * keyframe here, so later edits start from it. A toast explains when there is no box or it already is a keyframe.
   */
  function keyframe() {
    const label = selection?.kind === "box" ? selection.label : objectLabel;
    const held = shownBoxes(draft.boxes, frame).find((b) => b.label === label);
    if (!held) return toast({ tone: "warn", title: "No box to keyframe", body: "Draw a box for " + label + " first." });
    if (held.key) return toast({ title: "Already a keyframe", body: label + " has a keyframe at frame " + frame + "." });
    setBox(label, [held.x, held.y, held.w, held.h]);
  }
  /**
   * S at the playhead. Inside a segment, split it in two with the same label and select the second part. Elsewhere,
   * start a segment here that runs to the next segment's start (or the last frame), labeled with the first schema
   * label not used yet, else "segment". Nothing happens at an existing segment start or on the last frame.
   */
  function splitSegment() {
    setDraft((d) => {
      const segs = d.segments;
      const i = segs.findIndex(([s, e]) => s < frame && frame < e);
      if (i >= 0) {
        const [s, e, name] = segs[i];
        setSegment(i + 1);
        return { ...d, segments: [...segs.slice(0, i), [s, frame, name], [frame, e, name], ...segs.slice(i + 1)] };
      }
      if (segs.some(([s]) => s === frame) || frame >= frames - 1) return d;
      const end = Math.min(frames - 1, ...segs.filter(([s]) => s > frame).map(([s]) => s));
      const used = new Set(segs.map((s) => s[2]));
      const name = schema?.segment_labels.find((l) => !used.has(l)) ?? "segment";
      const next = [...segs, [frame, end, name] as [number, number, string]].sort((a, b) => a[0] - b[0]);
      setSegment(next.findIndex((s) => s[0] === frame));
      return { ...d, segments: next };
    });
  }
  /**
   * Delete the selection and clear it. For a box this removes only a keyframe at the current frame: a box held from an
   * earlier keyframe stays. A keypoint is removed by its index in the draft.
   */
  function removeSelection() {
    if (selection?.kind === "box")
      setDraft((d) => ({ ...d, boxes: d.boxes.filter((b) => !(b[0] === frame && b[5] === selection.label)) }));
    else if (selection?.kind === "point") setDraft((d) => ({ ...d, points: d.points.filter((_, i) => i !== selection.index) }));
    select(null);
  }
  /**
   * Save the draft as `status` with PUT /api/data/versions/{id}/annotations/{run}, sending the revision it was loaded
   * at (null for an episode without labels) and the workspace defaults' revision. On success the saved record replaces
   * the draft, a toast confirms, and `onSaved(next)` clears the dirty mark and re-reads the lists. On failure, such as
   * labels another editor saved in the meantime, the draft stays and a toast shows the server's message.
   */
  async function save(status: LabelStatus, next: boolean) {
    if (!canSave || !record || busy) return;
    setBusy(true);
    try {
      const saved = await put<LabelRecord>(url, { label: draft, status, revision: record?.revision ?? null }, config.revision);
      setRecord(saved);
      setDraftState(saved.label ?? blank);
      toast({ tone: "success", title: status === "review" ? "Flagged for review" : "Labels saved", body: episode.run_id });
      onSaved(next);
    } catch (e) {
      toast({ tone: "danger", title: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }
  const needsReplay = frameKind(episode) === "video";
  // Playback follows simulated time, at least 80 ms per frame so images can load.
  // A replay episode waits until its video reports a size (metadata loaded); playback stops on the last frame.
  useEffect(() => {
    if (!playing || (needsReplay && !natural)) return;
    const dt = sampleAt(rows, Math.min(frame, episode.sample_count - 1))?.dt_s ?? 0.1;
    const timer = window.setTimeout(() => (frame >= frames - 1 ? setPlaying(false) : setFrame(frame + 1)), Math.max(80, dt * 1000));
    return () => window.clearTimeout(timer);
  }, [playing, frame, frames, rows, natural, needsReplay]);
  // The window key listener below is installed once and calls the latest handler through this ref, so shortcuts
  // always see the current frame, draft and selection.
  const handlers = useRef<(e: KeyboardEvent) => void>(() => {});
  handlers.current = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    // Keys inside a dialog (the label schema, a prompt) belong to it.
    if (target.closest("dialog")) return;
    const typing = target.closest("input, textarea, [role=combobox], [role=listbox], [contenteditable]");
    // ⌘/Ctrl+Enter saves and moves on, even from a text field.
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      return save("labeled", true);
    }
    // Other shortcuts yield to text entry, modified keys and keys a control already handled (the canvas takes
    // Alt+arrows).
    if (typing || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    const k = e.key.toLowerCase();
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      go(frame + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 10 : 1));
    } else if (e.key === " " && !target.closest("button, a")) { // Space on a button or link keeps its own activation.
      e.preventDefault();
      togglePlayback();
    } else if (k === "b") setTool("box");
    else if (k === "v") setTool("select");
    else if (k === "p") setTool("point");
    else if (k === "s") splitSegment();
    else if (k === "k") keyframe();
    else if ((e.key === "Delete" || e.key === "Backspace") && selection) {
      e.preventDefault();
      removeSelection();
    }
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => handlers.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  // Every hook runs above this return. A failed record read still shows the editor, read-only, with its error.
  if (!record && !loadError) return <div className="card ds-pad" role="status">Loading episode labels…</div>;
  const outcome = outcomeView(episode.outcome);
  const note = frameNote(episode);
  const t = stateTime(rows, frame);
  const cameras = episode.media?.cameras ?? [];
  // Tag chips: the schema's suggestions plus any tag already on this episode.
  const tagChoices = Array.from(new Set([...(schema?.tags ?? []), ...draft.tags]));
  const keyCount = (label: string) => draft.boxes.filter((b) => b[5] === label).length;
  return (
    <>
      <div className="ds-annotate-main">
        <section className="card ds-pad ds-stage" aria-label={"Episode " + episode.run_id}>
          <div className="ds-toolbar">
            <div role="toolbar" aria-label="Annotation tools" className="ds-tools">
              {tools.map(([id, icon, name, key]) => (
                <button key={id} className="ds-tool" aria-label={`${name} (${key})`} aria-pressed={tool === id} onClick={() => setTool(id)}>
                  <Icon name={icon} size={18} />
                </button>
              ))}
              <button className="ds-tool" aria-label="Split segment at playhead (S)" onClick={splitSegment}>
                <Icon name="split" size={18} />
              </button>
              <button className="ds-tool" aria-label="Keyframe the selected box here (K)" onClick={keyframe}>
                <Icon name="checkpoint" size={18} />
              </button>
            </div>
            <label className="ds-objectlabel">
              <span className="label">Object</span>
              <SuggestionInput
                className="input" aria-label="Object" suggestions={palette}
                value={objectLabel}
                maxLength={schema?.limits.label ?? 40}
                onValueChange={setObjectLabel}
              />
            </label>
            <span className="label ds-grow ds-hide-sm">
              {tools.find((x) => x[0] === tool)![2]} <span className="kbd">{tools.find((x) => x[0] === tool)![3]}</span> · {hints[tool]}
            </span>
            {cameras.length > 1 && (
              <Segmented label="Camera" value={camera} onChange={setCamera} options={cameras.map((c) => [c, cameraNames[c] ?? c] as const)} />
            )}
          </div>
          <FrameView
            versionId={detail.id}
            episode={episode}
            camera={camera}
            frame={frame}
            rows={rows}
            label={`Episode ${episode.run_id}, frame ${frame} of ${frames - 1}`}
            replayOpened={replayOpened}
            openReplay={() => openReplay(true)}
            onSize={setNatural}
          >
            <FrameEditor
              tool={tool}
              boxes={draft.boxes}
              points={draft.points}
              frame={frame}
              colors={colors}
              hidden={hidden}
              selection={selection}
              select={select}
              objectLabel={objectLabel.trim()}
              setBox={setBox}
              addPoint={(x, y) =>
                objectLabel.trim() &&
                setDraft((d) => ({ ...d, points: [...d.points, [frame, Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5, objectLabel.trim()]] }))
              }
              movePoint={(i, x, y) =>
                setDraft((d) => ({ ...d, points: d.points.map((p, j) => (j === i ? [p[0], Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5, p[3]] : p)) }))
              }
              onCursor={setCursor}
              readOnly={!labelsAvailable}
            />
            <span className="ds-pill ds-bl">
              {seconds(t)} · frame {frame}
            </span>
            {cursor && natural && (
              <span className="ds-pill ds-br">
                x {Math.round(cursor.x * natural.w)} · y {Math.round(cursor.y * natural.h)}
              </span>
            )}
          </FrameView>
          {note && <span className="label">{note}</span>}
          <div className="ds-playback">
            <button className="btn icon-btn bordered" aria-label="Previous frame" onClick={() => go(frame - 1)}>
              <Icon name="left" size={14} />
            </button>
            <button className="btn primary icon-btn" aria-label={playing ? "Pause" : "Play"} onClick={togglePlayback}>
              <Icon name={playing ? "pause" : "play"} size={14} stroke={2} />
            </button>
            <button className="btn icon-btn bordered" aria-label="Next frame" onClick={() => go(frame + 1)}>
              <Icon name="right" size={14} />
            </button>
            <span className="mono ds-small">
              {frame}
              <span className="ds-faint"> / {frames - 1}</span>
            </span>
            <span className="spacer" />
            <span className="label ds-hide-sm">
              <span className="kbd">←</span> <span className="kbd">→</span> frame · <span className="kbd">Space</span> play ·{" "}
              <span className="kbd">S</span> split segment · <span className="kbd">K</span> keyframe ·{" "}
              <span className="kbd">⌘ ↵</span> save and next
            </span>
          </div>
          <Timeline
            frames={frames}
            frame={frame}
            seek={go}
            segments={draft.segments}
            selectedSegment={segment}
            selectSegment={setSegment}
            boxes={draft.boxes}
            colors={colors}
            rows={rows}
            features={detail.features}
            units={channelStrings(detail, "units")}
          />
        </section>
      </div>
      <aside className="card ds-pad ds-labels" aria-label="Episode labels">
        <div className="ds-inline">
          <h2 className="h2 ds-grow">Episode labels</h2>
          <span className="mono label">{episode.run_id}</span>
        </div>
        {loadError && <Banner tone="warn">{loadError}</Banner>}
        <label className="field">
          <span>Language instruction</span>
          <textarea
            className="input"
            rows={2}
            maxLength={schema?.limits.instruction ?? 500}
            placeholder={episode.instruction ?? "No instruction recorded for " + taskName(episode.task)}
            value={draft.instruction ?? ""}
            onChange={(e) => setDraft((d) => ({ ...d, instruction: e.target.value || null }))}
          />
          <span className="label">
            {episode.instruction ? "Leave empty to keep the recorded instruction. " : ""}Used as the prompt for every transition in this
            episode.
          </span>
        </label>
        <div className="field">
          <span>Outcome</span>
          <Choice
            label="Outcome"
            value={draft.outcome}
            options={[
              ["success", "Success", "ok"],
              ["unsuccessful", "Unsuccessful", "fail"],
              ["error", "Error", "warn"],
            ]}
            onChange={(v) => setDraft((d) => ({ ...d, outcome: v }))}
          />
          <span className="label">Recorded outcome: {outcome.text}. Change it only if the video disagrees.</span>
        </div>
        <div className="field">
          <span>Quality</span>
          <Choice
            label="Quality"
            value={draft.quality}
            options={[
              ["good", "Good"],
              ["usable", "Usable"],
              ["exclude", "Exclude"],
            ]}
            onChange={(v) => setDraft((d) => ({ ...d, quality: v }))}
          />
        </div>
        <div className="field">
          <span>Tags</span>
          <div className="ds-chips">
            {tagChoices.map((tag) => {
              const on = draft.tags.includes(tag);
              return (
                <button
                  key={tag}
                  className="chip ds-chipbtn"
                  aria-pressed={on}
                  onClick={() => setDraft((d) => ({ ...d, tags: on ? d.tags.filter((x) => x !== tag) : [...d.tags, tag] }))}
                >
                  {tag}
                  {on && <Icon name="close" size={12} stroke={2} />}
                </button>
              );
            })}
            <form
              className="ds-addtag"
              onSubmit={(e) => {
                e.preventDefault();
                const tag = newTag.trim();
                if (tag && !draft.tags.includes(tag)) setDraft((d) => ({ ...d, tags: [...d.tags, tag] }));
                setNewTag("");
              }}
            >
              <Icon name="plus" size={12} stroke={2} />
              <input aria-label="Add tag" placeholder="Add tag" maxLength={schema?.limits.tag ?? 40} value={newTag} onChange={(e) => setNewTag(e.target.value)} />
            </form>
          </div>
        </div>
        <div className="field">
          <span>Objects</span>
          {!objects.length && <span className="label">No boxes or keypoints yet. Choose an object label, then draw with B or place with P.</span>}
          {objects.map((label) => (
            <div key={label} className={"ds-object" + (selection?.kind === "box" && selection.label === label ? " on" : "")}>
              <span className="ds-swatch" style={{ background: colors(label) }} />
              <button className="text-btn ds-grow ds-left" onClick={() => setObjectLabel(label)}>
                {label}
              </button>
              <span className="mono label">
                {plural(keyCount(label), "keyframe")} · {plural(draft.points.filter((p) => p[3] === label).length, "point")}
              </span>
              <button
                className="icon-btn"
                aria-label={(hidden.has(label) ? "Show " : "Hide ") + label}
                aria-pressed={!hidden.has(label)}
                onClick={() =>
                  setHidden((h) => {
                    const n = new Set(h);
                    if (n.has(label)) n.delete(label);
                    else n.add(label);
                    return n;
                  })
                }
              >
                <Icon name={hidden.has(label) ? "eye-off" : "eye"} size={14} />
              </button>
              <button
                className="icon-btn"
                aria-label={"Delete every box and keypoint of " + label}
                onClick={() => setDraft((d) => ({ ...d, boxes: d.boxes.filter((b) => b[5] !== label), points: d.points.filter((p) => p[3] !== label) }))}
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
        </div>
        <div className="field">
          <span>Subtask segments</span>
          {!draft.segments.length && <span className="label">Press S at a frame to start a segment there; press S inside a segment to split it.</span>}
          {draft.segments.map(([start, end, name], i) => (
            <div key={i} className={"ds-segrow" + (segment === i ? " on" : "")}>
              <SuggestionInput
                className="input"
                aria-label={`Segment ${i + 1} label`}
                suggestions={schema?.segment_labels ?? []}
                value={name}
                maxLength={schema?.limits.label ?? 40}
                onFocus={() => setSegment(i)}
                onValueChange={(value) => setDraft((d) => ({ ...d, segments: d.segments.map((s, j) => (j === i ? [s[0], s[1], value] : s)) }))}
              />
              <input
                className="input mono"
                type="number"
                aria-label={`Segment ${i + 1} end frame`}
                min={start + 1}
                max={Math.min(frames - 1, draft.segments[i + 1]?.[0] ?? frames - 1)}
                value={end}
                onChange={(e) => {
                  // Accept only an integer end after this segment's start and no later than the next segment's
                  // start or the last frame; anything else keeps the current end.
                  const v = Number(e.target.value);
                  const max = Math.min(frames - 1, draft.segments[i + 1]?.[0] ?? frames - 1);
                  if (Number.isInteger(v) && v > start && v <= max)
                    setDraft((d) => ({ ...d, segments: d.segments.map((s, j) => (j === i ? [s[0], v, s[2]] : s)) }));
                }}
              />
              <span className="mono label">from {start}</span>
              <button className="icon-btn" aria-label={`Delete segment ${name}`} onClick={() => setDraft((d) => ({ ...d, segments: d.segments.filter((_, j) => j !== i) }))}>
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
        </div>
        <label className="field">
          <span>Note</span>
          <textarea
            className="input"
            rows={2}
            maxLength={schema?.limits.note ?? 2000}
            placeholder="Anything a reviewer should know"
            value={draft.note ?? ""}
            onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value || null }))}
          />
        </label>
        {record?.updated_at && (
          <span className="label">
            Saved <Time at={record.updated_at} /> · {record.status === "review" ? "needs review" : "labeled"}
          </span>
        )}
        <div className="ds-saveactions">
          <button className="btn primary lg" disabled={!canSave || busy || !record} onClick={() => save("labeled", true)}>
            {busy ? "Saving…" : "Save and next"}
            <span className="kbd ds-kbd-on">⌘ ↵</span>
          </button>
          <div className="ds-inline">
            <button
              className="btn ds-grow"
              onClick={async () => {
                // Skip moves on without saving, after confirming that unsaved labels may be discarded.
                if (await confirmLeave()) {
                  setDraftState(record?.label ?? blank);
                  onSaved(true);
                }
              }}
            >
              Skip
            </button>
            <button className="btn danger-outline ds-grow ds-flag" disabled={!canSave || busy || !record} onClick={() => save("review", true)}>
              <Icon name="warn" size={14} stroke={2} />
              Flag for review
            </button>
          </div>
          {!indexed && <span className="label">Recorded media is not indexed on this Simulation Computer; frames may be unavailable.</span>}
        </div>
      </aside>
    </>
  );
}

/**
 * A segmented single choice that can be cleared: clicking the chosen option again sets the value back to null
 * ("not judged"). The chosen option shows its icon, when it has one.
 *
 * @param label Accessible name of the group.
 * @param value The chosen option, or null.
 * @param options Option ID, visible text and an optional icon.
 * @param onChange Receives the new choice, or null when the chosen option is clicked again.
 */
function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T | null;
  options: [T, string, IconName?][];
  onChange: (v: T | null) => void;
}) {
  return (
    <div className="seg ds-fill" role="group" aria-label={label}>
      {options.map(([id, text, icon]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(value === id ? null : id)}>
          {icon && value === id && <Icon name={icon} size={14} />}
          {text}
        </button>
      ))}
    </div>
  );
}

/**
 * The Label schema dialog body: the fixed outcome and quality values, the suggested tags, subtask and object labels
 * (the schema's suggestions merged with labels already used in this version), how frames and boxes are defined, and
 * the server's length and count limits.
 */
function SchemaView({ schema }: { schema: LabelSchema }) {
  const rows: [string, string[]][] = [
    ["Outcomes", schema.outcomes],
    ["Quality", schema.qualities],
    ["Tags", schema.tags],
    ["Subtask labels", schema.segment_labels],
    ["Object labels", schema.object_labels],
  ];
  return (
    <div className="ds-schema">
      <p>
        Outcome and quality use the fixed values below. Tags, subtask and object labels are suggestions plus every label already used in
        this version; any printable label up to {schema.limits.label} characters is accepted.
      </p>
      <dl className="ds-rows">
        {rows.map(([k, values]) => (
          <div key={k}>
            <dt className="label">{k}</dt>
            <dd className="ds-chips">
              {values.map((v) => (
                <span key={v} className="chip">
                  {v}
                </span>
              ))}
            </dd>
          </div>
        ))}
        <div>
          <dt className="label">Frames</dt>
          <dd>Frame k is measured state k of the episode; the last frame is the final next state.</dd>
        </div>
        <div>
          <dt className="label">Boxes</dt>
          <dd>One box per object per keyframe, normalized to the frame. A box is held until that object's next keyframe.</dd>
        </div>
        <div>
          <dt className="label">Limits</dt>
          <dd className="mono">
            {Object.entries(schema.limits)
              .map(([k, v]) => k + " " + v)
              .join(" · ")}
          </dd>
        </div>
      </dl>
    </div>
  );
}
