// Every result the assistant returns, rendered by kind. Unknown kinds fall back to metadata and a download,
// never to raw HTML. Design: design/prototype/RARender.dc.html.
import { Component, createContext, memo, useContext, useMemo, useState, type ReactNode } from "react";
import { RAMark, type RAFigure } from "./RAMark";
import { Icon, type IconName } from "../ui";
import { ResearchPlot, type PlotTheme } from "../ui/ResearchPlot";
import { usageTotals, type Part, type RAEvent } from "./raApi";

const SERIES = ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5", "--series-6", "--accent", "--success"];
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const fmt = (v: unknown) => num(v) ? String(Number((v as number).toPrecision(6))) : v == null ? "—" : String(v);

function download(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const csv = (columns: string[], rows: unknown[][]) =>
  [columns, ...rows].map(r => r.map(v => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s; }).join(",")).join("\n");

// ----- Markdown ----------------------------------------------------------------------------------

// Inline math is shown as text with the common symbols; there is no TeX engine in the bundle.
const TEX: Record<string, string> = { pm: "±", times: "×", cdot: "·", leq: "≤", geq: "≥", le: "≤", ge: "≥", approx: "≈", neq: "≠", infty: "∞",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", theta: "θ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", tau: "τ", phi: "φ", omega: "ω",
  Delta: "Δ", Sigma: "Σ", sum: "∑", sqrt: "√", to: "→", rightarrow: "→", in: "∈", hat: "", tilde: "", bar: "" };
const SUP: Record<string, string> = { "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹", "-": "⁻", "+": "⁺", n: "ⁿ" };
const tex = (s: string) => s.replace(/\\([A-Za-z]+)/g, (m, w) => TEX[w] ?? m).replace(/\^\{?([0-9n+-]+)\}?/g, (_, d: string) => [...d].map(c => SUP[c] ?? c).join(""))
  .replace(/_\{([^}]*)\}/g, "$1").replace(/[{}]/g, "");

function inline(text: string, key = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[[^\]]+\]\((?:https?:\/\/|#|\/)[^)\s]+\))|(\$[^$\n]+\$)/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = pattern.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0], k = key + "-" + m.index;
    if (m[1]) out.push(<code key={k}>{t.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(t.slice(2, -2), key + 1)}</strong>);
    else if (m[3]) out.push(<em key={k}>{inline(t.slice(1, -1), key + 1)}</em>);
    else if (m[4]) {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t)!;
      const external = /^https?:/.test(href);
      out.push(<a key={k} href={href} target={external ? "_blank" : undefined} rel={external ? "noreferrer" : undefined}>{label}</a>);
    } else out.push(<span key={k} className="ra-math">{tex(t.slice(1, -1))}</span>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const lines = text.replace(/\r/g, "").split("\n");
    const out: ReactNode[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line)) {
        const lang = line.slice(3).trim();
        const body: string[] = [];
        for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
        out.push(<CodePart key={i} data={{ language: lang || "Code", code: body.join("\n") }} markdown />);
        i++;
      } else if (/^#{1,4}\s/.test(line)) {
        const level = line.match(/^#+/)![0].length;
        const H = (level <= 2 ? "h3" : "h4") as "h3" | "h4";
        out.push(<H key={i}>{inline(line.replace(/^#+\s/, ""))}</H>);
        i++;
      } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? "")) {
        const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
        const columns = cells(line);
        const rows: string[][] = [];
        for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
        out.push(<TablePart key={i} data={{ columns, rows: rows.map(r => r.map(c => (/^-?\d+(\.\d+)?$/.test(c) ? Number(c) : c))) }} markdown />);
      } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
        const ordered = /^\s*\d+\./.test(line);
        const items: string[] = [];
        for (; i < lines.length && /^\s*([-*]|\d+\.)\s/.test(lines[i]); i++) items.push(lines[i].replace(/^\s*([-*]|\d+\.)\s/, ""));
        const L = ordered ? "ol" : "ul";
        out.push(<L key={i}>{items.map((t, n) => <li key={n}>{inline(t)}</li>)}</L>);
      } else if (/^>\s?/.test(line)) {
        const quote: string[] = [];
        for (; i < lines.length && /^>\s?/.test(lines[i]); i++) quote.push(lines[i].replace(/^>\s?/, ""));
        out.push(<blockquote key={i}>{inline(quote.join(" "))}</blockquote>);
      } else if (/^\s*$/.test(line)) {
        i++;
      } else if (/^(---|\*\*\*)\s*$/.test(line)) {
        out.push(<hr key={i} />); i++;
      } else {
        const para: string[] = [];
        for (; i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|>|\s*([-*]|\d+\.)\s|\s*\|)/.test(lines[i]); i++) para.push(lines[i]);
        if (!para.length) { para.push(lines[i]); i++; }
        out.push(<p key={i}>{inline(para.join(" "))}</p>);
      }
    }
    return out;
  }, [text]);
  return <div className="ra-md">{blocks}</div>;
}

// ----- Parts -------------------------------------------------------------------------------------

// How a result is being shown: inline with an Expand action (the page), inline without one (the window), or as the
// large variant in the side panel.
type View = { onExpand?: () => void; panel?: { onClose: () => void } };
const ViewContext = createContext<View>({});
const EXPANDS = new Set(["table", "chart.line", "chart.bar", "json", "diff", "code"]);

/** The one header every result has: kind icon, title, kind, the kind's action, then Expand. In the panel the same
 *  header is the panel's head with Close. `as` names the kind for Expand when the chip shows something else. */
function Card({ icon, title, kind, children, tools }: { icon: IconName; title?: string | null; kind: string; children: ReactNode; tools?: ReactNode }) {
  const { onExpand, panel } = useContext(ViewContext);
  if (panel) return <section className="ra-result ra-panel-result">
    <header className="ra-panel-head"><Icon name={icon} size={16} /><h2>{title || kind}</h2>{tools}
      <button type="button" className="icon-btn" title="Close · Esc" aria-label="Close" onClick={panel.onClose}><Icon name="close" size={16} /></button></header>
    <div className="ra-panel-body">{children}</div></section>;
  return <section className="ra-card ra-result"><header><Icon name={icon} size={16} /><b>{title || kind}</b><span className="ra-kind">{kind}</span>{tools}
    {onExpand && EXPANDS.has(kind) && <button type="button" className="ra-mini" onClick={onExpand}>Expand</button>}</header>{children}</section>;
}

function TablePart({ data, title, markdown }: { data: Record<string, unknown>; title?: string | null; markdown?: boolean }) {
  const columns = data.columns as string[], rows = data.rows as unknown[][];
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [all, setAll] = useState(false);
  const { panel } = useContext(ViewContext);
  const sorted = sort ? [...rows].sort((a, b) => {
    const x = a[sort.col], y = b[sort.col];
    return (num(x) && num(y) ? (x as number) - (y as number) : String(x ?? "").localeCompare(String(y ?? ""))) * sort.dir;
  }) : rows;
  // Inline, a result table shows ten rows until asked for the rest; a Markdown table and the panel show every row.
  const shown = markdown || panel || all ? sorted : sorted.slice(0, 10);
  const numeric = columns.map((_, c) => rows.length > 0 && rows.every(r => r[c] == null || r[c] === "" || num(r[c])));
  const table = <div className="ra-table-scroll"><table className="ra-table">
    <thead><tr>{columns.map((c, n) => <th key={n} className={numeric[n] ? "num" : undefined} aria-sort={sort?.col === n ? (sort.dir > 0 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => setSort(sort?.col === n ? { col: n, dir: sort.dir > 0 ? -1 : 1 } : { col: n, dir: numeric[n] ? -1 : 1 })}>{c}{sort?.col === n ? (sort.dir > 0 ? " ↑" : " ↓") : ""}</button></th>)}</tr></thead>
    <tbody>{shown.map((r, i) => <tr key={i}>{r.map((v, n) => {
      const text = fmt(v);
      return <td key={n} className={numeric[n] ? "num" : undefined}>{text.length > 60 ? <span className="ra-clamp" title={text}>{text}</span> : text}</td>;
    })}</tr>)}</tbody>
  </table></div>;
  if (markdown) return table;
  return <Card icon="table" title={title} kind="table" tools={<button type="button" className="ra-mini" onClick={() => download((title || "table") + ".csv", csv(columns, rows))}>CSV</button>}>
    {table}<footer className="ra-foot">{shown.length < rows.length ? <button type="button" className="ra-mini" onClick={() => setAll(true)}>Show all {rows.length} rows</button>
      : <span>{rows.length} {rows.length === 1 ? "row" : "rows"}</span>}{data.unit ? <span>{String(data.unit)}</span> : null}</footer></Card>;
}

function chartTooltip({ color, scale }: PlotTheme) {
  return {
    trigger: "axis", renderMode: "richText", confine: true,
    backgroundColor: color("--popover"), borderColor: color("--stroke"),
    textStyle: { color: color("--text"), fontSize: 12 * scale },
    axisPointer: { type: "line", lineStyle: { color: color("--muted") } },
  };
}

function LinePart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const series = data.series as { name: string; points: [number, number][] }[];
  const { panel } = useContext(ViewContext);
  const points = series.flatMap(s => s.points);
  if (!points.length) return <Card icon="curve" title={title} kind="chart.line"><p className="ra-foot">No data points.</p></Card>;
  const xLabel = String(data.x_label ?? ""), yLabel = String(data.y_label ?? "");
  const exportCsv = () => download((title || "chart") + ".csv", csv(["series", xLabel || "x", yLabel || "y"],
    series.flatMap(s => s.points.map(([x, y]) => [s.name, x, y]))));
  // Keep a single observation visible, including a measurement of zero.
  const bounds = (dimension: number) => {
    const values = points.map(p => p[dimension]);
    const min = Math.min(...values), max = Math.max(...values);
    const pad = (max - min) * 0.08 || Math.abs(min) * 0.08 || 1;
    return { min: min - pad, max: max + pad };
  };
  const xBounds = bounds(0), yBounds = bounds(1);
  const label = [title || "Line chart", xLabel, yLabel, ...series.map(s => s.name)].filter(Boolean).join(", ");
  return <Card icon="curve" title={title} kind="chart.line" tools={<button type="button" className="ra-mini" onClick={exportCsv}>CSV</button>}>
    <ResearchPlot className="ra-chart" label={label} height={panel ? 420 : 240} option={theme => {
      const { color, scale, width } = theme;
      const axis = {
        type: "value", axisTick: { show: false }, axisLine: { show: false },
        axisLabel: { color: color("--muted"), fontSize: 11 * scale, formatter: fmt, hideOverlap: true },
        splitLine: { lineStyle: { color: color("--chart-grid") } },
      };
      return {
        grid: { left: 12 * scale, right: 12 * scale, top: 14 * scale, bottom: 8 * scale, outerBoundsMode: "same" },
        xAxis: { ...axis, ...xBounds, splitNumber: width < 380 * scale ? 3 : 5,
          name: xLabel, nameLocation: "middle", nameGap: 26 * scale,
          nameTextStyle: { color: color("--muted"), fontSize: 12 * scale, width: width * 0.7, overflow: "truncate" } },
        yAxis: { ...axis, ...yBounds, splitNumber: 4 },
        tooltip: { ...chartTooltip(theme), formatter: (items: { seriesIndex: number; dataIndex: number }[]) =>
          items.map(({ seriesIndex, dataIndex }) => {
            const s = series[seriesIndex], [x, y] = s.points[dataIndex];
            return s.name + ": " + fmt(x) + ", " + fmt(y);
          }).join("\n") },
        series: series.map((s, i) => ({
          type: "line", name: s.name, data: s.points, symbol: "circle", symbolSize: 5.2 * scale,
          showSymbol: s.points.length <= 40, lineStyle: { width: 2.2 * scale }, itemStyle: { color: color(SERIES[i]) },
        })),
      };
    }} />
    <footer className="ra-foot ra-legend">{series.map((s, n) => <span key={n}><i style={{ background: `var(${SERIES[n]})` }} />{s.name}</span>)}{yLabel && <span>{yLabel}</span>}</footer>
  </Card>;
}

function BarPart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const bars = data.bars as { label: string; value: number }[];
  if (!bars.length) return <Card icon="bars" title={title} kind="chart.bar"><p className="ra-foot">No bars.</p></Card>;
  const unit = data.unit ? " " + String(data.unit) : "";
  const describe = (i: number) => bars[i].label + ": " + fmt(bars[i].value) + unit;
  const label = [title || "Bar chart", ...bars.map((_, i) => describe(i))].join(", ");
  return <Card icon="bars" title={title} kind="chart.bar">
    <ResearchPlot className="ra-bars" label={label} height={bars.length * 30 + 18} option={theme => {
      const { color, scale, width } = theme;
      // Index categories keep duplicate labels distinct. Values stay aligned outside both signs of bar.
      const category = { type: "category", inverse: true, data: bars.map((_, i) => String(i)), axisTick: { show: false } };
      const tick = { interval: 0, overflow: "truncate", fontSize: 12 * scale, margin: 9 * scale };
      const left = Math.min(width * 0.33, 190 * scale), right = Math.min(width * 0.3, 140 * scale);
      return {
        grid: { left, right, top: 9 * scale, bottom: 9 * scale, outerBoundsMode: "none" },
        xAxis: { type: "value", show: false },
        yAxis: [
          { ...category, axisLine: { show: true, onZero: true, lineStyle: { color: color("--stroke") } },
            axisLabel: { ...tick, color: color("--muted"), width: left - 18 * scale, formatter: (id: string) => bars[Number(id)].label } },
          { ...category, position: "right", axisLine: { show: false },
            axisLabel: { ...tick, color: color("--text"), width: right - 18 * scale, fontFamily: "JetBrains Mono",
              formatter: (id: string) => fmt(bars[Number(id)].value) + unit } },
        ],
        tooltip: { ...chartTooltip(theme), axisPointer: { type: "none", axis: "y" },
          formatter: (items: { dataIndex: number }[]) => items.map(item => describe(item.dataIndex)).join("\n") },
        series: [{ type: "bar", data: bars.map(b => b.value), barWidth: 12 * scale,
          itemStyle: { color: color("--series-1"), borderRadius: 3 * scale } }],
      };
    }} />
  </Card>;
}

function MetricsPart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const items = data.items as { label: string; value: unknown; unit?: string; note?: string }[];
  return <Card icon="gauge" title={title} kind="metrics">
    <div className="ra-metrics">{items.map((m, n) => <div key={n}><span>{m.label}</span><b className="mono">{fmt(m.value)}<small>{m.unit ? " " + m.unit : ""}</small></b>{m.note && <small>{m.note}</small>}</div>)}</div>
  </Card>;
}

function JsonNode({ name, value, depth }: { name?: string; value: unknown; depth: number }) {
  if (value === null || typeof value !== "object") {
    return <div className="ra-json-leaf">{name !== undefined && <span className="k">{name}: </span>}
      <span className={typeof value === "string" ? "s" : "n"}>{typeof value === "string" ? JSON.stringify(value) : String(value)}</span></div>;
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as object);
  return <details open={depth < 2} className="ra-json-node"><summary>{name !== undefined && <span className="k">{name}: </span>}
    {Array.isArray(value) ? `[ ${entries.length} items ]` : `{ ${entries.length} keys }`}</summary>
    {entries.slice(0, 200).map(([k, v]) => <JsonNode key={k} name={k} value={v} depth={depth + 1} />)}</details>;
}

function CodePart({ data, title, markdown }: { data: Record<string, unknown>; title?: string | null; markdown?: boolean }) {
  const [copied, setCopied] = useState(false);
  const code = String(data.code ?? "");
  const copy = <button type="button" className="ra-mini" onClick={() => navigator.clipboard?.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? "Copied" : "Copy"}</button>;
  // A code block inside a reply is part of the text: a strip with the language and Copy, no result header.
  if (markdown) return <section className="ra-card ra-code"><header><Icon name="terminal" size={16} /><b>{String(data.language)}</b>{copy}</header><pre><code>{code}</code></pre></section>;
  return <Card icon="terminal" title={title || String(data.language || "code")} kind="code" tools={copy}><div className="ra-code"><pre><code>{code}</code></pre></div></Card>;
}

function diffLines(a: string[], b: string[]) {
  if (a.length * b.length > 250000) return [...a.map(t => ({ t, k: "-" })), ...b.map(t => ({ t, k: "+" }))];
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: { t: string; k: " " | "-" | "+" }[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ t: a[i], k: " " }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ t: a[i++], k: "-" });
    else out.push({ t: b[j++], k: "+" });
  }
  while (i < a.length) out.push({ t: a[i++], k: "-" });
  while (j < b.length) out.push({ t: b[j++], k: "+" });
  return out;
}

function DiffPart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const lines = diffLines(String(data.before).split("\n"), String(data.after).split("\n"));
  return <Card icon="edit" title={title || String(data.path)} kind="diff">
    <pre className="ra-diff">{lines.map((l, n) => <span key={n} className={l.k === "-" ? "del" : l.k === "+" ? "add" : undefined}>{l.k} {l.t}{"\n"}</span>)}</pre>
    <footer className="ra-foot">Proposed change to {String(data.path)} · applies only through its own page</footer>
  </Card>;
}

function PlanPart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const steps = data.steps as { text: string; state: "todo" | "doing" | "done" }[];
  return <Card icon="task" title={title || "Plan"} kind="plan">
    <ol className="ra-plan">{steps.map((s, n) => <li key={n} className={s.state}><i aria-hidden="true" />{s.text}<small>{s.state === "doing" ? "in progress" : s.state === "done" ? "done" : ""}</small></li>)}</ol>
    <footer className="ra-foot">{steps.filter(s => s.state === "done").length} of {steps.length} done</footer>
  </Card>;
}

const REF: Record<string, { icon: IconName; href: (id: string) => string; word: string }> = {
  file: { icon: "file", href: id => "/api/access/files/" + encodeURIComponent(id), word: "File" },
  run: { icon: "history", href: id => location.pathname + "?view=runs&job=" + encodeURIComponent(id) + "#training", word: "Run" },
  model: { icon: "podium", href: id => location.pathname + "?view=model&model=" + encodeURIComponent(id) + "#arena", word: "Model" },
  checkpoint: { icon: "checkpoint", href: id => location.pathname + "?checkpoint=" + encodeURIComponent(id) + "#checkpoints", word: "Checkpoint" },
  dataset: { icon: "data", href: id => location.pathname + "?dataset=" + encodeURIComponent(id) + "#data", word: "Dataset" },
};

function RefPart({ data }: { data: Record<string, unknown> }) {
  const ref = REF[String(data.type)];
  return <Card icon={ref.icon} title={ref.word} kind="ref">
    <a className="ra-ref" download={data.type === "file" ? true : undefined} href={ref.href(String(data.id))}>
      <span><b>{String(data.label || data.id)}</b><small>{data.detail ? String(data.detail) : String(data.id)}</small></span><Icon name={data.type === "file" ? "download" : "right"} size={16} /></a>
  </Card>;
}

function TypedPart({ part }: { part: Part }) {
  const { kind, data, title } = part;
  if (kind === "table") return <TablePart data={data} title={title} />;
  if (kind === "chart.line") return <LinePart data={data} title={title} />;
  if (kind === "chart.bar") return <BarPart data={data} title={title} />;
  if (kind === "metrics") return <MetricsPart data={data} title={title} />;
  if (kind === "json") return <Card icon="hash" title={title} kind="json"><div className="ra-json"><JsonNode value={data.value ?? data} depth={0} /></div></Card>;
  if (kind === "code") return <CodePart data={data} title={title} />;
  if (kind === "diff") return <DiffPart data={data} title={title} />;
  if (kind === "plan") return <PlanPart data={data} title={title} />;
  if (kind === "ref" && REF[String(data.type)]) return <RefPart data={data} />;
  return <RawPart part={part} />;
}

class PartBoundary extends Component<{ part: Part; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <RawPart part={this.props.part} /> : this.props.children; }
}

/** One result. With onExpand (and the part's seq) it offers Expand; with panel it is the large variant. */
export const PartView = memo(function PartView({ part, seq, onExpand, panel }: {
  part: Part; seq?: number; onExpand?: (seq: number) => void; panel?: { onClose: () => void } }) {
  const view = useMemo<View>(() => ({ onExpand: onExpand && seq !== undefined ? () => onExpand(seq) : undefined, panel }), [onExpand, seq, panel]);
  return <ViewContext.Provider value={view}><PartBoundary part={part}><TypedPart part={part} /></PartBoundary></ViewContext.Provider>;
});

function RawPart({ part }: { part: Part }) {
  const kind = String(part.kind), title = typeof part.title === "string" ? part.title : undefined;
  const text = JSON.stringify(part.data ?? null, null, 2);
  return <Card icon="file" title={title} kind={kind}
    tools={<button type="button" className="ra-mini" onClick={() => download(kind.replace(/\W/g, "_") + ".json", text, "application/json")}>Download</button>}>
    <p className="ra-foot">Showing the recorded data for <span className="mono">{kind}</span>.</p>
    <pre className="ra-pre">{text.slice(0, 4000)}</pre>
  </Card>;
}

// ----- Transcript --------------------------------------------------------------------------------

const TOOL_ICON: Record<string, { icon: IconName; tone: string }> = {
  running: { icon: "running", tone: "run" }, done: { icon: "ok", tone: "ok" }, failed: { icon: "fail", tone: "bad" },
  denied: { icon: "ban", tone: "muted" }, blocked: { icon: "lock", tone: "warn" },
};

type Tool = Extract<RAEvent, { type: "tool" }>;
const took = (ms: number) => ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
export const fmtTokens = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);

/** One run of tool activity as one line: what is running, or what ran last, how many steps and how long. Opening it
 *  lists each tool. A run with a failed, denied or blocked tool starts open. */
function Activity({ items, thoughts, live }: { items: Tool[]; thoughts: { seq: number; text: string }[]; live: boolean }) {
  // A tool is at work only while its turn runs. One left unfinished by a turn that ended (a restart) was interrupted.
  const unfinished = items.find(t => t.state === "running");
  const busy = live ? unfinished : undefined, cut = !live && !!unfinished;
  const bad = items.some(t => t.state === "failed" || t.state === "denied" || t.state === "blocked");
  const ms = items.reduce((sum, t) => sum + (t.ms ?? 0), 0);
  const tone = busy ? "run" : bad ? "bad" : cut ? "warn" : "ok";
  return <details className={"ra-activity " + tone} open={bad || undefined}>
    <summary>{busy ? <i className="ra-spin" aria-hidden="true" /> : <Icon name={bad ? "fail" : cut ? "warn" : "ok"} size={15} />}
      <span>{(unfinished ?? items[items.length - 1]).label} · {items.length} {items.length === 1 ? "step" : "steps"}{cut ? " · interrupted" : !busy && items.some(t => t.ms != null) ? " · " + took(ms) : ""}</span>
      <Icon name="down" size={13} className="ra-activity-caret" /></summary>
    {thoughts.map(t => <details key={t.seq} className="ra-thinking"><summary>Thinking</summary><p>{t.text}</p></details>)}
    <Tools items={items} live={live} />
  </details>;
}

function Tools({ items, live }: { items: Tool[]; live: boolean }) {
  return <div className="ra-tools">{items.map(t => {
    const s = t.state === "running" && !live ? { icon: "warn" as IconName, tone: "warn" } : TOOL_ICON[t.state] ?? TOOL_ICON.running;
    return <details key={t.id} className={"ra-tool " + s.tone}>
      <summary><Icon name={s.icon} size={15} /><span className="mono">{t.label}</span><span className="ra-tool-args">{t.describe}</span>
        <span className="ra-tool-out">{t.state === "running" ? (live ? "running" : "interrupted") : t.summary}</span>{t.ms != null && <span className="mono ra-tool-ms">{took(t.ms)}</span>}</summary>
      <pre className="ra-pre">{JSON.stringify(t.args, null, 2)}</pre>
    </details>;
  })}</div>;
}

// Streamed text changes just the live reply. Completed Markdown, figures and table
// state can be reused; changing the selected avatar still updates each visible reply.
const Reply = memo(function Reply({text, figure, streaming = false, failed = false}: {text:string; figure?:RAFigure; streaming?:boolean; failed?:boolean}) {
  return <div className={"ra-answer" + (streaming ? " live" : "")}>
    <span className="ra-tile ra-reply-avatar" aria-hidden="true"><RAMark size={18} figure={figure} state={streaming ? "thinking" : failed ? "offline" : "done"} /></span>
    <div className="ra-answer-body"><Markdown text={text} />{streaming && <i className="ra-caret" />}</div>
  </div>;
});

export function Transcript({ events, liveFrom, partial, running, onDecide, onFork, compact, figure, nameOf, onExpand }: {
  figure?: RAFigure; events: RAEvent[]; liveFrom: number; partial: { text: string; thinking: string } | null; running: boolean; compact?: boolean;
  onDecide?: (approval: string, decision: "approve" | "deny") => void; onFork?: (seq: number) => void;
  /** A model's display name. Given, each finished turn is followed by its model, tokens and cost. */
  nameOf?: (provider: string, model: string) => string;
  /** Opens one result large. Absent, results offer no Expand. */
  onExpand?: (seq: number) => void;
}) {
  const blocks: ReactNode[] = [];
  // A run of tool activity spans its tools, their result cards and replies without text. Its line keeps the place
  // and key of the run's first tool, so nothing moves while events arrive.
  // Thinking that comes between a run's tools is listed inside its line, so one task reads as one line.
  let run: { at: number; tools: Tool[]; thoughts: { seq: number; text: string }[]; live: boolean } | null = null;
  const flush = () => { if (run) { blocks[run.at] = <Activity key={"t" + run.tools[0].seq} items={run.tools} thoughts={run.thoughts} live={run.live} />; run = null; } };
  let replies: RAEvent[] = [], asked: { provider: string; model: string } | undefined;
  const finishUsage = () => {
    if (nameOf && replies.length) {
      const usage = usageTotals(replies);
      let model = asked;
      if (!model) for (const r of replies) if (r.type === "assistant" && r.model) model = { provider: r.provider ?? "", model: r.model };
      if (usage.i + usage.o > 0) blocks.push(<p key={replies[0].seq + "u"} className="ra-usage mono">
        {model ? nameOf(model.provider, model.model) + " · " : ""}{fmtTokens(usage.i)} in · {fmtTokens(usage.o)} out · {usage.cost}</p>);
    }
    replies = [];
    asked = undefined;
  };
  for (const [n, e] of events.entries()) {
    if (e.type === "tool") {
      if (!run) { run = { at: blocks.length, tools: [], thoughts: [], live: n >= liveFrom }; blocks.push(null); }
      run.tools.push(e);
      continue;
    }
    if (e.type === "assistant") replies.push(e);
    if (e.type === "user" || e.type === "approval" || e.type === "turn" || (e.type === "assistant" && e.text)) flush();
    if (e.type === "user") finishUsage();
    if (e.type === "turn" && e.model) asked = e.model;
    if (e.type === "user") blocks.push(<div key={e.seq} className="ra-user">
      {e.context && <span className="ra-context-chip"><Icon name="eye" size={13} />{e.context.label}</span>}
      <div className="ra-bubble">{e.text}</div>
      {onFork && <button type="button" className="ra-fork" title="Continue from here in a new conversation" onClick={() => onFork(e.seq)}><Icon name="branch" size={14} />Branch</button>}
    </div>);
    else if (e.type === "assistant") {
      if (e.thinking && run && !e.text) (run as { thoughts: { seq: number; text: string }[] }).thoughts.push({ seq: e.seq, text: e.thinking });
      else if (e.thinking) blocks.push(<details key={e.seq + "th"} className="ra-thinking"><summary>Thinking</summary><p>{e.thinking}</p></details>);
      if (e.text) blocks.push(<Reply key={e.seq} figure={figure} text={e.text} failed={!!e.error} />);
      if (e.error) blocks.push(<div key={e.seq + "e"} className="ra-notice bad"><Icon name="fail" size={16} />{e.error}</div>);
    } else if (e.type === "part") blocks.push(<PartView key={e.seq} part={e} seq={e.seq} onExpand={onExpand} />);
    else if (e.type === "approval") blocks.push(<div key={e.seq} className={"ra-approval " + e.state}>
      <header><Icon name={e.state === "waiting" ? "warn" : e.state === "approved" ? "ok" : "ban"} size={18} /><b>{e.state === "waiting" ? e.label + "?" : e.label}</b><span className="mono">{e.name}</span></header>
      <p>{e.describe}</p>
      {e.state === "waiting" ? <div className="ra-approval-actions"><button type="button" className="btn primary" disabled={!onDecide} onClick={() => onDecide?.(e.id, "approve")}><Icon name="check" size={16} />Approve</button>
        <button type="button" className="btn" disabled={!onDecide} onClick={() => onDecide?.(e.id, "deny")}>Deny</button></div>
        : <small>{e.state === "approved" ? "Approved" : "Denied"}</small>}
    </div>);
    else if (e.type === "turn" && e.state !== "running" && e.state !== "done") blocks.push(<div key={e.seq} className={"ra-notice " + (e.state === "failed" ? "bad" : "warn")}>
      <Icon name={e.state === "failed" ? "fail" : "warn"} size={16} />{e.error || (e.state === "stopped" ? "Stopped." : "The task ended early.")}</div>);
    if (e.type === "turn" && e.state !== "running") finishUsage();
  }
  flush();
  if (!running) finishUsage();
  if (running && partial) {
    if (partial.thinking && !partial.text) blocks.push(<div key="pth" className="ra-thinking live"><span>Thinking…</span><p>{partial.thinking.slice(-600)}</p></div>);
    if (partial.text) blocks.push(<Reply key="ptx" figure={figure} text={partial.text} streaming />);
  }
  if (running && !partial?.text && !partial?.thinking && !events.some((e, n) => n >= liveFrom &&
    ((e.type === "tool" && e.state === "running") || (e.type === "approval" && e.state === "waiting"))))
    blocks.push(<div key="wait" className="ra-working"><i /><i /><i /></div>);
  return <div className={"ra-transcript" + (compact ? " compact" : "")}>{blocks}</div>;
}
