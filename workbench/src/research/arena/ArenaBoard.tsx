// Model arena leaderboard: published results by benchmark, lab results by suite and reference memory budgets.
// Source: design/prototype/Arena.dc.html. Every filter, tab, sort and pick lives in the URL so Copy link reproduces the view.
// The Leaderboards view of #arena. It renders the GET /api/arena read that ArenaPage owns (with
// details=published, so publisher task breakdowns are included) and sends no request of its own; the lab
// tabs delegate to ArenaLab, which can open the benchmark launch dialog. The operator can switch boards,
// search, filter by memory fit, size, family, series, inputs, arms and evidence, sort columns, pick up to
// four models for Compare, and open a model or a score's evidence.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Select } from "../../ui/Select";
import { plural } from "../../ui/plural";
import { EmptyState, Icon, ResearchPlot, Segmented, Time, type PlotTheme } from "../../ui";
import { navigateInApp } from "../../appNavigation";
import { arenaWrite } from "./arenaApi";
import ArenaLab from "./ArenaLab";
import type { ArenaProps } from "./ArenaPage";
import ArenaNav, { setComparePicks, useUrlState } from "./ArenaNav";
import type { Computers, Family, Model, Published, Suite } from "./arenaApi";
import {
  arenaHref, arenaAttention, boardFilters, aggregateSuite, budgetLabel, eligible, needsReview, familyById, fit, fitRow, nativeStageHref, memoryText, paramsText,
  publishedIndex, rankWithTies, scaleGradient, sourceById, type Fit,
  metricLabel, labMagnitude, labValue, sourceScore, suiteUnit,
} from "./arenaModel";
import { FamilyMark, FitChip, FitGlyph, InputIcons, Prov, RankBadge, ScoreCell, StateChip, type CellMarks } from "./parts";
import "./board.css";

// The Compare page shows two to four models side by side.
const MAX_PICK = 4;
/**
 * The Fits filter's choices: one per reference budget and mode, labeled with the budget from the registry.
 * `id` is the `fit` URL value and `of` reads that mode's class from fitRow.
 */
function fitOptions(computers: Computers): { id: string; label: string; of: (m: Model) => Fit }[] { return [
  { id: "sim-inference", label: budgetLabel(computers.simulation) + " · inference", of: (m) => fitRow(m).simulation[0] },
  { id: "sim-lora", label: budgetLabel(computers.simulation) + " · LoRA", of: (m) => fitRow(m).simulation[1] },
  { id: "sim-full", label: budgetLabel(computers.simulation) + " · full fine-tune", of: (m) => fitRow(m).simulation[2] },
  { id: "onb-bf16", label: budgetLabel(computers.onboard) + " · bf16", of: (m) => fitRow(m).onboard[0] },
  { id: "onb-int4", label: budgetLabel(computers.onboard) + " · 4-bit", of: (m) => fitRow(m).onboard[1] },
]; }
/** Size filter buckets over the parameter count in billions; a model without a stated count matches none. */
const SIZES: { id: string; label: string; test: (b: number) => boolean }[] = [
  { id: "lt1", label: "Under 1B", test: (b) => b < 1 },
  { id: "1-4", label: "1–4B", test: (b) => b >= 1 && b < 4 },
  { id: "4-8", label: "4–8B", test: (b) => b >= 4 && b <= 8 },
  { id: "gt8", label: "Over 8B", test: (b) => b > 8 },
];
// Inputs filter: a model must state every selected input. Arms filter: any selected arm setup matches.
const INPUTS = [{ id: "wrist", label: "Wrist camera" }, { id: "proprio", label: "Proprioception" }] as const;
const ARMS = [{ id: "single", label: "Single arm" }, { id: "bimanual", label: "Bimanual" }];

/**
 * A leaderboard link that keeps the current filters and changes only `update` (null removes a key).
 * `view` is dropped because the leaderboard keys select the board (see arenaView).
 */
function boardHref(update: Record<string, string | null>) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(update)) if (v === null) url.searchParams.delete(k); else url.searchParams.set(k, v);
  url.searchParams.delete("view");
  url.hash = "arena";
  return url.pathname + url.search + url.hash;
}
/** Whether a fit passes the Fits filter: "fits" only in strict mode, otherwise also tight and unclear. */
const fitOk = (f: Fit, strict: boolean) => (strict ? f === "fits" : f === "fits" || f === "tight" || f === "unclear");

/**
 * A filter chip that opens a small panel. Closes on Escape and on a click outside.
 * @param label The chip text; it names the active choice when one is set.
 * @param on Whether the filter is active, which highlights the chip.
 * @param children The panel's options. Escape returns focus to the chip.
 */
function Popover({ label, on, children }: { label: ReactNode; on: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [shift, setShift] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      root.current?.querySelector("button")?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  // Keep the panel inside the window on narrow screens.
  useLayoutEffect(() => {
    if (!open || !panel.current) return setShift(0);
    const over = panel.current.getBoundingClientRect().right - (document.documentElement.clientWidth - 12);
    setShift(over > 0 ? -over : 0);
  }, [open]);
  return (
    <div className="ab-pop" ref={root}>
      <button type="button" className={"ab-fchip" + (on ? " on" : "")} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {label}
        <Icon name="down" size={14} />
      </button>
      {open && <div className="ab-pop-panel" ref={panel} style={{ transform: `translateX(${shift}px)` }}>{children}</div>}
    </div>
  );
}
/** An on/off filter chip (aria-pressed) with a check mark while on. */
function Toggle({ on, onChange, children }: { on: boolean; onChange: (on: boolean) => void; children: ReactNode }) {
  return (
    <button type="button" className={"ab-fchip" + (on ? " on" : "")} aria-pressed={on} onClick={() => onChange(!on)}>
      {children}
      {on && <Icon name="check" size={14} />}
    </button>
  );
}
/**
 * One option row inside a filter panel. `count` is the number of models the option matches in the whole
 * arena read (before other filters). Radio rows share the name "ab-fit", the only radio group on the page.
 */
function Check({ checked, onChange, children, count, type = "checkbox", disabled }: {
  checked: boolean; onChange: () => void; children: ReactNode; count?: number; type?: "checkbox" | "radio"; disabled?: boolean;
}) {
  return (
    <label className={"ab-opt" + (checked ? " on" : "")}>
      <input type={type} name={type === "radio" ? "ab-fit" : undefined} checked={checked} onChange={onChange} disabled={disabled} />
      <span>{children}</span>
      {count != null && <span className="n">{count}</span>}
    </label>
  );
}

/**
 * The grouping control and the search field. Grouping (By family or Ranked) applies only to published
 * boards. The search writes `q` to the URL on every keystroke; the page renders it once with a stable key
 * so the input keeps its caret when the read arrives.
 */
function BoardToolbar({ isLab, isDeploy, state }: {
  isLab: boolean; isDeploy: boolean; state: ReturnType<typeof useUrlState>;
}) {
  const [p, set] = state;
  const flat = p.get("group") === "ranked";
  const search = useRef<HTMLInputElement>(null);
  // "/" focuses the search, unless a modifier is held or the user is already typing in a field.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      search.current?.focus();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);

  return (
    <div className="ab-toolbar">
      {!isLab && !isDeploy && (
        <Segmented label="Group" value={flat ? "ranked" : "family"} options={[["family", "By family"], ["ranked", "Ranked"]] as const}
          onChange={(v) => set({ group: v === "ranked" ? "ranked" : null })} />
      )}
      <span className="spacer" />
      <label className="search ab-search">
        <Icon name="search" size={16} />
        <input ref={search} type="search" placeholder={isLab ? "Search checkpoints" : "Search models"} aria-label={isLab ? "Search checkpoints" : "Search models"}
          value={p.get("q") ?? ""} onChange={(e) => set({ q: e.target.value || null })} />
        <span className="kbd" aria-hidden="true">/</span>
      </label>
    </div>
  );
}

/**
 * The Leaderboards view.
 *
 * @param arena The arena read, or null while the first read is pending (or after access loss): the
 *   header, summary cards, toolbar, disabled filter chips and the table header still mount, with `pending`
 *   in the table body.
 * @param refresh Re-reads the arena; passed to the header for its writes.
 * @param pending The shared pending panel with its retry, from ArenaPage.
 *
 * URL keys: `tab` (a protocol ID, "lab:<suite>" or "deploy"), the filters in boardFilters, `group`,
 * `sort`, `dir`, `pick`, `task_model`, and `score_model`/`checkpoint` set by links from other views.
 */
export default function ArenaBoard({ arena, refresh, pending }: {
  arena: ArenaProps["arena"] | null; refresh: () => void; pending: ReactNode;
}) {
  const [p, set] = useUrlState();
  const tabStrip = useRef<HTMLDivElement>(null);
  // Whether models without a result on this board are listed; null follows the default chosen below.
  const [showMissing, setShowMissing] = useState<boolean | null>(null);
  // Tabs: published protocols, lab suites with a simulation result, deployment.
  // Official leaderboards first: their publisher's own ranks are the most authoritative.
  const protoIds = Object.keys(arena?.protocols ?? {}).sort((a, b) => Number(b.startsWith("robodojo")) - Number(a.startsWith("robodojo")));
  const labSuites = arena?.lab_suites ?? [];
  const tabParam = p.get("tab") ?? "";
  const ready = !!arena;
  // Before the read, trust the URL's tab so the skeleton matches; afterwards an unknown tab falls back to
  // the first protocol, or to the deployment table when there are no protocols.
  const tab = !ready || protoIds.includes(tabParam) || tabParam === "deploy" || labSuites.some((s) => "lab:" + s.id === tabParam) ? tabParam : protoIds[0] ?? "deploy";
  useLayoutEffect(() => {
    const strip = tabStrip.current;
    const selected = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!strip || !selected) return;
    // Scroll just the tab strip. A deep link must keep the page's vertical position.
    const reveal = () => {
      const view = strip.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.left < view.left) strip.scrollLeft += item.left - view.left;
      else if (item.right > view.right) strip.scrollLeft += item.right - view.right;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(strip);
    return () => resize.disconnect();
  }, [tab, ready]);
  const isLab = tab.startsWith("lab:");
  const isDeploy = tab === "deploy";
  const description = "Every result, ranked per benchmark. Official leaderboards first.";
  // Keep the same search input and caret when the tabs and results arrive.
  const toolbar = <BoardToolbar key="toolbar" isLab={isLab} isDeploy={isDeploy} state={[p, set]} />;
  // Pending: the same header, summary cards, toolbar and table header as the loaded view, so nothing
  // jumps when the read arrives. Filter chips are disabled because their counts need the read.
  if (!arena) {
    const columns = isLab ? ["Rank", "Checkpoint", "Metric", "Score", "Observed", "Evidence", "Date"]
      : isDeploy ? ["Model", "Params", "Inference", "LoRA", "Full fine-tune", "bf16", "4-bit", "Inputs", "Arms", "License"]
      : ["Rank", "Model", "Params", "Reference fit", "Inputs", "In the lab", "Updated"];
    return <>
      <ArenaNav arena={null} refresh={refresh} active="leaderboards" description={description} />
      <div className="page-header arc-top"><h2 className="arc-h">Leaderboards</h2></div>
      <section className="ab-kpis" aria-label="Summary">
        {["Top comparable", "LoRA within reference budget", "Latest lab measurement", "Needs attention"].map(label =>
          <div key={label} className="card ab-kpi"><span className="ab-kpi-head">{label}</span><span className="ab-kpi-val">—</span></div>)}
      </section>
      <section key="board" className="card ab-board" aria-label="Leaderboards">
        {toolbar}
        {!isLab && <div className="ab-filters">
          {["Fits", "Size", "Family", "Series", "Inputs", "Arms"].map(label =>
            <button type="button" className="ab-fchip" key={label} disabled>{label}<Icon name="down" size={14} /></button>)}
        </div>}
        <div className="ab-scroll"><table className="ab-table">
          <thead><tr>{columns.map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody><tr><td className="loading-table-cell" colSpan={columns.length}>{pending}</td></tr></tbody>
        </table></div>
      </section>
    </>;
  }

  const computers = arena.computers;
  const options = fitOptions(computers);
  const fams = familyById(arena);
  const sources = sourceById(arena);
  const models = arena.models;
  // Multi-value filters are comma-separated lists in one URL key; duplicates are ignored.
  const list = (k: string) => [...new Set((p.get(k) ?? "").split(",").filter(Boolean))];
  const toggleIn = (k: string, id: string) => {
    const cur = list(k);
    set({ [k]: (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]).join(",") });
  };

  // Lab and deployment tabs still read the first protocol for the summary cards and the evidence filters.
  const protoId = isLab || isDeploy ? protoIds[0] : tab;
  const proto = protoId ? arena.protocols[protoId] : undefined;
  const suites = proto?.suites ?? [];
  const avg = aggregateSuite(proto);
  // Ranks follow the sorted suite; sorting by parameters (or nothing) ranks on the summary suite.
  const rankSuite = suites.find(s => s.id === p.get("sort")) ?? avg;
  const idx = publishedIndex(arena, protoId);
  const flat = p.get("group") === "ranked";
  const comparable = p.get("reference") === "1";

  // Filters.
  const q = (p.get("q") ?? "").trim().toLowerCase();
  const fitSel = options.find((o) => o.id === p.get("fit"));
  const strict = p.get("strict") === "1";
  const sizeSel = list("size"), famSel = list("fam"), seriesSel = list("series"), inSel = list("in"), armSel = list("arms");
  const openOnly = p.get("open") === "1", confirmedOnly = p.get("confirmed") === "1";
  const passes = (m: Model) => {
    if (q && ![m.name, fams.get(m.family)?.name ?? "", m.series ?? "", m.summary].join(" ").toLowerCase().includes(q)) return false;
    if (fitSel && !fitOk(fitSel.of(m), strict)) return false;
    if (sizeSel.length && (m.params.value == null || !SIZES.some((s) => sizeSel.includes(s.id) && s.test(m.params.value!)))) return false;
    if (famSel.length && !famSel.includes(m.family)) return false;
    if (seriesSel.length && !seriesSel.includes(m.series ?? "")) return false;
    if (inSel.length && !inSel.every((i) => m.inputs?.includes(i as "wrist" | "proprio"))) return false;
    if (armSel.length && !armSel.some((a) => m.arms?.includes(a))) return false;
    // A matrix link can point at a measured score outside the ranked protocol. Keep its source inspectable.
    const score = idx.get(m.id)?.get(rankSuite?.id ?? "");
    if (comparable && !isDeploy && !eligible(score) && !(score && m.id === p.get("score_model"))) return false;
    if (openOnly && !m.open_weights) return false;
    if (confirmedOnly && !isDeploy) {
      const own = arena.published.filter((v) => v.model === m.id && v.benchmark === protoId);
      if (!own.length || own.some((v) => v.status !== "confirmed")) return false;
    }
    return true;
  };
  const visible = models.filter(passes);
  // One removable chip per active filter; `clear` names the URL keys its close button removes.
  const active: { label: string; clear: Record<string, null> }[] = [];
  if (fitSel) active.push({ label: "Fits · " + fitSel.label + (strict ? " · no tight or unclear" : ""), clear: { fit: null, strict: null } });
  if (sizeSel.length) active.push({ label: "Size · " + SIZES.filter((s) => sizeSel.includes(s.id)).map((s) => s.label).join(", "), clear: { size: null } });
  if (famSel.length) active.push({ label: "Family · " + famSel.map((f) => fams.get(f)?.name ?? f).join(", "), clear: { fam: null } });
  if (seriesSel.length) active.push({label:"Series · " + seriesSel.join(", "), clear:{series:null}});
  if (inSel.length) active.push({ label: "Inputs · " + INPUTS.filter((i) => inSel.includes(i.id)).map((i) => i.label).join(", "), clear: { in: null } });
  if (armSel.length) active.push({ label: "Arms · " + ARMS.filter((a) => armSel.includes(a.id)).map((a) => a.label).join(", "), clear: { arms: null } });
  if (openOnly) active.push({ label: "Open weights only", clear: { open: null } });
  if (comparable && !isDeploy) active.push({ label: "Same protocol only", clear: { reference: null } });
  if (confirmedOnly && !isDeploy) active.push({ label: "Confirmed values only", clear: { confirmed: null } });
  if (q) active.push({ label: "Search · " + (p.get("q") ?? ""), clear: { q: null } });
  const clearAll = () => { setShowMissing(null); set(Object.fromEntries(boardFilters.map((k) => [k, null]))); };

  // Compare picks.
  // Picks of models missing from this read are dropped, and at most four are kept.
  const picks = list("pick").filter((id) => models.some((m) => m.id === id)).slice(0, MAX_PICK);
  // exact=1: each Compare card shows the picked model's own result rather than a variant's.
  const compareHref = arenaHref("compare", { models: picks.join(","), exact: "1", ...(!isDeploy && !isLab ? {benchmark: protoId} : {}) });
  // Keep the URL and the tab's saved selection (the Compare badge) in step.
  const setPicks = (ids: string[]) => {
    set({ pick: ids.join(",") || null });
    setComparePicks(ids, isDeploy || isLab ? null : protoId, true);
  };
  // The row checkbox. With four picks the others are disabled, and the title says to untick one first.
  const pick = (m: Model) => {
    const on = picks.includes(m.id), full = !on && picks.length >= MAX_PICK;
    return (
      <label className="ab-pick" title={full ? "Compare up to 4 models. Untick one first." : "Compare " + m.name}>
        <input type="checkbox" checked={on} disabled={full} aria-label={"Compare " + m.name}
          onChange={() => setPicks(on ? picks.filter((x) => x !== m.id) : [...picks, m.id])} />
      </label>
    );
  };

  // Ranks use every model, so filtering never renumbers them. Every result is ranked and another
  // protocol is marked ≠, unless "Same protocol only" restricts ranks to comparable results.
  const ranks = rankWithTies(models.flatMap((m) => {
    const a = rankSuite && idx.get(m.id)?.get(rankSuite.id);
    return a && (!comparable || eligible(a)) ? [{ id: m.id, value: a.value }] : [];
  }));
  // The best eligible value per suite, for the glowing "best" tile; -1 when a suite has none.
  const best = new Map(suites.map((s) => [s.id, Math.max(-1, ...models.flatMap((m) => {
    const e = idx.get(m.id)?.get(s.id);
    return e && eligible(e) ? [e.value] : [];
  }))]));

  const { total: attentionCount, details: attention } = arenaAttention(arena);

  // KPI cards.
  // Each card links to the view that explains it. Top comparable: the best eligible summary score on the
  // current board (the first protocol on lab and deployment tabs). LoRA within reference budget: models whose LoRA need fits or is tight on the reference
  // GPU. Latest lab measurement: the newest lab result of any suite. Needs attention: arenaAttention.
  const refAvgs = avg ? models.flatMap((m) => {
    const e = idx.get(m.id)?.get(avg.id);
    return e && eligible(e) ? [{ m, e }] : [];
  }).sort((a, b) => b.e.value - a.e.value) : [];
  const loraFits = models.map((m) => fitRow(m).simulation[1]);
  const latestLab = [...arena.lab].sort((a,b) => (b.at ?? 0) - (a.at ?? 0))[0];
  const labLabel = (id: string) => arena.lab_suites.find((s) => s.id === id)?.label ?? id;
  const ckptLabel = (id: string) => arena.checkpoints.find((c) => c.id === id)?.label ?? id;
  const kpis = [
    {
      label: "Top comparable · " + (proto?.label ?? "") + " " + (avg?.label ?? ""), go: "Ranked", href: boardHref({ tab: protoId ?? null, group: "ranked", sort: null, dir: null }),
      value: refAvgs[0] ? sourceScore(refAvgs[0].e.value, suiteUnit(avg)) : "—", color: refAvgs[0] ? "var(--text)" : "var(--muted)",
      unit: refAvgs[0] ? refAvgs[0].m.name : "No comparable result yet",
      sub: refAvgs[1] ? "Next: " + refAvgs[1].m.name + " " + sourceScore(refAvgs[1].e.value, suiteUnit(avg)) : "", accent: "var(--warn)",
    },
    {
      label: "LoRA within reference budget", go: "Filter", href: boardHref({ fit: "sim-lora", strict: null, tab: protoIds[0] ?? null }),
      value: String(loraFits.filter((f) => f === "fits" || f === "tight").length), color: "var(--success)",
      unit: "of " + models.length + " · LoRA in " + computers.simulation.capacity_gib + " GiB",
      sub: loraFits.filter((f) => f === "tight").length + " tight · " + loraFits.filter((f) => f === "unclear").length + " unclear (lower bound only)",
      accent: "var(--success)",
    },
    latestLab
      ? {
        label: "Latest lab measurement", go: "Lab", href: boardHref({ tab: "lab:" + latestLab.suite }), value: labMagnitude(latestLab.value, latestLab.unit), color: "var(--accent)",
        unit: latestLab.unit || "%", sub: metricLabel(latestLab.metric) + " · " + ckptLabel(latestLab.checkpoint) + (latestLab.episodes ? " · " + plural(latestLab.episodes, "episode") : ""), accent: "var(--accent)",
      }
      : {
        label: "Latest lab measurement", go: "Training", href: location.pathname + "?view=runs#training", value: "—", color: "var(--muted)",
        unit: "No lab results yet", sub: "Run a benchmark on a checkpoint to place it here", accent: "var(--accent)",
      },
    {
      label: "Needs attention", go: "Sources", href: arenaHref("sources"), value: String(attentionCount),
      color: attention.length ? "var(--warn)" : "var(--success)", unit: attention.length ? "to check" : "No action needed",
      sub: attention.length ? attention.join(" · ") : "No source changes or evidence gaps", accent: attention.length ? "var(--danger)" : "var(--success)",
    },
  ];

  // Board tabs in groups. `n` counts models with a result on a published board, checkpoints with a result
  // on a lab suite, and every model on the deployment table.
  const tabGroups: { group: string; items: { id: string; label: string; n: number }[] }[] = [
    { group: "★ Official leaderboards", items: protoIds.filter((id) => id.startsWith("robodojo")).map((id) => ({ id, label: arena.protocols[id].label, n: publishedIndex(arena, id).size })) },
    { group: "From papers", items: protoIds.filter((id) => !id.startsWith("robodojo")).map((id) => ({ id, label: arena.protocols[id].label, n: publishedIndex(arena, id).size })) },
    ...(labSuites.length ? [{ group: "Lab · ours", items: labSuites.map((s) => ({ id: "lab:" + s.id, label: s.label, n: new Set(arena.lab.filter((r) => r.suite === s.id).map((r) => r.checkpoint)).size })) }] : []),
    { group: "Deployment", items: [{ id: "deploy", label: "Memory and fit", n: models.length }] },
  ];

  return (
    <>
      <ArenaNav arena={arena} refresh={refresh} active="leaderboards" compareHref={picks.length ? compareHref : undefined} description={description} />
      {attention.length > 0 && (
        <a className="ab-attn" href={arenaHref("sources")}>
          <Icon name="warn" size={15} stroke={2} />
          <span>{attention.join(" · ")}</span>
          <span className="spacer" />
          <span className="go">Open sources →</span>
        </a>
      )}

      <section className="ab-kpis" aria-label="Summary">
        {kpis.map((k) => (
          <a key={k.label} className="card ab-kpi" href={k.href} style={{ "--kpi": k.accent } as CSSProperties}>
            <span className="ab-kpi-head"><span>{k.label}</span><span className="go">{k.go} →</span></span>
            <span className="ab-kpi-val"><b style={{ color: k.color }}>{k.value}</b><span>{k.unit}</span></span>
            <span className="ab-kpi-sub" title={k.sub}>{k.sub}</span>
          </a>
        ))}
      </section>

      <section key="board" className="card ab-board" aria-label="Leaderboards">
        <div ref={tabStrip} className="ab-tabs" role="tablist" aria-label="Benchmark">
          {tabGroups.map((g) => (
            <div key={g.group} className="ab-tabgroup">
              <span className="cap">{g.group}</span>
              <div>
                {g.items.map((t) => (
                  <button key={t.id} type="button" role="tab" aria-selected={t.id === tab} onClick={() => set({ tab: t.id, checkpoint: null, score_model: null, ...(isLab !== t.id.startsWith("lab:") ? { q: null } : {}) })}>
                    {t.label}<span className="n">{t.n}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>

        {toolbar}

        {!isLab && (
          <>
            <div className="ab-filters">
              <Popover label={fitSel ? "Fits · " + fitSel.label : "Fits"} on={!!fitSel}>
                <span className="label ab-pop-title">Reference memory budgets</span>
                <Check type="radio" checked={!fitSel} onChange={() => set({ fit: null })} count={models.length}>Any budget</Check>
                {options.map((o) => (
                  <Check key={o.id} type="radio" checked={fitSel?.id === o.id} onChange={() => set({ fit: o.id })} count={models.filter((m) => fitOk(o.of(m), strict)).length}>{o.label}</Check>
                ))}
                <div className="ab-pop-sep" />
                <Check checked={strict} disabled={!fitSel} onChange={() => set({ strict: strict ? null : "1" })}>Leave out tight and unclear</Check>
              </Popover>
              <Popover label="Size" on={sizeSel.length > 0}>
                {SIZES.map((s) => (
                  <Check key={s.id} checked={sizeSel.includes(s.id)} onChange={() => toggleIn("size", s.id)} count={models.filter((m) => m.params.value != null && s.test(m.params.value)).length}>{s.label}</Check>
                ))}
              </Popover>
              <Popover label="Family" on={famSel.length > 0}>
                {arena.families.map((f) => (
                  <Check key={f.id} checked={famSel.includes(f.id)} onChange={() => toggleIn("fam", f.id)} count={models.filter((m) => m.family === f.id).length}>
                    <FamilyMark family={f} size={16} />{f.name}
                  </Check>
                ))}
              </Popover>
              <Popover label="Series" on={seriesSel.length > 0}>
                {arena.families.filter(f => !famSel.length || famSel.includes(f.id)).map(f => {
                  const releases = models.filter(m => m.family === f.id && m.series);
                  const names = [...new Set(releases.map(m => m.series!))].sort();
                  return names.length ? <div key={f.id}><span className="label ab-pop-title">{f.name}</span>{names.map(name =>
                    <Check key={name} checked={seriesSel.includes(name)} onChange={() => toggleIn("series",name)} count={releases.filter(m => m.series === name).length}>{name}</Check>)}</div> : null;
                })}
              </Popover>
              <Popover label="Inputs" on={inSel.length > 0}>
                {INPUTS.map((i) => (
                  <Check key={i.id} checked={inSel.includes(i.id)} onChange={() => toggleIn("in", i.id)} count={models.filter((m) => m.inputs?.includes(i.id)).length}>{i.label}</Check>
                ))}
              </Popover>
              <Popover label="Arms" on={armSel.length > 0}>
                {ARMS.map((a) => (
                  <Check key={a.id} checked={armSel.includes(a.id)} onChange={() => toggleIn("arms", a.id)} count={models.filter((m) => m.arms?.includes(a.id)).length}>{a.label}</Check>
                ))}
              </Popover>
              <Toggle on={openOnly} onChange={(on) => set({ open: on ? "1" : null })}>Open weights only</Toggle>
              {!isDeploy && <Toggle on={confirmedOnly} onChange={(on) => set({ confirmed: on ? "1" : null })}>Confirmed values only</Toggle>}
              {!isDeploy && <Toggle on={comparable} onChange={(on) => set({ reference: on ? "1" : null, score_model: null })}>Same protocol only</Toggle>}
            </div>
            <div className="ab-active">
              <span className="mono">{visible.length} of {plural(models.length, "model")}</span>
              {active.map((a) => (
                <span key={a.label} className="ab-achip">
                  {a.label}
                  <button type="button" aria-label={"Remove filter: " + a.label} onClick={() => set(a.clear)}><Icon name="close" size={11} stroke={2} /></button>
                </span>
              ))}
              {active.length > 0 && <button type="button" className="ab-link" onClick={clearAll}>Clear all</button>}
            </div>
          </>
        )}

        {isLab ? (
          <ArenaLab key={tab} arena={arena} suiteId={tab.slice(4)} q={q} />
        ) : !visible.length ? (
          <EmptyState icon="filter" title="No models match these filters" action={<button type="button" className="btn" onClick={clearAll}>Clear filters</button>}>
            {plural(models.length, "model")} in the arena. Remove a filter to see more.
          </EmptyState>
        ) : isDeploy ? (
          <DeployTable computers={computers} models={visible} fams={fams} pick={pick} picks={picks} sort={p.get("sort")} asc={p.get("dir") === "asc"} set={set} />
        ) : (
          <>
            <div className="ab-note">
              <span className="ar-chip st-reading">Reference protocol</span>
              <span>{proto?.reference}</span>
              <span>{rankSuite?.label} · {Array.from(idx.values()).some(cells => cells.get(rankSuite?.id ?? "")?.official_rank)
                ? "Publisher ranks cover the full published board."
                : `Arena ranks cover ${ranks.size} ${comparable ? "verified reference" : "reported"} checkpoint scores before filters. ${comparable ? "" : "≠ marks another protocol."}`}</span>
            </div>
            <PublishedTable {...{ arena, models: visible, idx, suites, avgId: avg?.id ?? "", protoId, ranks, best, flat, comparable, fams, sources, pick, picks, set, setShowMissing, labLabel }} showMissing={showMissing ?? (!arena.full_list || !!q || !!seriesSel.length || !!famSel.length)}
              sort={p.get("sort")} asc={p.get("dir") === "asc"} label={proto?.label ?? ""} />
            {protoId.startsWith("robodojo") && <PublisherTasks arena={arena} models={visible} benchmark={protoId} choice={p.get("task_model")} choose={id => set({task_model:id})} />}
            <div className="ab-legend label">
              <span className="ab-leg">Score <span className="mono">50</span><i className="ab-scale" style={{ background: scaleGradient }} /><span className="mono">100</span></span>
              <span className="ab-leg"><span className="ar-fit"><i className="fits" /><i className="tight" /><i className="unclear" /><i className="estimated_over" /><i className="no" /></span>fits · tight · unclear · estimate exceeds memory · does not fit</span>
              <span className="ab-leg"><b className="ab-ne">≠</b>other protocol</span>
              <span className="ab-leg"><i className="ab-hatch" />run by a third party</span>
              <span className="ab-leg"><i className="ab-corner" />evidence needed or changed</span>
              <span>Equal reported scores share a rank</span>
            </div>
          </>
        )}
      </section>

      {!isLab && picks.length > 0 && (
        <div className="ab-tray" role="region" aria-label="Models to compare">
          <span>{picks.length} of {MAX_PICK} selected</span>
          <span className="ab-tray-marks">{picks.map((id) => <FamilyMark key={id} family={fams.get(models.find((m) => m.id === id)!.family)} size={22} />)}</span>
          <span className="label ab-tray-names">{picks.map((id) => models.find((m) => m.id === id)!.name).join(" · ")}</span>
          <button type="button" className="btn sm" onClick={() => setPicks([])}>Clear</button>
          <a className="btn primary" href={compareHref}><Icon name="compare" size={16} stroke={2} />Compare</a>
        </div>
      )}

      {!isLab && !isDeploy && avg && visible.length > 0 && (
        <section className="ab-charts">
          <FitScatter sources={sources} computers={computers} models={visible} idx={idx} avgId={avg.id} unit={suiteUnit(avg)} benchmark={protoId} fams={fams} label={(proto?.label ?? "") + " " + avg.label} />
          <SuiteStrips benchmark={protoId} models={visible} idx={idx} suites={suites} fams={fams} label={proto?.label ?? ""} />
        </section>
      )}
    </>
  );
}

/**
 * The publisher's own per-dimension and per-task breakdown of one model on the current benchmark, from
 * `arena.breakdowns["{benchmark}:{model}"]` (included because ArenaPage reads with details=published). Each entry is
 * [points, success %]. The model menu lists only the visible models with a breakdown, ordered by official rank;
 * `choice` is the model in the URL and falls back to the first listed. Renders nothing when no visible model has one.
 * `choose(id)` writes the selection to the URL.
 */
function PublisherTasks({ arena, models, benchmark, choice, choose }: { arena: ArenaProps["arena"]; models: Model[]; benchmark: string; choice: string | null; choose: (id: string) => void }) {
  const index = publishedIndex(arena, benchmark);
  const available = models.filter(m => arena.breakdowns[benchmark + ":" + m.id])
    .sort((a, b) => (index.get(a.id)?.get("average")?.official_rank ?? Infinity) - (index.get(b.id)?.get("average")?.official_rank ?? Infinity));
  const selected = available.find(m => m.id === choice) ?? available[0];
  if (!selected) return null;
  const data = arena.breakdowns[benchmark + ":" + selected.id];
  const source = index.get(selected.id)?.get("average");
  return <section className="arp-card" aria-label="Publisher task results">
    <div className="arp-head"><h3 className="h3">Publisher task results</h3>
      <Select aria-label="Task results for model" value={selected.id} onValueChange={choose}>
        {available.map(m => <option value={m.id} key={m.id}>{m.name}</option>)}
      </Select>{source?.artifact_url && <a href={source.artifact_url} target="_blank" rel="noreferrer">Source snapshot ↗</a>}</div>
    <div className="ab-scroll"><table className="ab-table"><thead><tr><th scope="col">Dimension or task</th><th scope="col">Score (points)</th><th scope="col">Success rate (%)</th></tr></thead>
      {([["Dimensions", data.dimensions], ["Tasks", data.tasks]] as const).map(([label, entries]) => <tbody key={String(label)}>
        <tr><th scope="rowgroup" colSpan={3}>{String(label)}</th></tr>
        {Object.entries(entries).map(([name, [points, success]]) => <tr key={name}><th scope="row">{name}</th><td>{points}</td><td>{success}%</td></tr>)}
        {!Object.keys(entries).length && <tr><td colSpan={3}>The publisher has no breakdown for this entry.</td></tr>}
      </tbody>)}
    </table></div></section>;
}

/** Published values of the current benchmark: model ID → suite ID → the cited value (see publishedIndex). */
type Idx = ReturnType<typeof publishedIndex>;
/** Writes URL parameters of the board (null removes one); the view follows the address. */
type SetParams = (u: Record<string, string | null>) => void;

/**
 * A sortable column header. Clicking the active column flips its direction; clicking another column sorts it in its
 * default direction, descending unless `defaultAsc` (for "lower first" columns such as memory).
 * Any sort clears `score_model`. The header carries aria-sort while active.
 */
function SortHead({ id, label, sort, asc, set, defaultAsc = false, className }: {
  id: string; label: ReactNode; sort: string; asc: boolean; set: SetParams; defaultAsc?: boolean; className?: string;
}) {
  const on = sort === id;
  return (
    <th className={className} aria-sort={on ? (asc ? "ascending" : "descending") : undefined}>
      <button type="button" className={"ab-sort" + (on ? " on" : "")}
        onClick={() => set({ sort: id, score_model: null, dir: on ? (asc ? null : "asc") : defaultAsc ? "asc" : null })}>
        {label}
        {on && <Icon name={asc ? "up" : "down"} size={11} stroke={2} />}
      </button>
    </th>
  );
}

/**
 * The published leaderboard of one benchmark: rank, Compare pick, model, parameters, reference memory fit, inputs,
 * one score column per suite, the lab's checkpoints of the model and the evidence state.
 *
 * - `idx`, `suites`, `avgId`, `protoId`: the benchmark's published values, its suites, the suite whose value ranks
 *   the board (the average), and the protocol ID used for model links.
 * - `ranks`, `best`, `comparable`: computed ranks, the best eligible value per suite, and whether the board ranks
 *   only comparable results ("Same protocol only"). In that mode an ineligible row gets a partial rank badge.
 * - `flat`: one row per model; otherwise models are grouped under their family, families ordered by their best
 *   comparable value in the sorted column.
 * - `sort`, `asc`: the sorted column ("params" or a suite ID; anything else falls back to the average) and direction.
 *   Rows without a value sort last in both directions.
 * - `showMissing`: whether models without any result for this benchmark are listed below the footer line.
 * - `pick`, `picks`, `set`, `labLabel`, `label`: the Compare checkbox, current picks, URL writer, lab suite names and
 *   the benchmark's display name.
 *
 * Each score links to its evidence (the result's evidence URL, else its source page) and carries a title listing the
 * value, protocol, third-party and review state. Nothing here sends a request.
 */
function PublishedTable(props: {
  arena: ArenaProps["arena"]; models: Model[]; idx: Idx; suites: Suite[]; avgId: string; protoId: string;
  ranks: ReturnType<typeof rankWithTies>; best: Map<string, number>; flat: boolean; comparable: boolean; fams: Map<string, Family>;
  sources: ReturnType<typeof sourceById>; pick: (m: Model) => ReactNode; picks: string[]; set: SetParams;
  showMissing: boolean; setShowMissing: (v: boolean) => void; labLabel: (id: string) => string; sort: string | null; asc: boolean; label: string;
}) {
  const { arena, models, idx, suites, avgId, ranks, best, flat, fams, sources, pick, picks, set, showMissing, setShowMissing, labLabel, asc, label } = props;
  const sort = props.sort === "params" || suites.some((s) => s.id === props.sort) ? props.sort! : avgId;
  const cols = 8 + suites.length;
  // A row whose sorted value is not comparable ("deviation") never sets its family's best value.
  const isDev = (m: Model) => !eligible(idx.get(m.id)?.get(sort === "params" ? avgId : sort));
  const val = (m: Model) => (sort === "params" ? m.params.value : idx.get(m.id)?.get(sort)?.value) ?? null;
  const order = (a: Model, b: Model) => {
    const va = val(a), vb = val(b);
    return Number(va == null) - Number(vb == null) || (va == null || vb == null ? 0 : (asc ? va - vb : vb - va));
  };
  const withResult = models.filter((m) => idx.has(m.id)).sort(order);
  const missing = models.filter((m) => !idx.has(m.id));

  // Marks and the hover title of one score cell: third party, other protocol, evidence state, unreachable source and
  // whether it is the column's best comparable value.
  const marks = (e: Published, suite: Suite): CellMarks => {
    const src = sources.get(e.source);
    const dev = e.protocol === "deviation" ? e.deviation || "another protocol" : null;
    const title = [
      sourceScore(e.value,e.metric_unit ?? suiteUnit(suite)), label + " " + suite.label,
      e.third_party && "run by a third party", dev && "other protocol: " + dev,
      e.status === "unconfirmed" ? (e.verification ? "Verified publisher snapshot" : "Missing verified evidence") + " · source " + e.source : e.status === "changed" ? "Change to review · source " + e.source : "Confirmed · source " + e.source,
      src?.state === "unreachable" && "source unreachable",
    ].filter(Boolean).join(" · ");
    return {
      thirdParty: e.third_party, deviation: dev, pending: needsReview(e), unreachable: src?.state === "unreachable",
      best: eligible(e) && e.value === best.get(suite.id), sorted: suite.id === sort, title: [title,e.locator].filter(Boolean).join(" · "),
    };
  };

  // "In the lab": the lab's checkpoints of this base model with the newest lab result, linking to that suite's tab;
  // otherwise a link to train the model natively when its profile allows it.
  const inLab = (m: Model) => {
    const ckpts = arena.checkpoints.filter((c) => c.base_model === m.id);
    if (ckpts.length) {
      const top = arena.lab.filter((r) => ckpts.some((c) => c.id === r.checkpoint)).sort((a,b) => (b.at ?? 0) - (a.at ?? 0))[0];
      return (
        <a className="ab-inlab two" href={top ? boardHref({ tab: "lab:" + top.suite }) : undefined}
          title={plural(ckpts.length, "checkpoint") + (top ? " · latest " + labValue(top.value, top.unit) + " on " + labLabel(top.suite) : "")}>
          <span>{plural(ckpts.length, "checkpoint")}{top && <> · latest <b>{labValue(top.value, top.unit)}</b></>}</span>
          {top && <small>on {labLabel(top.suite)}</small>}
        </a>
      );
    }
    const stage = nativeStageHref(m);
    if (stage) return <a className="ab-inlab" href={stage}>Train in the lab →</a>;
    return <span className="ar-muted">—</span>;
  };
  // "Updated": the most urgent evidence state among the row's values (change to review, unreachable source, evidence
  // needed, publisher snapshot), else the latest confirmation date.
  const updated = (m: Model) => {
    const own = [...(idx.get(m.id)?.values() ?? [])];
    if (!own.length) return <span className="ar-muted">—</span>;
    if (own.some((e) => e.status === "changed")) return <StateChip state="changed">Change to review</StateChip>;
    if (own.some((e) => sources.get(e.source)?.state === "unreachable")) return <StateChip state="unreachable" />;
    if (own.some(needsReview)) return <StateChip state="unconfirmed">Evidence needed</StateChip>;
    if (own.some(e => e.verification === "publisher_snapshot")) return <StateChip state="recorded">Publisher snapshot</StateChip>;
    const last = own.reduce((a, e) => Math.max(a, e.confirmed_at ?? 0), 0);
    const by = own.find((e) => e.confirmed_by)?.confirmed_by;
    return <span className="ab-upd" title={by ? "Confirmed by " + by : undefined}>{last ? <>Confirmed <Time at={last} style="date" /></> : "Confirmed"}</span>;
  };

  const row = (m: Model, showMark: boolean) => {
    const own = idx.get(m.id);
    const a = own?.get(sort === "params" ? avgId : sort);
    const r = ranks.get(m.id);
    const dev = a?.protocol === "deviation" ? a.deviation || "another protocol" : null;
    return (
      <tr key={m.id} className={picks.includes(m.id) ? "picked" : undefined}>
        <td><RankBadge partial={props.comparable && !eligible(a)} rank={a?.official_rank ?? r?.rank} official={a?.official_rank != null} total={a?.official_rank ? a.ranked_entries : ranks.size} tied={!a?.official_rank && r?.tied} deviation={dev} medal={flat} /></td>
        <td>{pick(m)}</td>
        <td className="ab-model">
          <a href={arenaHref("model", { model: m.id, benchmark: props.protoId })} title={m.name + " · " + m.summary}>
            {(showMark || m.logo_url) && <FamilyMark model={m} family={fams.get(m.family)} size={22} />}
            <span><b>{m.name}</b><small>{m.series || m.summary}</small></span>
          </a>
        </td>
        <td className="num mono" data-label="Params">{paramsText(m.params.value)}</td>
        <td data-label="Reference fit · GPU / edge"><FitGlyph model={m} computers={arena.computers} /></td>
        <td data-label="Inputs"><InputIcons inputs={m.inputs} /></td>
        {suites.map((s) => {
          const e = own?.get(s.id);
          return <td key={s.id} data-label={s.label + " · " + suiteUnit(s)} className={"sc" + (s.id === avgId ? " avg" : "")}>{e ? <a className="ar-evidence" href={e.evidence_url || sources.get(e.source)?.url} target="_blank" rel="noreferrer" aria-label={m.name + " " + s.label + " " + sourceScore(e.value,e.metric_unit ?? suiteUnit(s)) + " · source " + e.source}>
            <ScoreCell value={e.value} marks={marks(e, s)}/></a> : <ScoreCell value={null}/>}</td>;
        })}
        <td data-label="In the lab">{inLab(m)}</td>
        <td data-label="Updated">{updated(m)}</td>
      </tr>
    );
  };

  // Families by their best comparable value in the sorted column.
  const famGroups = (list: Model[]) => {
    const groups = new Map<string, Model[]>();
    for (const m of list) groups.set(m.family, [...(groups.get(m.family) ?? []), m]);
    return [...groups.entries()].map(([id, ms]) => {
      const vals = ms.filter((m) => !isDev(m)).map(val).filter((v): v is number => v != null);
      return { id, ms, best: vals.length ? (asc ? Math.min(...vals) : Math.max(...vals)) : null };
    }).sort((a,b) => Number(a.best == null) - Number(b.best == null) || (asc ? (a.best ?? 0) - (b.best ?? 0) : (b.best ?? 0) - (a.best ?? 0)));
  };
  const famHead = (g: { id: string; ms: Model[]; best: number | null }) => (
    <tr key={"f-" + g.id} className="ab-famrow">
      <td colSpan={cols}>
        <div>
          <FamilyMark family={fams.get(g.id)} size={24} />
          <b>{fams.get(g.id)?.name ?? g.id}</b>
          <span className="label">{plural(g.ms.length, "model")}</span>
          <span className="spacer" />
          <span className="label mono">{g.best != null && sort !== "params" ? (asc ? "lowest " : "best ") + g.best : ""}</span>
        </div>
      </td>
    </tr>
  );
  // Grouped view: a model without a result stays in its family's group when the family has results; only families
  // with no result at all move to the collapsed footer.
  const missingFams = [...new Set(missing.map((m) => m.family))].filter((f) => !withResult.some((m) => m.family === f));
  const footerModels = flat ? missing : missing.filter((m) => missingFams.includes(m.family));
  const sortHead = (id: string, text: ReactNode, cls?: string) => <SortHead key={id} id={id} label={text} sort={sort} asc={asc} set={set} className={cls} />;

  return (
    <div className="ab-scroll ab-published">
      <table className="ab-table">
        <thead>
          <tr>
            <th>Rank</th>
            <th><span className="visually-hidden">Compare</span></th>
            <th>Model</th>
            {sortHead("params", "Params", "num")}
            <th><span className="ab-th2">Reference fit<small>GPU · edge</small></span></th>
            <th>Inputs</th>
            {suites.map((s) => sortHead(s.id, <span className="ab-th2">{s.label}<small>{suiteUnit(s)}</small></span>, "sc"))}
            <th>In the lab</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody>
          {flat
            ? withResult.map((m) => row(m, true))
            : famGroups([...withResult, ...missing.filter(m => !missingFams.includes(m.family))]).flatMap(g => [famHead(g), ...g.ms.map(m => row(m, false))])}
          {footerModels.length > 0 && (
            <tr className="ab-missing">
              <td colSpan={cols}>
                <div>
                  <span className="ab-missing-marks">{(flat ? [...new Set(footerModels.map((m) => m.family))] : missingFams).map((f) => <FamilyMark key={f} family={fams.get(f)} size={20} />)}</span>
                  <span>
                    {flat ? plural(footerModels.length, "model") : plural(missingFams.length, "family", "families")} without a {label} result ·{" "}
                    {flat ? footerModels.map((m) => m.name).join(", ") : missingFams.map((f) => fams.get(f)?.name ?? f).join(", ")}
                  </span>
                  <button type="button" className="ab-link" aria-expanded={showMissing} onClick={() => setShowMissing(!showMissing)}>{showMissing ? "Hide" : "Show"}</button>
                </div>
              </td>
            </tr>
          )}
          {showMissing && (flat
            ? footerModels.map((m) => row(m, true))
            : famGroups(footerModels).flatMap((g) => [famHead(g), ...g.ms.map((m) => row(m, false))]))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The Deploy view: each model's memory needs against the two reference budgets. Under the Simulation Computer budget
 * it shows inference, LoRA and full fine-tune; under the Onboard Computer budget, bf16 inference and 4-bit. Each cell
 * shows the stated or estimated memory with a fit chip. Sorts by parameters (default) or inference memory; models
 * without a value sort last. `computers` carries the budgets in GB from the arena read.
 */
function DeployTable({ computers, models, fams, pick, picks, sort: sortParam, asc, set }: {
  computers: Computers;
  models: Model[]; fams: Map<string, Family>; pick: (m: Model) => ReactNode; picks: string[]; sort: string | null; asc: boolean; set: SetParams;
}) {
  const sort = sortParam === "mem" ? "mem" : "params";
  const val = (m: Model) => (sort === "mem" ? m.memory.inference?.gb : m.params.value) ?? null;
  const rows = [...models].sort((a, b) => {
    const va = val(a), vb = val(b);
    return Number(va == null) - Number(vb == null) || (va == null || vb == null ? 0 : asc ? va - vb : vb - va);
  });
  const cell = (mem: Model["memory"]["inference"], capacity: number) => (
    <td>
      <span className="ab-mem" title={mem ? (mem.kind === "stated" ? "Stated" + (mem.source ? " · source " + mem.source : "") : "Estimated from parameters") + (mem.bound === "min" ? " · only a lower bound" : "") : "Not known"}>
        <span className="mono">{memoryText(mem)}</span>
        <FitChip fit={fit(mem, capacity)} />
      </span>
    </td>
  );
  const sim = computers.simulation.gb, onb = computers.onboard.gb;
  return (
    <div className="ab-scroll">
      <table className="ab-table deploy">
        <thead>
          <tr className="ab-groups">
            <th colSpan={3} />
            <th colSpan={3}>{budgetLabel(computers.simulation)}</th>
            <th colSpan={2}>{budgetLabel(computers.onboard)}</th>
            <th colSpan={3} />
          </tr>
          <tr>
            <th><span className="visually-hidden">Compare</span></th>
            <th>Model</th>
            <SortHead id="params" label="Params" sort={sort} asc={asc} set={set} />
            <SortHead id="mem" label="Inference" sort={sort} asc={asc} set={set} defaultAsc />
            <th>LoRA</th>
            <th>Full fine-tune</th>
            <th>bf16</th>
            <th>4-bit</th>
            <th>Inputs</th>
            <th>Arms</th>
            <th>License</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.id} className={picks.includes(m.id) ? "picked" : undefined}>
              <td>{pick(m)}</td>
              <td className="ab-model">
                <a href={arenaHref("model", { model: m.id })} title={m.name + " · " + m.summary}>
                  <FamilyMark model={m} family={fams.get(m.family)} size={22} />
                  <span><b>{m.name}</b><small>{m.series || m.summary}</small></span>
                </a>
              </td>
              <td><span className="ab-params"><span className="mono">{paramsText(m.params.value)}</span><Prov {...m.params} /></span></td>
              {cell(m.memory.inference, sim)}
              {cell(m.memory.lora, sim)}
              {cell(m.memory.full, sim)}
              {cell(m.memory.inference, onb)}
              {cell(m.memory.int4, onb)}
              <td><InputIcons inputs={m.inputs} /></td>
              <td className="ab-text">{m.arms ? m.arms[0].toUpperCase() + m.arms.slice(1) : <span className="ar-muted">—</span>}</td>
              <td className="ab-text ab-license" title={(m.license ?? "License not stated") + (m.open_weights === false ? " · weights not released" : "")}>
                {m.license ?? <span className="ar-muted">Not stated</span>}{m.open_weights === false && <small>Weights not released</small>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Memory modes the scatter plot offers, as [Model.memory key, label]. */
const memoryModes = [["inference", "Inference"], ["lora", "LoRA"], ["full", "Full"]] as const;
type Mode = typeof memoryModes[number][0];

/**
 * "Scores by memory budget": each visible model's published average (y, in `unit`) against the memory it needs in
 * the chosen mode (x, GB on a log2 axis), sized by parameter count and colored by family. Eligible results are filled
 * dots; the others are hollow. A dashed step line traces the best verified score reachable within each memory budget,
 * and vertical rules mark the Simulation Computer (--success) and Onboard Computer (--info) budgets, with the region
 * under the Simulation Computer budget lightly tinted. Clicking a dot opens the model page. The same points are listed
 * in a "View chart data" table for keyboard and screen-reader access.
 */
function FitScatter({ computers, models, idx, avgId, unit, benchmark, fams, sources, label }: {
  computers: Computers; models: Model[]; idx: Idx; avgId: string; unit: string; benchmark: string;
  fams: Map<string, Family>; sources: ReturnType<typeof sourceById>; label: string;
}) {
  const [mode, setMode] = useState<Mode>("inference");
  const modeLabel = memoryModes.find(([id]) => id === mode)![1];
  const points = models.flatMap((m) => {
    const e = idx.get(m.id)?.get(avgId), mem = m.memory[mode];
    if (!e || !mem) return [];
    const reference = eligible(e);
    return [{
      m, e, mem, reference, href: arenaHref("model", {model: m.id, benchmark}),
      status: reference ? "Verified reference" : e.protocol === "deviation" ? "Other protocol" : "Unverified reference",
      score: sourceScore(e.value, e.metric_unit ?? unit),
    }];
  });
  const withoutMemory = models.filter(m => idx.get(m.id)?.has(avgId) && !m.memory[mode]);
  const { simulation, onboard } = computers;
  const budgets = [simulation.gb, onboard.gb, ...points.map(p => p.mem.gb)];
  // Round the axis out to powers of two, keeping at least 0.5 to 128 GB so the budgets always have room.
  const minGB = 2 ** Math.floor(Math.log2(Math.min(0.5, ...budgets.filter(gb => gb > 0))));
  const maxGB = 2 ** Math.ceil(Math.log2(Math.max(128, ...budgets)));
  const scores = points.map(p => p.e.value);
  const minScore = Math.min(0, ...scores), maxScore = Math.max(100, ...scores);

  // At equal memory only the strongest verified result contributes a step.
  const frontier: [number, number][] = [];
  const verified = points.filter(p => p.reference).sort((a, b) => a.mem.gb - b.mem.gb || b.e.value - a.e.value);
  for (const { mem, e } of verified) {
    if (e.value > (frontier.at(-1)?.[1] ?? -Infinity)) frontier.push([Math.max(minGB, mem.gb), e.value]);
  }
  const last = frontier.at(-1);
  if (last && last[0] < maxGB) frontier.push([maxGB, last[1]]);

  const option = ({ color, scale, width }: PlotTheme) => {
    const surface = color("--surface"), muted = color("--muted");
    const axis = {
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: muted, fontSize: 11 * scale, hideOverlap: true },
    };
    return {
      grid: { top: 18 * scale, left: 38 * scale, right: 22 * scale, bottom: 28 * scale },
      xAxis: {
        ...axis, type: "log", logBase: 2, min: minGB, max: maxGB,
        interval: 1, splitLine: { show: false },
      },
      yAxis: {
        ...axis, type: "value", min: minScore, max: maxScore, interval: minScore === 0 && maxScore === 100 ? 25 : undefined,
        splitLine: { lineStyle: { color: color("--chart-grid") } },
      },
      tooltip: {
        trigger: "item", renderMode: "richText", confine: true,
        backgroundColor: surface, borderColor: color("--rule"),
        textStyle: { color: color("--text"), fontSize: 12 * scale },
      },
      series: [{
        type: "scatter", name: label, symbol: "circle", z: 4,
        label: {
          show: points.length === 1 || width >= 360 * scale, formatter: "{b}", fontSize: 11 * scale,
          width: Math.min(150 * scale, width * 0.33), overflow: "truncate",
          textBorderColor: surface, textBorderWidth: 3 * scale,
        },
        labelLayout: { hideOverlap: true },
        data: points.map(({ m, e, mem, reference, status, score }) => {
          const hue = fams.get(m.family)?.color ?? color("--faint");
          return {
            name: m.name, value: [Math.max(minGB, mem.gb), e.value],
            symbolSize: (8 + 4.4 * Math.sqrt(m.params.value ?? 1)) * scale,
            itemStyle: {
              color: reference ? hue : surface, borderColor: reference ? surface : hue,
              borderWidth: 2 * scale, opacity: 1,
            },
            label: {
              position: mem.gb > Math.sqrt(minGB * maxGB) ? "left" : "right",
              color: reference ? color("--text") : muted,
            },
            tooltip: { formatter: () => [
              m.name, modeLabel + " · " + memoryText(mem) + " (" + mem.kind + ")",
              label + " · " + score, status + " · source " + e.source,
            ].join("\n") },
          };
        }),
      }, {
        type: "line", name: "Best verified score", data: frontier, step: "end", silent: true,
        showSymbol: false, lineStyle: { color: color("--accent"), width: 1.5 * scale, type: "dashed" },
        markArea: {
          silent: true, itemStyle: { color: color("--success"), opacity: 0.06 },
          data: [[{ xAxis: minGB }, { xAxis: simulation.gb }]],
        },
        markLine: {
          silent: true, symbol: "none", label: { show: false }, lineStyle: { type: "solid", width: 1.5 * scale },
          data: [
            { xAxis: simulation.gb, lineStyle: { color: color("--success") } },
            { xAxis: onboard.gb, lineStyle: { color: color("--info") } },
          ],
        },
      }],
    };
  };

  return (
    <div className="card ab-chart">
      <div className="ab-chart-head">
        <h2 className="h2">Scores by memory budget</h2>
        <Segmented label="Memory for" value={mode} onChange={setMode} options={memoryModes} />
      </div>
      <span className="label">{label} ({unit}) against memory needed (GB, log scale). The dashed line shows the best verified score within each memory budget. Hollow dots fall outside the verified reference set.</span>
      {withoutMemory.length > 0 && <span className="label">
        {withoutMemory.length <= 3 ? withoutMemory.map(m => m.name).join(", ") : withoutMemory.length + " models"}
        {withoutMemory.length === 1 ? " has" : " have"} a published score but no {modeLabel} memory estimate.
      </span>}
      <div className="ab-budgets label">
        <span>{simulation.label} · {Number(simulation.gb.toFixed(2))} GB</span>
        <span>{onboard.label} · {Number(onboard.gb.toFixed(2))} GB</span>
      </div>
      {points.length ? <>
        <ResearchPlot className="ab-plot" height={300} label={label + " (" + unit + ") against " + modeLabel + " memory (GB)"}
          option={option} onClick={(index, series) => {
            if (series === 0 && points[index]) navigateInApp(points[index].href);
          }} />
        <details className="ab-plot-data">
          <summary>View chart data · {plural(points.length, "model")}</summary>
          <table aria-label={modeLabel + " memory and published scores"}>
            <thead><tr><th>Model</th><th>{modeLabel}</th><th>{label}</th></tr></thead>
            <tbody>{points.map(({ m, e, mem, href, status, score }) => (
              <tr key={m.id}>
                <th scope="row"><a href={href}>{m.name}</a><small>{status}</small></th>
                <td>{memoryText(mem)}<small>{mem.kind}</small></td>
                <td><a href={e.evidence_url || sources.get(e.source)?.url} target="_blank" rel="noreferrer">
                  {score}<small>Source {e.source}</small>
                </a></td>
              </tr>
            ))}</tbody>
          </table>
        </details>
      </> : <span className="label">No visible model has both a {label} score and {modeLabel} memory data.</span>}
    </div>
  );
}

/**
 * "Published by suite": one lane per suite on a 0–100 axis with a dot per visible model's published value, colored
 * by family and hollow when not eligible. Dots closer than 1.5 units step vertically through five offsets so close
 * values stay visible. The right column names the highest eligible value. Each dot links to the model page.
 */
function SuiteStrips({ models, idx, suites, fams, label, benchmark }: { benchmark: string; models: Model[]; idx: Idx; suites: Suite[]; fams: Map<string, Family>; label: string }) {
  const X = (v: number) => Math.min(100, Math.max(0, v)) + "%";
  const shown = [...new Set(models.filter((m) => idx.has(m.id)).map((m) => m.family))];
  return (
    <div className="card ab-chart">
      <div className="ab-chart-head"><h2 className="h2">Published by suite</h2></div>
      <span className="label">Each dot is one model's published {label} value. Hollow dots fall outside the verified reference set. The right column shows the best comparable score.</span>
      <div className="ab-strips">
        {suites.map((s) => {
          const vals = models.flatMap((m) => {
            const e = idx.get(m.id)?.get(s.id);
            return e ? [{ m, e }] : [];
          }).sort((a, b) => a.e.value - b.e.value);
          let prev = -99, k = 0;
          const offs = [0, -7, 7, -14, 14];
          const top = vals.filter((v) => eligible(v.e)).at(-1);
          return (
            <div key={s.id} className="ab-strip">
              <span className="ab-strip-label">{s.label} · {suiteUnit(s)}</span>
              <span className="ab-lane">
                {[25, 50, 75].map((t) => <i key={t} className="tick" style={{ left: X(t) }} />)}
                {vals.map(({ m, e }) => {
                  k = e.value - prev < 1.5 ? k + 1 : 0;
                  prev = e.value;
                  const hollow = !eligible(e);
                  return (
                    <a key={m.id} href={arenaHref("model",{model:m.id,benchmark})} aria-label={"Inspect " + m.name + " " + s.label} className={"dot" + (hollow ? " hollow" : "")} title={m.name + " · " + sourceScore(e.value,e.metric_unit ?? suiteUnit(s)) + (hollow ? " · outside the verified reference set" : "")}
                      style={{ left: X(e.value), top: `calc(50% + ${offs[k % offs.length]}px)`, "--c": fams.get(m.family)?.color ?? "#8e8980" } as CSSProperties} />
                  );
                })}
              </span>
              <span className="ab-strip-best">{top ? <><b className="mono">{sourceScore(top.e.value,top.e.metric_unit ?? suiteUnit(s))}</b> {top.m.name}</> : "—"}</span>
            </div>
          );
        })}
        <div className="ab-strip axis">
          <span />
          <span className="ab-lane-axis mono">{[0, 25, 50, 75, 100].map((t) => <span key={t} style={{ left: X(t) }}>{t}</span>)}</span>
          <span />
        </div>
      </div>
      <div className="ab-famlegend label">
        {shown.map((f) => <span key={f}><FamilyMark family={fams.get(f)} size={16} />{fams.get(f)?.name ?? f}</span>)}
      </div>
    </div>
  );
}
