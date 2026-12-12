// Compare runs of one study: parameter differences, summary metrics with intervals, a summary across the
// runs, overlaid report charts, notes, and per-run actions. Design: design/prototype/StudyCompare.dc.html.
import { useEffect, useMemo, useState } from "react";
import { errorText, readJson } from "../../access/api";
import { Banner, Icon, StatusBadge } from "../../ui";
import { LoadingState } from "../../ui/LoadingState";
import { ReportChartView } from "./StudyRun";
import { archivePath, formatNumber, orderedJson, runPath, type Phase, type ReportChart, type RunDetail, type SummaryMetric } from "./api";

const short = (id: string) => id.slice(-8);
// Two-sided 95% Student t quantiles for 1–30 degrees of freedom; larger samples use the normal value.
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131,
  2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
const text = (value: unknown) => (typeof value === "number" ? formatNumber(value) : value == null ? "—" : String(value));

/** Mean and 95% interval of one metric's values across runs, treating each run as one sample. */
export function acrossRuns(values: number[]) {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { n, mean, low: null, high: null };
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const half = (T95[n - 2] ?? 1.96) * (sd / Math.sqrt(n));
  return { n, mean, low: mean - half, high: mean + half };
}

function pinned(run: RunDetail, name: string) {
  const pins = run.report?.pins;
  if (!pins || !Object.hasOwn(pins, name)) return null;
  const value = pins[name];
  return typeof value === "string" || typeof value === "number" ? value : orderedJson(value);
}

function csv(rows: (string | number | null)[][]) {
  const quote = (v: string | number | null) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
  return rows.map((r) => r.map(quote).join(",")).join("\n") + "\n";
}

export function CompareRuns({ ids, open, phaseTitle, machineName, close, available, launch }: {
  ids: string[]; open: (id: string) => void; phaseTitle: (id: string) => string; machineName: (id: string) => string;
  close: () => void; available: Phase[]; launch?: (phase: string, source: RunDetail) => void;
}) {
  const [runs, setRuns] = useState<RunDetail[] | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setProblem("");
    Promise.all(ids.map((id) => readJson<RunDetail>(runPath(id), { signal: abort.signal })))
      .then(setRuns, (e) => { if (!abort.signal.aborted) setProblem(errorText(e)); });
    return () => abort.abort();
  }, [ids]);
  const view = useMemo(() => {
    if (!runs) return null;
    const keys = Array.from(new Set(runs.flatMap((r) => Object.keys(r.params))));
    // A later phase can inherit a value that it never takes as a launch parameter.
    const pins = Array.from(new Set(runs.flatMap(r => Object.keys(r.report?.pins ?? {})
      .filter(k => !Object.hasOwn(r.params, k)))));
    const fields = Array.from(new Set([...keys, ...pins]));
    const differs = (k: string) => new Set(runs.map(r => {
      const values = r.report?.pins;
      const value = values && Object.hasOwn(values, k) ? values[k] : undefined;
      return orderedJson(Object.hasOwn(r.params, k) ? r.params[k] : value);
    })).size > 1;
    const labels = Array.from(new Set(runs.flatMap((r) => r.report?.summary.map((m) => m.label) ?? [])));
    const metric = (r: RunDetail, label: string) => r.report?.summary.find((m) => m.label === label);
    const charts = new Map<string, ReportChart>();
    for (const r of runs) for (const chart of r.report?.series ?? []) {
      const key = JSON.stringify([chart.title, chart.x_label, chart.y_label]);
      const group: ReportChart = charts.get(key) ?? { ...chart, lines: [] };
      group.lines.push(...chart.lines.map((line) => ({ name: `${short(r.id)} · ${line.name}`, points: line.points })));
      charts.set(key, group);
    }
    // A sweep can change the experiment itself. Only summarize independent seed replicates.
    const seeds = keys.filter(k => /(^|_)seed$/i.test(k));
    const changes = fields.filter(k => differs(k) && !seeds.includes(k));
    const first = runs[0];
    if (runs.some(r => r.phase !== first.phase)) changes.push("phase");
    if (runs.some(r => r.entry_digest !== first.entry_digest)) changes.push("study definition");
    if (runs.some(r => r.code_revision?.revision !== first.code_revision?.revision)) changes.push("code revision");
    const parents = (r: RunDetail) => JSON.stringify(Object.keys(r.parents).sort().map(k => [k, r.parents[k].run_id]));
    if (runs.some(r => parents(r) !== parents(first))) changes.push("parent runs");
    const uniqueSeeds = seeds.length && runs.every(r => seeds.every(k => r.params[k] != null)) &&
      new Set(runs.map(r => JSON.stringify(seeds.map(k => r.params[k])))).size === runs.length;
    const reason = changes.length ? "Runs differ in " + changes.join(", ") + "."
      : runs.some(r => r.state !== "completed" || !r.report) ? "Every run needs a completed report."
      : !first.code_revision || !first.entry_digest ? "The code or study revision is missing."
      : !uniqueSeeds ? "Each run needs a distinct seed." : "";
    const units = (label: string) => new Set(runs.flatMap(r => {
      const m = metric(r, label);
      return m ? [m.unit ?? ""] : [];
    }));
    const comparable = labels.filter(l => units(l).size === 1);
    return { keys, pins, fields, differs, labels, metric, charts, reason, comparable };
  }, [runs]);
  function exportCsv() {
    if (!runs || !view) return;
    const parents = Array.from(new Set(runs.flatMap(r => Object.keys(r.parents)))).sort();
    const header = ["run", "phase", "state", ...parents.map(p => "Parent " + p), ...view.keys, ...view.pins.map(k => "Pinned " + k), ...view.labels.flatMap((l) => [l, l + " low", l + " high", l + " unit"])];
    const rows = runs.map((r) => [r.id, r.phase, r.state, ...parents.map(p => r.parents[p]?.run_id ?? null), ...view.keys.map((k) => r.params[k] ?? null),
      ...view.pins.map(k => pinned(r, k)),
      ...view.labels.flatMap((l) => { const m = view.metric(r, l); return [m?.value ?? null, m?.ci_low ?? null, m?.ci_high ?? null, m?.unit ?? null]; })]);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv([header, ...rows])], { type: "text/csv" }));
    link.download = `study-comparison-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
  }
  const cellOf = (m: SummaryMetric | undefined) => m == null ? <span className="label">—</span> : (
    <span className="study-cmp-metric"><span className="mono">{text(m.value)}{m.unit ? " " + m.unit : ""}</span>
      {m.ci_low != null && m.ci_high != null && <span className="label mono">{text(m.ci_low)} – {text(m.ci_high)}</span>}</span>);
  return (
    <section className="card study-compare" aria-label="Run comparison">
      <header className="study-run-head">
        <div className="study-row wrap">
          <h2>Compare {ids.length} runs</h2>
          <span className="spacer" />
          <button className="btn sm" disabled={!runs} onClick={exportCsv}><Icon name="download" size={14} />Export CSV</button>
          <button className="btn sm" onClick={close}>Close</button>
        </div>
        <span className="label">Each report supplies its own intervals. The cross-run summary treats distinct seeds as independent samples.</span>
      </header>
      <div className="study-run-body">
        {problem && <Banner tone="danger">{problem}</Banner>}
        {!runs && !problem && <LoadingState label={`Reading ${ids.length} runs…`} />}
        {runs && view && <>
          <div className="table-scroll">
            <table className="data-table study-cmp" aria-label="Compared runs">
              <thead>
                <tr><th />{runs.map((r) => <th key={r.id}><button className="btn sm mono" onClick={() => open(r.id)}>{short(r.id)}</button> <StatusBadge status={r.state} /></th>)}</tr>
              </thead>
              <tbody>
                <tr><th scope="row">Phase</th>{runs.map((r) => <td key={r.id}>{phaseTitle(r.phase)}</td>)}</tr>
                <tr><th scope="row">Machine</th>{runs.map((r) => <td key={r.id} className="label">{r.remote ? machineName(r.remote.machine) : "Simulation Computer"}</td>)}</tr>
                {view.fields.map((k) => (
                  <tr key={k} data-differs={view.differs(k) || undefined}>
                    <th scope="row" className="mono">{k}</th>
                    {runs.map((r) => <td key={r.id} className="mono">{r.params[k] == null && pinned(r, k) != null
                      ? "Pinned · " + text(pinned(r, k)) : text(r.params[k])}</td>)}
                  </tr>
                ))}
                {runs.some(r => Object.keys(r.parents).length > 0) && <tr>
                  <th scope="row">Parents</th>
                  {runs.map(r => <td key={r.id} className="mono">{Object.entries(r.parents)
                    .map(([phase, parent]) => phaseTitle(phase) + " · " + short(parent.run_id)).join(", ") || "—"}</td>)}
                </tr>}
                <tr><th scope="row">Code</th>{runs.map((r) => <td key={r.id} className="mono label">{r.code_revision?.revision.slice(0, 7) ?? "—"}</td>)}</tr>
                {view.labels.map((label) => (
                  <tr key={label} className="study-cmp-metric-row">
                    <th scope="row">{label}</th>
                    {runs.map((r) => <td key={r.id}>{cellOf(view.metric(r, label))}</td>)}
                  </tr>
                ))}
                <tr><th scope="row">Notes</th>{runs.map((r) => (
                  <td key={r.id}>{(r.notes?.tags ?? []).map((t) => <span key={t} className="chip">{t}</span>)}
                    <span className="label">{r.notes?.note || "—"}</span></td>))}</tr>
                <tr><th scope="row" />{runs.map((r) => (
                  <td key={r.id}><div className="study-cmp-actions">
                    {launch && r.owner?.kind !== "rsi" && available.map(p =>
                      p.id === r.phase ? <button key={p.id} className="btn sm" onClick={() => launch(p.id, r)}><Icon name="retry" size={13} />Run again</button>
                        : r.state === "completed" && p.requires.includes(r.phase) &&
                          <button key={p.id} className="btn sm" onClick={() => launch(p.id, r)}>Run {p.title}</button>)}
                    {r.files.length > 0 && <a className="btn sm" href={archivePath(r.id)} download={r.id + ".zip"}><Icon name="download" size={13} />Files</a>}
                  </div></td>))}</tr>
              </tbody>
            </table>
          </div>
          {view.reason ? (
            <Banner tone="warn">{view.reason} Cross-run statistics require matching conditions and distinct seeds.</Banner>
          ) : view.comparable.length < view.labels.length && (
            <Banner tone="warn">Metrics with different units are excluded from the cross-run summary.</Banner>
          )}
          {!view.reason && view.comparable.length > 0 && (
            <div className="table-scroll">
              <table className="data-table" aria-label="Across the runs">
                <thead><tr><th>Across the runs</th><th className="num">Runs</th><th className="num">Mean</th><th className="num">95% interval</th></tr></thead>
                <tbody>
                  {view.comparable.map((label) => {
                    const values = runs.map((r) => view.metric(r, label)?.value).filter((v): v is number => typeof v === "number");
                    if (!values.length) return null;
                    const s = acrossRuns(values);
                    const unit = runs.map(r => view.metric(r, label)?.unit).find(Boolean);
                    return (
                      <tr key={label}><td>{label}{unit && " (" + unit + ")"}</td><td className="num mono">{s.n}</td><td className="num mono">{formatNumber(s.mean)}</td>
                        <td className="num mono">{s.low == null ? "Needs two runs" : `${formatNumber(s.low)} – ${formatNumber(s.high)}`}</td></tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {Array.from(view.charts, ([key, chart]) => <ReportChartView key={key} chart={chart} />)}
        </>}
      </div>
    </section>
  );
}
