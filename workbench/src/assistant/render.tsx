// Every result the assistant returns, rendered by kind. Unknown kinds fall back to metadata and a download,
// never to raw HTML. Design: design/prototype/RARender.dc.html.
import { Component, memo, useMemo, useState, type ReactNode } from "react";
import { RAMark, type RAFigure } from "./RAMark";
import { Icon, type IconName } from "../ui";
import type { Part, RAEvent } from "./raApi";

const SERIES = ["#E39A72", "#6FB1D6", "#6FC2B2", "#C99BD0", "#D8C07E", "#E090A8", "#A5B1FF", "#86C9A4"];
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
        out.push(<CodePart key={i} data={{ language: lang, code: body.join("\n") }} />);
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

function Card({ icon, title, kind, children, tools }: { icon: IconName; title?: string | null; kind: string; children: ReactNode; tools?: ReactNode }) {
  return <section className="ra-card"><header><Icon name={icon} size={16} /><b>{title || kind}</b><span className="ra-kind">{kind}</span>{tools}</header>{children}</section>;
}

function TablePart({ data, title, markdown }: { data: Record<string, unknown>; title?: string | null; markdown?: boolean }) {
  const columns = data.columns as string[], rows = data.rows as unknown[][];
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const sorted = sort ? [...rows].sort((a, b) => {
    const x = a[sort.col], y = b[sort.col];
    return (num(x) && num(y) ? (x as number) - (y as number) : String(x ?? "").localeCompare(String(y ?? ""))) * sort.dir;
  }) : rows;
  const numeric = columns.map((_, c) => rows.length > 0 && rows.every(r => r[c] == null || r[c] === "" || num(r[c])));
  const table = <div className="ra-table-scroll"><table className="ra-table">
    <thead><tr>{columns.map((c, n) => <th key={n} className={numeric[n] ? "num" : undefined} aria-sort={sort?.col === n ? (sort.dir > 0 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => setSort(sort?.col === n ? { col: n, dir: sort.dir > 0 ? -1 : 1 } : { col: n, dir: numeric[n] ? -1 : 1 })}>{c}{sort?.col === n ? (sort.dir > 0 ? " ↑" : " ↓") : ""}</button></th>)}</tr></thead>
    <tbody>{sorted.map((r, i) => <tr key={i}>{r.map((v, n) => {
      const text = fmt(v);
      return <td key={n} className={numeric[n] ? "num" : undefined}>{text.length > 60 ? <span className="ra-clamp" title={text}>{text}</span> : text}</td>;
    })}</tr>)}</tbody>
  </table></div>;
  if (markdown) return table;
  return <Card icon="table" title={title} kind="table" tools={<button type="button" className="ra-mini" onClick={() => download((title || "table") + ".csv", csv(columns, rows))}>CSV</button>}>
    {table}<footer className="ra-foot">{rows.length} {rows.length === 1 ? "row" : "rows"}{data.unit ? " · " + String(data.unit) : ""}</footer></Card>;
}

function LinePart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const series = data.series as { name: string; points: [number, number][] }[];
  const all = series.flatMap(s => s.points);
  const [x0, x1] = [Math.min(...all.map(p => p[0])), Math.max(...all.map(p => p[0]))];
  const [y0r, y1r] = [Math.min(...all.map(p => p[1])), Math.max(...all.map(p => p[1]))];
  const pad = (y1r - y0r) * 0.08 || 1, y0 = y0r - pad, y1 = y1r + pad;
  const W = 600, H = 220, L = 46, B = 26;
  const sx = (x: number) => L + (x1 === x0 ? 0.5 : (x - x0) / (x1 - x0)) * (W - L - 10);
  const sy = (y: number) => 10 + (1 - (y - y0) / (y1 - y0)) * (H - B - 10);
  const ticks = [0, 0.5, 1].map(k => y0 + k * (y1 - y0));
  const rows = series.flatMap(s => s.points.map(p => [s.name, p[0], p[1]]));
  return <Card icon="curve" title={title} kind="chart.line" tools={<button type="button" className="ra-mini" onClick={() => download((title || "chart") + ".csv", csv(["series", String(data.x_label ?? "x"), String(data.y_label ?? "y")], rows))}>CSV</button>}>
    <svg viewBox={`0 0 ${W} ${H}`} className="ra-chart" role="img" aria-label={(title || "Line chart") + ": " + series.map(s => s.name).join(", ")}>
      {ticks.map((t, n) => <g key={n}><line x1={L} x2={W - 10} y1={sy(t)} y2={sy(t)} className="grid" /><text x={L - 6} y={sy(t) + 4} textAnchor="end">{fmt(Number(t.toPrecision(3)))}</text></g>)}
      <text x={L} y={H - 6}>{fmt(x0)}</text><text x={W - 10} y={H - 6} textAnchor="end">{fmt(x1)}</text>
      {data.x_label ? <text x={(W + L) / 2} y={H - 6} textAnchor="middle">{String(data.x_label)}</text> : null}
      {series.map((s, n) => <path key={n} d={s.points.map((p, i) => (i ? "L" : "M") + sx(p[0]).toFixed(1) + " " + sy(p[1]).toFixed(1)).join(" ")}
        fill="none" stroke={SERIES[n % SERIES.length]} strokeWidth={2.2}><title>{s.name}</title></path>)}
      {series.map((s, n) => s.points.length <= 40 && s.points.map((p, i) => <circle key={n + "-" + i} cx={sx(p[0])} cy={sy(p[1])} r={2.6} fill={SERIES[n % SERIES.length]}><title>{`${s.name}: ${fmt(p[0])}, ${fmt(p[1])}`}</title></circle>))}
    </svg>
    <footer className="ra-foot ra-legend">{series.map((s, n) => <span key={n}><i style={{ background: SERIES[n % SERIES.length] }} />{s.name}</span>)}{data.y_label ? <span>{String(data.y_label)}</span> : null}</footer>
  </Card>;
}

function BarPart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const bars = data.bars as { label: string; value: number }[];
  const max = Math.max(...bars.map(b => Math.abs(b.value)), 1e-9);
  return <Card icon="bars" title={title} kind="chart.bar">
    <div className="ra-bars">{bars.map((b, n) => <div key={n} className="ra-bar"><span>{b.label}</span>
      <i style={{ width: (Math.abs(b.value) / max) * 100 + "%" }} /><b className="mono">{fmt(b.value)}{data.unit ? " " + String(data.unit) : ""}</b></div>)}</div>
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

function CodePart({ data, title }: { data: Record<string, unknown>; title?: string | null }) {
  const [copied, setCopied] = useState(false);
  const code = String(data.code ?? "");
  return <section className="ra-card ra-code"><header><Icon name="terminal" size={16} /><b>{title || String(data.language || "code")}</b>
    <button type="button" className="ra-mini" onClick={() => navigator.clipboard?.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>{copied ? "Copied" : "Copy"}</button></header>
    <pre><code>{code}</code></pre></section>;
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
  return <Card icon="task" title={title || "Plan"} kind={steps.filter(s => s.state === "done").length + " of " + steps.length + " done"}>
    <ol className="ra-plan">{steps.map((s, n) => <li key={n} className={s.state}><i aria-hidden="true" />{s.text}<small>{s.state === "doing" ? "in progress" : s.state === "done" ? "done" : ""}</small></li>)}</ol>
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
  return <a className="ra-ref" download={data.type === "file" ? true : undefined} href={ref.href(String(data.id))}><Icon name={ref.icon} size={20} />
    <span><b>{String(data.label || data.id)}</b><small>{ref.word}{data.detail ? " · " + String(data.detail) : " · " + String(data.id)}</small></span><Icon name="right" size={16} /></a>;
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

export const PartView = memo(function PartView({ part }: { part: Part }) {
  return <PartBoundary part={part}><TypedPart part={part} /></PartBoundary>;
});

function RawPart({ part }: { part: Part }) {
  const kind = String(part.kind), title = typeof part.title === "string" ? part.title : undefined;
  const text = JSON.stringify(part.data ?? null, null, 2);
  return <Card icon="file" title={title} kind={kind}>
    <p className="ra-foot">Showing the recorded data for <span className="mono">{kind}</span>.</p>
    <pre className="ra-pre">{text.slice(0, 4000)}</pre>
    <footer className="ra-foot"><button type="button" className="ra-mini" onClick={() => download(kind.replace(/\W/g, "_") + ".json", text, "application/json")}>Download</button></footer>
  </Card>;
}

// ----- Transcript --------------------------------------------------------------------------------

const TOOL_ICON: Record<string, { icon: IconName; tone: string }> = {
  running: { icon: "running", tone: "run" }, done: { icon: "ok", tone: "ok" }, failed: { icon: "fail", tone: "bad" },
  denied: { icon: "ban", tone: "muted" }, blocked: { icon: "lock", tone: "warn" },
};

function Tools({ items }: { items: Extract<RAEvent, { type: "tool" }>[] }) {
  return <div className="ra-card ra-tools">{items.map(t => {
    const s = TOOL_ICON[t.state] ?? TOOL_ICON.running;
    return <details key={t.id} className={"ra-tool " + s.tone}>
      <summary><Icon name={s.icon} size={15} /><span className="mono">{t.label}</span><span className="ra-tool-args">{t.describe}</span>
        <span className="ra-tool-out">{t.state === "running" ? "running" : t.summary}</span>{t.ms != null && <span className="mono ra-tool-ms">{t.ms < 1000 ? t.ms + " ms" : (t.ms / 1000).toFixed(1) + " s"}</span>}</summary>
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

export function Transcript({ events, partial, running, onDecide, onFork, compact, figure }: {
  figure?: RAFigure; events: RAEvent[]; partial: { text: string; thinking: string } | null; running: boolean; compact?: boolean;
  onDecide?: (approval: string, decision: "approve" | "deny") => void; onFork?: (seq: number) => void;
}) {
  const blocks: ReactNode[] = [];
  let tools: Extract<RAEvent, { type: "tool" }>[] = [];
  const flush = () => { if (tools.length) { blocks.push(<Tools key={"t" + tools[0].seq} items={tools} />); tools = []; } };
  for (const e of events) {
    if (e.type === "tool") { tools.push(e); continue; }
    flush();
    if (e.type === "user") blocks.push(<div key={e.seq} className="ra-user">
      {e.context && <span className="ra-context-chip"><Icon name="eye" size={13} />{e.context.label}</span>}
      <div className="ra-bubble">{e.text}</div>
      {onFork && <button type="button" className="ra-fork" title="Continue from here in a new conversation" onClick={() => onFork(e.seq)}><Icon name="branch" size={14} />Branch</button>}
    </div>);
    else if (e.type === "assistant") {
      if (e.thinking) blocks.push(<details key={e.seq + "th"} className="ra-thinking"><summary>Thinking</summary><p>{e.thinking}</p></details>);
      if (e.text) blocks.push(<Reply key={e.seq} figure={figure} text={e.text} failed={!!e.error} />);
      if (e.error) blocks.push(<div key={e.seq + "e"} className="ra-notice bad"><Icon name="fail" size={16} />{e.error}</div>);
    } else if (e.type === "part") blocks.push(<PartView key={e.seq} part={e} />);
    else if (e.type === "approval") blocks.push(<div key={e.seq} className={"ra-approval " + e.state}>
      <header><Icon name={e.state === "waiting" ? "warn" : e.state === "approved" ? "ok" : "ban"} size={18} /><b>{e.state === "waiting" ? e.label + "?" : e.label}</b><span className="mono">{e.name}</span></header>
      <p>{e.describe}</p>
      {e.state === "waiting" ? <div className="ra-approval-actions"><button type="button" className="btn primary" disabled={!onDecide} onClick={() => onDecide?.(e.id, "approve")}><Icon name="check" size={16} />Approve</button>
        <button type="button" className="btn" disabled={!onDecide} onClick={() => onDecide?.(e.id, "deny")}>Deny</button></div>
        : <small>{e.state === "approved" ? "Approved" : "Denied"}</small>}
    </div>);
    else if (e.type === "turn" && e.state !== "running" && e.state !== "done") blocks.push(<div key={e.seq} className={"ra-notice " + (e.state === "failed" ? "bad" : "warn")}>
      <Icon name={e.state === "failed" ? "fail" : "warn"} size={16} />{e.error || (e.state === "stopped" ? "Stopped." : "The task ended early.")}</div>);
  }
  flush();
  if (running && partial) {
    if (partial.thinking && !partial.text) blocks.push(<div key="pth" className="ra-thinking live"><span>Thinking…</span><p>{partial.thinking.slice(-600)}</p></div>);
    if (partial.text) blocks.push(<Reply key="ptx" figure={figure} text={partial.text} streaming />);
  }
  if (running && !partial?.text && !partial?.thinking && !events.some(e => e.type === "tool" && e.state === "running") && !events.some(e => e.type === "approval" && e.state === "waiting"))
    blocks.push(<div key="wait" className="ra-working"><i /><i /><i /></div>);
  return <div className={"ra-transcript" + (compact ? " compact" : "")}>{blocks}</div>;
}
