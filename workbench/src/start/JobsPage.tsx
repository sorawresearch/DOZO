// Jobs (#jobs): this workspace's simulation runs, training runs, studies and evaluations in one list. Each source keeps its
// own list API and page; this page reads those lists, links every row to its record and never writes. It polls
// /api/studies/runs, /api/runs/library?view=history and /api/scenes/runs (only with the MuJoCo Studio component) at the library
// cadence, and /api/training/jobs?view=registry and /api/training/vla?view=registry at the jobs cadence of the
// site profile. main.tsx loads it lazily for the "jobs" route; tests/start.mjs drives it in the browser fixture.
import { useState } from "react";
import { useAuth } from "../auth";
import { usePoll } from "../data";
import { jobsPath, recordHref, type Job, type Recipe } from "../research/api";
import { humanize } from "../research/format";
import { runsPath as studyRunsPath, type Run as StudyRun } from "../research/studies/api";
import { vlaPath, type VlaRun } from "../research/vlaApi";
import { routeHref } from "../routes";
import { site } from "../site";
import { experimentNames, studioHref } from "../studio/sceneApi";
import { Banner, EmptyState, PageHeader, Segmented, StatusBadge, Time } from "../ui";
import { LoadingTableRow } from "../ui/LoadingState";
import { studioInstalled, type RunPage, type RunRow, type SceneRuns } from "./reads";
import "./start.css";
import { plural } from "../ui/plural";

/** The Type column and filter: scene recordings count as simulation, VLA benchmark runs as evaluation. */
type Kind = "simulation" | "training" | "evaluation" | "study";
/** The Status filter. Several server states fold into each group. */
type Group = "active" | "completed" | "failed" | "cancelled";
/** List rows carry their owner from the workspace's resource grants; older gateways omit it. */
type Owned = { owner?: string | null };
/**
 * One row of the Jobs table.
 * - `key`: unique across sources (source prefix plus record ID).
 * - `title`: what the job is; `detail`: the muted second line (simulator, instruction, epochs, suite or recipe) and the ID.
 * - `state`: the source's own state string, drawn by StatusBadge and grouped by the Status filter.
 * - `owner`: the account that owns the record, or null when the list does not say.
 * - `started`: UNIX seconds the job started (or was created), null when unknown; drawn with the shared time format.
 * - `order`: the sort key in UNIX seconds, newest first: the start time, else the last update or creation time.
 * - `href`: the record's own deep link on its page.
 */
export type JobRow = { key: string; kind: Kind; title: string; detail: string; state: string; owner: string | null;
  started: number | null; order: number; href: string };

const kinds = [["all", "All"], ["simulation", "Simulation"], ["training", "Training"], ["evaluation", "Evaluation"], ["study", "Study"]] as const;
const groups = [["all", "All"], ["active", "Active"], ["completed", "Completed"], ["failed", "Failed"], ["cancelled", "Cancelled"]] as const;
const kindLabel: Record<Kind, string> = { simulation: "Simulation", training: "Training", evaluation: "Evaluation", study: "Study" };
// Server states per Status group. A state outside this map (for example preview or unfinalized) shows only under All.
const groupOf: Record<string, Group> = {
  queued: "active", starting: "active", running: "active", waiting: "active",
  completed: "completed", finished: "completed",
  failed: "failed", interrupted: "failed", integrity_error: "failed",
  cancelled: "cancelled",
};
/** The newest rows across all sources. Each list page keeps the full history. */
const SHOWN = 100;

/**
 * One list of rows from the workspace registries, newest first. Unread sources contribute nothing.
 * `runs` are Run history rows, `scenes` Scene editor runs, `training` the training registry with its recipes (for
 * the recipe label) and `vla` the VLA registry, whose benchmark runs become evaluations. Pure; exported so the rows
 * can be built without the page.
 */
export function jobRows({ runs, scenes, training, vla, studies }: {
  studies?: StudyRun[];
  runs?: (RunRow & Owned & { started_at?: number | null })[]; scenes?: SceneRuns["runs"];
  training?: { jobs: (Job & Owned)[]; recipes: Recipe[] }; vla?: (VlaRun & Owned & { started_at?: number })[];
}): JobRow[] {
  const rows: JobRow[] = [];
  for (const r of runs ?? []) rows.push({ key: "run " + r.id, kind: "simulation", title: r.task ? humanize(r.task) : r.name || r.id,
    detail: [r.simulator, r.id].filter(Boolean).join(" · "), state: r.state, owner: r.owner ?? null,
    started: r.started_at ?? null, order: r.started_at ?? r.updated_at, href: recordHref("simulation", { run: r.id }) });
  for (const r of scenes ?? []) rows.push({ key: "scene " + r.id, kind: "simulation", title: experimentNames[r.mode] ?? humanize(r.mode),
    detail: [r.instruction || r.task_id, r.id].filter(Boolean).join(" · "), state: r.state, owner: (r as Owned).owner ?? null,
    started: r.created_at, order: r.created_at, href: studioHref(r.scene_id, r.id) });
  for (const j of training?.jobs ?? []) rows.push({ key: "train " + j.id, kind: "training",
    title: "Train " + (training!.recipes.find(r => r.id === j.recipe)?.label ?? j.recipe), detail: `${plural(j.epochs, "epoch")} · ${j.id}`,
    state: j.state, owner: j.owner ?? null, started: j.created_at, order: j.created_at, href: recordHref("training", { view: "runs", job: j.id }) });
  for (const r of vla ?? []) rows.push({ key: "vla " + r.id, kind: r.kind === "benchmark" ? "evaluation" : "training", title: r.label || r.id,
    detail: [r.kind === "benchmark" ? r.suite : r.recipe, r.id].filter(Boolean).join(" · "), state: r.state, owner: r.owner ?? null,
    started: r.started_at ?? r.created_at, order: r.started_at ?? r.created_at, href: recordHref("training", { view: "runs", job: r.id }) });
  for (const r of studies ?? []) rows.push({ key: "study " + r.id, kind: "study", title: r.title || r.study_id,
    detail: [r.phase, r.id].filter(Boolean).join(" · "), state: r.state, owner: r.actor || null,
    started: r.started_at ?? r.created_at, order: r.started_at ?? r.created_at, href: recordHref("studies", { study: r.study_id, run: r.id }) });
  return rows.sort((a, b) => b.order - a.order);
}

/** The Jobs page. Read-only: every row links to the page that owns the record. */
export default function JobsPage() {
  const { user, workspace } = useAuth();
  // A workspace or account change remounts the list, so no row or late reply crosses into the next scope.
  return <JobList key={user + "\n" + workspace} />;
}

/** The filters and the table for one account and workspace. */
function JobList() {
  const [kind, setKind] = useState<(typeof kinds)[number][0]>("all");
  const [group, setGroup] = useState<(typeof groups)[number][0]>("all");
  const studio = studioInstalled();
  const history = site.ui.library_poll_ms, live = site.research_ui?.jobs_poll_ms ?? site.ui.library_poll_ms;
  const runs = usePoll<RunPage>("/api/runs/library?view=history&limit=" + SHOWN, history);
  const studies = usePoll<{ runs: StudyRun[] }>(studyRunsPath, history);
  const scenes = usePoll<SceneRuns>(studio ? "/api/scenes/runs" : null, history);
  const training = usePoll<{ jobs: Job[]; recipes: Recipe[] }>(jobsPath + "?view=registry", live);
  const vla = usePoll<{ runs: VlaRun[] }>(vlaPath + "?view=registry", live);
  // [name for the failure banner, read, whether this installation has the source].
  const sources = [["Simulation runs", runs, true], ["Scene recordings", scenes, studio], ["Training runs", training, true], ["Evaluations", vla, true], ["Studies", studies, true]] as const;
  const read = sources.filter(([, , used]) => used);
  // Losing access to any source hides every row: they all belong to the same workspace.
  const denied = read.some(([, r]) => r.accessDenied);
  const pending = read.some(([, r]) => r.data == null && !r.error && !r.unavailable);
  const failed = read.filter(([, r]) => r.data == null && (r.error || r.unavailable) && !r.accessDenied).map(([name]) => name);
  const all = denied ? [] : jobRows({ runs: runs.data?.records, scenes: scenes.data?.runs, training: training.data ?? undefined, vla: vla.data?.runs, studies: studies.data?.runs });
  const shown = all.filter(r => (kind === "all" || r.kind === kind) && (group === "all" || groupOf[r.state] === group));
  // The count beside each type ignores the Status filter: it counts every loaded row of that type.
  const count = (k: Kind) => all.filter(r => r.kind === k).length;

  return <div className="page jobs-page">
    <PageHeader title="Jobs">
      <a className="btn sm" href={routeHref("runs")}>Run history</a>
      <a className="btn sm" href={routeHref("trainingRuns")}>Manage runs</a>
      <a className="btn sm" href={routeHref("benchmarks")}>Benchmarks</a>
    </PageHeader>
    <p className="label jobs-intro">Simulation runs, training runs, studies and evaluations in this workspace, newest first. Open a job for its record.</p>
    <div className="jobs-filters" role="search" aria-label="Filter jobs">
      <Segmented label="Job type" value={kind} onChange={setKind}
        options={kinds.map(([id, label]) => [id, id === "all" ? label : <>{label}<span className="label num">{count(id)}</span></>] as const)} />
      <Segmented label="Status" value={group} onChange={setGroup} options={groups} />
    </div>
    {!!failed.length && !denied && <Banner tone="warn">{failed.join(", ")} could not be read. The other lists are shown.</Banner>}
    {denied ? <EmptyState icon="lock" title="Jobs unavailable">This workspace's jobs are no longer available to your account.</EmptyState>
      : !pending && !all.length && !failed.length ? <EmptyState icon="list" title="No jobs yet">
        Simulation runs, training runs, studies and evaluations you start in this workspace appear here.</EmptyState>
      : !pending && all.length > 0 && !shown.length ? <EmptyState icon="search" title="No jobs match these filters"
        action={<button type="button" className="btn" onClick={() => { setKind("all"); setGroup("all"); }}>Clear filters</button>} />
      : <div className="table-scroll">
        <table className="data-table jobs-table" aria-label="Jobs">
          <thead><tr>
            <th scope="col">Job</th><th scope="col">Type</th><th scope="col">Status</th><th scope="col">Owner</th><th scope="col">Started</th>
          </tr></thead>
          <tbody>
            {shown.slice(0, SHOWN).map(r => <tr key={r.key}>
              <td><a className="jobs-title" href={r.href}><strong>{r.title}</strong><span className="mono label">{r.detail}</span></a></td>
              <td>{kindLabel[r.kind]}</td>
              <td><StatusBadge status={r.state} /></td>
              <td>{r.owner ?? "—"}</td>
              <td><Time at={r.started} /></td>
            </tr>)}
            {pending && <LoadingTableRow columns={5} label="Loading jobs…" />}
          </tbody>
        </table>
      </div>}
    {shown.length > SHOWN && <p className="label">Showing the newest {SHOWN}. Each list page keeps the full history.</p>}
  </div>;
}
