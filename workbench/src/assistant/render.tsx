// Every result the assistant returns, rendered by kind. Unknown kinds fall back to metadata and a download,
// never to raw HTML. Design: design/prototype/RARender.dc.html.
// The server validates each part before it is recorded (`_check_part` in dozo/assistant/tools.py): table, chart.line,
// chart.bar, metrics, code, diff, plan and ref have fixed shapes, any other kind is opaque JSON. Chat.tsx renders the
// Transcript; ResultPanel.tsx shows one PartView large. Nothing here sends a request: links and downloads point at
// workbench routes and /api/access/files, which check access when followed.
import { Component, createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RAMark, type RAFigure } from "./RAMark";
import { Icon, ResearchPlot, type IconName, type PlotTheme } from "../ui";
import "./charts.css";
import { usageTotals, type Part, type RAEvent } from "./raApi";
import { plural } from "../ui/plural";

// Six data colors; a seventh series and beyond share the neutral base rather than borrow a status color.
// The server allows up to eight series per line chart, so the last two can share `--series-base`.
const SERIES = ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5", "--series-6"];
const seriesVar = (i: number) => SERIES[i] ?? "--series-base";
const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
// Six significant digits, without trailing zeros; null and undefined read as "—".
const fmt = (v: unknown) => num(v) ? String(Number((v as number).toPrecision(6))) : v == null ? "—" : String(v);

// Save text through a temporary object URL. The URL is revoked a second later, after the browser has started the save.
function download(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// RFC 4180 quoting: a cell with a quote, comma or newline is wrapped in quotes and its quotes are doubled.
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

// Inline Markdown: code spans, bold, italic, links and $math$. Links accept only http(s), "#" and "/" targets, so a
// reply cannot produce a javascript: or data: link. Bold and italic recurse for nested markup.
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

/**
 * The assistant's reply text as React elements, never as HTML: fenced code, headings (# and ## become h3, ### and ####
 * become h4), pipe tables with a separator row, bullet and numbered lists, block quotes, rules and paragraphs.
 * Fenced code and tables reuse the result renderers in their inline Markdown form (no result header).
 *
 * @param props.text The Markdown source. Parsing is memoized on the text and runs again only when the text changes.
 */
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
        // Cells that are plain decimal numbers become numbers so the column sorts and aligns numerically.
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
        // A line that only looks like a block start (for example a lone "|") still advances, so the loop always ends.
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
// Kinds that offer Expand. Metrics, plans, references and unknown kinds stay inline.
const EXPANDS = new Set(["table", "chart.line", "chart.bar", "json", "diff", "code"]);

/** The one header every result has: kind icon, title, kind, the kind's action, then Expand. In the panel the same
 *  header is the panel's head with Close. `kind` is both the chip text and the key that decides whether Expand shows. */
function Card({ icon, title, kind, children, tools }: { icon: IconName; title?: string | null; kind: string; children: ReactNode; tools?: ReactNode }) {
  const { onExpand, panel } = useContext(ViewContext);
  if (panel) return <section className="ra-result ra-panel-result">
    <header className="ra-panel-head"><Icon name={icon} size={16} /><h2>{title || kind}</h2>{tools}
      <button type="button" className="icon-btn" title="Close · Esc" aria-label="Close" onClick={panel.onClose}><Icon name="close" size={16} /></button></header>
    <div className="ra-panel-body">{children}</div></section>;
  return <section className="ra-card ra-result"><header><Icon name={icon} size={16} /><b>{title || kind}</b><span className="ra-kind">{kind}</span>{tools}
    {onExpand && EXPANDS.has(kind) && <button type="button" className="ra-mini" onClick={onExpand}>Expand</button>}</header>{children}</section>;
}

// A sortable table. The first click on a numeric column sorts descending, on a text column ascending. CSV exports every
// row in the recorded order, whatever the sort.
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

// The shared tooltip style of both chart kinds: plain text (no HTML from series names) kept inside the chart.
function chartTooltip({ color, scale }: PlotTheme) {
  return {
    trigger: "axis", renderMode: "richText", confine: true,
    backgroundColor: color("--popover"), borderColor: color("--stroke"),
    textStyle: { color: color("--text"), fontSize: 12 * scale },
    axisPointer: { type: "line", snap: true, lineStyle: { color: color("--muted") } },
  };
}

// Series of [x, y] points on value axes. The legend toggles a series by emptying its data, so the axes keep the bounds
// of every point and do not jump when a series is hidden.
function LinePart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const series = data.series as { name: string; points: [number, number][] }[];
  const [hidden, setHidden] = useState<number[]>([]);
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
        // Markers show only on short series, where each point is still distinguishable.
        series: series.map((s, i) => ({
          type: "line", name: s.name, data: hidden.includes(i) ? [] : s.points, symbol: "circle", symbolSize: 5.2 * scale,
          showSymbol: s.points.length <= 40, lineStyle: { width: 2.2 * scale }, itemStyle: { color: color(seriesVar(i)) },
        })),
      };
    }} />
    <footer className="ra-foot ra-legend">
      {series.map((s, n) => <button key={n} type="button" aria-pressed={!hidden.includes(n)}
        title={(hidden.includes(n) ? "Show " : "Hide ") + s.name}
        onClick={() => setHidden(prev => prev.includes(n) ? prev.filter(i => i !== n) : [...prev, n])}>
        <i style={{ background: `var(${seriesVar(n)})` }} />{s.name}
      </button>)}
      {yLabel && <span>{yLabel}</span>}
      {series.every((s, n) => !s.points.length || hidden.includes(n)) && <span>All series hidden</span>}
    </footer>
  </Card>;
}

// Horizontal bars in the recorded order, labels on the left and values on the right; the height grows 30 px per bar.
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
        tooltip: { ...chartTooltip(theme), axisPointer: { type: "shadow", axis: "y", shadowStyle: { color: color("--surface-raised") } },
          formatter: (items: { dataIndex: number }[]) => items.map(item => describe(item.dataIndex)).join("\n") },
        series: [{ type: "bar", data: bars.map(b => b.value), barWidth: 12 * scale,
          itemStyle: { color: color("--series-1"), borderRadius: 3 * scale } }],
      };
    }} />
  </Card>;
}

// Up to twelve labeled values, each with an optional unit and note.
function MetricsPart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const items = data.items as { label: string; value: unknown; unit?: string; note?: string }[];
  return <Card icon="gauge" title={title} kind="metrics">
    <div className="ra-metrics">{items.map((m, n) => <div key={n}><span>{m.label}</span><b className="mono">{fmt(m.value)}<small>{m.unit ? " " + m.unit : ""}</small></b>{m.note && <small>{m.note}</small>}</div>)}</div>
  </Card>;
}

// A collapsible JSON tree. The first two levels open; each node lists at most 200 children to bound the DOM.
function JsonNode({ name, value, depth }: { name?: string; value: unknown; depth: number }) {
  if (value === null || typeof value !== "object") {
    return <div className="ra-json-leaf">{name !== undefined && <span className="k">{name}: </span>}
      <span className={typeof value === "string" ? "s" : "n"}>{typeof value === "string" ? JSON.stringify(value) : String(value)}</span></div>;
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as object);
  return <details open={depth < 2} className="ra-json-node"><summary>{name !== undefined && <span className="k">{name}: </span>}
    {Array.isArray(value) ? `[ ${plural(entries.length, "item")} ]` : `{ ${plural(entries.length, "key")} }`}</summary>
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

// A line diff from a longest-common-subsequence table. Above 250,000 cells the table would be too large to build in the
// browser, so the diff shows every old line removed and every new line added.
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

// A proposed file change, shown for review. The footer says the change applies only through the file's own page.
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

// Where each reference type opens. Records open their workbench page in this document (the page checks access); a file
// downloads from /api/access/files. The types match REF_TYPES in dozo/assistant/tools.py.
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

// Pick the renderer for a part's kind. A ref with an unknown type and any unknown kind fall back to RawPart.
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

// A part whose data does not match its kind's shape throws while rendering; show its recorded JSON instead of
// breaking the transcript.
class PartBoundary extends Component<{ part: Part; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <RawPart part={this.props.part} /> : this.props.children; }
}

/**
 * One result. With onExpand (and the part's seq) it offers Expand; with panel it is the large variant.
 *
 * @param props.part The recorded part: its kind, optional title and kind-specific data.
 * @param props.seq The part's event sequence number, passed back to onExpand.
 * @param props.onExpand Opens this part in the side panel. Absent (the floating window), no Expand shows.
 * @param props.panel Renders the panel variant, whose header carries Close and calls panel.onClose.
 */
export const PartView = memo(function PartView({ part, seq, onExpand, panel }: {
  part: Part; seq?: number; onExpand?: (seq: number) => void; panel?: { onClose: () => void } }) {
  const view = useMemo<View>(() => ({ onExpand: onExpand && seq !== undefined ? () => onExpand(seq) : undefined, panel }), [onExpand, seq, panel]);
  return <ViewContext.Provider value={view}><PartBoundary part={part}><TypedPart part={part} /></PartBoundary></ViewContext.Provider>;
});

// The fallback for an unknown kind or a part that failed to render: a 4,000-character preview and a JSON download.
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
// A duration in milliseconds as "850 ms" or "1.3 s".
const took = (ms: number) => ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";
/** A token count for compact display: 950 stays "950", 12,345 becomes "12.3k". */
export const fmtTokens = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);

/** One run of tool activity as one line: what is running, or what ran last, how many steps and how long. Opening it
 *  lists each tool. The steps show while the run works and fold away once it settles, unless the reader opened or
 *  closed the line, or is reading inside it. A run with a failed, denied or blocked tool stays open. */
function Activity({ items, thoughts, live, working }: { items: Tool[]; thoughts: { seq: number; text: string }[]; live: boolean; working: boolean }) {
  // A tool is at work only while its turn runs. One left unfinished by a turn that ended (a restart) was interrupted.
  const unfinished = items.find(t => t.state === "running");
  const busy = live ? unfinished : undefined, cut = !live && !!unfinished;
  const bad = items.some(t => t.state === "failed" || t.state === "denied" || t.state === "blocked");
  const ms = items.reduce((sum, t) => sum + (t.ms ?? 0), 0);
  const tone = busy ? "run" : bad ? "bad" : cut ? "warn" : "ok";
  const line = useRef<HTMLDetailsElement>(null);
  const touched = useRef(false);
  const [open, setOpen] = useState(working || bad);
  // Fold the line once the run settles, but never while the reader has focus, the pointer or a text selection in it.
  useEffect(() => {
    if (touched.current) return;
    if (working || bad) { setOpen(true); return; }
    const el = line.current!, selection = getSelection();
    const reading = el.contains(document.activeElement) || el.matches(":hover") ||
      (!!selection && !selection.isCollapsed && el.contains(selection.anchorNode));
    if (!reading) setOpen(false);
  }, [working, bad]);
  return <details ref={line} className={"ra-activity " + tone} open={open}
    onToggle={e => { if (e.currentTarget.open !== open) { touched.current = true; setOpen(e.currentTarget.open); } }}>
    <summary>{busy ? <i className="ra-spin" aria-hidden="true" /> : <Icon name={bad ? "fail" : cut ? "warn" : "ok"} size={15} />}
      <span>{(unfinished ?? items[items.length - 1]).label} · {items.length} {items.length === 1 ? "step" : "steps"}{cut ? " · interrupted" : !busy && items.some(t => t.ms != null) ? " · " + took(ms) : ""}</span>
      <Icon name="down" size={13} className="ra-activity-caret" /></summary>
    {thoughts.map(t => <details key={t.seq} className="ra-thinking"><summary>Thinking</summary><p>{t.text}</p></details>)}
    <Tools items={items} live={live} />
  </details>;
}

// Each tool call with its arguments. A tool still marked running after its turn ended reads "interrupted".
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

/** Thinking as it streams, with the seconds it has taken so far. */
// The elapsed count starts when this element mounts, and only the last 600 characters show so the line stays short.
function LiveThinking({ text }: { text: string }) {
  const [start] = useState(Date.now);
  const [now, setNow] = useState(start);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <div className="ra-thinking live"><span>Thinking… {Math.floor((now - start) / 1000)} s</span><p>{text.slice(-600)}</p></div>;
}

type ApprovalEvent = Extract<RAEvent, { type: "approval" }>;
/** A request to run a tool. For half a second after it appears its buttons ignore a click or key meant for something
 *  else. If nothing has focus then, focus moves to the safe answer: Deny for a tool that changes the workspace. */
function Approval({ approval: e, onDecide }: { approval: ApprovalEvent; onDecide?: (approval: string, decision: "approve" | "deny") => void }) {
  const card = useRef<HTMLDivElement>(null);
  const [armed, setArmed] = useState(false);
  const waiting = e.state === "waiting";
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setArmed(true);
      const focus = document.activeElement;
      if (e.kind && (!focus || focus === document.body))
        card.current?.querySelector<HTMLButtonElement>(e.kind === "act" ? ".deny" : ".approve")?.focus();
    }, 500);
    return () => clearTimeout(timer);
  }, [waiting]);
  const decide = (decision: "approve" | "deny") => {
    if (!armed || !onDecide) return;
    onDecide(e.id, decision);
    // The buttons leave with the answer. Focus that was on them returns to the message field, except on touch,
    // where it would raise the keyboard over the transcript.
    const focus = document.activeElement;
    if (matchMedia("(pointer: coarse)").matches || (focus && focus !== document.body && !card.current?.contains(focus))) return;
    card.current?.closest(".ra-conversation")?.querySelector<HTMLTextAreaElement>(".ra-composer textarea")?.focus();
  };
  return <div ref={card} className={"ra-approval " + e.state}>
    <header><Icon name={waiting ? "warn" : e.state === "approved" ? "ok" : "ban"} size={18} /><b>{waiting ? e.label + "?" : e.label}</b><span className="mono">{e.name}</span></header>
    <p>{e.describe}</p>
    {waiting ? <div className="ra-approval-actions">
      <button type="button" className="btn primary approve" disabled={!onDecide} aria-disabled={!armed || undefined} onClick={() => decide("approve")}><Icon name="check" size={16} />Approve</button>
      <button type="button" className="btn deny" disabled={!onDecide} aria-disabled={!armed || undefined} onClick={() => decide("deny")}>Deny</button></div>
      : <small>{e.state === "approved" ? "Approved" : "Denied"}</small>}
  </div>;
}

/**
 * A conversation as the reader sees it: user messages, replies, result cards, approvals and folded tool activity,
 * then the live partial reply while a turn runs.
 *
 * @param props.events The recorded events in sequence order, as folded by useConversation.
 * @param props.liveFrom Index of the first event of the running turn (events.length when no turn runs). A tool before
 *   it that is still marked running was interrupted.
 * @param props.partial The streaming reply text and thinking of the running turn, or null.
 * @param props.running Whether a turn is running; it shows the streaming reply and the working indicator.
 * @param props.onDecide Answers an approval. Absent, approval buttons are disabled.
 * @param props.onFork Starts a new conversation from a user message. Absent, no Branch button shows.
 * @param props.compact The tighter layout of the floating window.
 * @param props.figure The avatar drawn beside each reply.
 */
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
  // A run is settled once a later event closes it. The last run still works while its turn runs and no answer streams.
  const flush = (working = false) => { if (run) { blocks[run.at] = <Activity key={"t" + run.tools[0].id} items={run.tools} thoughts={run.thoughts} live={run.live} working={working} />; run = null; } };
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
    // A new user message ends the previous turn's usage line; the turn event names the model that was asked for.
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
    else if (e.type === "approval") blocks.push(<Approval key={e.seq} approval={e} onDecide={onDecide} />);
    else if (e.type === "turn" && e.state !== "running" && e.state !== "done") blocks.push(<div key={e.seq} className={"ra-notice " + (e.state === "failed" ? "bad" : "warn")}>
      <Icon name={e.state === "failed" ? "fail" : "warn"} size={16} />{e.error || (e.state === "stopped" ? "Stopped." : "The task ended early.")}</div>);
    if (e.type === "turn" && e.state !== "running") finishUsage();
  }
  // The last run is still working only if it belongs to the running turn and no reply text has started.
  flush(!!run?.live && running && !partial?.text);
  if (!running) finishUsage();
  if (running && partial) {
    if (partial.thinking && !partial.text) blocks.push(<LiveThinking key="pth" text={partial.thinking} />);
    if (partial.text) blocks.push(<Reply key="ptx" figure={figure} text={partial.text} streaming />);
  }
  // The three-dot indicator fills the gap while the turn runs with nothing else on screen showing progress.
  if (running && !partial?.text && !partial?.thinking && !events.some((e, n) => n >= liveFrom &&
    ((e.type === "tool" && e.state === "running") || (e.type === "approval" && e.state === "waiting"))))
    blocks.push(<div key="wait" className="ra-working"><i /><i /><i /></div>);
  return <div className={"ra-transcript" + (compact ? " compact" : "")}>{blocks}</div>;
}
