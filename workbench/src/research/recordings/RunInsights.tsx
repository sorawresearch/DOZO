// Archive analysis on the Run history page. Source: design/prototype/Runs.dc.html.
import { site } from "../../site";
import { ChartMark } from "../ChartReading";
import { usePoll } from "../../data";
import { EmptyState, Icon, Skeleton } from "../../ui";
import type { Simulator } from "./RunHistory";

type Group = {
  simulator: string; task: string; method: string; model: string | null; grasp_config_revision?: string | null;
  runs: number; scored: number; successes: number; success_rate: number | null;
};
type Field = {
  name: string; dtype: string; count: number; missing: number;
  minimum?: number | null; maximum?: number | null;
};
type RecordRow = {
  id: string; simulator: string; task: string; method: string; model: string | null; grasp_config_revision?: string | null;
  state: string; outcome: boolean | null; measurements: Record<string, number>;
};
type Report = { runs: number; scored: number; by_method: Group[]; fields: Field[]; records: RecordRow[] };

function downloadMeasurements(fields: Field[], records: RecordRow[]) {
  const measures = fields.map(field => field.name);
  const headers = ["id", "simulator", "task", "method", "model", "state", "outcome", "grasp_config_revision", ...measures];
  const rows = records.map(row => [
    row.id, row.simulator, row.task, row.method, row.model, row.state, row.outcome, row.grasp_config_revision,
    ...measures.map(name => row.measurements[name]),
  ]);
  function csvCell(value: string | number | boolean | null | undefined) {
    if (typeof value !== "string") return value == null ? "" : String(value);
    const text = /^[=+@\-\t\r]/.test(value) ? "'" + value : value;
    return '"' + text.replaceAll('"', '""') + '"';
  }
  const csv = [headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "dozo-run-measurements.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1, minimumFractionDigits: 1 });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const tabs = [["outcomes", "Task outcomes"], ["fields", "Field coverage"]] as const;

export type AnalysisTab = typeof tabs[number][0];

/** Outcome rates and measurement coverage for the runs that match the page's simulator filter. */
export function RunInsights({ simulators, simulator, revision, tab, setTab }: {
  simulators: Simulator[]; simulator: string; revision: number;
  tab: AnalysisTab; setTab: (tab: AnalysisTab) => void;
}) {
  const { data, error } = usePoll<Report>("/api/runs/insights", site.ui.insights_poll_ms, revision);
  const groups = data?.by_method.filter(row => !simulator || row.simulator === simulator) ?? [];
  const records = data?.records.filter(row => !simulator || row.simulator === simulator) ?? [];
  const runs = groups.reduce((n, row) => n + row.runs, 0);
  const scored = groups.reduce((n, row) => n + row.scored, 0);
  return (
    <>
      <div className="card-head">
        <div className="seg" role="tablist" aria-label="Archive analysis view">
          {tabs.map(([id, label]) => (
            <button key={id} id={"analysis-tab-" + id} role="tab" aria-selected={tab === id} aria-controls={"analysis-" + id}
              tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}
              onKeyDown={e => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                const next = tab === "outcomes" ? "fields" : "outcomes";
                setTab(next);
                document.getElementById("analysis-tab-" + next)?.focus();
              }}>
              {label}
            </button>
          ))}
        </div>
        {data && (
          <span className="label">
            {tab === "outcomes"
              ? `${scored} of ${runs} visible ${runs === 1 ? "run has" : "runs have"} a scored task outcome.`
              : `Measurement coverage across ${data.runs} visible runs.`}
          </span>
        )}
        <span className="spacer" />
        <button className="btn" disabled={!records.length} onClick={() => data && downloadMeasurements(data.fields, records)}>
          <Icon name="download" size={14} />
          Export run data (CSV)
        </button>
      </div>
      {error && !data ? (
        <EmptyState icon="fail" tone="danger" title="Archive analysis unavailable">{error}</EmptyState>
      ) : !data ? (
        <div className="history-loading" role="status" aria-label="Reading experiment records">
          {Array.from({ length: 4 }, (_, i) => <Skeleton key={i} height={16} />)}
        </div>
      ) : tab === "outcomes" ? (
        <div role="tabpanel" id="analysis-outcomes" aria-labelledby="analysis-tab-outcomes">
          {groups.length ? (
            <div className="table-scroll">
              <table className="data-table analysis-table">
                <thead><tr><th scope="col">Task / simulator</th><th scope="col">Method / model</th>
                  <th scope="col" className="num">Runs</th><th scope="col" className="num">Passed / scored</th><th scope="col">Pass rate</th></tr></thead>
                <tbody>{groups.map(row => {
                  const s = simulators.find(s => s.id === row.simulator);
                  const task = s?.tasks.find(t => t.id === row.task)?.label ?? row.task;
                  const rate = row.success_rate == null ? "Unscored" : percent.format(row.success_rate);
                  const outcome = row.scored ? `${row.successes} of ${row.scored} passed (${rate})` : "No scored runs";
                  return <tr key={JSON.stringify([row.simulator, row.task, row.method, row.model, row.grasp_config_revision])}>
                    <td><span className="history-cell"><span>{task}</span>
                      <span className="label" title={row.grasp_config_revision || undefined}>{s?.label ?? row.simulator}{row.task === "yellow_cube_grasp" && (" · " + (row.grasp_config_revision ? "grasp " + row.grasp_config_revision.slice(0, 8) : "Legacy protocol"))}</span></span></td>
                    <td><span className="history-cell"><span>{row.method}</span><span className="label mono">{row.model ?? "Model unrecorded"}</span></span></td>
                    <td className="num mono">{row.runs}</td>
                    <td className="num mono muted">{row.scored ? row.successes + " / " + row.scored : "—"}</td>
                    <td>
                      <ChartMark className="pass-rate" reading={`${row.method} · ${task} · ${outcome} · ${row.runs - row.scored} unscored`}>
                        <span className="progress"><span style={{ width: (row.success_rate ?? 0) * 100 + "%" }} /></span>
                        <span className={"mono" + (row.success_rate == null ? " label" : "")}>{rate}</span>
                      </ChartMark>
                    </td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          ) : (
            <EmptyState icon="bars" title="No runs match this selection">Outcome rates appear once a run of this simulator is archived.</EmptyState>
          )}
          <p className="label analysis-note">Each rate uses the scored runs in that row. Previews and budget-limited trials remain in the run count.</p>
        </div>
      ) : (
        <div role="tabpanel" id="analysis-fields" aria-labelledby="analysis-tab-fields">
          {data.fields.length ? (
            <div className="table-scroll">
              <table className="data-table analysis-table">
                <thead><tr><th scope="col">Field</th><th scope="col">Type</th><th scope="col" className="num">Present</th>
                  <th scope="col" className="num">Missing</th><th scope="col">Observed range</th></tr></thead>
                <tbody>{data.fields.map(f => <tr key={f.name}><td className="mono">{f.name}</td>
                  <td className="muted">{f.dtype}</td><td className="num mono">{f.count}</td><td className="num mono muted">{f.missing}</td>
                  <td className="mono">{f.minimum == null || f.maximum == null ? "—" : number.format(f.minimum) + " – " + number.format(f.maximum)}</td>
                </tr>)}</tbody>
              </table>
            </div>
          ) : (
            <EmptyState icon="table" title="No measurements recorded">Archived runs have not reported any measurement fields yet.</EmptyState>
          )}
        </div>
      )}
    </>
  );
}
