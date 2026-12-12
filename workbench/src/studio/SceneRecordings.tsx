import { Select } from "../ui/Select";
import { useState } from "react";
import { useAuth } from "../auth";
import { usePoll } from "../data";
import { site } from "../site";
import { recordHref } from "../research/api";
import { Banner, EmptyState, Icon, PanelPending, StatusBadge } from "../ui";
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

export function SceneRecordings() {
  const { status, access } = useAuth();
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
  const titles = new Map(scenes.data?.scenes.map((s) => [s.id, s.name]));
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
  const current = Math.min(page, pages - 1);
  return (
    <div className="page run-history">
      <header className="page-header">
        <h1>Scene recordings</h1>
        <span className="spacer" />
        <a className="btn" href={recordHref("runs")} target="_top">
          <Icon name="history" />
          Run history
        </a>
        <a className="btn" href={studioHref()} target="_top">
          <Icon name="layers" />
          Scene editor
        </a>
      </header>
      <section className="card history-card" aria-label="Scene simulation runs">
        <div className="page-tools">
          <label className="search">
            <Icon name="search" />
            <input
              type="search"
              aria-label="Search scene recordings"
              value={query}
              placeholder="Search scenes, runs, checkpoints…"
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
        {!data ? (
          <PanelPending label="Loading scene recordings…" error={error} retry={() => refresh(n => n + 1)} />
        ) : !data.runs.length ? (
          <EmptyState icon="video" title="No scene recordings yet"
            action={editor && <a className="btn sm" href={demonstrationHref()}>Set up a demonstration</a>}>
            {editor ? "Save a scene with a robot, choose Demonstrations under Scene simulation, then select Run simulation."
              : "A workspace editor can run a saved scene. Its recording will appear here."}
          </EmptyState>
        ) : !rows.length ? (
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
                      <time
                        dateTime={new Date(r.created_at * 1000).toISOString()}
                      >
                        {new Date(r.created_at * 1000).toLocaleString()}
                      </time>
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
