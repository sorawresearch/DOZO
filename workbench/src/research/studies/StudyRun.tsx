import { useMemo, useState } from "react";
import type uPlot from "uplot";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, StatusBadge } from "../../ui";
import { LoadingState } from "../../ui/LoadingState";
import { timestamp } from "../api";
import { TrainingChart } from "../LossPlot";
import {
  active,
  cancelRun,
  duration,
  filePath,
  formatNumber,
  reasons,
  runPath,
  type Cell,
  type Report,
  type ReportChart,
  type RunDetail,
} from "./api";

const short = (value: string | null | undefined) => (value ? value.slice(0, 12) : "—");
const cell = (value: Cell) =>
  value === null ? "—" : typeof value === "number" ? formatNumber(value) : typeof value === "boolean" ? (value ? "Yes" : "No") : value;
// The theme defines six series colours. A chart with more lines repeats them in order.
const lineColor = (index: number) => "--series-" + ((index % 6) + 1);
const pin = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
function bytes(size: number | null) {
  if (size == null) return "Size unavailable";
  if (size < 1024) return size + " B";
  if (size < 1048576) return (size / 1024).toFixed(1) + " KiB";
  return (size / 1048576).toFixed(1) + " MiB";
}

/** Lines of one chart on a shared x axis. A line has no sample where another line has one. */
function aligned(chart: ReportChart): uPlot.AlignedData {
  const xs = Array.from(new Set(chart.lines.flatMap((line) => line.points.map((point) => point[0] as number)))).sort(
    (a, b) => a - b,
  );
  return [
    xs,
    ...chart.lines.map((line) => {
      const values = new Map(line.points.map((point) => [point[0] as number, point[1]]));
      return xs.map((x) => values.get(x) ?? null);
    }),
  ] as uPlot.AlignedData;
}

function ReportChartView({ chart }: { chart: ReportChart }) {
  const data = useMemo(() => aligned(chart), [chart]);
  const intervals = chart.lines.some((line) => line.points.some((point) => point.length === 4));
  return (
    <div className="study-chart">
      <TrainingChart
        title={chart.title}
        caption={chart.y_label}
        series={chart.lines.map((line, index) => ({ label: line.name, color: lineColor(index) }))}
        data={data}
        xLabel={chart.x_label}
        height={160}
        description={chart.title + ": " + chart.y_label + " by " + chart.x_label}
      />
      <ul className="study-legend" aria-label={chart.title + " lines"}>
        {chart.lines.map((line, index) => (
          <li key={line.name}>
            <i className="dot" style={{ background: `var(${lineColor(index)})` }} />
            {line.name}
          </li>
        ))}
      </ul>
      <details>
        <summary>{intervals ? "Values and intervals" : "Values"}</summary>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Line</th>
                <th className="num">{chart.x_label}</th>
                <th className="num">{chart.y_label}</th>
                {intervals && <th className="num">Interval</th>}
              </tr>
            </thead>
            <tbody>
              {chart.lines.flatMap((line) =>
                line.points.map((point, index) => (
                  <tr key={line.name + ":" + index}>
                    <td>{line.name}</td>
                    <td className="num">{formatNumber(point[0])}</td>
                    <td className="num">{formatNumber(point[1])}</td>
                    {intervals && (
                      <td className="num">
                        {point.length === 4 && point[2] != null && point[3] != null
                          ? formatNumber(point[2]) + " to " + formatNumber(point[3])
                          : "—"}
                      </td>
                    )}
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

function ReportView({ report }: { report: Report }) {
  return (
    <>
      <p className="study-headline">{report.headline}</p>
      {report.summary.length > 0 && (
        <div className="table-scroll">
          <table className="data-table" aria-label="Summary metrics">
            <thead>
              <tr>
                <th>Metric</th>
                <th className="num">Value</th>
                <th className="num">Interval</th>
                <th className="num">n</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {report.summary.map((row, index) => (
                <tr key={index}>
                  <td>{row.label}</td>
                  <td className="num">
                    {row.value == null ? "Not measured" : formatNumber(row.value) + (row.unit ? " " + row.unit : "")}
                  </td>
                  <td className="num">
                    {row.ci_low != null && row.ci_high != null
                      ? formatNumber(row.ci_low) + " to " + formatNumber(row.ci_high)
                      : "—"}
                  </td>
                  <td className="num">{row.n ?? "—"}</td>
                  <td>{row.note ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {report.series.map((chart, index) => (
        <ReportChartView key={index} chart={chart} />
      ))}
      {report.tables.map((table, index) => (
        <section key={index}>
          <h3>{table.title}</h3>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  {table.columns.map((column, at) => (
                    <th key={at} className={table.rows.length > 0 && table.rows.every((row) => typeof row[at] === "number") ? "num" : undefined}>
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.length === 0 && (
                  <tr>
                    <td colSpan={table.columns.length}>This table has no rows.</td>
                  </tr>
                )}
                {table.rows.map((row, at) => (
                  <tr key={at}>
                    {row.map((value, column) => (
                      <td key={column} className={typeof value === "number" ? "num" : undefined}>
                        {cell(value)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <section>
        <h3>Pinned inputs</h3>
        {Object.keys(report.pins).length === 0 ? (
          <p className="label">The recipe reported no pinned inputs.</p>
        ) : (
          <dl className="study-facts">
            {Object.entries(report.pins).map(([key, value]) => (
              <div key={key}>
                <dt>{key}</dt>
                <dd>{pin(value)}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
      <section>
        <h3>Limitations</h3>
        {report.limitations.length === 0 ? (
          <p className="label">The recipe stated no limitations.</p>
        ) : (
          <ul className="study-limitations">
            {report.limitations.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** One saved run: its state, progress, validated report, pinned files and log. */
export function StudyRun({
  id,
  revision,
  writable,
  phaseTitle,
  open,
  changed,
}: {
  id: string;
  revision: string;
  writable: boolean;
  phaseTitle: (phase: string) => string;
  open: (run: string) => void;
  changed: () => void;
}) {
  const [live, setLive] = useState(true);
  const { data, error, delayed, unavailable } = usePoll<RunDetail>(
    runPath(id),
    live ? site.ui.run_poll_ms : site.ui.library_poll_ms,
  );
  const run = data?.id === id ? data : null;
  const running = !!run && active(run);
  if (run && running !== live) setLive(running);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function cancel() {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await cancelRun(revision, id);
      changed();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (unavailable)
    return (
      <section className="card card-pad study-run" aria-label="Study run">
        <Banner tone="warn">This run is unavailable in the selected workspace.</Banner>
      </section>
    );
  if (!run)
    return (
      <section className="card card-pad study-run" aria-label="Study run">
        {error ? <Banner tone="warn">{error}</Banner> : <LoadingState label="Opening the run…" />}
      </section>
    );
  return (
    <section className="card study-run" aria-label="Study run" data-run={run.id} data-state={run.state}>
      <header className="card-head">
        <h2>
          {phaseTitle(run.phase)} · {run.id.slice(-8)}
        </h2>
        <StatusBadge status={run.state} />
        <span className="spacer" />
        {writable && running && (
          <button className="btn sm" disabled={busy} onClick={() => void cancel()}>
            Cancel run
          </button>
        )}
      </header>
      <div className="card-pad study-run-body">
        {(error || delayed) && <Banner tone="warn">Showing the last verified reading of this run. {error}</Banner>}
        {problem && <Banner tone="danger">{problem}</Banner>}
        <dl className="study-facts">
          <div>
            <dt>Operator</dt>
            <dd>{run.actor}</dd>
          </div>
          <div>
            <dt>Submitted</dt>
            <dd>{timestamp(run.created_at)}</dd>
          </div>
          <div>
            <dt>Run time</dt>
            <dd>{duration(run)}</dd>
          </div>
          <div>
            <dt>Outcome</dt>
            <dd>
              {run.reason ? (reasons[run.reason] ?? run.reason) : running ? "In progress" : "—"}
              {run.message && run.reason !== "completed" ? " " + run.message : ""}
              {run.exit_code != null && run.exit_code !== 0 ? " Exit status " + run.exit_code + "." : ""}
            </dd>
          </div>
        </dl>
        {running &&
          (run.progress ? (
            <LoadingState
              label={run.progress.stage}
              completed={run.progress.total > 0 ? run.progress.done : undefined}
              total={run.progress.total > 0 ? run.progress.total : undefined}
            />
          ) : (
            <LoadingState label={run.state === "queued" ? "Waiting for the supervisor…" : "The recipe has not reported progress yet."} />
          ))}
        {run.report ? (
          <ReportView report={run.report} />
        ) : run.report_error ? (
          <Banner tone="warn">The report failed validation and is not shown. {run.report_error}</Banner>
        ) : (
          !running && <p className="label">This run produced no report.</p>
        )}
        <section>
          <h3>Parameters</h3>
          {Object.keys(run.params).length === 0 ? (
            <p className="label">This phase takes no parameters.</p>
          ) : (
            <dl className="study-facts">
              {Object.entries(run.params).map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{String(value)}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>
        {Object.keys(run.parents).length > 0 && (
          <section>
            <h3>Parent runs</h3>
            <ul className="study-files">
              {Object.entries(run.parents).map(([phase, parent]) => (
                <li key={phase}>
                  <button className="btn sm" onClick={() => open(parent.run_id)}>
                    {phaseTitle(phase)} · {parent.run_id.slice(-8)}
                  </button>
                  <span className="label">{Object.keys(parent.artifact_sha256).length} files verified at admission</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section>
          <h3>Files</h3>
          {run.files.length === 0 ? (
            <p className="label">
              {run.state === "completed" ? "This run pinned no files." : "Files are pinned when a run completes."}
            </p>
          ) : (
            <ul className="study-files">
              {run.files.map((file) => (
                <li key={file.name}>
                  <a href={filePath(run.id, file.name)} download>
                    {file.name}
                  </a>
                  <span className="label">
                    {bytes(file.bytes)} · SHA-256 {short(file.sha256)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <details className="study-log">
          <summary>Log</summary>
          {run.log_tail ? <pre>{run.log_tail}</pre> : <p className="label">The recipe has written no output.</p>}
          <a href={filePath(run.id, "log.txt")} download>
            Download the full log
          </a>
        </details>
        <details>
          <summary>Provenance</summary>
          <dl className="study-facts">
            <div>
              <dt>Run ID</dt>
              <dd>{run.id}</dd>
            </div>
            <div>
              <dt>Module</dt>
              <dd>{run.module}</dd>
            </div>
            <div>
              <dt>Interpreter</dt>
              <dd>{run.python}</dd>
            </div>
            <div>
              <dt>Code revision</dt>
              <dd>
                {run.code_revision
                  ? run.code_revision.source + " " + short(run.code_revision.revision) + (run.code_revision.dirty ? " with local changes" : "")
                  : "Not recorded"}
              </dd>
            </div>
            <div>
              <dt>Registry revision</dt>
              <dd>{short(run.registry_revision)}</dd>
            </div>
            <div>
              <dt>Study entry digest</dt>
              <dd>{short(run.entry_digest)}</dd>
            </div>
          </dl>
        </details>
      </div>
    </section>
  );
}
