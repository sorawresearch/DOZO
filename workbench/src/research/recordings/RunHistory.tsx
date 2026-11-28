import { LoadingTableRow } from "../../ui/LoadingState";
import { Select } from "../../ui/Select";
// Run history table. Source: design/prototype/Runs.dc.html and Feedback.dc.html.
import { site } from "../../site";
import { usePoll } from "../../data";
import { useState } from "react";
import { recordHref } from "../api";
import { Dialog, EmptyState, Icon, Segmented, StatusBadge, useToast, type Tone } from "../../ui";

export type SimTask = {
  id: string;
  label: string;
  description?: string;
  methods: { preset: string; id?: string; label: string; models?: string[]; default_model?: string | null }[];
};
export type Simulator = { id: string; label: string; tasks: SimTask[] };
export type RunIdentity = {
  name?: string;
  source?: "cli" | "web";
  simulator?: string;
  method?: string;
  model?: string | null;
  preset: string;
  task?: string;
};
type RunRecord = RunIdentity & {
  id: string;
  state: string;
  outcome: string | null;
  updated_at: number;
  dataset_channel?: string | null;
  trashed: boolean;
  can_trash: boolean;
};
export type RunLibrary = { records: RunRecord[]; operator: boolean };

export type SimulationCatalog = { simulators: Simulator[]; archive_simulators?: Simulator[]; revision: string };

export function indexCatalog(simulators: Simulator[]) {
  return new Map(simulators.map((sim) => [sim.id, sim]));
}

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

/** The in-app page that replays one run. */
export const runHref = (id: string) => recordHref("simulation", {run: id});

/** Outcome codes such as grasp_passed, shown as words. */
export const humanize = (code: string) => (code[0].toUpperCase() + code.slice(1)).replaceAll("_", " ");
// ponytail: keyword match on the archive's free-form outcome codes; replace with a scored flag if the API adds one.
export function outcomeTone(code: string | null | undefined): Tone {
  if (!code) return "neutral";
  if (/fail|error/i.test(code)) return "danger";
  if (/pass|success|verified/i.test(code)) return "success";
  return "neutral";
}

const pageSize = site.ui.history_page_size;
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const older = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
function updated(seconds: number) {
  const date = new Date(seconds * 1000), now = new Date();
  if (date.toDateString() === now.toDateString()) return clock.format(date);
  return (date.getFullYear() === now.getFullYear() ? day : older).format(date);
}

type HistoryPage = RunLibrary & {page:number; total:number; counts:{runs:number; trash:number}};

export function RunHistory({
  revision, simulators, catalog, simFilter, setSimFilter, refresh,
}: {
  revision: number; simulators: Simulator[]; catalog: ReturnType<typeof indexCatalog>;
  simFilter: string; setSimFilter: (id: string) => void; refresh: () => void;
}) {
  const toast = useToast();
  const [trash, setTrash] = useState<"runs" | "trash">("runs");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const filters = new URLSearchParams({view:"history", location:trash, page:String(page), limit:String(pageSize)});
  if (simFilter) filters.set("simulator", simFilter);
  if (query.trim()) filters.set("q", query.trim());
  const {data:library, error} = usePoll<HistoryPage>("/api/runs/library?" + filters, site.ui.library_poll_ms, revision);
  const records = library?.records ?? [];
  const counts = library?.counts ?? {runs:0, trash:0};
  const total = library?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const index = library?.page ?? page;
  const start = index * pageSize;
  const confirming = records.find((row) => row.id === target);
  const label = (id: string) => {
    const row = records.find((row) => row.id === id);
    return (row ? describeRun(catalog, row).title + " · " : "") + (row?.name || id);
  };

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

  const reset = () => setPage(0);
  return (
    <>
      <header className="page-header">
        <h1>Run history</h1>
        <Segmented
          label="Record location"
          value={trash}
          onChange={(value) => {
            setTrash(value);
            reset();
          }}
          options={[
            ["runs", <>Runs<span className="label num">{library ? counts.runs : "–"}</span></>],
            ["trash", <><Icon name="trash" size={13} />Trash<span className="label num">{library ? counts.trash : "–"}</span></>],
          ]}
        />
        <span className="spacer" />
        <label className="search history-search">
          <Icon name="search" />
          <input
            aria-label="Search runs"
            type="search"
            value={query}
            placeholder="Search runs, tasks, sources…" maxLength={256}
            onChange={(e) => {
              setQuery(e.target.value);
              reset();
            }}
          />
        </label>
        <span className="sim-select sm">
          <Select
            aria-label="Filter by simulator"
            value={simFilter}
            onValueChange={(value) => {
              setSimFilter(value);
              reset();
            }}
          >
            <option value="">All simulators</option>
            {simulators.map((sim) => (
              <option key={sim.id} value={sim.id}>
                {sim.label}
              </option>
            ))}
          </Select>
        </span>
        <a className="btn" href={recordHref("runs", {scope:"scene"})} target="_top">
          <Icon name="layers" size={14}/> Scene recordings
        </a>
        <a className="btn" href={recordHref("simulation")} target="_top">
          <Icon name="play" size={13} stroke={2} />
          New run
        </a>
      </header>

      <section className="card history-card" aria-label={trash === "trash" ? "Trash" : "Runs"}>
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
                  onClick={() => {
                    setQuery("");
                    setSimFilter("");
                    reset();
                  }}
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
              action={
                <a className="btn primary" href={recordHref("simulation")} target="_top">
                  <Icon name="play" size={13} stroke={2} />
                  New run
                </a>
              }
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
                    <th scope="col" className="num">
                      Updated
                    </th>
                    <th scope="col" className="num">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {!library && <LoadingTableRow columns={5} label="Loading run history…" />}
                  {library && records.map((row) => {
                    const info = describeRun(catalog, row);
                    const channel = row.dataset_channel;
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
                            <a className="history-run" href={runHref(row.id)} target="_top" aria-label={"Open " + row.id}>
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
                            <span className="label clip">
                              {[info.method, info.model || (info.method ? "Model unrecorded" : ""), info.source].filter(Boolean).join(" · ")}
                            </span>
                          </span>
                        </td>
                        <td>
                          <span className="history-cell state">
                            <StatusBadge status={row.state} />
                            {row.outcome && <span className={"label t-" + outcomeTone(row.outcome)}>{humanize(row.outcome)}</span>}
                          </span>
                        </td>
                        <td className="num mono history-time">
                          {row.updated_at > 0 ? (
                            <time dateTime={new Date(row.updated_at * 1000).toISOString()}>{updated(row.updated_at)}</time>
                          ) : (
                            "—"
                          )}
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
              <button className="btn" disabled={!index} onClick={() => setPage(index - 1)}>
                Previous
              </button>
              <button className="btn" disabled={index >= pages - 1} onClick={() => setPage(index + 1)}>
                Next
              </button>
            </footer>}
          </>
        )}
      </section>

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
