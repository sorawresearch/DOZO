// Run history table. Source: design/prototype/Runs.dc.html and Feedback.dc.html.
// Lists the simulation runs of the active workspace one page at a time from
// GET /api/runs/library?view=history (search, simulator and Runs/Trash filters are applied by the server).
// An operator opens a run in Simulation, starts a dataset from a run with a dataset recording, and moves runs to
// Trash or restores them (POST /api/runs/RUN/trash|restore). Viewers see the same rows read-only. Also exports
// the simulation catalog types and the run-description helper the Simulation page shares.
import { LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
import { site } from "../../site";
import { usePoll } from "../../data";
import { useEffect, useRef, useState } from "react";
import { humanize, outcomeTone } from "../format";
import { recordHref } from "../api";
import { Dialog, EmptyState, Icon, Segmented, StatusBadge, Time, useToast } from "../../ui";

/** A task of the simulation catalog, with the launch methods (presets) and models it offers. */
export type SimTask = {
  id: string;
  label: string;
  description?: string;
  methods: { preset: string; id?: string; label: string; models?: string[]; default_model?: string | null }[];
};
/** A simulator of the catalog and its tasks. */
export type Simulator = { id: string; label: string; tasks: SimTask[] };
/**
 * What a run record says about where it came from: its archive `name`, whether it was started from the
 * workbench ("web") or the command line ("cli"), and its simulator, method, model, preset and task IDs.
 * Fields are absent on records that never stored them.
 */
export type RunIdentity = {
  name?: string;
  source?: "cli" | "web";
  simulator?: string;
  method?: string;
  model?: string | null;
  preset: string;
  task?: string;
};
/**
 * One history row. `updated_at` is seconds since the epoch (0 or less when unknown). `dataset_channel` is the data
 * channel its trajectory fits, sent only to editors in Runs; `can_trash` is false for a viewer and while a
 * simulator, camera publisher or command-line writer may still be writing the run.
 */
type RunRecord = RunIdentity & {
  id: string;
  state: string;
  outcome: string | null;
  updated_at: number;
  dataset_channel?: string | null;
  trashed: boolean;
  can_trash: boolean;
};
/** Run records with the caller's write flag (`operator`: a workspace editor). */
export type RunLibrary = { records: RunRecord[]; operator: boolean };

/**
 * GET /api/sim/catalog: the simulators that can launch now, simulators that only appear in archived runs, and
 * the catalog revision a launch carries.
 */
export type SimulationCatalog = { simulators: Simulator[]; archive_simulators?: Simulator[]; revision: string };

/** Simulators by ID, for `describeRun`. */
export function indexCatalog(simulators: Simulator[]) {
  return new Map(simulators.map((sim) => [sim.id, sim]));
}

/**
 * Display names for a run from the catalog: the simulator label, the task label (matched by task ID or label),
 * and the launch source as "CLI" or "Web". Values missing from the catalog fall back to the recorded IDs, and the
 * title to "Unknown task".
 */
export function describeRun(index: ReturnType<typeof indexCatalog>, run: RunIdentity) {
  const sim = run.simulator ? index.get(run.simulator) : undefined;
  const task = sim?.tasks.find((task) => task.id === run.task || task.label === run.task);
  // A missing historical method cannot be reconstructed from the current launch menu.
  return {
    simulatorId: run.simulator,
    simulatorLabel: sim?.label || run.simulator,
    method: run.method,
    model: run.model,
    source: run.source === "cli" ? "CLI" : run.source === "web" ? "Web" : undefined,
    title: task?.label || run.task || "Unknown task",
  };
}

// Rows per page, from the site profile.
const pageSize = site.ui.history_page_size;

/**
 * One history page. `page` is the zero-based page the server served (clamped to the last page), `total` the rows
 * matching every filter, and `counts` the runs in each location before the search and simulator filters.
 */
type HistoryPage = RunLibrary & {page:number; total:number; counts:{runs:number; trash:number}};

/**
 * The table's filters, kept by the page so Archive analysis can follow the simulator filter: the search text,
 * a simulator ID ("" for all), Runs or Trash, and the zero-based page.
 */
export type HistoryFilters = { query: string; simFilter: string; trash: "runs" | "trash"; page: number };

/**
 * The Run history table with its filters, paging and Trash actions.
 *
 * @param revision Bumped by the page after a write; a change forces an immediate re-read of the page.
 * @param simulators Catalog simulators for the filter menu.
 * @param catalog The same simulators by ID, for run titles.
 * @param selection The current filters; any filter change returns to the first page.
 * @param onChange Receives the next filters.
 * @param refresh Asks the page to bump `revision`; called after every trash or restore attempt.
 * @param onReady Called once when the first page or its error has arrived, so a link to the analysis section can
 *   scroll after the table has its height.
 */
export function RunHistory({
  revision, simulators, catalog, selection, onChange, refresh, onReady,
}: {
  revision: number; simulators: Simulator[]; catalog: ReturnType<typeof indexCatalog>;
  selection: HistoryFilters; onChange: (next: HistoryFilters) => void; refresh: () => void;
  onReady?: () => void;
}) {
  const toast = useToast();
  const { trash, query, simFilter, page } = selection;
  const filter = (changes: Partial<HistoryFilters>) => onChange({ ...selection, page: 0, ...changes });
  // `target` is the run awaiting the Move to Trash confirmation ("" when none). `busy` allows one write at a time.
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  // Every filter is part of the URL, so a filter change is a new read and the previous page is not shown under it.
  const filters = new URLSearchParams({view:"history", location:trash, page:String(page), limit:String(pageSize)});
  if (simFilter) filters.set("simulator", simFilter);
  if (query.trim()) filters.set("q", query.trim());
  const {data:library, error} = usePoll<HistoryPage>("/api/runs/library?" + filters, site.ui.library_poll_ms, revision);
  // A direct section link must land below the loaded table, without scrolling again on filter changes.
  const notified = useRef(false);
  useEffect(() => {
    if (!onReady) notified.current = false;
    else if (!notified.current && (library || error)) {
      notified.current = true;
      onReady();
    }
  }, [onReady, library, error]);
  const records = library?.records ?? [];
  const counts = library?.counts ?? {runs:0, trash:0};
  const total = library?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  // The server clamps a page past the end, so paging follows the page it served rather than the requested one.
  const index = library?.page ?? page;
  const start = index * pageSize;
  const confirming = records.find((row) => row.id === target);
  // "Task · archive name" for toasts and the confirmation; the bare ID when the row is not on the current page.
  const label = (id: string) => {
    const row = records.find((row) => row.id === id);
    return (row ? describeRun(catalog, row).title + " · " : "") + (row?.name || id);
  };

  /**
   * Move run `id` to Trash or restore it with POST /api/runs/RUN/trash|restore (the action is also the
   * X-Workcell-Action), bounded by the site's action timeout. Trash is a reversible marker: the run and its
   * recordings are hidden, not deleted. A successful trash offers Undo, which restores without offering Undo
   * again. The server refuses with 409 while a writer is still active. Success or failure is a toast; the
   * confirmation closes and the table re-reads either way.
   */
  async function update(id: string, action: "trash" | "restore", undo = false) {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/runs/" + encodeURIComponent(id) + "/" + action, {
        method: "POST",
        headers: { "X-Workcell-Action": action },
        signal: AbortSignal.timeout(site.ui.action_timeout_ms),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || "Record update failed (HTTP " + res.status + ")");
      }
      toast({
        tone: "success",
        title: action === "trash" ? "Moved to Trash" : "Restored to Runs",
        body: label(id),
        action: action === "trash" && !undo ? { label: "Undo", onClick: () => update(id, "restore", true) } : undefined,
      });
    } catch (e) {
      toast({
        tone: "danger",
        title: action === "trash" ? "Could not move run to Trash" : "Could not restore run",
        body: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
      setTarget("");
      refresh();
    }
  }

  return (
    <>
      <header className="page-header">
        <h1>Run history</h1>
        <span className="spacer" />
        <a className="btn" href={recordHref("runs", {scope:"scene"})} target="_top">
          <Icon name="layers" size={14}/> Scene recordings
        </a>
        <a className="btn primary" href={recordHref("simulation")} target="_top">
          <Icon name="play" size={13} stroke={2} />
          New run
        </a>
      </header>
      <div className="page-tools" style={{ marginLeft: 0 }} role="search" aria-label="Filter runs">
        <label className="search history-search">
          <Icon name="search" />
          <input
            aria-label="Search runs"
            type="search"
            value={query}
            placeholder="Search runs, tasks, sources…" maxLength={256}
            onChange={(e) => filter({ query: e.target.value })}
          />
        </label>
        <span className="sim-select sm">
          <Select
            aria-label="Filter by simulator"
            value={simFilter}
            onValueChange={(value) => filter({ simFilter: value })}
          >
            <option value="">All simulators</option>
            {simulators.map((sim) => (
              <option key={sim.id} value={sim.id}>
                {sim.label}
              </option>
            ))}
          </Select>
        </span>
        <Segmented
          label="Record location"
          value={trash}
          onChange={(value) => filter({ trash: value })}
          options={[
            ["runs", <>Runs<span className="label num">{library ? counts.runs : "–"}</span></>],
            ["trash", <><Icon name="trash" size={13} />Trash<span className="label num">{library ? counts.trash : "–"}</span></>],
          ]}
        />
      </div>

      <section className="history-card" aria-label={trash === "trash" ? "Trash" : "Runs"}>
        {error && !library ? (
          <EmptyState icon="fail" tone="danger" title="Run history unavailable">
            {error}
          </EmptyState>
        ) : library && total === 0 ? (
          counts[trash] ? (
            <EmptyState
              icon="search"
              title="No runs match these filters"
              action={
                <button
                  className="btn"
                  onClick={() => filter({ query: "", simFilter: "" })}
                >
                  Clear filters
                </button>
              }
            >
              Try another search term or simulator.
            </EmptyState>
          ) : trash === "trash" ? (
            <EmptyState icon="trash" title="Trash is empty">
              Runs you move to Trash appear here until you restore them.
            </EmptyState>
          ) : (
            <EmptyState
              icon="sim"
              title="No simulation runs yet"
            >
              Runs you start from Simulation or the command line appear here.
            </EmptyState>
          )
        ) : (
          <>
            <div className="table-scroll">
              <table className="data-table history-table" aria-label={trash === "trash" ? "Trashed simulation records" : "Simulation records"}>
                <thead>
                  <tr>
                    <th scope="col">Run / task</th>
                    <th scope="col">Simulator</th>
                    <th scope="col">State / outcome</th>
                    <th scope="col" className="num" style={{ fontFamily: "inherit" }}>
                      Updated
                    </th>
                    <th scope="col" className="num" style={{ fontFamily: "inherit" }}>
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {!library && <LoadingTableRow columns={5} label="Loading run history…" />}
                  {library && records.map((row) => {
                    const info = describeRun(catalog, row);
                    const details = [info.method, info.model || (info.method ? "Model unrecorded" : ""), info.source].filter(Boolean).join(" · ");
                    const channel = row.dataset_channel;
                    // Why Move to Trash is disabled, shown as its title: a viewer, or a run still being written.
                    const lock = !library.operator ? "Read-only workspace" : !row.can_trash ? "A simulator or camera publisher is still writing" : "";
                    return (
                      <tr key={row.id}>
                        <td>
                          {trash === "trash" ? (
                            <span className="history-run">
                              <strong>{info.title}</strong>
                              <span className="mono label">{row.name || row.id}</span>
                            </span>
                          ) : (
                            <a className="history-run" href={recordHref("simulation", { run: row.id })} target="_top" aria-label={"Open " + row.id}>
                              <strong>
                                {info.title}
                                <Icon name="external" size={13} />
                              </strong>
                              <span className="mono label">{row.name || row.id}</span>
                            </a>
                          )}
                        </td>
                        <td>
                          <span className="history-cell">
                            <span>{info.simulatorLabel || "—"}</span>
                            {details && <span className="label clip" title={details}>{details}</span>}
                          </span>
                        </td>
                        <td>
                          <span className="history-cell state">
                            <StatusBadge status={row.state} />
                            {row.outcome && <span className={"label t-" + outcomeTone(row.outcome)}>{humanize(row.outcome)}</span>}
                          </span>
                        </td>
                        <td className="num mono history-time">
                          <Time at={row.updated_at > 0 ? row.updated_at : null} />
                        </td>
                        <td className="num">
                          <span className="history-actions">
                            {trash === "trash" ? (
                              <button
                                className="btn sm"
                                aria-label={"Restore " + row.id}
                                title={library.operator ? "Restore run" : "Read-only workspace"}
                                disabled={busy || !library.operator}
                                onClick={() => update(row.id, "restore")}
                              >
                                <Icon name="undo" size={14} />
                                Restore
                              </button>
                            ) : (
                              <>
                                {/* Create dataset opens the builder with this run preselected and its channel fixed. */}
                                {/* Disabled for a viewer, or when the run recorded no trajectory a data channel can read. */}
                                {library.operator && channel ? (
                                  <a
                                    className="icon-btn bordered"
                                    href={recordHref("data", { source: row.id, channel })}
                                    target="_top"
                                    aria-label={"Create dataset from " + row.id}
                                    title="Create dataset from run"
                                  >
                                    <Icon name="data" size={14} />
                                  </a>
                                ) : (
                                  <button
                                    className="icon-btn bordered"
                                    disabled
                                    aria-label={"Create dataset from " + row.id}
                                    title={!library.operator ? "Read-only workspace" : "This run has no dataset recording"}
                                  >
                                    <Icon name="data" size={14} />
                                  </button>
                                )}
                                <button
                                  className="icon-btn bordered"
                                  aria-label={"Move " + row.id + " to Trash"}
                                  title={lock || "Move to Trash"}
                                  disabled={busy || !!lock}
                                  onClick={() => setTarget(row.id)}
                                >
                                  <Icon name="trash" size={14} />
                                </button>
                              </>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {library && <footer className="history-paging">
              <span className="mono label">
                {start + 1}–{Math.min(start + pageSize, total)} of {total} {total === 1 ? "run" : "runs"}
              </span>
              <button className="btn" disabled={!index} onClick={() => filter({ page: index - 1 })}>
                Previous
              </button>
              <button className="btn" disabled={index >= pages - 1} onClick={() => filter({ page: index + 1 })}>
                Next
              </button>
            </footer>}
          </>
        )}
      </section>

      {/* The confirmation rechecks the row from the latest page: a viewer or a run that became busy cannot be trashed. */}
      <Dialog
        open={!!target}
        onClose={() => !busy && setTarget("")}
        title="Move run to Trash?"
        subtitle={label(target)}
        icon="trash"
        tone="danger"
        compact
        footer={
          <>
            <button className="btn" disabled={busy} onClick={() => setTarget("")}>
              Cancel
            </button>
            <button className="btn danger" disabled={busy || !library?.operator || !confirming?.can_trash} onClick={() => update(target, "trash")}>
              {busy ? "Moving…" : "Move to Trash"}
            </button>
          </>
        }
      >
        <p style={{ margin: 0 }}>The run and its recordings will be hidden from the monitor. You can restore them from Trash.</p>
      </Dialog>
    </>
  );
}
