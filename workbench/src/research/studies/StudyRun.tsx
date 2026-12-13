// One study run on the Studies page: state and live progress, the validated report (headline, summary metrics with
// intervals, charts, tables and limitations), the editor's note and tags, pinned inputs, parameters, RSI inputs,
// parent runs, pinned files with their digests, the log and provenance. Design: design/prototype/StudyRun.dc.html.
// It polls GET /api/studies/runs/{id} (faster while the run is pending) and, for a run tied to an RSI line, the line
// list for its title. Editors cancel a run (POST …/cancel) and save its note (POST …/notes); viewers read and
// download. A run an RSI line started is canceled and annotated only by that line.
import { useEffect, useMemo, useState } from "react";
import { errorText } from "../../access/api";
import { usePoll } from "../../data";
import { site } from "../../site";
import { Banner, Icon, StatusBadge, Time } from "../../ui";
import { LoadingState } from "../../ui/LoadingState";
import { digest, lineHref, linesPath, type RsiLine } from "../rsi/api";
import { TrainingChart } from "../LossPlot";
import {
  pending,
  cancelRun,
  saveNotes,
  duration,
  filePath,
  formatNumber,
  reasons,
  runPath,
  type Cell,
  type Report,
  type ReportChart,
  type Notes,
  type RunDetail,
} from "./api";
import { plural } from "../../ui/plural";

/** The first 12 characters of a digest or revision, or "—". */
const short = (value: string | null | undefined) => (value ? value.slice(0, 12) : "—");
/** A report table cell as text: numbers through formatNumber, booleans as Yes or No, null as "—". */
const cell = (value: Cell) =>
  value === null ? "—" : typeof value === "number" ? formatNumber(value) : typeof value === "boolean" ? (value ? "Yes" : "No") : value;
// The theme defines six data series colors, --series-1 to --series-6. A chart with more lines repeats them in order;
// ReportChartView changes the dash style for each further group of six so repeated colors stay distinguishable.
const lineColor = (index: number) => "--series-" + ((index % 6) + 1);
/** A pinned input as text: strings as they are, anything else as JSON. */
const pin = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
/** A file size in B, KiB or MiB (1024-based), or "Size unavailable" when the server did not report it. */
function bytes(size: number | null) {
  if (size == null) return "Size unavailable";
  if (size < 1024) return size + " B";
  if (size < 1048576) return (size / 1024).toFixed(1) + " KiB";
  return (size / 1048576).toFixed(1) + " MiB";
}

/**
 * An editor's note and tags on a run. They describe it; they are not part of its pinned files.
 *
 * - `notes`: the note record from the run detail; `notes.error` means it could not be read, which hides Edit.
 * - `revision`: the catalog revision the write sends.
 * - `writable`: the operator can edit and the run is not owned by an RSI line.
 * - `changed()`: asks the page to read again after a save or a refused save.
 * - `setDirty`: reports an unsaved edit to the page's navigation guard.
 *
 * Save sends POST /api/studies/runs/{id}/notes with the note revision the edit started from, so the server refuses
 * a save over a newer note. Tags are split on commas, trimmed and lowercased; the note is at most 2000 characters.
 */
function RunNotes({ id, notes: reading, revision, writable, changed, setDirty }: {
  id: string; notes: Notes; revision: string; writable: boolean; changed: () => void; setDirty: (dirty: boolean) => void;
}) {
  // A successful write can arrive before the next detail poll. Never reopen the previous revision.
  const [saved, setSaved] = useState<Notes | null>(null);
  const notes = saved && !reading.error && (saved.revision ?? 0) > (reading.revision ?? 0) ? saved : reading;
  const [editing, setEditing] = useState<Notes | null>(null);
  const [note, setNote] = useState(notes.note ?? "");
  const [tags, setTags] = useState((notes.tags ?? []).join(", "));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const dirty = !!editing && (note !== (editing.note ?? "") || tags !== (editing.tags ?? []).join(", "));
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty, setDirty]);
  async function save() {
    if (!editing || busy || !writable) return;
    setBusy(true);
    setProblem("");
    try {
      setSaved(await saveNotes(revision, id, { base_revision: editing.revision ?? 0, note, tags: tags.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean) }));
      setEditing(null);
      changed();
    } catch (e) {
      setProblem(errorText(e));
      changed();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card study-block" aria-label="Notes">
      <div className="study-row"><h3>Notes</h3><span className="spacer" />
        {writable && !notes.error && !editing && <button className="btn sm" onClick={() => {
          setNote(notes.note ?? "");
          setTags((notes.tags ?? []).join(", "));
          setProblem("");
          setEditing(notes);
        }}>
          <Icon name="edit" size={13} />Edit</button>}</div>
      {notes.error && <Banner tone="danger">{notes.error}</Banner>}
      {editing ? <>
        <textarea disabled={busy} className="input" aria-label="Note" rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
        <input disabled={busy} className="input mono" aria-label="Tags" placeholder="baseline, seed-fix" value={tags} onChange={(e) => setTags(e.target.value)} />
        {problem && <Banner tone="danger">{problem}</Banner>}
        <div className="study-actions end"><button className="btn sm" disabled={busy} onClick={() => setEditing(null)}>Cancel</button>
          <button className="btn sm primary" disabled={busy || !writable || !!notes.error} onClick={() => void save()}>Save note</button></div>
      </> : <>
        {(notes.tags ?? []).length > 0 && <div className="study-row wrap">{notes.tags!.map((t) => <span key={t} className="chip">{t}</span>)}</div>}
        <span className={notes.note ? "" : "label"}>{notes.note || "No note yet."}</span>
        {notes.updated_by && <span className="label">{notes.updated_by} · <Time at={notes.updated_at} /></span>}
      </>}
    </section>
  );
}

/**
 * One chart of a study report, drawn with the Training chart, and its values in a collapsible table.
 *
 * `chart.lines` hold points `[x, y]` or `[x, y, low, high]` in the report's own units (`x_label`, `y_label`). Points
 * without an x are left out of the chart and sorted by x; the table keeps them in report order. Lines that share a
 * name get " (1)", " (2)"… so each legend entry toggles one line. Colors follow --series-1 to --series-6, and each
 * further group of six lines is dashed, then dotted. Also used by CompareRuns to overlay the charts of several runs.
 */
export function ReportChartView({ chart }: { chart: ReportChart }) {
  const series = useMemo(() => {
    const used = new Set(chart.lines.map(line => line.name));
    const next = new Map<string, number>();
    for (const line of chart.lines) next.set(line.name, next.has(line.name) ? 1 : 0);
    return chart.lines.map((line, index) => {
      let label = line.name, suffix = next.get(label)!;
      if (suffix) {
        do { label = line.name + " (" + suffix++ + ")"; } while (used.has(label));
        next.set(line.name, suffix);
        used.add(label);
      }
      return {
        label,
        style: (["solid", "dashed", "dotted"] as const)[Math.floor(index / 6) % 3],
        color: lineColor(index),
        points: line.points.flatMap(([x, shown, low, high]) =>
          x == null ? [] : [{ x, shown, low, high }]).sort((a, b) => a.x - b.x),
      };
    });
  }, [chart]);
  const intervals = chart.lines.some((line) => line.points.some((point) => point.length === 4));
  return (
    <div className="study-chart">
      <TrainingChart
        title={chart.title}
        caption={chart.y_label}
        series={series}
        xLabel={chart.x_label}
        namedLegend
        height={198}
        description={chart.title + ": " + chart.y_label + " by " + chart.x_label}
      />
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
              {chart.lines.flatMap((line, i) =>
                line.points.map((point, index) => (
                  <tr key={i + ":" + index}>
                    <td>{series[i].label}</td>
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

/**
 * The run card's state class. studies.css tints the border of `.study-run.done` with --success; no rule styles
 * `failed`, so a failed run keeps the plain card and its danger Banner carries the state.
 */
const tone = (state: string) => state === "completed" ? "done" : state === "failed" ? "failed" : "";

/** The report's summary metrics as cards: value with unit, the interval when both bounds exist, and the sample count. */
function Metrics({ report }: { report: Report }) {
  if (!report.summary.length) return null;
  return (
    <div className="study-metrics" role="group" aria-label="Summary metrics">
      {report.summary.map((row, index) => (
        <article key={index} className="card study-metric" aria-label={row.label}>
          <span className="label">{row.label}</span>
          <span className="study-metric-v mono">{row.value == null ? "Not measured" : formatNumber(row.value)}{row.value != null && row.unit ? <span> {row.unit}</span> : null}</span>
          <span className="mono label">{row.ci_low != null && row.ci_high != null ? formatNumber(row.ci_low) + " to " + formatNumber(row.ci_high) : "no interval"}</span>
          <span className="label">{row.n != null ? "n = " + row.n : "n not reported"}{row.note ? " · " + row.note : ""}</span>
        </article>
      ))}
    </div>
  );
}

/** The report's tables. A column whose every cell is a number is right-aligned as numeric. */
function Tables({ report }: { report: Report }) {
  return <>{report.tables.map((table, index) => (
    <section key={index} className="card study-block">
      <h3>{table.title}</h3>
      <div className="table-scroll">
        <table className="data-table">
          <thead><tr>{table.columns.map((column, at) => (
            <th key={at} className={table.rows.length > 0 && table.rows.every((row) => typeof row[at] === "number") ? "num" : undefined}>{column}</th>))}</tr></thead>
          <tbody>
            {table.rows.length === 0 && <tr><td colSpan={table.columns.length}>This table has no rows.</td></tr>}
            {table.rows.map((row, at) => (
              <tr key={at}>{row.map((value, column) => <td key={column} className={typeof value === "number" ? "num" : undefined}>{cell(value)}</td>)}</tr>))}
          </tbody>
        </table>
      </div>
    </section>))}</>;
}

/** A definition list of [name, value] pairs, or the `empty` text when there are none. */
function Facts({ entries, empty }: { entries: [string, string][]; empty: string }) {
  return entries.length === 0 ? <p className="label">{empty}</p> : (
    <dl className="study-facts">{entries.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>);
}

/**
 * One saved run: its state, progress, validated report, pinned files and log.
 *
 * - `id`: the run to read; the page remounts this component (keyed by ID) when another run opens.
 * - `revision`: the catalog revision that cancel and note writes send.
 * - `writable`: the operator can edit with a current catalog; `canCancel` defaults to it. A run from an unlisted study
 *   is read-only but can still be canceled by an editor.
 * - `phaseTitle`: names a phase from the current catalog; the run's own `study_entry` takes precedence, so a renamed
 *   phase keeps the title it ran under.
 * - `machineName`: the display name of a registered machine ID.
 * - `open(run)`: opens another run (a parent).
 * - `changed()`, `refresh`: ask the page to read again after a write, and re-read when the page bumps `refresh`.
 * - `setNoteDirty`: reports an unsaved note to the page's navigation guard.
 */
export function StudyRun({
  id,
  revision,
  writable,
  phaseTitle: currentPhaseTitle,
  canCancel = writable,
  machineName,
  open,
  changed,
  refresh,
  setNoteDirty,
}: {
  id: string;
  revision: string;
  writable: boolean;
  phaseTitle: (phase: string) => string;
  canCancel?: boolean;
  machineName: (id: string) => string;
  open: (run: string) => void;
  changed: () => void;
  refresh: number;
  setNoteDirty: (dirty: boolean) => void;
}) {
  const [live, setLive] = useState(true);
  const { data, error, delayed, unavailable } = usePoll<RunDetail>(runPath(id), live ? site.ui.run_poll_ms : site.ui.library_poll_ms, refresh);
  // A late reply for the run that was open before must not render under this ID.
  const run = data?.id === id ? data : null;
  const running = !!run && pending(run);
  // Poll at the run cadence while the run is pending and at the library cadence once it ended.
  if (run && running !== live) setLive(running);
  // A run an RSI line started, or one that pinned an RSI revision, names that line; its title comes from the line list.
  const owned = run?.owner?.kind === "rsi";
  const lineTitles = usePoll<{ lines: RsiLine[] }>(owned || run?.rsi_inputs ? linesPath : null, site.ui.library_poll_ms).data;
  const lineTitle = (line: string) => lineTitles?.lines.find((l) => l.id === line)?.title ?? line;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [copied, setCopied] = useState(false);
  // Copy the page address with ?run= set to this run; the "Copied" label clears after 1.5 s.
  async function copyLink() {
    const url = new URL(location.href);
    url.searchParams.set("run", id);
    setProblem("");
    try {
      await navigator.clipboard.writeText(url.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      setProblem("Could not copy the link. Copy the run URL from the address bar.");
    }
  }
  // Cancel the run (POST /api/studies/runs/{id}/cancel). Read again either way, so a refused cancel shows the state
  // that caused it.
  async function cancel() {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await cancelRun(revision, id);
      changed();
    } catch (e) {
      setProblem(errorText(e));
      changed();
    } finally {
      setBusy(false);
    }
  }
  if (unavailable)
    return <section className="card card-pad study-run" aria-label="Study run"><Banner tone="warn">This run is unavailable in the selected workspace.</Banner></section>;
  if (!run)
    return <section className="card card-pad study-run" aria-label="Study run">{error ? <Banner tone="warn">{error}</Banner> : <LoadingState label="Opening the run…" />}</section>;
  const phaseTitle = (id: string) => run.study_entry?.phases.find(p => p.id === id)?.title ?? currentPhaseTitle(id);
  const needsGpu = run.needs_gpu ?? run.study_entry?.needs_gpu;
  const outcome = run.reason ? (reasons[run.reason] ?? run.reason) : running ? "In progress" : "—";
  const failure = !running && run.state !== "completed";
  // A remote run's log is copied back by its machine's agent. Without a capture record the download may be partial.
  const capture = run.remote?.log_capture;
  const partial = running || (run.remote && !capture);
  return (
    <section className={"card study-run " + tone(run.state)} aria-label="Study run" data-run={run.id} data-state={run.state}>
      <header className="study-run-head">
        <div className="study-row wrap">
          <h2>{phaseTitle(run.phase)}</h2><span className="mono label">{run.id.slice(-8)}</span><StatusBadge status={run.state} />
          <span className="spacer" />
          <button type="button" className="btn sm" onClick={() => void copyLink()}>
            <Icon name="link" size={14} />{copied ? "Copied" : "Copy link"}</button>
          {canCancel && running && !owned && <button className="btn sm danger-outline" disabled={busy} onClick={() => void cancel()}>Cancel run</button>}
        </div>
        {owned && run.owner?.line && <span>Run by RSI line <a href={lineHref(run.owner.line)}>{lineTitle(run.owner.line)}</a></span>}
        <span className="label">{run.actor} · submitted <Time at={run.created_at} /> · run time {duration(run)}</span>
      </header>
      <div className="study-run-body">
        {(error || delayed) && <Banner tone="warn">Showing the last verified reading of this run. {error}</Banner>}
        {problem && <Banner tone="danger">{problem}</Banner>}
        {running && run.remote?.connection === "offline" && <Banner tone="warn">{run.message}</Banner>}
        {running && (
          <div className="study-progress">
            {run.progress ? (
              <LoadingState label={run.progress.stage} completed={run.progress.total > 0 ? run.progress.done : undefined} total={run.progress.total > 0 ? run.progress.total : undefined} />
            ) : (
              <LoadingState label={run.state === "waiting" ? (run.message ?? "Waiting to start.") : run.state === "queued" ? (run.remote ? `Waiting for ${machineName(run.remote.machine)} to start it…` : "Waiting for the supervisor…") : "The recipe has not reported progress yet."} />
            )}
            {run.state !== "waiting" && needsGpu != null && <a className="study-placement" href="?view=queue#compute"><Icon name="chip" size={16} />
              {run.remote ? (
                <span>Runs on <b>{machineName(run.remote.machine)} · {needsGpu ? "GPU" : "CPU"}</b>, from a verified code bundle. Files return with their digests.</span>
              ) : (
                <span>Runs on <b>Simulation Computer · {needsGpu ? "GPU" : "CPU"}</b>{needsGpu ? "" : ", with the GPU hidden so it can run beside GPU work"}.</span>
              )}
              <span className="spacer" /><span className="mono">Compute ›</span></a>}
            {run.log_tail && <pre className="study-tail">{run.log_tail.split("\n").filter(Boolean).slice(-5).join("\n")}</pre>}
          </div>
        )}
        {failure && (
          <Banner tone={run.state === "cancelled" ? "info" : "danger"}>
            {outcome}{run.message && run.reason !== "completed" ? " " + run.message : ""}
            {run.exit_code != null && run.exit_code !== 0 ? " Exit status " + run.exit_code + "." : ""}
          </Banner>
        )}
        {run.report && (
          <div className="card study-headline-card">
            <Icon name="ok" size={20} />
            <div><span className="study-sec">Headline</span><p className="study-headline">{run.report.headline}</p>
              <span className="label">{outcome} · {plural(run.files.length, "file")} pinned with their SHA-256 digests</span></div>
          </div>
        )}
        {run.report && <Metrics report={run.report} />}
        {!run.report && run.report_error && <Banner tone="warn">The report failed validation and is not shown. {run.report_error}</Banner>}
        {!run.report && !run.report_error && !running && <p className="label">This run produced no report.</p>}
        <div className="study-run-grid">
          <div className="study-run-main">
            {run.report?.series.map((chart, index) => <section key={index} className="card study-block"><ReportChartView chart={chart} /></section>)}
            {run.report && <Tables report={run.report} />}
            {run.report && (
              <section className="card study-block">
                <h3>Limitations</h3>
                {run.report.limitations.length === 0 ? <p className="label">The recipe stated no limitations.</p> : (
                  <ul className="study-limitations">{run.report.limitations.map((line, index) => <li key={index}><Icon name="info" size={14} />{line}</li>)}</ul>)}
              </section>
            )}
            <details className="card study-block study-log">
              <summary>{capture?.truncated ? "Log · truncated" : "Log"}</summary>
              {capture?.truncated && (
                <Banner tone="warn">
                  The gateway kept {capture.stored_bytes.toLocaleString()} of {capture.original_bytes.toLocaleString()} bytes.
                  The download contains the first {(capture.stored_bytes - capture.tail_bytes).toLocaleString()} bytes
                  and the final {capture.tail_bytes.toLocaleString()} bytes. The agent saved the original in
                  {" "}<code>retained-logs/{run.id}.log</code> under its work directory.
                </Banner>
              )}
              {!running && run.remote && !capture && run.log_available && (
                <p className="label">The agent did not report the original log size. This download may be incomplete.</p>
              )}
              {run.log_tail ? <pre>{run.log_tail}</pre> : <p className="label">The recipe has written no output.</p>}
              {run.log_available && <a href={filePath(run.id, "log.txt")} download>
                {capture?.truncated ? "Download truncated log" : partial ? "Download available log" : "Download the full log"}
              </a>}
            </details>
          </div>
          <aside className="study-run-side">
            <RunNotes id={run.id} notes={run.notes ?? {}} revision={revision} writable={writable && !owned} changed={changed} setDirty={setNoteDirty} />
            {run.report && <section className="card study-block"><h3>Pinned inputs</h3>
              <Facts entries={Object.entries(run.report.pins).map(([k, v]) => [k, pin(v)])} empty="The recipe reported no pinned inputs." /></section>}
            <section className="card study-block"><h3>Parameters</h3>
              <Facts entries={Object.entries(run.params).map(([k, v]) => [k, String(v)])} empty="This phase takes no parameters." /></section>
            {run.rsi_inputs && Object.keys(run.rsi_inputs).length > 0 && (
              <section className="card study-block">
                <h3>RSI inputs</h3>
                <dl className="study-facts">
                  {Object.entries(run.rsi_inputs).map(([name, input]) => (
                    <div key={name}><dt>{name}</dt>
                      <dd><a className="mono" href={lineHref(input.line)}>{input.revision}</a>
                        <span className="label"> · {lineTitle(input.line)} · SHA-256 {digest(input.sha256)}</span></dd></div>))}
                </dl>
              </section>
            )}
            {Object.keys(run.parents).length > 0 && (
              <section className="card study-block">
                <h3>Parent runs</h3>
                <ul className="study-files">
                  {Object.entries(run.parents).map(([phase, parent]) => (
                    <li key={phase}>
                      <button className="btn sm" onClick={() => open(parent.run_id)}>{phaseTitle(phase)} · {parent.run_id.slice(-8)}</button>
                      <span className="label">{plural(Object.keys(parent.artifact_sha256).length, "file")} verified at admission</span>
                    </li>))}
                </ul>
              </section>
            )}
            <section className="card study-block">
              <div className="study-row"><h3>Files</h3><span className="spacer" /><span className="label">verified before download</span></div>
              {run.files.length === 0 ? <p className="label">{run.state === "completed" ? "This run pinned no files." : "Files are pinned when a run completes."}</p> : (
                <ul className="study-files">
                  {run.files.map((file) => (
                    <li key={file.name}><a className="mono" href={filePath(run.id, file.name)} download>{file.name}</a>
                      <span className="mono label">{bytes(file.bytes)} · {short(file.sha256)}</span></li>))}
                </ul>
              )}
            </section>
            <details className="card study-block">
              <summary>Provenance</summary>
              <Facts empty="" entries={[["Run ID", run.id], ["Module", run.module],
                run.remote ? ["Machine", machineName(run.remote.machine)] : ["Interpreter", run.python],
                ["Code revision", run.code_revision ? (run.code_revision.source === "release" ? "Legacy UI bundle" : run.code_revision.source) + " " + short(run.code_revision.revision) + (run.code_revision.dirty ? " with local changes" : "") : "Not recorded"],
                ["Registry revision", short(run.registry_revision)], ["Study entry digest", short(run.entry_digest)]]} />
            </details>
          </aside>
        </div>
      </div>
    </section>
  );
}
