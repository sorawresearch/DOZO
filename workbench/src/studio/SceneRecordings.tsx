// Scene recordings page: every Scene editor run in the active workspace, filtered by search, simulator and
// experiment, paged client side, with links back into the Scene editor to replay or watch each run.
// Reads GET /api/scenes/runs (the server lists only the workspace's runs) and GET /api/scenes for scene
// names. RunHistoryPage renders it for Run history with `scope=scene` in the address.
import { Select } from "../ui/Select";
import { useState } from "react";
import { useAuth } from "../auth";
import { usePoll } from "../data";
import { site } from "../site";
import { recordHref } from "../research/api";
import { Banner, EmptyState, Icon, PanelPending, StatusBadge, Time } from "../ui";
import {
  demonstrationHref,
  experimentNames,
  liveRun,
  policyOutcome,
  sceneApi,
  studioHref,
  type SceneRun,
  type SceneSummary,
} from "./sceneApi";

/**
 * Scene recordings table. Takes no props; the page size is `site.ui.history_page_size`.
 * Editors (or anyone when the gateway runs without sign-in) get a link to set up a demonstration when the
 * list is empty.
 */
export function SceneRecordings() {
  const { status, access } = useAuth();
  // "open" is a gateway without sign-in, where the workbench treats every user as an editor.
  const editor = status === "open" || access?.workspace_edit;
  const [revision, refresh] = useState(0);
  const { data, error } = usePoll<{ runs: SceneRun[] }>(
    sceneApi + "/runs",
    site.ui.library_poll_ms,
    revision,
  );
  const scenes = usePoll<{ scenes: SceneSummary[] }>(
    sceneApi,
    site.ui.catalog_poll_ms,
  );
  const [query, setQuery] = useState(""),
    [engine, setEngine] = useState(""),
    [experiment, setExperiment] = useState(""),
    [page, setPage] = useState(0);
  // Scene revision ID to saved name; a run whose scene is not listed shows a shortened ID instead.
  const titles = new Map(scenes.data?.scenes.map((s) => [s.id, s.name]));
  // Search matches IDs, scene name, stage, state, engine, run type, checkpoint, instruction and outcome.
  const rows = (data?.runs || []).filter(
    (r) =>
      (!engine || r.engine === engine) &&
      (!experiment || r.mode === experiment) &&
      [
        r.id,
        r.scene_id,
        titles.get(r.scene_id),
        r.stage,
        r.state,
        r.engine,
        r.mode,
        experimentNames[r.mode], r.checkpoint_id, r.instruction, policyOutcome(r),
      ]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const size = site.ui.history_page_size,
    pages = Math.max(1, Math.ceil(rows.length / size));
  // Clamp the page when a poll or filter shrinks the list.
  const current = Math.min(page, pages - 1);
  // Until the first list arrives, its read error shows in the table's pending row rather than the banner.
  return (
    <div className="page run-history">
      <header className="page-header">
        <h1>Scene recordings</h1>
        <span className="spacer" />
        <a className="btn" href={recordHref("runs")} target="_top">
          <Icon name="left" />
          Back to Run history
        </a>
      </header>
      <section className="card history-card" aria-label="Scene simulation runs">
        <div className="page-tools">
          <label className="search" style={{ flex: "1 1 18rem", maxWidth: "24rem" }}>
            <Icon name="search" />
            <input
              type="search"
              aria-label="Search scene recordings"
              value={query}
              placeholder="Scene, run or checkpoint…"
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(0);
              }}
            />
          </label>
          <Select
            aria-label="Scene recording simulator"
            value={engine}
            onValueChange={(value) => {
              setEngine(value);
              setPage(0);
            }}
          >
            <option value="">All simulators</option>
            <option value="isaac">Isaac Sim</option>
            <option value="mujoco">MuJoCo</option>
          </Select>
          <Select aria-label="Scene recording experiment" value={experiment}
            onValueChange={(value) => { setExperiment(value); setPage(0); }}>
            <option value="">All experiments</option>
            {Object.entries(experimentNames).map(([value, label]) =>
              <option key={value} value={value}>{label}</option>)}
          </Select>
        </div>
        {((data && error) || scenes.error) && (
          <Banner tone="warn">{error || scenes.error}</Banner>
        )}
        {data && !data.runs.length ? (
          <EmptyState icon="video" title="No scene recordings yet"
            action={editor && <a className="btn sm" href={demonstrationHref()}>Set up a demonstration</a>}>
            {editor ? "Save a scene with a robot, choose Demonstrations under Scene simulation, then select Run simulation."
              : "A workspace editor can run a saved scene. Its recording will appear here."}
          </EmptyState>
        ) : data && !rows.length ? (
          <EmptyState icon="search" title="No matching scene recordings."
            action={<button className="btn sm" onClick={() => {
              setQuery(""); setEngine(""); setExperiment(""); setPage(0);
            }}>Clear filters</button>} />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Saved scene</th>
                  <th>Simulator</th>
                  <th>Experiment</th>
                  <th>State / outcome</th>
                  <th>Created</th>
                  <th>Record</th>
                </tr>
              </thead>
              <tbody>
                {!data && <tr><td className="loading-table-cell" colSpan={6}>
                  <PanelPending label="Loading scene recordings…" error={error} retry={() => refresh(n => n + 1)} />
                </td></tr>}
                {rows.slice(current * size, (current + 1) * size).map((r) => (
                  <tr key={r.id}>
                    <th scope="row">
                      <a href={studioHref(r.scene_id, r.id)} target="_top">
                        {titles.get(r.scene_id) || r.scene_id.slice(0, 18)}
                      </a>
                      <small className="label" style={{ display: "block" }}>
                        {r.id.slice(-12)}
                      </small>
                    </th>
                    <td>{r.engine === "isaac" ? "Isaac Sim" : "MuJoCo"}</td>
                    <td>
                      {experimentNames[r.mode]}
                      {r.checkpoint_id && <small className="label" style={{display: "block"}}>
                        <a href={recordHref("training", {job: r.checkpoint_id})} target="_top">Checkpoint {r.checkpoint_id.slice(-6)}</a>
                      </small>}
                    </td>
                    <td>
                      <StatusBadge status={r.state} />
                      {policyOutcome(r) && <small style={{display: "block"}}>{policyOutcome(r)}</small>}
                    </td>
                    <td>
                      <Time at={r.created_at} />
                    </td>
                    <td>
                      <a
                        className="btn sm"
                        href={studioHref(r.scene_id, r.id)}
                        target="_top"
                      >
                        {r.replay
                          ? "Open replay"
                          : liveRun(r)
                            ? "Watch live"
                            : "Open run"}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <div className="page-tools">
            <button
              className="btn sm"
              disabled={!current}
              onClick={() => setPage(current - 1)}
            >
              Previous
            </button>
            <span>
              {current + 1} / {pages}
            </span>
            <button
              className="btn sm"
              disabled={current + 1 >= pages}
              onClick={() => setPage(current + 1)}
            >
              Next
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
