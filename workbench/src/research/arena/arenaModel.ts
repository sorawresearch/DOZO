// Derived arena values shared by every arena page: score colour, ranks with ties,
// hardware fit, and the view state kept in the URL.
import type { Arena, Memory, Model, Published, Suite } from "./arenaApi";

// Success scale: ink below 50%, through indigo, steel and jade, to gold at the top.
const STOPS: [number, [number, number, number]][] = [
  [50, [38, 40, 66]], [70, [51, 64, 122]], [80, [63, 104, 166]], [88, [76, 152, 179]],
  [93, [98, 185, 166]], [96, [143, 211, 176]], [98.5, [240, 215, 140]],
];
const hex = (c: number[]) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
export function scoreColor(v: number) {
  if (v <= STOPS[0][0]) return hex(STOPS[0][1]);
  for (let i = 1; i < STOPS.length; i++)
    if (v <= STOPS[i][0]) {
      const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], k = (v - a) / (b - a);
      return hex(ca.map((x, j) => x + (cb[j] - x) * k));
    }
  return hex(STOPS[STOPS.length - 1][1]);
}
export const scaleGradient = "linear-gradient(90deg, " + STOPS.map(([v, c]) => hex(c) + " " + (v - 50) * 2 + "%").join(", ") + ")";

export function eligible(result: Published | undefined): boolean {
  return !!result && result.protocol === "reference" && (result.status === "confirmed"
    || result.verification === "publisher_snapshot" || result.verification === "operator");
}

export function needsReview(score: Published) {
  return score.status === "changed" || (score.status !== "confirmed" && !score.verification);
}

export function benchmarkId(arena: Arena, candidate: string | null) {
  return candidate && Object.hasOwn(arena.protocols, candidate) ? candidate : Object.keys(arena.protocols)[0] ?? "";
}

export function nativeStageHref(model: Model) {
  const stages = model.resource_profile?.stages ?? [];
  if (!model.foundation_id || !stages.length) return null;
  const stage = stages.includes("finetune") ? "finetune" : stages[0];
  return location.pathname + "?" + new URLSearchParams({view: "foundation", stage, model: model.foundation_id}) + "#training";
}

export function aggregateSuite(protocol: Arena["protocols"][string] | undefined) {
  return protocol?.suites.find(s => s.id === (protocol.primary_summary_suite ?? "average")) ?? protocol?.suites[0];
}

export function sourceScore(value: number, unit = "%") {
  return String(value) + (unit === "%" ? "%" : unit ? " " + unit : "");
}

export function suiteUnit(suite?: Suite) {
  return suite?.metric_unit ?? "%";
}

export function metricLabel(metric: string) {
  return metric === "translation_rmse" ? "Translation RMSE" : metric === "token_accuracy" ? "Token accuracy" : metric === "success_rate" ? "Success rate" : metric;
}

export const f1 = (v: number) => (Math.round(v * 10 + 1e-6) / 10).toFixed(1);
export const labMagnitude = (value: number, unit?: string) => unit && unit !== "%" ? Number(value.toPrecision(5)).toString() : f1(value);
export const labValue = (value: number, unit?: string) => labMagnitude(value, unit) + (unit && unit !== "%" ? " " + unit : "%");
export const signed = (v: number) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(1);

/** Ours against published: within 2 points, 2–4 lower, more than 4 lower. */
export function gapTone(gap: number) {
  return gap >= -2 ? "ok" : gap >= -4 ? "warn" : "bad";
}

export type Ranked = { rank: number; tied: boolean };
/** Competition ranking uses the reported score itself. Only identical scores share a rank. */
export function rankWithTies(rows: { id: string; value: number }[], higherIsBetter = true): Map<string, Ranked> {
  const sorted = [...rows].sort((a, b) => higherIsBetter ? b.value - a.value : a.value - b.value);
  const out = new Map<string, Ranked>();
  let rank = 0;
  sorted.forEach((r, i) => {
    if (sorted[i - 1]?.value !== r.value) rank = i + 1;
    out.set(r.id, { rank, tied: sorted[i - 1]?.value === r.value || sorted[i + 1]?.value === r.value });
  });
  return out;
}

export type Fit = "fits" | "tight" | "unclear" | "estimated_over" | "no" | "unknown";
export function fit(memory: Memory, capacity?: number): Fit {
  if (!memory || !capacity) return "unknown";
  if (memory.gb > capacity) return memory.kind === "estimated" || memory.bound === "approx" ? "estimated_over" : "no";
  if (memory.bound === "min" || memory.kind === "estimated") return "unclear";
  return memory.gb > capacity * 0.85 ? "tight" : "fits";
}
export function fitRow(m: Model) {
  return {
    simulation: [fit(m.memory.inference, m.hardware_capacity_gb?.simulation), fit(m.memory.lora, m.hardware_capacity_gb?.simulation), fit(m.memory.full, m.hardware_capacity_gb?.simulation)] as Fit[],
    onboard: [fit(m.memory.inference, m.hardware_capacity_gb?.onboard), fit(m.memory.int4, m.hardware_capacity_gb?.onboard)] as Fit[],
  };
}
export const fitLabel: Record<Fit, string> = { fits: "Within memory", tight: "Near limit", unclear: "Unclear", estimated_over: "Estimate exceeds memory", no: "Does not fit", unknown: "Unknown" };
export function memoryText(m: Memory) {
  if (!m) return "—";
  return (m.bound === "min" ? "> " : m.bound === "approx" ? "≈ " : "") + (m.gb >= 100 ? Math.round(m.gb) : Math.round(m.gb * 10) / 10) + " GB";
}
export function paramsText(v: number | null) {
  if (v == null) return "—";
  return v < 1 ? Math.round(v * 1000) + "M" : (Math.round(v * 10) / 10).toString().replace(/\.0$/, "") + "B";
}

/** Published values for one benchmark, indexed by model and suite. */
export function publishedIndex(arena: Arena, benchmark: string) {
  const index = new Map<string, Map<string, Published>>();
  // One table cell has one primary citation. The model detail retains every report.
  const rows = arena.published.filter(p => p.benchmark === benchmark).sort((a,b) =>
    Number(eligible(b)) - Number(eligible(a)) || Number(a.third_party) - Number(b.third_party) ||
    Number(b.status === "confirmed") - Number(a.status === "confirmed") || a.key.localeCompare(b.key));
  for (const p of rows) {
    const suites = index.get(p.model) ?? new Map<string, Published>();
    if (!suites.has(p.suite)) suites.set(p.suite, p);
    index.set(p.model,suites);
  }
  return index;
}
export function sourceById(arena: Arena) {
  return new Map(arena.sources.map((s) => [s.id, s]));
}
export function familyById(arena: Arena) {
  return new Map(arena.families.map((f) => [f.id, f]));
}

// View state lives in the URL so Copy link reproduces it. ?view=model&model=openvla#arena
export type ArenaView = "matrix" | "board" | "model" | "compare" | "sources" | "imports";
export const boardFilters = ["q", "fit", "strict", "size", "fam", "series", "in", "arms", "open", "confirmed", "reference"];
const boardKeys = [...boardFilters, "group", "sort", "dir", "pick", "tab", "checkpoint"];
export function arenaView(params: URLSearchParams): ArenaView {
  const view = params.get("view");
  if (view === "model" || view === "compare" || view === "sources" || view === "imports" || view === "board" || view === "matrix") return view;
  // Only the old leaderboard filters and tabs identify saved detail links.
  return boardKeys.some(key => params.has(key)) ? "board" : "matrix";
}
export function arenaParams() {
  return new URLSearchParams(location.search);
}
export function arenaHref(view: ArenaView, params: Record<string, string> = {}) {
  const p = new URLSearchParams({ ...(view === "matrix" || (view === "board" && Object.keys(params).length > 0) ? {} : { view }), ...params });
  const q = p.toString();
  return location.pathname + (q ? "?" + q : "") + "#arena";
}
export function setArenaParams(update: Record<string, string | null>) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(update)) if (v === null || v === "") url.searchParams.delete(k); else url.searchParams.set(k, v);
  if (arenaView(arenaParams()) === "board" && arenaView(url.searchParams) === "matrix") url.searchParams.set("view","board");
  history.replaceState(history.state, "", url);
}
