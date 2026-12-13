// Derived arena values shared by every Model arena page: the score color scale, ranks with ties,
// evidence eligibility, reference hardware fit, number formatting, and the view state kept in the URL.
// Everything here is a pure function of the GET /api/arena response (see arenaApi.ts) or of location;
// nothing in this module sends a request. The setters at the end replace the current history entry.
import type { Arena, Computers, Memory, Model, Published, Suite } from "./arenaApi";
import { plural } from "../../ui/plural";

// Success scale: ink below 50%, through indigo, steel and jade, to gold at the top.
// Each stop is [score in percent, RGB]. The scale is deliberately separate from the --series-* data
// palette and the status colors: it encodes magnitude only and always sits under a printed number.
const STOPS: [number, [number, number, number]][] = [
  [50, [38, 40, 66]], [70, [51, 64, 122]], [80, [63, 104, 166]], [88, [76, 152, 179]],
  [93, [98, 185, 166]], [96, [143, 211, 176]], [98.5, [240, 215, 140]],
];
/** An [r, g, b] color with channels from 0 to 255 (rounded) as `#rrggbb`. */
const hex = (c: number[]) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
/**
 * The tile color for a score on the 0–100 success scale, as a `#rrggbb` string.
 *
 * @param v Score in percent (or points on a 0–100 board). Values at or below 50 take the darkest stop and
 *   values above 98.5 take the gold stop; between stops the RGB channels are interpolated linearly.
 * @returns A six-digit hex color. Callers append a two-digit alpha (for example `c + "2E"`) for tints,
 *   so the result must stay in this exact form.
 */
export function scoreColor(v: number) {
  if (v <= STOPS[0][0]) return hex(STOPS[0][1]);
  for (let i = 1; i < STOPS.length; i++)
    if (v <= STOPS[i][0]) {
      const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], k = (v - a) / (b - a);
      return hex(ca.map((x, j) => x + (cb[j] - x) * k));
    }
  return hex(STOPS[STOPS.length - 1][1]);
}
/** A CSS gradient of the same scale for the leaderboard legend, which spans scores 50 to 100 left to right. */
export const scaleGradient = "linear-gradient(90deg, " + STOPS.map(([v, c]) => hex(c) + " " + (v - 50) * 2 + "%").join(", ") + ")";

/**
 * Whether a published result may be ranked as a comparable reference result ("Same protocol only").
 *
 * @param result One published value, or undefined when the model has none for the suite.
 * @returns True only for a result measured under the benchmark's reference protocol that is either
 *   confirmed by a reviewer or verified from a publisher snapshot or by an operator. A deviation from the
 *   protocol, or an unverified value, is still shown but never counts toward comparable ranks or bests.
 */
export function eligible(result: Published | undefined): boolean {
  return !!result && result.protocol === "reference" && (result.status === "confirmed"
    || result.verification === "publisher_snapshot" || result.verification === "operator");
}

/**
 * Whether a published value carries the "evidence needed or changed" corner mark.
 * True when its source reported a change awaiting review, or when it is neither confirmed nor verified
 * by any other route (publisher snapshot or operator).
 */
export function needsReview(score: Published) {
  return score.status === "changed" || (score.status !== "confirmed" && !score.verification);
}

/**
 * The attention summary shown in the leaderboard banner, the Needs attention card and the overview.
 *
 * @returns `total`, the sum of unverified unconfirmed values, pending source changes and unreachable
 *   sources; and `details`, one phrase per non-zero count (for example "2 changes to review"), counts
 *   written with plural(). An empty `details` means nothing needs an editor's attention.
 */
export function arenaAttention(arena: Arena) {
  const missingEvidence = arena.published.filter(v => v.status === "unconfirmed" && !v.verification).length;
  const unreachable = arena.sources.filter((s) => s.state === "unreachable").length;
  const pendingCount = arena.pending.length;
  const attention = [
    missingEvidence && plural(missingEvidence, "score") + " without verified evidence",
    pendingCount && plural(pendingCount, "change") + " to review",
    unreachable && plural(unreachable, "source") + " unreachable",
  ].filter(Boolean) as string[];
  return { total: missingEvidence + pendingCount + unreachable, details: attention };
}

/**
 * A benchmark (protocol) ID that exists in this arena read.
 * @param candidate The requested ID, usually from the URL; null or unknown IDs fall back.
 * @returns The candidate when it names a protocol, otherwise the first protocol, or "" when there is none.
 */
export function benchmarkId(arena: Arena, candidate: string | null) {
  return candidate && Object.hasOwn(arena.protocols, candidate) ? candidate : Object.keys(arena.protocols)[0] ?? "";
}

/**
 * A link to the Training page's foundation view for a model the lab can train natively.
 * Prefers the fine-tune stage and otherwise uses the first stage in the model's resource profile.
 * @returns The in-app href (`?view=foundation&stage=…&model=…#training`), or null when the model has no
 *   foundation ID or no trainable stage, in which case the leaderboard shows no training link.
 */
export function nativeStageHref(model: Model) {
  const stages = model.resource_profile?.stages ?? [];
  if (!model.foundation_id || !stages.length) return null;
  const stage = stages.includes("finetune") ? "finetune" : stages[0];
  return location.pathname + "?" + new URLSearchParams({view: "foundation", stage, model: model.foundation_id}) + "#training";
}

/**
 * The suite that summarizes a benchmark: the protocol's `primary_summary_suite`, or the suite with ID
 * "average" when the protocol names none, or else its first suite. Undefined for an unknown protocol.
 * Ranks, KPI cards and the overview's main column all read this suite.
 */
export function aggregateSuite(protocol: Arena["protocols"][string] | undefined) {
  return protocol?.suites.find(s => s.id === (protocol.primary_summary_suite ?? "average")) ?? protocol?.suites[0];
}

/**
 * A published value as the source reports it, with its unit: "92.4%" for percent, "512 points" for
 * another unit, and the bare number when the unit is empty. The value is not rounded.
 */
export function sourceScore(value: number, unit = "%") {
  return String(value) + (unit === "%" ? "%" : unit ? " " + unit : "");
}

/** The unit a suite's scores are in; a suite without `metric_unit` is in percent. */
export function suiteUnit(suite?: Suite) {
  return suite?.metric_unit ?? "%";
}

/** Words for the metric IDs lab evaluations record; any other ID is returned unchanged. */
export function metricLabel(metric: string) {
  return metric === "translation_rmse" ? "Translation RMSE" : metric === "token_accuracy" ? "Token accuracy" : metric === "success_rate" ? "Success rate" : metric;
}

/** One decimal place. The small epsilon rounds a binary-float half (such as 72.45) up rather than down. */
export const f1 = (v: number) => (Math.round(v * 10 + 1e-6) / 10).toFixed(1);
/**
 * A lab value without its unit: one decimal for percent (the default when `unit` is missing), five
 * significant digits for any other unit, such as a held-out translation RMSE in "controller units".
 */
export const labMagnitude = (value: number, unit?: string) => unit && unit !== "%" ? Number(value.toPrecision(5)).toString() : f1(value);
/** A lab value with its unit: "87.5%" for percent, "0.012345 controller units" for another unit. */
export const labValue = (value: number, unit?: string) => labMagnitude(value, unit) + (unit && unit !== "%" ? " " + unit : "%");
/** A difference with an explicit sign and one decimal; negatives use the typographic minus (U+2212). */
export const signed = (v: number) => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(1);

/**
 * Ours against published: within 2 points, 2–4 lower, more than 4 lower.
 * @param gap Our score minus the published score, in percentage points; a positive gap is "ok".
 * @returns The `.ar-gap` modifier class: "ok", "warn" or "bad".
 */
export function gapTone(gap: number) {
  return gap >= -2 ? "ok" : gap >= -4 ? "warn" : "bad";
}

/** A position from rankWithTies: `rank` starts at 1; `tied` is true when a neighbor has the identical value. */
export type Ranked = { rank: number; tied: boolean };
/**
 * Competition ranking uses the reported score itself. Only identical scores share a rank.
 * Equal values share the rank of the first of them and the next value skips ahead (1, 2, 2, 4).
 *
 * @param rows One entry per ranked item; IDs must be unique because the result is keyed by ID.
 * @param higherIsBetter Sort descending when true (success rates), ascending when false (errors).
 * @returns Every input ID mapped to its rank. Items left out of `rows` (filtered, ineligible) have no
 *   entry, so callers show them unranked rather than renumbering the rest.
 */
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

/**
 * Arena budgets come from the registry. Live GPU availability belongs to Compute.
 * @returns The reference computer's label and its memory in GiB, for example "Reference GPU · 24 GiB".
 */
export function budgetLabel(budget: Computers[keyof Computers]) {
  return budget.label + " · " + budget.capacity_gib + " GiB";
}

/**
 * How a memory requirement compares with a reference budget. Above the budget, an estimate or an
 * approximation is "estimated_over" and any other figure is "no". Within it, a lower bound or an estimate
 * above half the budget is "unclear", any other figure above 85% of the budget is "tight", and the rest
 * "fits". "unknown" means no requirement or no budget.
 */
export type Fit = "fits" | "tight" | "unclear" | "estimated_over" | "no" | "unknown";
/**
 * Classify one memory requirement against one reference budget.
 * @param memory The model's requirement for one mode (inference, LoRA, full fine-tune or 4-bit), or null.
 * @param capacity The budget in GB (decimal, as the server converts it from GiB); missing or 0 gives "unknown".
 */
export function fit(memory: Memory, capacity?: number): Fit {
  if (!memory || !capacity) return "unknown";
  if (memory.gb > capacity) return memory.kind === "estimated" || memory.bound === "approx" ? "estimated_over" : "no";
  // A lower bound or an estimate is uncertain only near the device's capacity. Half of it leaves room for the error.
  if (memory.bound === "min" || memory.kind === "estimated") return memory.gb > capacity * 0.5 ? "unclear" : "fits";
  return memory.gb > capacity * 0.85 ? "tight" : "fits";
}
/**
 * A model's fit in every reference mode, in the order the fit glyph and filters read them.
 * `simulation` is [inference, LoRA, full fine-tune] against the reference GPU; `onboard` is
 * [bf16 inference, 4-bit] against the reference edge device. Budgets come from the model's
 * `hardware_capacity_gb`, which the server fills from the registry's computers; a workspace-registered
 * model has no memory figures, so every mode reads "unknown".
 */
export function fitRow(m: Model) {
  return {
    simulation: [fit(m.memory.inference, m.hardware_capacity_gb?.simulation), fit(m.memory.lora, m.hardware_capacity_gb?.simulation), fit(m.memory.full, m.hardware_capacity_gb?.simulation)] as Fit[],
    onboard: [fit(m.memory.inference, m.hardware_capacity_gb?.onboard), fit(m.memory.int4, m.hardware_capacity_gb?.onboard)] as Fit[],
  };
}
/** The chip text for each fit class, used in the deployment table and model detail. */
export const fitLabel: Record<Fit, string> = { fits: "Within memory", tight: "Near limit", unclear: "Unclear", estimated_over: "Estimate exceeds memory", no: "Does not fit", unknown: "Unknown" };
/**
 * A memory requirement as text: "> 18 GB" for a lower bound, "≈ 7.5 GB" for an approximation, one decimal
 * below 100 GB and whole numbers above. "—" when the requirement is not known.
 */
export function memoryText(m: Memory) {
  if (!m) return "—";
  return (m.bound === "min" ? "> " : m.bound === "approx" ? "≈ " : "") + (m.gb >= 100 ? Math.round(m.gb) : Math.round(m.gb * 10) / 10) + " GB";
}
/**
 * A parameter count in billions as short text: "350M" below one billion, otherwise "7B" or "3.3B" with
 * at most one decimal. "—" when the count is not stated.
 */
export function paramsText(v: number | null) {
  if (v == null) return "—";
  return v < 1 ? Math.round(v * 1000) + "M" : (Math.round(v * 10) / 10).toString().replace(/\.0$/, "") + "B";
}

/**
 * Short labels do not have a separate provenance column.
 * The overview row subtitle: the parameter count, marked "estimated" when it is not stated by a source.
 */
export function parameterSummary({ value, kind }: Model["params"]) {
  return value == null ? "Parameters not stated" : paramsText(value) + (kind === "estimated" ? " estimated" : "");
}

/**
 * Published values for one benchmark, indexed by model and suite.
 * @param benchmark A protocol ID; an unknown or empty ID gives an empty index.
 * @returns model ID → suite ID → the one value a table cell cites. When several reports exist for the
 *   same cell, the order below picks an eligible result first, then the authors' own over a third party's,
 *   then a confirmed one, then the lowest key, so the choice is stable across reads.
 */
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

/**
 * A grouped row prefers its own result, then its best variant in registry order.
 *
 * @param members The row's own key or model first, then its variants.
 * @param read Looks up one member's entry; undefined when the member has none.
 * @param higher Whether a larger value is better when choosing among variants; on equal values the
 *   earlier variant wins.
 * @returns The member whose entry the row shows and that entry, or undefined when no member has one.
 */
export function pickResult<M, T extends { value: number }>(members: M[], read: (member: M) => T | undefined, higher = true) {
  let best: { member: M; entry: T } | undefined;
  for (const member of members) {
    const entry = read(member);
    if (!entry) continue;
    if (member === members[0]) return { member, entry };
    if (!best || (higher ? entry.value > best.entry.value : entry.value < best.entry.value)) best = { member, entry };
  }
  return best;
}

/**
 * The benchmark and per-model summary results for Compare models.
 *
 * @param models The selected models in selection order (two to four on the Compare page).
 * @param requested The benchmark from the URL; when it names a protocol it is used as is.
 * @param exact True when the selection came from the leaderboard picks (`exact=1`): each card shows only
 *   the selected model's own result. Otherwise a base model may borrow its best variant's result.
 * @returns `entries` in selection order, each with the model, the member whose results are shown
 *   (`checkpoint`), that member's suite index (`lib`) and the summary-suite entry; plus the counts of
 *   comparable and reported summaries. Without a requested benchmark, the protocol with the most
 *   comparable summaries wins, then the most reported, then the user's overview column order.
 */
export function comparisonFor(arena: Arena, models: Model[], requested: string | null, exact: boolean) {
  // Never use an explicitly selected variant as a second result on its parent's card.
  const candidates = models.map(model => exact || model.parent_model || models.some(m => m.parent_model === model.id)
    ? [model] : [model, ...arena.models.filter(m => m.parent_model === model.id)]);
  const resolve = (benchmark: string) => {
    const suite = aggregateSuite(arena.protocols[benchmark])?.id ?? "";
    const index = publishedIndex(arena, benchmark);
    const entries = candidates.map(members => {
      const model = members[0];
      const result = pickResult(members, m => index.get(m.id)?.get(suite));
      // Keep one evaluated checkpoint for the entire suite breakdown.
      const checkpoint = result?.member ?? model;
      return { model, checkpoint, lib: index.get(checkpoint.id), summary: result?.entry };
    });
    return { benchmark, entries, comparable: entries.filter(e => eligible(e.summary)).length, reported: entries.filter(e => e.summary).length };
  };
  if (requested && Object.hasOwn(arena.protocols, requested)) return resolve(requested);
  const ids = Object.keys(arena.protocols);
  const visible = arena.matrix.visible_benchmarks.map(id => id.split("/")[0]).filter(id => ids.includes(id));
  // Prefer a shared reference protocol, then coverage, then the user's column order.
  return [...new Set([...visible, ...ids])].map(resolve).sort((a, b) =>
    b.comparable - a.comparable || b.reported - a.reported)[0] ?? resolve("");
}

/** Sources of this read by ID, for resolving a published value's `source` to its state and URL. */
export function sourceById(arena: Arena) {
  return new Map(arena.sources.map((s) => [s.id, s]));
}
/** Model families of this read by ID, for marks, names and colors. */
export function familyById(arena: Arena) {
  return new Map(arena.families.map((f) => [f.id, f]));
}

// View state lives in the URL so Copy link reproduces it. ?view=model&model=openvla#arena
/** The arena's views: overview matrix, leaderboards, one model, compare, sources and one import. */
export type ArenaView = "matrix" | "board" | "model" | "compare" | "sources" | "imports";
/** Leaderboard query keys that filter rows; Clear all removes exactly these. */
export const boardFilters = ["q", "fit", "strict", "size", "fam", "series", "in", "arms", "open", "confirmed", "reference"];
/** Every query key of the leaderboards view: its filters plus grouping, sort, picks, tab and checkpoint. */
const boardKeys = [...boardFilters, "group", "sort", "dir", "pick", "tab", "checkpoint"];
/**
 * The view a query string asks for. An explicit `view` wins. A link without one opens the leaderboards
 * when it carries any leaderboard filter, grouping, sort, pick, tab or checkpoint key, and the overview
 * matrix otherwise, so saved leaderboard links keep opening the leaderboards.
 */
export function arenaView(params: URLSearchParams): ArenaView {
  const view = params.get("view");
  if (view === "model" || view === "compare" || view === "sources" || view === "imports" || view === "board" || view === "matrix") return view;
  // A link without ?view= is a leaderboard link only when it carries a leaderboard key.
  return boardKeys.some(key => params.has(key)) ? "board" : "matrix";
}
/** The current page's query parameters, read fresh from location on every call. */
export function arenaParams() {
  return new URLSearchParams(location.search);
}
/**
 * An in-app link to an arena view on the current page path, ending in #arena.
 *
 * @param view The view to open. "matrix" is the default and writes no `view`; "board" omits `view` when
 *   `params` is non-empty because its leaderboard keys already select the board (see arenaView).
 * @param params Extra query keys such as `model`, `models`, `tab` or `board`.
 * @returns The href. A pinned model population (`list=full` or `list=tracked`) on the current URL is
 *   carried over unless `params` sets its own, so ranks keep the population the user is looking at.
 */
export function arenaHref(view: ArenaView, params: Record<string, string> = {}) {
  const p = new URLSearchParams({ ...(view === "matrix" || (view === "board" && Object.keys(params).length > 0) ? {} : { view }), ...params });
  const population = arenaParams().get("list");
  if ((population === "full" || population === "tracked") && !p.has("list")) p.set("list", population);
  const q = p.toString();
  return location.pathname + (q ? "?" + q : "") + "#arena";
}
/**
 * Update query keys on the current URL in place.
 *
 * @param update Keys to set; null or "" removes a key.
 *
 * Side effects: replaces the current history entry (no new entry and no popstate event), so callers must
 * re-render themselves (useUrlState does). When removing the last leaderboard key would turn a leaderboard
 * URL into an overview URL, `view=board` is written so clearing filters keeps the user on Leaderboards.
 */
export function setArenaParams(update: Record<string, string | null>) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(update)) if (v === null || v === "") url.searchParams.delete(k); else url.searchParams.set(k, v);
  if (arenaView(arenaParams()) === "board" && arenaView(url.searchParams) === "matrix") url.searchParams.set("view","board");
  history.replaceState(history.state, "", url);
}
