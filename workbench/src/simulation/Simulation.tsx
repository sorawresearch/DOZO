// The Simulation page: launch a built-in example or a saved workspace task on the Simulation Computer, and watch a run
// (live frames, replay with a stage timeline, outcome facts and run files). With `?run=<id>` it is the detail page of
// one run, opened from Run history. SimulationPage renders it unless the scene editor is open.
//
// Reads: GET /api/sim/catalog (simulators, tasks, methods, models and the catalog revision), GET /api/launch (whether
// this member may launch, GPU state and the current job), GET /api/runs/library?view=selector (one page of the
// workspace's runs), and per run GET /api/runs/<id>/status, /events (live frames), /trajectory (stage history), /replay,
// /frame, camera views and evidence files. Writes: POST /api/launch through launchExample. Every run read is scoped to
// the active workspace by the server.
import { VideoPlayer } from "../ui/VideoPlayer";
import { Select } from "../ui/Select";
import { site } from "../site";
import { temporaryReadFailure } from "../catalogReads";
import { recordHref } from "../research/api";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fmt, loadSetting, saveSetting, simulationUrl, usePoll } from "../data";
import { RtxTelemetry } from "../Charts";
import { demonstrationHref, gpuReason, onlineLibraryHref, studioHref } from "../studio/sceneApi";
import { Banner, EmptyState, Icon, PanelPending, Segmented, Skeleton, StatusBadge, statusTone, type IconName, type Tone } from "../ui";
import { humanize, outcomeTone } from "../research/format";
import {
  describeRun,
  indexCatalog,
  type RunIdentity,
  type SimulationCatalog,
} from "../research/recordings/RunHistory";
import "./simulation.css";
import { WorkspaceTemplates, SaveExample, launchExample, type ExampleChoice } from "./WorkspaceTemplates";

// GET /api/runs/library?view=selector: one page of the workspace's runs, newest first, plus the selected run when it
// falls outside the page. `latest` is the newest run overall.
type RunSelector = {
  records: (RunIdentity & {id: string})[];
  operator: boolean;
  page: number;
  total: number;
  latest: string | null;
};
// The most recent job on the Simulation Computer, from GET /api/launch.
type Job = { id: string; state: string; preset: string };
// A recent policy event a run reports: a rejected action or a model provider's rate limit or retry.
type PolicyDiagnostic = {
  code: "action_rejected" | "provider_rate_limited" | "provider_retry";
  decision_index?: number | null;
  native_step?: number | null;
  attempt?: number | null;
  retry_after_s?: number | null;
  retry_scheduled?: boolean;
};
// GET /api/runs/<id>/status. Lengths are in millimeters, durations in seconds of simulated time. `views` names the
// camera images the run publishes, `artifacts` its evidence files, and `event` the latest progress event.
type Run = RunIdentity & {
  diagnostics?: PolicyDiagnostic[];
  views: string[];
  pair_delta_mm?: number;
  minimum_hold_lift_mm?: number;
  bilateral_hold_fraction?: number;
  table_contact_steps?: number;
  hold_steps?: number;
  hold_seconds?: number;
  implementation?: string;
  artifacts?: string[];
  dataset_channel?: string | null;
  id: string;
  state: string;
  step: number | null;
  decisions?: number;
  native_success?: boolean | null;
  status?: string;
  outcome?: string;
  last_tool?: string;
  reason?: string;
  error?: string;
  frame: boolean;
  replay: boolean;
  event: {
    stage?: string;
    jpeg?: string;
    lift_mm?: number;
    pads?: number;
    sim_time?: number;
    decisions?: number;
  };
};
// One labeled stage of a trajectory: start and end in simulated seconds, lift in millimeters at its end.
type Stage = { name: string; start: number; end: number; lift?: number };
// Evidence files offered as downloads, by artifact key (/api/runs/<id>/<key>). Other artifact keys are not listed.
const evidenceLabels: Record<string, string> = {
  result: "Result JSON",
  configuration: "Run configuration",
  recording: "Recording manifest",
  decision: "Target decision",
  "policy-manifest": "Policy manifest",
  "policy-trace": "Policy turns",
  trajectory: "Trajectory",
  hold: "Hold samples (JSONL)",
};
// Names of the camera views a run can publish (/api/runs/<id>/<view>).
const viewNames: Record<string, string> = {
  frame: "Observation",
  "left-wrist": "Left wrist",
  "right-wrist": "Right wrist",
  real: "Real camera",
  reference: "Reference",
  hover: "Hover target",
};
const runBase = (id: string) => "/api/runs/" + encodeURIComponent(id);

/** Stages from the finalized trajectory: one entry per consecutive stage label, in simulated time.
 *  Reads GET /api/runs/<id>/trajectory (JSON lines) only while `available`; each stage ends where the next begins.
 *  A temporary read failure keeps the stages already read for the same run and reports the error beside them. */
function useStages(id: string, available: boolean) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ id: string; stages: Stage[] | null; error?: string } | null>(null);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    fetch(runBase(id) + "/trajectory", { signal: controller.signal, cache: "no-store" })
      .then((r) => (r.ok ? r.text() : Promise.reject(Object.assign(new Error("HTTP " + r.status), {httpStatus:r.status}))))
      .then((text) => {
        const stages: Stage[] = [];
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            throw new Error("Invalid trajectory JSON");
          }
          // Isaac writes sim_time and lift_mm; MuJoCo writes t and height_mm.
          const t = row?.sim_time ?? row?.t, lift = row?.lift_mm ?? row?.height_mm;
          if (typeof row?.stage !== "string" || typeof t !== "number") continue;
          const last = stages.at(-1);
          if (last && last.name === row.stage) Object.assign(last, { end: t, lift });
          else stages.push({ name: row.stage, start: t, end: t, lift });
        }
        stages.forEach((stage, i) => stages[i + 1] && (stage.end = stages[i + 1].start));
        if (!controller.signal.aborted) setLoaded({ id, stages });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoaded(previous => ({
          id, stages: previous?.id === id && temporaryReadFailure(error) ? previous.stages : null,
          error: error instanceof Error ? error.message : "Request failed",
        }));
      });
    return () => controller.abort();
  }, [id, available, attempt]);
  const current = available && loaded?.id === id ? loaded : null;
  return {
    stages: current?.stages ?? null,
    error: current?.error,
    retry: () => setAttempt(n => n + 1),
  };
}

// The stage under simulated time t: the last one that started at or before it.
const stageAt = (stages: Stage[], t: number) => stages.filter((stage) => stage.start <= t).at(-1);

/** Facts for the run telemetry list: label, value and an optional tone for the value. */
function runFacts(run: Run | null | undefined): [string, ReactNode, Tone?][] {
  const engine = run?.preset;
  const outcome = run?.status || run?.outcome;
  return [
    ["Run state", run?.state, run ? statusTone(run.state) : undefined],
    ["Stage", run?.event.stage],
    ["Outcome", outcome ? humanize(outcome) : run ? "Unscored" : undefined, outcomeTone(outcome)],
    ...((!run ? [] : engine === "mujoco" || engine === "isaac-grasp"
      ? [
          ["Pad contacts", run?.event.pads],
          ["Lift (mm)", fmt(run?.event.lift_mm)],
          ["Minimum hold (mm)", fmt(run?.minimum_hold_lift_mm)],
          ["Bilateral contact", run?.bilateral_hold_fraction == null ? null : fmt(100 * run.bilateral_hold_fraction) + "%"],
          ["Table contact steps", run?.table_contact_steps],
          ["Hold steps", run?.hold_steps],
          ["Hold duration (s)", fmt(run?.hold_seconds, 2)],
          ...(run?.implementation ? [["Implementation", run.implementation]] : []),
          ...(run?.decisions != null ? [["Policy decisions", run.decisions]] : []),
        ]
      : engine === "workcell"
        ? [["Target difference (mm)", fmt(run?.pair_delta_mm, 2)]]
        : [
            ["Native step", run?.step],
            ["Decisions", run?.decisions ?? run?.event.decisions],
            ["Last tool", run?.last_tool],
            ["Native success", run ? (run.native_success == null ? "Unscored" : String(run.native_success)) : null],
          ]) as [string, ReactNode][]),
    ...(run?.reason ? [["Termination", humanize(run.reason)] as [string, ReactNode]] : []),
  ];
}

// One warning per diagnostic code, with the decision, native step and retry details the run recorded.
function PolicyDiagnostics({ run }: { run: Run | null | undefined }) {
  if (!run?.diagnostics?.length) return null;
  const labels = {action_rejected: "Action rejected", provider_rate_limited: "Provider rate limit (HTTP 429)", provider_retry: "Provider retry"};
  return <section aria-label="Recent policy diagnostics">
    <h3 className="label">Recent policy events</h3>
    {run.diagnostics.map(item => {
      const notes = [
        item.decision_index == null ? "" : "Decision " + (item.decision_index + 1),
        item.native_step == null ? "" : "native step " + item.native_step,
        item.attempt == null ? "" : "retry attempt " + item.attempt,
      ];
      if (item.retry_scheduled) notes.push(item.retry_after_s != null ? "retry scheduled after " + item.retry_after_s + " s" : "retry scheduled");
      else if (item.retry_scheduled === false) notes.push("no retry scheduled in this event");
      return <Banner key={item.code} tone="warn"><strong>{labels[item.code]}</strong>{notes.filter(Boolean).join(" · ")}</Banner>;
    })}
  </section>;
}

function Facts({ run }: { run: Run | null | undefined }) {
  return (
    <dl className="facts">
      {runFacts(run).map(([key, value, tone]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd className={"mono" + (tone && tone !== "neutral" ? " t-" + tone : "")}>{value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

// Links to the run's published evidence files and its replay video, each opening in a new tab.
function RunFiles({ run }: { run: Run }) {
  const base = runBase(run.id);
  const files: [string, string, IconName][] = (run.artifacts ?? [])
    .filter((key) => key in evidenceLabels)
    .map((key) => [base + "/" + key, evidenceLabels[key], "file"]);
  if (run.replay) files.push([base + "/replay", "Replay video", "video"]);
  if (!files.length) return <p className="label">No files are published for this run yet.</p>;
  return (
    <nav className="run-files" aria-label="Run data">
      {files.map(([href, label, icon]) => (
        <a key={href} className="btn sm" href={href} target="_blank" rel="noreferrer">
          <Icon name={icon} size={13} />
          {label}
        </a>
      ))}
    </nav>
  );
}

// For a MuJoCo run: how to open MuJoCo Studio on the Simulation Computer through an SSH tunnel. Studio serves on
// 127.0.0.1 there, so it is reachable only through the tunnel.
function StudioNote({ run }: { run: Run }) {
  if (run.preset !== "mujoco") return null;
  if (site.research_components?.studio === false) return <p>MuJoCo Studio is disabled on this Simulation Computer.</p>;
  const studioAddress = `127.0.0.1:${site.studio_port}`;
  return (
    <details className="run-details">
      <summary>MuJoCo Studio · latest trajectory</summary>
      <p>Studio shows only the latest published MuJoCo trajectory. Use the replay for this selected run.</p>
      <p>Keep this SSH tunnel open while using Studio. If the host uses a different login, prefix its address with your SSH username and @.</p>
      <code>
        ssh -N -L {studioAddress}:{studioAddress} {site.research.host}
      </code>
      <a className="btn sm" href={`http://${studioAddress}/`} target="_blank" rel="noreferrer">
        <Icon name="external" size={13} />
        Open MuJoCo Studio
      </a>
    </details>
  );
}

/** Map recorded video time to the native simulation stages and the experiment timeline.
 *  The video's playback fraction (0 to 1) maps linearly onto simulated time from the first stage's start to the last
 *  stage's end. `onProgress` receives that fraction; `loadStages` asks for the stage history on the first play or seek,
 *  so the trajectory is read only when someone watches. `stages` is null until it arrives. */
function Replay({ src, poster, stages, onProgress, loadStages }: { src: string; poster?: string; stages: Stage[] | null; onProgress: (f: number) => void; loadStages: () => void }) {
  const [fraction, setFraction] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const first = stages?.[0]?.start ?? 0, total = (stages?.at(-1)?.end ?? 0) - first;
  const current = stages && stageAt(stages, first + fraction * total);
  useEffect(() => onProgress(fraction), [fraction, onProgress]);
  function seekStage(offset: number) {
    const player = video.current;
    if (!player) return;
    // Opening Stage history can reveal the timeline before the first video read.
    if (!Number.isFinite(player.duration)) {
      pendingSeek.current = offset;
      player.preload = "metadata";
      return;
    }
    pendingSeek.current = null;
    player.currentTime = offset * player.duration;
  }
  return (
    <>
      <div className="sim-frame">
        <VideoPlayer ref={video} src={src} poster={poster} preload="none" aria-label="Simulation replay" onPlay={loadStages} onSeeking={loadStages}
          onLoadedMetadata={() => { if (pendingSeek.current != null) seekStage(pendingSeek.current); }}
          onTimeUpdate={({ currentTarget }) => setFraction(currentTarget.duration > 0 ? currentTarget.currentTime / currentTarget.duration : 0)} />
      </div>
      {stages && total > 0 && (
        <div className="replay-timeline">
          <div className="replay-time">
            <strong>{current?.name}</strong>
            <span>Simulation time <span className="mono">{fmt(first + fraction * total, 2)} s</span></span>
          </div>
          <div className="replay-scale" aria-hidden="true">
            {[0, .25, .5, .75, 1].map(offset => (
              <span key={offset}>{fmt(first + offset * total, 2)} s</span>
            ))}
          </div>
          <div className="replay-stages" role="group" aria-label="Recorded simulation stages">
            {stages.map((stage, i) => (
              <button key={i} type="button" title={stage.name} aria-label={"Seek to " + stage.name}
                aria-current={stage === current ? "step" : undefined}
                style={{ flexGrow: Math.max(stage.end - stage.start, total / 200) }}
                onClick={() => seekStage((stage.start - first) / total)}>{stage.name}</button>
            ))}
            <span className="replay-playhead" aria-hidden="true" style={{ left: fraction * 100 + "%" }} />
          </div>
        </div>
      )}
    </>
  );
}

// The run's stages with their durations and end lift, then the outcome. `at` is the replay position (0 to 1) whose
// stage is highlighted, or null without a replay.
function StageHistory({ run, history, at }: { run: Run; history: ReturnType<typeof useStages>; at: number | null }) {
  const { stages, error, retry } = history;
  const available = !!run.artifacts?.includes("trajectory");
  if (!available) return <p className="label">No stage history is recorded for this run{run.replay ? "" : " yet"}.</p>;
  const issue = error && <Banner tone="warn" role="alert">Could not read stage history ({error}).{" "}
    <button className="text-btn" onClick={retry}>Retry stage history</button></Banner>;
  if (issue && !stages) return issue;
  if (!stages)
    return (
      <div className="history-loading" role="status" aria-label="Reading stage history">
        <Skeleton height={14} />
        <Skeleton height={14} />
      </div>
    );
  if (!stages.length) return <>{issue}<p className="label">This run's trajectory has no stage labels.</p></>;
  const first = stages[0].start, total = stages.at(-1)!.end - first;
  const now = at == null ? undefined : stageAt(stages, first + at * total);
  const outcome = run.status || run.outcome;
  const rows: { name: string; t: number; note: string; kind?: "now" | "bad" }[] = stages.map((stage) => ({
    name: stage.name,
    t: stage.start,
    note: [`${fmt(stage.end - stage.start)} s`, stage.lift != null && `lift ${fmt(stage.lift)} mm at end`].filter(Boolean).join(" · "),
    kind: stage === now ? "now" : /fail/i.test(stage.name) ? "bad" : undefined,
  }));
  if (outcome)
    rows.push({
      name: humanize(outcome),
      t: stages.at(-1)!.end,
      note: run.reason ? "Termination · " + humanize(run.reason) : "Final result",
      kind: outcomeTone(outcome) === "danger" ? "bad" : undefined,
    });
  return (
    <>{issue}<ol className="stage-history">
      {rows.map((row, i) => (
        <li key={i} data-kind={row.kind}>
          <span className="stage-dot" aria-hidden="true" />
          <div>
            <span className="stage-row">
              <span className="stage-name">{row.name}</span>
              <span className="mono label">{fmt(row.t)} s</span>
            </span>
            <span className="label">{row.note}</span>
          </div>
        </li>
      ))}
    </ol></>
  );
}

/**
 * The Simulation page, or the detail page of one run.
 *
 * @param props.linkedId The run ID from `?run=`. Non-empty, the page shows only that run and says so when the run is
 *   not visible to the workspace; empty, it shows the launcher and the run monitor.
 *
 * The launcher choice and the monitored run persist in browser storage (`dozo.sim.config`, `dozo.sim.run`).
 */
export function Simulation({ linkedId }: { linkedId: string }) {
  const [config, setConfig] = useState(() =>
    loadSetting("dozo.sim.config", { simulator: "", task: "", preset: "", model: "" }),
  );
  // Run links and browser history change the query while the monitor stays mounted.
  const [monitorId, choose] = useState(() => loadSetting<string>("dozo.sim.run", ""));
  const selected = linkedId || monitorId;
  const [selectorPage, setSelectorPage] = useState(0);
  const [stageRun, setStageRun] = useState("");
  const [pendingLaunch, setPendingLaunch] = useState("");
  const [revision, refresh] = useState(0);
  const [sending, send] = useState(false);
  const examples = useRef<HTMLDetailsElement>(null);
  const [exampleDraft, editExample] = useState<{name:string;revision:string;choice:ExampleChoice}>();
  const [notice, setNotice] = useState("");
  const [replayAt, setReplayAt] = useState<number | null>(null);
  const { data: catalog, error: catalogError, delayed: catalogDelayed } = usePoll<SimulationCatalog>(
    "/api/sim/catalog",
    site.ui.catalog_poll_ms,
  );
  const catalogStatus = !catalog && (catalogError ? "Catalog unavailable" : "Awaiting catalog");
  const simulators = useMemo(() => catalog?.simulators ?? [], [catalog]);
  const catalogIndex = useMemo(() => indexCatalog([...simulators, ...catalog?.archive_simulators ?? []]), [simulators, catalog]);
  // A saved choice the catalog no longer lists falls back to the first simulator, task and method, and to no model.
  const simulator = simulators.find((sim) => sim.id === config.simulator) || simulators[0];
  const task = simulator?.tasks.find((task) => task.id === config.task) || simulator?.tasks[0];
  const method = task?.methods.find((method) => (method.id || method.preset) === config.preset) || task?.methods[0];
  const model = method?.models?.includes(config.model) ? config.model : "";
  const { data: server, error, delayed: launchDelayed } = usePoll<{
    operator: boolean;
    can_record_workcell: boolean;
    workcell_capture_enabled?: boolean | null;
    gpu: { ready: boolean; message: string };
    run: Partial<Job>;
  }>("/api/launch", site.ui.launch_poll_ms, revision);
  const selectorQuery = new URLSearchParams({view:"selector", page:String(selectorPage), limit:String(site.ui.history_page_size)});
  if (selected) selectorQuery.set("selected", selected);
  const { data: library, error: libraryError, accessDenied: selectorDenied } = usePoll<RunSelector>("/api/runs/library?" + selectorQuery, site.ui.library_poll_ms, revision);
  const pausedCapture = method?.preset === "workcell" && server?.workcell_capture_enabled === false;
  const needsWorkcell = method?.preset === "workcell" && !server?.can_record_workcell;
  const live = server?.run.state === "starting" || server?.run.state === "running";
  const currentJob = server?.run.id;
  const ids = useMemo(() => {
    const records = library?.records ?? [];
    const visible = records.map((row) => row.id);
    // A just-submitted job can be returned before its record reaches the library poll.
    for (const id of new Set([live && currentJob, pendingLaunch])) {
      if (id && !records.some((row) => row.id === id)) visible.unshift(id);
    }
    return visible;
  }, [library, currentJob, live, pendingLaunch]);
  const runNames = useMemo(
    () => new Map(library?.records.map((row) => [row.id, describeRun(catalogIndex, row).title + " · " + (row.name || row.id)])),
    [library, catalogIndex],
  );
  // The running job when it is listed, otherwise the newest run.
  const latest = (live && currentJob && ids.includes(currentJob) ? currentJob : library?.latest || ids[0]) || "";
  const keepSelection = !library || ids.includes(selected);
  // A shared link should never silently display another run in its place.
  const unavailable = !!linkedId && !keepSelection;
  const id = unavailable || selectorDenied ? "" : keepSelection && selected ? selected : latest;
  const { data: run, error: runError } = usePoll<Run>(id ? runBase(id) + "/status" : null, site.ui.run_poll_ms);
  // A submitted run stops being pending once the library lists it.
  useEffect(() => {
    if (pendingLaunch && library?.records.some((row) => row.id === pendingLaunch)) setPendingLaunch("");
  }, [pendingLaunch, library]);
  // Remember the run on screen, including the latest one picked automatically, for the next visit.
  useEffect(() => {
    if (library && !unavailable && id !== monitorId) choose(id);
  }, [id, library, monitorId, unavailable]);
  useEffect(() => saveSetting("dozo.sim.run", monitorId), [monitorId]);
  useEffect(() => saveSetting("dozo.sim.config", config), [config]);
  function selectConfig(simulator: string, task: string, preset: string, model = "") {
    setConfig({ simulator, task, preset, model });
    setNotice("");
  }
  // Another run starts in its default view with the replay position and stage history cleared.
  const [view, setView] = useState("auto");
  useEffect(() => {
    setView("auto");
    setReplayAt(null);
    setStageRun("");
  }, [id]);
  // Launch the chosen built-in example against the catalog revision on screen. A changed catalog is refused by the
  // server (409); a success selects the new run and reads the launch state again.
  async function start() {
    if (!canStart || !method || !task || !catalog?.revision) return;
    send(true);
    setNotice("");
    try {
      const job = await launchExample(catalog.revision, {
        preset:method.preset, task:task.id, method:method.id || method.preset, model:model || undefined,
      });
      setPendingLaunch(job.id);
      choose(job.id);
      refresh((v) => v + 1);
      setNotice("Run submitted");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      send(false);
    }
  }
  const [liveFrame, showFrame] = useState<{ id: string; jpeg: string; delayed?: boolean } | null>(null);
  const engine = run?.preset;
  const inspected = run ? describeRun(catalogIndex, run) : null;
  // Only a running MuJoCo or Isaac grasp job streams frames. A malformed event or a dropped connection marks the frame
  // delayed, so the chip reads "Last simulation frame" instead of LIVE; EventSource reconnects on its own.
  const watch = server?.run.id === id && live && (engine === "isaac-grasp" || engine === "mujoco");
  useEffect(() => {
    showFrame(null);
    if (!watch) return;
    const source = new EventSource(runBase(id) + "/events");
    const delayed = () => showFrame(frame => frame?.id === id && !frame.delayed ? {...frame, delayed:true} : frame);
    source.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data);
        if (event?.run === id && typeof event.jpeg === "string") showFrame({ id, jpeg: event.jpeg });
      } catch {
        delayed();
      }
    };
    source.onerror = delayed;
    return () => source.close();
  }, [id, engine, watch]);
  const jpeg = watch && liveFrame?.id === id ? liveFrame.jpeg : run?.event.jpeg,
    base = runBase(id);
  const stageHistory = useStages(id, stageRun === id && !!run?.artifacts?.includes("trajectory"));
  const isLive = server?.run.id === id && live;
  const hasModel = !!(model || method?.default_model);
  // Saving or launching an example needs the current catalog revision; a failed or delayed catalog read withholds it.
  const catalogRevision = catalogError || catalogDelayed ? undefined : catalog?.revision;
  const noExampleModel = !!catalogRevision && simulators.length > 0 && !simulators.some(sim =>
    sim.tasks.some(task => task.methods.some(method => method.default_model || method.models?.length)));
  const studio = site.research_components?.studio !== false;
  const disabledEngine = !studio && method?.preset === "mujoco";
  // The first reason an example with this preset cannot start now, or "" when it can. WorkspaceTemplates uses the same
  // checks for saved examples.
  function exampleLaunchIssue(preset: string) {
    if (!catalogRevision) return "Waiting for the current simulation catalog.";
    if (!server || error || launchDelayed) return "Waiting for current GPU availability.";
    if (!server.operator) return "A workspace editor or administrator can start this task.";
    if (preset === "workcell" && server.workcell_capture_enabled === false) return "Workcell capture is paused.";
    if (preset === "workcell" && !server.can_record_workcell) return "Workcell recording access is required.";
    if (live || sending || pendingLaunch) return "Wait for the current simulation to finish.";
    if (!server.gpu.ready) return gpuReason(server.gpu.message);
    return "";
  }
  const canStart = !!method && hasModel && !disabledEngine && !exampleLaunchIssue(method.preset);
  const detail = !!linkedId;
  const outcome = run?.status || run?.outcome;
  const datasetLink =
    run && library?.operator && run.dataset_channel ? (
      <a className="btn" href={recordHref("data", { source: run.id, channel: run.dataset_channel })} target="_top">
        <Icon name="data" size={14} />
        Create dataset from run
      </a>
    ) : null;
  const runLink = id && (
    <a className="btn" href={simulationUrl(id)} target="_blank" rel="noreferrer" title="Open a shareable link to this run">
      <Icon name="link" size={14} />
      Run link
    </a>
  );

  const placeholder = (
    <div className="sim-frame">
      <span className="sim-frame-empty">
        <Icon name="video" size={22} />
        {runError ? "Run data unavailable" : "Waiting for run frames"}
      </span>
    </div>
  );
  const pair = view === "pair" && run?.views.includes("real");
  // What the monitor shows, in order: the simulation and D455 images side by side, a chosen camera view, the replay,
  // the latest live frame, the last published frame, or a placeholder. A `step` query changes the image URL as the run
  // advances, so the browser fetches the new frame.
  const media = !run ? (
    placeholder
  ) : pair ? (
    <div className="sim-pair">
      {[
        ["frame", "Isaac simulation"],
        ["real", "D455 observation"],
      ].map(([v, n]) => (
        <figure key={v}>
          <div className="sim-frame">
            <img src={base + "/" + v} alt={n} />
            {v === "real" && run.pair_delta_mm != null && <span className="frame-chip br">Target difference · {fmt(run.pair_delta_mm)} mm</span>}
          </div>
          <figcaption className="label">{n}</figcaption>
        </figure>
      ))}
    </div>
  ) : view !== "auto" && run.views?.includes(view) ? (
    <div className="sim-frame">
      <img src={base + "/" + view + "?step=" + (run.step ?? run.event.stage ?? 0)} alt={viewNames[view]} />
    </div>
  ) : run.replay ? (
    <Replay key={id} src={base + "/replay"} poster={run.frame ? base + "/frame" : undefined} stages={stageHistory.stages} onProgress={setReplayAt} loadStages={() => setStageRun(id)} />
  ) : jpeg ? (
    <div className="sim-frame">
      <img src={jpeg.startsWith("data:") ? jpeg : "data:image/jpeg;base64," + jpeg} alt="Live simulation" />
      <span className="frame-chip tl">
        {watch && !liveFrame?.delayed ? "LIVE" : "Last simulation frame"}
      </span>
      {run.event.sim_time != null && <span className="frame-chip br">t = {fmt(run.event.sim_time)} s</span>}
    </div>
  ) : run.frame ? (
    <div className="sim-frame">
      <img src={base + "/frame?step=" + (run.step ?? run.event.stage ?? 0)} alt="Selected run observation" />
      {isLive && (
        <span className="frame-chip tl live">
          <span className="dot" />
          LIVE
        </span>
      )}
    </div>
  ) : (
    placeholder
  );
  const viewControls = !!run?.views?.length && (
    <div className="sim-views">
      <Segmented
        label="Playback mode"
        value={view}
        onChange={setView}
        options={[
          ["auto", run.replay ? "Replay" : <><span className="dot live-dot" />Live</>],
          ...(run.views.includes("real") && run.views.includes("frame") ? [["pair", <><Icon name="split" size={14} />Side by side</>] as const] : []),
        ]}
      />
      <Segmented label="Camera view" value={view} onChange={setView} options={run.views.map((v) => [v, viewNames[v] ?? v] as const)} />
    </div>
  );

  if (detail) {
    const subline = inspected && [inspected.simulatorLabel, inspected.method, inspected.model, inspected.source, run?.name || id].filter(Boolean).join(" · ");
    const tone = outcomeTone(outcome);
    return (
      <div className="page simulation run-detail">
        <header className="page-header">
          <a className="icon-btn bordered" href={recordHref("runs")} target="_top" aria-label="Back to Run history">
            <Icon name="left" />
          </a>
          <div className="page-title">
            <div className="run-title">
              <h1>{inspected?.title ?? (unavailable ? "Run unavailable" : "Run")}</h1>
              {run && <StatusBadge status={run.state} />}
              {outcome && (
                <span className={"run-outcome t-" + tone}>
                  <Icon name={tone === "danger" ? "fail" : tone === "success" ? "ok" : "info"} size={14} />
                  {humanize(outcome)}
                </span>
              )}
            </div>
            <span className="mono label">{subline || linkedId}</span>
          </div>
          <div className="page-tools">
            {datasetLink}
            {runLink}
            <a className="btn primary" href={simulationUrl(null)} target="_top"><Icon name="plus" size={14} />New run</a>
          </div>
        </header>
        {unavailable ? (
          <EmptyState
            icon="warn"
            title="This run is unavailable"
            action={
              <a className="btn" href={recordHref("runs")} target="_top">
                <Icon name="history" size={14} />
                Open Run history
              </a>
            }
          >
            Check Run history or Trash.
          </EmptyState>
        ) : (
          <>
            {viewControls}
            <PolicyDiagnostics run={run} />
            {run?.error && <Banner tone="danger">{run.error}</Banner>}
            <section className="card sim-playback" aria-label="Run monitor">
              {media}
              <aside className="sim-aside">
                <section className="facts-card" aria-labelledby="outcome-title">
                  <h2 className="h2" id="outcome-title">Outcome</h2>
                  <Facts run={run} />
                </section>
                <details key={id} className="facts-card run-details" onToggle={event => {
                  if (event.currentTarget.open) setStageRun(id);
                }}>
                  <summary><h2 className="h2">Stage history</h2></summary>
                  {run ? <StageHistory run={run} history={stageHistory} at={run.replay ? replayAt : null} /> : <Skeleton height={60} />}
                </details>
              </aside>
            </section>
            <section className="card facts-card" aria-labelledby="files-title">
              <h2 className="h2" id="files-title">Run files</h2>
              {run ? <RunFiles run={run} /> : <Skeleton height={28} />}
              {run && <StudioNote run={run} />}
            </section>
          </>
        )}
      </div>
    );
  }

  const badge = error || launchDelayed ? (
    <StatusBadge status="offline" label="Host unavailable" />
  ) : !server ? (
    <StatusBadge status="queued" label="Connecting…" />
  ) : live ? (
    <StatusBadge status="running" label="Simulation running" />
  ) : !server.operator ? (
    <StatusBadge status="readonly" label="Read-only workspace" />
  ) : server.gpu.ready ? (
    <StatusBadge status="online" label="GPU ready" />
  ) : (
    <StatusBadge status="warning" label="GPU not ready" />
  );
  return (
    <div className="page simulation">
      <header className="page-header">
        <div className="page-title">
          <h1>Simulation</h1>
        </div>
        <div className="page-tools">
          <span role="status">{badge}</span>
          <a className="btn" href={onlineLibraryHref()} target="_top"><Icon name="world" size={14}/>Online library</a>
        </div>
      </header>
      <div className="sim-layout">
        <section className="card sim-setup" aria-labelledby="launch-title">
          {/* Opening a saved example loads its choice into the built-in example form below for review and saving. */}
          <WorkspaceTemplates operator={Boolean(server?.operator && !error && !launchDelayed)} catalogRevision={catalogRevision}
            exampleLaunchIssue={exampleLaunchIssue} refresh={revision}
            editExample={(choice,draft) => {
              const sim = simulators.find(s => s.tasks.some(t => t.id === choice.task && t.methods.some(m => m.preset === choice.preset)));
              if (!sim) return;
              selectConfig(sim.id,choice.task,choice.method,choice.model ?? "");
              editExample({...draft,choice});
              if (examples.current) { examples.current.open = true; examples.current.scrollIntoView({block:"nearest"}); }
            }}/>
          <details ref={examples}><summary id="launch-title">Built-in example tasks</summary>
          <label className="field">
            <span>Simulator</span>
            <span className="sim-select">
              <Icon name="sim" />
              <Select aria-label="Simulator" value={simulator?.id || ""} disabled={!simulators.length} onValueChange={(value) => selectConfig(value, "", "")}>
                {!simulators.length && <option value="">{catalogStatus || "No simulators available"}</option>}
                {simulators.map((sim) => (
                  <option key={sim.id} value={sim.id}>
                    {sim.label}
                  </option>
                ))}
              </Select>
            </span>
          </label>
          <label className="field">
            <span>Experimental task</span>
            <span className="sim-select">
              <Icon name="target" />
              <Select
                aria-label="Experimental task"
                value={task?.id || ""}
                disabled={!simulator?.tasks.length}
                onValueChange={(value) => selectConfig(simulator!.id, value, method?.id || method?.preset || "", model)}
              >
                {!simulator?.tasks.length && <option value="">{catalogStatus || "No tasks available"}</option>}
                {simulator?.tasks.map((task) => (
                  <option key={task.id} value={task.id}>
                    {task.label}
                  </option>
                ))}
              </Select>
            </span>
          </label>
          <label className="field">
            <span>Method</span>
            <span className="sim-select">
              <Icon name="agent" />
              <Select
                aria-label="Method"
                disabled={!task?.methods.length}
                value={method?.id || method?.preset || ""}
                onValueChange={(value) => selectConfig(simulator!.id, task!.id, value, model)}
              >
                {!task?.methods.length && <option value="">{catalogStatus || "No methods available"}</option>}
                {task?.methods.map((item) => (
                  <option key={item.id || item.preset} value={item.id || item.preset}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </span>
          </label>
          <label className="field">
            <span>Model</span>
            <span className="sim-select plain">
              <Select
                aria-label="Model"
                className="mono"
                disabled={!method?.models?.length}
                value={model}
                onValueChange={(value) => selectConfig(simulator!.id, task!.id, method!.id || method!.preset, value)}
              >
                <option value="">{catalogStatus || (method?.default_model ? "Default · " + method.default_model : method?.models?.length ? "Select a model" : "No configured model")}</option>
                {method?.models?.map((name) => <option key={name}>{name}</option>)}
              </Select>
            </span>
          </label>
          {task?.description && <p className="task-description">{task.description}</p>}
          <button type="button" className="btn primary lg" disabled={!canStart} onClick={start}>
            <Icon name={sending ? "running" : "play"} size={14} stroke={2} />
            {sending ? "Submitting…" : "Start simulation"}
          </button>
          {catalogError || catalogDelayed ? (
            <Banner tone="danger">
              <strong>Simulation catalog unavailable</strong>
              <span className="banner-note">{catalogError || "Showing the previous catalog. Waiting for a fresh copy."}</span>
            </Banner>
          ) : notice === "Run submitted" ? (
            <Banner tone="accent" icon="running">
              <strong>Run submitted</strong>
              <span className="banner-note">One simulation runs at a time. Start is available again when this run finishes.</span>
            </Banner>
          ) : notice ? (
            <Banner tone="danger">
              <strong>Launch failed</strong>
              <span className="banner-note">{notice}</span>
            </Banner>
          ) : error || launchDelayed ? (
            <Banner tone="danger">
              <strong>Launch service unavailable</strong>
              <span className="banner-note">{error || "Waiting for current GPU availability."}</span>
            </Banner>
          ) : server && !server.operator ? (
            <Banner tone="neutral" icon="lock">
              <strong>Read-only workspace</strong>
              <span className="banner-note">Ask a workspace editor or administrator to start a simulation.</span>
            </Banner>
          ) : disabledEngine ? (
            <Banner tone="warn">MuJoCo is disabled on this Simulation Computer. Choose a different simulator.</Banner>
          ) : method && !hasModel ? (
            <Banner tone="neutral">
              <strong>{method.models?.length ? "Choose a vision model" : "This method needs a vision model"}</strong>
              <span className="banner-note">{method.models?.length ? "Select a model for this run." : <>
                Every built-in example, including {method.label}, uses a vision model to find the cube in the camera image.
                None is configured on the Simulation Computer. Ask a site administrator to set one in the agentic policy profile
                (policy.local.json) and restart the research service.
                For numerical training, find eligible recorded runs in <a href={recordHref("data")}>Datasets</a> → Create dataset.
                {site.research_components?.studio !== false && <> The <a href={studioHref()}>scene editor</a> records demonstrations
                  for scene policy training and runs its own Open-jaw control without a vision model.</>}
              </>}</span>
            </Banner>
          ) : server && needsWorkcell ? (
            <Banner tone="neutral" icon="lock">
              <strong>Workcell workspace required</strong>
              <span className="banner-note">Select the Workcell workspace to record camera observations.</span>
            </Banner>
          ) : pausedCapture ? (
            <Banner tone="neutral" icon="lock">
              <strong>Workcell capture paused</strong>
              <span className="banner-note">Include the Onboard Computer and camera in Device participation to record a workcell simulation.</span>
            </Banner>
          ) : server && live ? (
            <Banner tone="neutral" icon="running">
              <strong>A simulation is running</strong>
              <span className="banner-note">One simulation runs at a time on the Simulation Computer. Start is available again when it finishes.</span>
            </Banner>
          ) : server && !server.gpu.ready ? (
            <Banner tone="warn">
              <strong>GPU not ready</strong>
              <span className="banner-note">{gpuReason(server.gpu.message)} Built-in examples start when it is free.</span>
            </Banner>
          ) : null}
          {server?.operator && catalog && task && method && <SaveExample key={exampleDraft?.revision ?? "new"}
            choice={{preset:method.preset, task:task.id, method:method.id || method.preset, model:model || null, seed:exampleDraft?.choice.seed}}
            catalogRevision={catalogRevision} draft={exampleDraft} saved={() => refresh(n=>n+1)}/>}
        </details>
        </section>

        <div className="sim-main">
          <section className="card sim-monitor" aria-label="Run monitor">
            <div className="sim-monitor-head">
              <h2 className="h2">Run monitor</h2>
              {(id || !library) && <span className="sim-select sm mono">
                <Select aria-label="Selected run" value={id} disabled={!id} onValueChange={choose}>
                  {!id && <option value="">Select a run</option>}
                  {[...new Set([id, ...ids])].filter(Boolean).map((v) => (
                    <option key={v} value={v}>
                      {runNames.get(v) || v}
                    </option>
                  ))}
                </Select>
              </span>}
              <span className="spacer" />
              {runLink}
              {latest && latest !== id && (
                <button className="btn" onClick={() => choose(latest)}>
                  Show latest run
                </button>
              )}
            </div>
            {library && library.total > site.ui.history_page_size && (
              <nav className="sim-monitor-head" aria-label="Run selector pages">
                <button className="btn sm" disabled={library.page === 0} onClick={() => setSelectorPage(library.page - 1)}>Newer runs</button>
                <span className="label">Page {library.page + 1} of {Math.ceil(library.total / site.ui.history_page_size)}</span>
                <button className="btn sm" disabled={(library.page + 1) * site.ui.history_page_size >= library.total}
                  onClick={() => setSelectorPage(library.page + 1)}>Older runs</button>
              </nav>
            )}
            {libraryError && library && <Banner tone="warn">Run history unavailable. {libraryError}</Banner>}
            {!id && !library && <PanelPending label="Loading runs…" error={libraryError} retry={() => refresh(v => v + 1)} />}
            {!id && library?.total === 0 && <EmptyState icon="video" title="No simulation runs yet"
              action={<div className="empty-actions">
                {library.operator && studio && <a className="btn sm" href={demonstrationHref()}>Set up a demonstration</a>}
                {library.operator && <button className="btn sm" onClick={() => {
                  if (examples.current) {
                    examples.current.open = true;
                    examples.current.querySelector("summary")?.focus();
                  }
                }}>View example tasks</button>}
                {studio && <a className="btn sm" href={recordHref("runs", {scope:"scene"})}>Scene recordings</a>}
              </div>}>
              {!library.operator ? "A workspace editor can start a run. Its output will appear here."
                : noExampleModel ? <>Built-in examples need a vision model. None is configured.
                  {studio && " You can record robot demonstrations in the scene editor without one."}</>
                : "Choose a built-in example to see its output here. Recordings from the Scene editor appear in Scene recordings."}
            </EmptyState>}
            {inspected && (
              <p className="label inspected-context">
                <span>{inspected.title}</span>
                {" · "}
                <span>{[inspected.simulatorLabel, inspected.method, inspected.model, inspected.source].filter(Boolean).join(" · ")}</span>
              </p>
            )}
            {viewControls}
            <PolicyDiagnostics run={run} />
            {id && media}
          </section>

          <div className="sim-lower">
            {(id || !library) && <section className="card facts-card" aria-labelledby="telemetry-title">
              <div className="card-title">
                <h2 className="h2" id="telemetry-title">
                  Run telemetry
                </h2>
                {datasetLink}
              </div>
              <Facts run={run} />
              {run?.error && <Banner tone="danger">{run.error}</Banner>}
              {run && (
                <details key={run.id} className="run-details">
                  <summary>Run files</summary>
                  <RunFiles run={run} />
                </details>
              )}
              {run && <StudioNote key={run.id + "-studio"} run={run} />}
            </section>}
            <RtxTelemetry />
          </div>
        </div>
      </div>
    </div>
  );
}
