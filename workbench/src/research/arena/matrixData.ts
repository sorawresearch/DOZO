// Columns, rows and cells of the overview matrix. Source: design/prototype/ArenaMatrix.dc.html.
// A row is a base model. Results of its variants (a RoboDojo entry, a LIBERO fine-tune) roll up into
// its cells with a mark, unless variants are shown as rows. Lab checkpoints and imported names keep their own rows.
import type { Arena, Checkpoint, Family, Model } from "./arenaApi";
import type { ImportedBoard } from "./importTypes";
import { aggregateSuite, arenaHref, eligible, labValue, metricLabel, needsReview, publishedIndex, rankWithTies, sourceById, suiteUnit } from "./arenaModel";
import { labCohorts, latestLabMeasurements, rankLabCohort, runHref } from "./labResults";

export type Band = "official" | "papers" | "lab" | "imported";
export const BANDS: Record<Band, { label: string; detail: string; color: string; icon: "star" | "sim" | "checkpoint" | "download" }> = {
  official: { label: "Official leaderboards", detail: "publisher ranks", color: "#D8C07E", icon: "star" },
  papers: { label: "From papers", detail: "arena ranks", color: "#6FB1D6", icon: "sim" },
  lab: { label: "Lab · ours", detail: "latest run per checkpoint", color: "#A5B1FF", icon: "checkpoint" },
  imported: { label: "Imported", detail: "workspace leaderboards", color: "#C99BD0", icon: "download" },
};

export type Entry = {
  value: number; unit: string; text: string;
  /** Reference protocol and confirmed or snapshot-verified: ranked in "Same protocol only". */
  comparable: boolean;
  /** Another protocol: ranked with a mark in "All results". */
  deviation?: string | null;
  thirdParty?: boolean; pending?: boolean; lab?: boolean;
  /** The publisher's own rank (official leaderboards and imported boards). */
  importedRank?: number;
  publisherRank?: number; publisherTotal?: number;
  /** Lab cohort rank: same suite, protocol and metric. */
  labRank?: number; labTotal?: number;
  href: string; external?: boolean;
  /** One line on where it comes from, for the hover card and screen readers. */
  source: string; detail?: string;
};

export type Column = {
  id: string; label: string; metric: string; unit: string; band: Band; higher: boolean; href: string;
  entries: Map<string, Entry>;
  /** Entries on the publisher's board, when the board is larger than the arena. */
  boardSize?: number;
};

export type Row = {
  key: string; name: string; sub: string; kind: "model" | "variant" | "lab" | "entrant" | "external";
  family?: Family; model?: Model; href: string;
  /** Keys whose results this row shows. The row's own key comes first. */
  members: { key: string; name: string }[];
  search: string;
};

export type Cell = { entry: Entry; via: string | null; rank?: { text: string; tied: boolean } };

export const checkpointKey = (id: string) => "ckpt:" + id;
export const externalKey = (board: string, name: string) => "ext:" + JSON.stringify([board, name]);
const fixed = (value: number) => String(Number(value.toFixed(2)));

export function bandOf(id: string): Band {
  return id.startsWith("lab:") ? "lab" : id.startsWith("import-") ? "imported" : id.startsWith("robodojo") ? "official" : "papers";
}

export function columnsFor(arena: Arena): Column[] {
  const columns: Column[] = [];
  const sources = sourceById(arena);
  for (const [id, protocol] of Object.entries(arena.protocols)) {
    const aggregate = aggregateSuite(protocol);
    const index = publishedIndex(arena, id);
    for (const suite of protocol.suites) {
      const primary = suite.id === aggregate?.id;
      // RoboDojo's success rate is shown inside its points cell, not as a column of its own.
      if (!primary && id.startsWith("robodojo") && suite.id === "success_rate") continue;
      const entries = new Map<string, Entry>();
      let boardSize: number | undefined;
      for (const [model, cells] of index) {
        const score = cells.get(suite.id);
        if (!score) continue;
        const unit = score.metric_unit ?? suiteUnit(suite);
        const src = sources.get(score.source);
        const success = id.startsWith("robodojo") ? cells.get("success_rate") : undefined;
        boardSize = score.ranked_entries ?? boardSize;
        entries.set(model, {
          value: score.value, unit, text: fixed(score.value), comparable: eligible(score),
          deviation: score.protocol === "deviation" ? score.deviation || "Another evaluation protocol" : null,
          thirdParty: score.third_party, pending: needsReview(score) && !score.verification,
          publisherRank: score.official_rank, publisherTotal: score.ranked_entries,
          href: arenaHref("board", { tab: id, sort: suite.id, ...(id.startsWith("robodojo") ? {task_model: model} : {}) }),
          source: [src?.title ?? score.source, score.edition && "edition " + score.edition.slice(0, 10), score.source_revision?.replace("sha256 ", "snapshot ").slice(0, 17)].filter(Boolean).join(" · "),
          detail: [score.reported_model && "Entry “" + score.reported_model + "”", score.contributor && "run by " + score.contributor,
            success && "success " + fixed(success.value) + "%", score.protocol_note].filter(Boolean).join(" · ") || undefined,
        });
      }
      columns.push({
        id: primary ? id : id + "/" + suite.id, label: protocol.label, band: bandOf(id), higher: true,
        metric: primary ? (suiteUnit(suite) === "points" ? "points · partial progress" : protocol.suites.length > 1 ? "average of " + (protocol.suites.length - 1) + " suites · " + suiteUnit(suite) : "average success · " + suiteUnit(suite)) : suite.label + " · " + suiteUnit(suite),
        unit: suiteUnit(suite), href: arenaHref("board", { tab: id, sort: suite.id }), entries, boardSize,
      });
    }
  }
  for (const suite of arena.lab_suites) {
    const rows = arena.lab.filter(row => row.suite === suite.id);
    const ranks = new Map<string, { rank: number; total: number }>();
    for (const [cohort, members] of labCohorts(rows)) {
      if (cohort === "unmatched") continue;
      const ranked = rankLabCohort(members);
      for (const [run, result] of ranked) ranks.set(run, { rank: result.rank, total: ranked.size });
    }
    const latest = [...latestLabMeasurements(rows).values()];
    const entries = new Map<string, Entry>();
    for (const row of latest) {
      const ranked = ranks.get(row.run_id);
      const unit = row.unit ?? "%";
      entries.set(checkpointKey(row.checkpoint), {
        value: row.value, unit, text: labValue(row.value, unit).replace(/%$/, ""), comparable: !!ranked, lab: true,
        deviation: ranked ? null : row.reason || "The evaluation protocol could not be verified",
        labRank: ranked?.rank, labTotal: ranked?.total, href: runHref(row.run_id),
        source: "Run " + row.run_id + (row.episodes ? " · " + row.episodes + " episodes" : ""),
        detail: [metricLabel(row.metric), row.higher_is_better === false ? "lower is better" : "higher is better",
          row.protocol_id && "protocol " + row.protocol_id].filter(Boolean).join(" · "),
      });
    }
    const units = new Set(latest.map(r => r.unit ?? "%"));
    const metrics = new Set(latest.map(r => metricLabel(r.metric)));
    columns.push({
      id: "lab:" + suite.id, label: suite.label, band: "lab", entries,
      higher: !latest.some(r => r.higher_is_better === false),
      metric: (metrics.size === 1 ? [...metrics][0] : "Lab measurements") + (units.size === 1 ? " · " + [...units][0] : ""),
      unit: units.size === 1 ? [...units][0] : "", href: arenaHref("board", { tab: "lab:" + suite.id }),
    });
  }
  for (const board of arena.imports ?? []) columns.push(importedColumn(board));
  return columns;
}

function importedColumn(board: ImportedBoard): Column {
  const entries = new Map<string, Entry>();
  const href = arenaHref("imports", { board: board.id });
  for (const row of board.rows) entries.set(row.model ?? externalKey(board.id, row.name), {
    value: row.value, unit: board.unit, text: fixed(row.value), comparable: true,
    importedRank: row.rank, publisherTotal: (board.total_rows ?? board.rows.length), href,
    source: board.label + " · imported" + (row.model ? " · entry “" + row.name + "”" : ""), detail: board.protocol,
  });
  return { id: board.id, label: board.label, metric: board.metric + " · " + board.unit, unit: board.unit, band: "imported",
    higher: board.higher_is_better, href, entries, boardSize: (board.total_rows ?? board.rows.length) };
}

/** Rows for the visible columns. Variants roll up unless `variantRows`; RoboDojo entrants only on request. */
export function rowsFor(arena: Arena, columns: Column[], options: { variantRows: boolean; entrants: boolean }): { group: string; family?: Family; ours?: boolean; rows: Row[] }[] {
  const families = new Map(arena.families.map(f => [f.id, f]));
  const variants = new Map<string, Model[]>();
  for (const m of arena.models) if (m.parent_model) variants.set(m.parent_model, [...(variants.get(m.parent_model) ?? []), m]);
  const paramsText = (m: Model) => m.params.value == null ? "parameters not stated" : (m.params.value < 1 ? Math.round(m.params.value * 1000) + "M" : Number(m.params.value.toFixed(1)) + "B");
  const modelRow = (m: Model, kind: Row["kind"]): Row => {
    const own = [{ key: m.id, name: m.name }];
    const kids = kind === "model" && !options.variantRows ? (variants.get(m.id) ?? []).map(v => ({ key: v.id, name: v.name })) : [];
    const family = families.get(m.family);
    return {
      key: m.id, name: m.name, kind, family, model: m, href: arenaHref("model", { model: m.id }),
      sub: m.workspace_registration ? m.workspace_registration : kind === "entrant" ? m.summary : kind === "variant" ? "variant of " + (arena.models.find(p => p.id === m.parent_model)?.name ?? "") : paramsText(m) + (kids.length ? " · " + (kids.length + 1) + " checkpoints" : ""),
      members: [...own, ...kids],
      search: [m.name, m.series, family?.name, ...kids.map(k => k.name)].join(" "),
    };
  };
  const groups: { group: string; family?: Family; ours?: boolean; rows: Row[] }[] = [];
  if (columns.some(c => c.band === "lab")) {
    const labels = new Map<string, Checkpoint>(arena.checkpoints.map(c => [c.id, c]));
    const ids = new Set([...labels.keys(), ...arena.lab.map(r => r.checkpoint)]);
    groups.push({ group: "CyPhAI Labs", ours: true, rows: [...ids].map(id => {
      const c = labels.get(id);
      const base = arena.models.find(m => m.id === c?.base_model);
      return { key: checkpointKey(id), name: c?.label ?? id, kind: "lab", href: runHref(id),
        sub: id.slice(-6) + (base ? " · from " + base.name : ""), members: [{ key: checkpointKey(id), name: c?.label ?? id }],
        search: [c?.label, id, base?.name, "CyPhAI Labs ours"].join(" ") } satisfies Row;
    }) });
  }
  for (const family of arena.families) {
    if (family.id === "robodojo-entries") continue;
    const rows: Row[] = [];
    for (const m of arena.models.filter(m => m.family === family.id && !m.parent_model)) {
      rows.push(modelRow(m, "model"));
      if (options.variantRows) rows.push(...(variants.get(m.id) ?? []).map(v => modelRow(v, "variant")));
    }
    if (rows.length) groups.push({ group: family.name, family, rows });
  }
  if (options.entrants) {
    const entrants = arena.models.filter(m => m.family === "robodojo-entries");
    if (entrants.length) groups.push({ group: "RoboDojo entrants", family: families.get("robodojo-entries"), rows: entrants.map(m => modelRow(m, "entrant")) });
  }
  for (const column of columns.filter(c => c.band === "imported")) {
    const board = arena.imports?.find(b => b.id === column.id);
    const rows = (board?.rows ?? []).filter(r => !r.model).map(r => ({
      key: externalKey(column.id, r.name), name: r.name, kind: "external" as const, href: column.href, sub: "entry on " + column.label,
      members: [{ key: externalKey(column.id, r.name), name: r.name }], search: r.name + " " + column.label }));
    if (rows.length) groups.push({ group: column.label + " · imported", rows });
  }
  return groups;
}

/** The row's own result, otherwise its best variant's. */
export function pick(row: Row, column: Column): { entry: Entry; via: string | null } | null {
  let best: { entry: Entry; via: string | null } | null = null;
  for (const [i, member] of row.members.entries()) {
    const entry = column.entries.get(member.key);
    if (!entry) continue;
    if (i === 0) return { entry, via: null };
    if (!best || (column.higher ? entry.value > best.entry.value : entry.value < best.entry.value)) best = { entry, via: member.name };
  }
  return best;
}

/** Cells with ranks. "all" ranks every result and marks other protocols; "same" ranks only comparable ones. */
export function cellsFor(rows: Row[], columns: Column[], mode: "all" | "same") {
  const out = new Map<string, Map<string, Cell>>();
  for (const column of columns) {
    const picked = rows.flatMap(row => { const p = pick(row, column); return p ? [{ row, ...p }] : []; });
    const ranked = rankWithTies(picked.filter(p => mode === "all" || p.entry.comparable).map(p => ({ id: p.row.key, value: p.entry.value })), column.higher);
    for (const p of picked) {
      const r = ranked.get(p.row.key);
      const e = p.entry;
      const rank = e.publisherRank ? { text: "#" + e.publisherRank + (e.publisherTotal ? "/" + e.publisherTotal : ""), tied: false }
        : e.importedRank ? { text: "#" + e.importedRank + "/" + e.publisherTotal, tied: false }
        : e.lab ? (e.labRank ? { text: "#" + e.labRank + "/" + e.labTotal, tied: false } : undefined)
        : r ? { text: (r.tied ? "=" : "#") + r.rank, tied: r.tied } : undefined;
      const cells = out.get(p.row.key) ?? new Map<string, Cell>();
      cells.set(column.id, { entry: e, via: p.via, rank });
      out.set(p.row.key, cells);
    }
  }
  return out;
}

// Ink through indigo, steel and jade to gold at the top of the column.
const STOPS: [number, number[]][] = [[0, [33, 33, 50]], [0.35, [55, 66, 120]], [0.6, [70, 126, 172]], [0.8, [90, 175, 170]], [0.93, [143, 211, 176]], [1, [240, 215, 140]]];
const hex = (c: number[]) => "#" + c.map(v => Math.round(v).toString(16).padStart(2, "0")).join("");
export function tone(k: number) {
  k = Math.max(0, Math.min(1, k));
  for (let i = 1; i < STOPS.length; i++) if (k <= STOPS[i][0]) {
    const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i], t = (k - a) / (b - a);
    return hex(ca.map((x, j) => x + (cb[j] - x) * t));
  }
  return hex(STOPS[STOPS.length - 1][1]);
}
export const toneGradient = "linear-gradient(90deg, " + STOPS.map(([k, c]) => hex(c) + " " + k * 100 + "%").join(", ") + ")";

/** Position 0–1 of a value: within the visible column, or on the absolute 0–100 scale where the unit has one. */
export function scaler(column: Column, values: number[], mode: "column" | "absolute") {
  if (mode === "absolute" && (column.unit === "%" || column.unit === "points")) return (v: number) => column.higher ? v / 100 : 1 - v / 100;
  const lo = Math.min(...values), hi = Math.max(...values);
  return (v: number) => hi === lo ? 1 : column.higher ? (v - lo) / (hi - lo) : (hi - v) / (hi - lo);
}

/** A RoboDojo entrant whose name is a prefix of an arena model's: "RDT" → "RDT-1B". */
export function suggestMatches(arena: Arena) {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const bases = arena.models.filter(m => !m.parent_model && m.family !== "robodojo-entries");
  return arena.models.filter(m => m.family === "robodojo-entries").flatMap(entrant => {
    const n = norm(entrant.name);
    const match = n.length >= 3 ? bases.find(b => norm(b.name).startsWith(n) || n.startsWith(norm(b.name))) : undefined;
    return match ? [{ entrant, model: match }] : [];
  });
}
