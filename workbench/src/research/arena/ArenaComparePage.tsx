// Model arena → Compare: two to four models side by side on one benchmark's published results, hardware fit and
// specifications. It reads nothing itself: ArenaPage passes the /api/arena snapshot, requested with ?models= so the
// named models are present even in the tracked model list. The operator picks the benchmark and the models, switches
// the suite chart between points and a heatmap, narrows the specification table to differences and copies a link
// that reproduces the view. Nothing here writes to the server; the selection is also kept for this browser tab
// (setComparePicks) so the Compare tab and the Overview tray show the same models.
// Source: design/prototype/ArenaCompare.dc.html.
import { navigateInApp } from "../../appNavigation";
import { routeHref } from "../../routes";
import { useEffect, useState, type ReactNode } from "react";
import { EmptyState, Icon, ResearchPlot, Segmented, Time, useToast } from "../../ui";
import { Select } from "../../ui/Select";
import type { ArenaProps } from "./ArenaPage";
import ArenaNav, { comparePicks, setComparePicks, useUrlState } from "./ArenaNav";
import type { Model, Published, Suite } from "./arenaApi";
import {
  aggregateSuite, budgetLabel, sourceScore, suiteUnit, eligible, needsReview, comparisonFor, arenaHref, arenaParams, familyById, fit, fitLabel, memoryText, parameterSummary, paramsText, setArenaParams, sourceById, type Fit,
} from "./arenaModel";
import { FamilyMark, FitChip, InputIcons, Prov, RankBadge, SourceId, StateChip } from "./parts";
import { HW_ROWS, armsText, inputsText, monthText, referenceRanks } from "./ArenaModelPage";
import { selectionColor } from "../eval/evalData";
import "./pages.css";

/** The most models one comparison holds. The server also includes at most four ?models= IDs beyond the tracked list. */
const MAX = 4;
/**
 * A tint of a series color for card backgrounds, pick borders and gradients: `percent` (0–100) of `color` mixed
 * with transparent. `color` is any CSS color, here the `var(--series-n)` that selectionColor returns.
 */
const tint = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;

/**
 * One selected model as compared.
 * `model` is the registry entry the operator picked; it supplies the name, specifications and hardware rows.
 * `checkpoint` is the entry whose published scores are shown: the model itself when it has a value on the
 * benchmark's aggregate suite, otherwise (unless ?exact=1) its best-scoring variant (comparisonFor in arenaModel).
 * `color` is the series color of its position in the selection, `lib` the checkpoint's primary citation per suite ID
 * on this benchmark (undefined when it has none) and `summary` its aggregate-suite value.
 */
type Entry = { model: Model; checkpoint: Model; color: string; lib: Map<string, Published> | undefined; summary?: Published };
/**
 * The outcome of one suite: the sentence shown beside its row, the single leader's checkpoint name (null on a tie
 * or with fewer than two rankable scores), and the names behind the best value and tied at it.
 */
type Verdict = { text: string; leader: string | null; behind: string[]; tied: string[] };

/**
 * Name the leader of one suite among the selected models' rankable scores. Higher is always better: referenceScore
 * admits only percent or point values within 0–100.
 * @param vals Checkpoint name and value of every selected model with a rankable score on the suite.
 * @param unit The suite's metric unit, used to format the best value ("%" by default, or "points").
 * @returns "No verified reference scores" for none and "Only X has a rankable score" for one, both without a
 *   leader. Otherwise the holders of the highest value "lead" (one) or are "tied" (several), followed by that value;
 *   `leader` is set only when exactly one model holds it.
 */
export function verdict(vals: { name: string; value: number }[], unit = "%"): Verdict {
  if (!vals.length) return {text:"No verified reference scores", leader:null, behind:[], tied:[]};
  if (vals.length === 1) return {text:"Only " + vals[0].name + " has a rankable score", leader:null, behind:[], tied:[]};
  const best = Math.max(...vals.map(v => v.value));
  const leaders = vals.filter(v => v.value === best).map(v => v.name);
  return {text:leaders.join(" and ") + (leaders.length > 1 ? " tied" : " leads") + " · " + sourceScore(best,unit),
    leader:leaders.length === 1 ? leaders[0] : null, behind:vals.filter(v => v.value < best).map(v => v.name), tied:leaders.length > 1 ? leaders : []};
}

/** Names as prose: "A", "A and B", "A, B and C". */
const list = (names: string[]) => (names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);

/**
 * The entry's published score on `suite` when it may be ranked against the others: reference protocol and confirmed
 * or verified (eligible), reported in the suite's own unit, that unit being "%" or "points", and a finite value
 * within 0–100. Anything else (another protocol, evidence still under review, a native unit) is undefined: the
 * points chart draws it hollow, and the verdict, the heatmap and the reading notes leave it out.
 */
function referenceScore(entry: Entry, suite: Suite) {
  const score = entry.lib?.get(suite.id);
  const unit = suiteUnit(suite);
  return score && eligible(score) && (unit === "%" || unit === "points") && (score.metric_unit ?? unit) === unit
    && Number.isFinite(score.value) && score.value >= 0 && score.value <= 100 ? score : undefined;
}

/**
 * The suite-by-model heatmap: one ECharts heatmap per metric unit, models as lettered columns (A–D in selection
 * order) and suites as rows. Only referenceScore values are colored, on the --scale-1..3 ramp from 0 to 100.
 * A transparent grid of native links lies over the chart so every cell opens its evidence, or its source's page,
 * and stays reachable by keyboard; the chart itself is `silent` and takes no pointer input.
 * @param entries The selected models in selection order.
 * @param suites The benchmark's suites, grouped here by suiteUnit.
 * @param sources Registry sources by ID, for the link when a score has no evidence_url.
 */
function SuiteHeatmap({ entries, suites, sources }: {
  entries: Entry[]; suites: Suite[]; sources: ReturnType<typeof sourceById>;
}) {
  const columns = entries.map((_, i) => "ABCD"[i]);
  // Plot insets at scale 1, in px: the suite label gutter and the column letter band. The link overlay below uses
  // the same values in rem (÷ 16), so both follow the root font size together.
  const left = 96, top = 32;
  // A sequential ramp from the shared scale tokens rather than the series palette: here color encodes the score,
  // while the column letter names the model.
  const palette = ["--scale-1", "--scale-2", "--scale-3"];
  return <>
    <span className="arc-legend label">
      {entries.map((e, i) => <span key={e.model.id}><b>{columns[i]}</b> {e.checkpoint.name}</span>)}
    </span>
    <span className="label">Verified reference scores only. A dash means no comparable score. Select a score to open its source.</span>
    {[...new Set(suites.map(suiteUnit))].map(unit => {
      // Percent and point suites never share one color scale: each unit gets its own heatmap.
      const group = suites.filter(s => suiteUnit(s) === unit);
      const cells = group.flatMap((suite, y) => entries.map((entry, x) => ({
        x, y, suite, entry, score: referenceScore(entry, suite),
      })));
      // ECharts points [model column, suite row, value]. A cell without a comparable score gets no point and shows
      // only the overlay's dash. Each model column is at least 52 px wide, each suite row 44 px tall.
      const data = cells.flatMap(({ x, y, score }) => score ? [[x, y, score.value]] : []);
      if (!data.length) return <span className="label" key={unit}>No comparable scores in {unit}.</span>;
      return <div key={unit} role="group" aria-label={`Suite scores (${unit})`} style={{ overflowX: "auto" }}>
        <span className="arc-legend label"><span>
          {sourceScore(0, unit)}
          <i className="mx-scale" style={{ width: "7.5rem", background: `linear-gradient(90deg, ${palette.map(v => "var(" + v + ")").join(", ")})` }} />
          {sourceScore(100, unit)}
        </span></span>
        <div style={{ position: "relative", minWidth: (left + columns.length * 52) / 16 + "rem" }}>
          <ResearchPlot label={`Suite heatmap (${unit})`} height={top + group.length * 44} option={({ color, scale }) => ({
            grid: { left: left * scale, top: top * scale, right: 0, bottom: 0, outerBoundsMode: "none" },
            xAxis: { type: "category", position: "top", data: columns, axisLine: { show: false }, axisTick: { show: false },
              axisLabel: { interval: 0, color: color("--text"), fontWeight: 600 } },
            yAxis: { type: "category", inverse: true, data: group.map(s => s.label), axisLine: { show: false }, axisTick: { show: false },
              axisLabel: { interval: 0, color: color("--text"), width: (left - 10) * scale, overflow: "break" } },
            visualMap: { show: false, min: 0, max: 100, dimension: 2, inRange: { color: palette.map(color) } },
            series: [{ type: "heatmap", data, silent: true, itemStyle: { borderColor: color("--surface"), borderWidth: 3 * scale } }],
          })} />
          {/* Native links keep each source keyboard accessible. Missing cells have no heatmap value. */}
          <div className="mono" style={{ display: "grid", position: "absolute", inset: `${top / 16}rem 0 0 ${left / 16}rem`,
            gridTemplateColumns: `repeat(${columns.length}, 1fr)`, gridTemplateRows: `repeat(${group.length}, 1fr)`, fontSize: "0.75rem" }}>
            {cells.map(({ entry, suite, score }) => {
              const key = entry.model.id + "/" + suite.id;
              const name = entry.checkpoint.name + " · " + suite.label;
              const style = { display: "grid", placeItems: "center", color: "var(--text)", outlineOffset: "-3px" };
              if (!score) return <span key={key} style={style} aria-label={name + " · no comparable score"}>—</span>;
              const tip = name + " · " + sourceScore(score.value, unit) + " · source " + score.source;
              return <a key={key} style={style} title={tip} aria-label={tip} href={score.evidence_url || sources.get(score.source)?.url}
                target="_blank" rel="noreferrer">{score.value}</a>;
            })}
          </div>
        </div>
      </div>;
    })}
  </>;
}

/**
 * The Compare view of the Model arena. Its state lives in the URL so Copy link reproduces it:
 * ?view=compare&models=a,b&benchmark=<protocol>&exact=1&plot=heatmap.
 * `models` comes from the link or, without one, from this tab's saved selection; `benchmark` falls back to the
 * protocol with the most comparable, then reported, results (comparisonFor); `exact=1` compares the named
 * checkpoints instead of letting a base model show its best variant's scores; `plot=heatmap` swaps the points chart
 * for the heatmap. With fewer than two models the header stays usable above an empty state.
 * @param arena The /api/arena snapshot from ArenaPage. IDs it does not list are dropped from the initial selection.
 * @param refresh Asks ArenaPage to read the arena again; ArenaNav uses it after a pull or a model list change.
 */
export default function ArenaComparePage({ arena, refresh }: ArenaProps) {
  const toast = useToast();
  const [onlyDiff, setOnlyDiff] = useState(false);
  const known = new Set(arena.models.map((m) => m.id));
  const [ids, setIds] = useState(() => {
    // A link names its models. The Compare tab without one opens the selection made on another view.
    const named = arenaParams().get("models");
    const picked = named == null ? comparePicks() : named.split(",");
    return [...new Set(picked.filter((id) => known.has(id)))].slice(0, MAX);
  });
  // Every add or remove rewrites ?models= in place (history.replaceState), so a reload keeps the selection without
  // adding a history entry per pick.
  const update = (next: string[]) => {
    setIds(next);
    setArenaParams({ models: next.join(",") });
  };
  const families = familyById(arena);
  const [params, setParams] = useUrlState();
  const heatmap = params.get("plot") === "heatmap";
  const exact = params.get("exact") === "1";
  const selected = ids.flatMap(id => arena.models.find(m => m.id === id) ?? []);
  const requested = params.get("benchmark");
  const { benchmark, entries: resolved } = comparisonFor(arena, selected, requested, exact);
  // Save the selection for this tab (the Compare badge, the Overview tray and the Compare tab's link). The benchmark
  // is saved only when the link asked for one that exists, so an automatic fallback is never pinned.
  useEffect(() => setComparePicks(ids, requested === benchmark ? requested : null, exact), [ids, requested, benchmark, exact]);
  // This comparison on benchmark `value`, keeping the models, `exact` and the chart choice.
  const compareHref = (value: string) => arenaHref("compare", { models: ids.join(","), benchmark: value, ...(exact ? { exact: "1" } : {}), ...(heatmap ? { plot: "heatmap" } : {}) });
  const protocol = arena.protocols[benchmark];
  // The suite whose value stands for the whole benchmark: the card figure, ranks and the checkpoint choice.
  const aggregate = aggregateSuite(protocol);
  // Series colors follow the selection order, as in Compare checkpoints. The palette has more colors than MAX, so no
  // two models share one.
  const entries: Entry[] = resolved.map((entry, i) => ({ ...entry, color: selectionColor(i) }));
  // Candidates for Add model: every model in the snapshot not already selected.
  const others = arena.models.filter((m) => !ids.includes(m.id));

  // The arena header and the comparison tools render in every state, so models can be added from the empty state.
  const header = (
    <><ArenaNav arena={arena} refresh={refresh} active="compare" compareHref={compareHref(benchmark)} description="Up to four published models side by side on one benchmark." />
    <div className="page-header arc-top">
      <h2 className="arc-h">Compare models</h2><Select value={benchmark} aria-label="Comparison benchmark" onValueChange={v => navigateInApp(compareHref(v))}>
        {Object.entries(arena.protocols).map(([id, proto]) => <option key={id} value={id}>{proto.label}</option>)}
      </Select>
      {entries.map((e) => (
        <span key={e.model.id} className="arc-pick" style={{ borderColor: tint(e.color, 40), background: tint(e.color, 8) }}>
          <FamilyMark model={e.model} family={families.get(e.model.family)} size={20} />
          <a href={arenaHref("model", { model: e.model.id, benchmark })}>{e.model.name}</a>
          <button type="button" className="icon-btn" aria-label={"Remove " + e.model.name} title={"Remove " + e.model.name} onClick={() => update(ids.filter((x) => x !== e.model.id))}>
            <Icon name="close" size={14} />
          </button>
        </span>
      ))}
      {/* A disabled Select shows no tooltip of its own, so the wrapper carries the reason at the four-model limit. */}
      <span title={ids.length >= MAX ? "Up to four models can be compared. Remove one to add another." : undefined}>
        <Select value="" onValueChange={(v) => v && update([...ids, v])} disabled={ids.length >= MAX} aria-label="Add model" className="arc-add">
          <option value="">Add model</option>
          {others.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </Select>
      </span>
      <span className="spacer" />
      <a className="btn ghost" href={routeHref("compare")} title="Your own checkpoints, scored on the Simulation Computer">Compare lab checkpoints</a>
      {/* Copies this view's absolute URL. Without a Clipboard API (insecure origin) the call is skipped: no copy, no toast. */}
      <button type="button" className="btn" onClick={() => navigator.clipboard?.writeText(new URL(compareHref(benchmark), location.href).href).then(() => toast({ tone: "success", title: "Link copied" }), () => toast({ tone: "danger", title: "Could not copy the link" }))}>
        <Icon name="link" size={16} />Copy link
      </button>
    </div></>
  );

  if (entries.length < 2)
    return (
      <>
        {header}
        <EmptyState icon="compare" title={entries.length ? "Add at least one more model" : "Pick models to compare"}>
          Choose two to four models with Add model. Published results, hardware fit and specifications appear side by side.
        </EmptyState>
      </>
    );

  const suites: Suite[] = protocol?.suites ?? [];
  // Arena ranks among every registry model with an eligible aggregate value, not only the selected ones.
  const { ranks, count } = referenceRanks(arena,benchmark);
  const sources = sourceById(arena);

  // Protocol banner, from the published values themselves.
  // `shared`: aggregate results on the reference protocol with verified evidence; `third`: those run by someone
  // other than the authors; `deviating`: results on another protocol, left out of every verdict; `missing`: models
  // with no aggregate result on this benchmark.
  const shared = entries.filter(e => eligible(e.summary));
  const third = shared.filter(e => e.summary?.third_party);
  const deviating = entries.filter(e => e.summary?.protocol === "deviation");
  const missing = entries.filter(e => !e.summary);
  // Every cited suite value of the selected checkpoints on this benchmark, for the review count and source health.
  const scores = entries.flatMap(e => [...(e.lib?.values() ?? [])]);
  const toCheck = scores.filter(needsReview).length;
  // Sources whose last pull failed or found a change, limited to those behind a value shown here. The page keeps
  // showing the saved values and links to the source on Sources.
  const problems = arena.sources.filter(s => (s.state === "unreachable" || s.state === "changed") && scores.some(p => p.source === s.id));

  // One verdict per suite, from rankable scores only.
  const rows = suites.map((s) => {
    const vals = entries.flatMap((e) => {
      const p = referenceScore(e, s);
      return p ? [{ name: e.checkpoint.name, value: p.value }] : [];
    });
    return { suite: s, verdict: verdict(vals,suiteUnit(s)) };
  });
  // A verdict names its leader by checkpoint name; its text takes that model's series color.
  const color = (name: string) => entries.find((e) => e.checkpoint.name === name)?.color;

  // Reading notes: each model that alone holds the best rankable score on one or more suites.
  const notes = entries.flatMap(e => {
    const wins = rows.filter(r => r.verdict.leader === e.checkpoint.name).map(r => r.suite.label);
    return wins.length ? [{c:e.color, h:e.checkpoint.name, t:"Highest reported score on " + list(wins) + "."}] : [];
  });
  // Specifications. `k` is the row head, `v` renders a model's cell and `text` is the plain value that
  // Only differences compares across models.
  const spec: { k: string; v: (e: Entry) => ReactNode; text: (e: Entry) => string }[] = [
    { k: "Parameters", v: (e) => <><span>{paramsText(e.model.params.value)}</span><Prov {...e.model.params} /></>, text: (e) => paramsText(e.model.params.value) },
    { k: "Inputs", v: (e) => <><InputIcons inputs={e.model.inputs} /><span className="label">{inputsText(e.model.inputs)}</span></>, text: (e) => inputsText(e.model.inputs) },
    { k: "Arms", v: (e) => armsText(e.model.arms), text: (e) => armsText(e.model.arms) },
    { k: "License", v: (e) => (e.model.open_weights === false ? "Weights not released · " : "") + (e.model.license ?? "Not stated"), text: (e) => String(e.model.open_weights) + e.model.license },
    { k: "Released", v: (e) => monthText(e.model.released), text: (e) => monthText(e.model.released) },
    {
      k: "Published source",
      v: (e) => {
        const p = e.summary;
        if (!p) return <span className="ar-muted">None</span>;
        const s = sources.get(p.source);
        return <a className="arp-src" href={p.evidence_url || s?.url} target="_blank" rel="noreferrer" title={s?.title}><SourceId id={p.source} /><span>{p.third_party ? "Third-party run" : "Self-reported"}</span></a>;
      },
      text: (e) => (e.summary?.source ?? "") + String(e.summary?.third_party),
    },
    { k: "Lab checkpoints", v: (e) => String(arena.checkpoints.filter((c) => c.base_model === e.model.id).length), text: (e) => String(arena.checkpoints.filter((c) => c.base_model === e.model.id).length) },
  ];
  // With Only differences on, a row stays when the models' plain values are not all equal.
  const specRows = spec.filter((r) => !onlyDiff || new Set(entries.map(r.text)).size > 1);
  // Both grids: a 140 px row head and at least 110 px per model; below that width they scroll in .table-scroll.
  const cols = { gridTemplateColumns: `minmax(140px, 1fr) repeat(${entries.length}, minmax(110px, 1fr))`, minWidth: 140 + entries.length * 110 };

  // A lower bound stated by the authors is uncertain above half the budget (fit() in arenaModel), so the footnote
  // says whose numbers they are.
  const memNotes = entries.flatMap((e) => {
    const stated = Object.values(e.model.memory).filter((m) => m?.kind === "stated" && m.bound === "min");
    return stated.length ? [`${e.model.name}: lower bounds stated by its authors (source ${stated[0]!.source}), so a fit near the limit is marked Unclear.`] : [];
  });

  return (
    <>
      {header}

      <section className="arc-banner" role="note">
        <Icon name="info" size={16} />
        <div>
          {shared.length > 0 && (
            <span><b>Reference protocol · {shared.length} of {entries.length} selected results</b>{" "}
              <span className="arp-muted">{protocol?.reference}</span></span>
          )}
          {shared.length < entries.length && <span className="arp-muted">
            Overview ranks reported scores. Compare ranks only verified reference results for this benchmark.
          </span>}
          {third.length > 0 && <span className="arp-muted">{third.map(e => `${e.checkpoint.name} was evaluated by a third party (source ${e.summary!.source}).`).join(" ")}</span>}
          {deviating.length > 0 && <span className="arp-muted">{deviating.map(e => `${e.checkpoint.name} uses another protocol and is excluded from the verdict. ${e.summary!.deviation ?? ""}`).join(" ")}</span>}
          {missing.length > 0 && <span className="arp-muted">{list(missing.map((e) => e.model.name))} {missing.length > 1 ? "have" : "has"} no published {protocol?.label} result.</span>}
          {toCheck > 0 && <span className="arp-warn">{toCheck} reported scores have changed or need evidence review.</span>}
          {problems.map(s => <span key={s.id} className="arc-source-state">
            <StateChip state={s.state} />
            <a href={arenaHref("sources", {tab: "all", source: s.id})}>Source {s.id} · {s.title}</a>
            <span>Showing saved scores. {s.note}</span>
          </span>)}
        </div>
      </section>

      {/* One card per model. Four cards narrow to 220 px so they still share a row on a wide window. */}
      <section className="arc-cards" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(${entries.length > 3 ? 220 : 260}px, 1fr))` }}>
        {entries.map((e) => {
          const p = e.summary;
          // The badge prefers the publisher's own rank on the aggregate value, then the arena rank (ties marked "=").
          const r = ranks.get(e.checkpoint.id);

          // The card shows the Simulation Computer modes only; the Hardware fit table below adds the Onboard Computer.
          const sim = HW_ROWS.filter((h) => h.computer === "simulation");
          return (
            <div key={e.model.id} className="card arc-card" style={{ background: `radial-gradient(420px 160px at 0% 0%, ${tint(e.color, 16)}, transparent 70%), var(--surface)` }}>
              <span className="arc-stripe" style={{ background: `linear-gradient(90deg, ${e.color}, transparent)` }} />
              <div className="arc-card-head">
                <FamilyMark model={e.model} family={families.get(e.model.family)} size={36} />
                <span className="arc-name"><a href={arenaHref("model", { model: e.model.id, benchmark })}>{e.model.name}</a><span className="label">{families.get(e.model.family)?.name} · {parameterSummary(e.model.params)}</span></span>
                <RankBadge rank={p?.official_rank ?? r?.rank} official={p?.official_rank != null} total={p?.official_rank ? p.ranked_entries : count} tied={!p?.official_rank && r?.tied} deviation={p?.deviation} />
              </div>
              {e.checkpoint.id !== e.model.id && <span className="label">Scores from <a href={arenaHref("model", {model: e.checkpoint.id, benchmark})}>{e.checkpoint.name}</a> · Specs for {e.model.name}</span>}
              <div className="arc-nums">
                <span><span className="label">{aggregate?.label ?? "Reported score"}</span>
                  <span className="mono arc-big" style={{ color: e.color }}>{p ? sourceScore(p.value,p.metric_unit ?? suiteUnit(aggregate)) : "—"}</span>
                  {p && (p.edition || p.checked_at) && <span className="label">{p.edition ? "Edition " + p.edition.slice(0, 10) : <>Evidence checked <Time at={p.checked_at || null} ago /></>}</span>}
                  {p && needsReview(p) && <span className="arp-warn label">Review source</span>}
                </span>
                <span><span className="label">Memory to run</span>
                  <span className="mono arc-big small">{memoryText(e.model.memory.inference)}</span>
                  <span className="label">bf16 inference</span>
                </span>
              </div>
              <span className="label">{budgetLabel(arena.computers.simulation)}</span>
              <div className="arp-chips">
                {sim.map((h) => {
                  // The chip names the mode briefly ("Inference", "LoRA", "Full"); its title has the budget and memory.
                  const f: Fit = fit(e.model.memory[h.key], arena.computers.simulation.gb);
                  return <span key={h.key} className={"ar-chip fit-" + f} title={budgetLabel(arena.computers.simulation) + " · " + h.label + " · " + memoryText(e.model.memory[h.key])}>{h.label.split(" ·")[0].replace(" fine-tune", "")}: {fitLabel[f]}</span>;
                })}
              </div>
            </div>
          );
        })}
      </section>

      <section className="card arp-card">
        <div className="arp-head wrap">
          <h2 className="h2">Suite by suite</h2>
          <Segmented label="Suite chart" value={heatmap ? "heatmap" : "points"}
            options={[["points", "Points"], ["heatmap", "Heatmap"]] as const}
            onChange={value => setParams({ plot: value === "heatmap" ? value : null })} />
          <span className="spacer" />
          {!heatmap && <span className="arc-legend label">{entries.map((e) => <span key={e.model.id}><i style={{ background: e.color }} />{e.checkpoint.name}</span>)}</span>}
        </div>
        {heatmap ? <SuiteHeatmap entries={entries} suites={suites} sources={sources} /> : <>
        <span className="label">Publisher ranks cover the full published board. Arena ranks cover verified reference checkpoints in the current model list. Each verdict compares only the selected reference scores. Open a point to inspect its source.</span>
        <div className="arc-plot-wrap">
          <div className="arc-plot">
            {rows.map(({ suite: s, verdict: v }) => (
              <div key={s.id} className={"arc-plot-row" + (s.id === "average" ? " avg" : "")}>
                <span className="arp-suite"><span>{s.label}</span><span className="label">{suiteUnit(s)} · {protocol?.label}</span></span>
                <span className="arp-track tall" style={{ height: entries.length * 24 }}>
                  {entries.map((e, i) => {
                    // Every cited value is plotted at its position on the 0–100 axis, one 24 px lane per model; only
                    // rankable values are filled, so another protocol or unverified evidence shows as a ring.
                    const p = e.lib?.get(s.id);
                    if (!p) return null;
                    const tip = `${e.checkpoint.name} · ${sourceScore(p.value,p.metric_unit ?? suiteUnit(s))}${p.deviation ? " · other protocol" : ""}${needsReview(p) ? " · review source" : ""}`;
                    return <a key={e.model.id} href={p.evidence_url || sources.get(p.source)?.url} target="_blank" rel="noreferrer"
                      className="arc-score-point" style={{ left: p.value + "%", top: i * 24, color: e.color }} title={tip} aria-label={tip + " · source " + p.source}>
                      <i style={{ backgroundColor: referenceScore(e, s) ? e.color : "var(--surface)" }} />
                    </a>;
                  })}
                </span>
                <span className="arc-verdict" style={{ color: v.leader ? color(v.leader) : undefined }}>{v.text}</span>
              </div>
            ))}
            <div className="arc-plot-row axis" aria-hidden="true">
              <span /><span className="arp-axis mono">{[0, 20, 40, 60, 80, 100].map((t) => <span key={t}>{t}</span>)}</span><span className="label">Reported score</span>
            </div>
          </div>
        </div>
        </>}
      </section>

      {/* Hardware fit: every reference budget mode (HW_ROWS) against registry memory figures, not live GPU availability. */}
      <section className="arp-two">
        <div className="card arp-table-card">
          <div className="arp-head pad"><h2 className="h2">Hardware fit</h2><span className="label">Memory needed for each reference budget</span></div>
          <div className="table-scroll">
            <div className="arc-grid" style={cols}>
              <span />
              {entries.map((e) => <span key={e.model.id} className="label arc-colhead"><i style={{ background: e.color }} />{e.model.name}</span>)}
              {HW_ROWS.map((h) => (
                <Cells key={h.computer + h.key} k={h.label} d={budgetLabel(arena.computers[h.computer])}>
                  {entries.map((e) => {
                    const m = e.model.memory[h.key];
                    return <span key={e.model.id} className="arc-cell"><span className="mono">{memoryText(m)}</span><FitChip fit={fit(m, arena.computers[h.computer].gb)} /></span>;
                  })}
                </Cells>
              ))}
            </div>
          </div>
          <p className="label arp-foot">
            {memNotes.join(" ")} {entries.some((e) => Object.values(e.model.memory).some((m) => m?.kind === "estimated")) && "Values marked ≈ are estimates from parameter count."}
          </p>
        </div>

        <div className="card arp-table-card">
          <div className="arp-head pad">
            <h2 className="h2">Specifications</h2>
            <span className="spacer" />
            <label className="arc-check"><input type="checkbox" checked={onlyDiff} onChange={(ev) => setOnlyDiff(ev.target.checked)} />Only differences</label>
          </div>
          <div className="table-scroll">
            <div className="arc-grid" style={cols}>
              <span />
              {entries.map((e) => <span key={e.model.id} className="label arc-colhead"><i style={{ background: e.color }} />{e.model.name}</span>)}
              {specRows.map((r) => (
                <Cells key={r.k} k={r.k}>{entries.map((e) => <span key={e.model.id} className="arc-cell">{r.v(e)}</span>)}</Cells>
              ))}
            </div>
          </div>
          {!specRows.length && <p className="arp-none">These models do not differ on any listed specification.</p>}
        </div>
      </section>

      {!!notes.length && <section className="card arp-card arc-notes">
        <div className="arp-head"><Icon name="info" size={16} /><h2 className="h2">Reading this comparison</h2><span className="label">Highest verified scores among selected models</span></div>
        {notes.map((n, i) => (
          <p key={i}><i style={{ background: n.c }} /><span><b>{n.h}</b> {n.t}</span></p>
        ))}
      </section>}
    </>
  );
}

/**
 * One row of the Hardware fit and Specifications grids: the row head `k` with an optional detail line `d` (the
 * budget), then the model cells passed as `children`. A fragment, so every cell is a direct item of the parent grid.
 */
function Cells({ k, d, children }: { k: string; d?: string; children: ReactNode }) {
  return (
    <>
      <span className="arc-rowhead"><span>{k}</span>{d && <span className="label">{d}</span>}</span>
      {children}
    </>
  );
}
