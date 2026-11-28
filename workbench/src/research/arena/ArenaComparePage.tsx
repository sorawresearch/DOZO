// Two to four models side by side on published benchmark results, hardware fit and specifications.
// Source: design/prototype/ArenaCompare.dc.html.
import { navigateInApp } from "../../appNavigation";
import { useState, type ReactNode } from "react";
import { EmptyState, Icon, useToast } from "../../ui";
import { Select } from "../../ui/Select";
import type { ArenaProps } from "./ArenaPage";
import ArenaNav, { comparePicks, setComparePicks } from "./ArenaNav";
import type { Model, Published, Suite } from "./arenaApi";
import {
  aggregateSuite, sourceScore, suiteUnit, eligible, needsReview, benchmarkId, arenaHref, arenaParams, familyById, fit, fitLabel, memoryText, paramsText, publishedIndex, setArenaParams, sourceById, type Fit,
} from "./arenaModel";
import { FamilyMark, FitChip, InputIcons, Prov, RankBadge, SourceId } from "./parts";
import { HW_ROWS, armsText, inputsText, monthText, referenceRanks } from "./ArenaModelPage";
import "./pages.css";

const MAX = 4;
// When two selected models share a family colour, later ones take the next unused series colour.
const SPARE = ["#6FB1D6", "#6FC2B2", "#E090A8", "#A5B1FF", "#D8C07E", "#E39A72"];

type Entry = { model: Model; color: string; lib: Map<string, Published> | undefined };
type Verdict = { text: string; leader: string | null; behind: string[]; tied: string[] };

export function verdict(vals: { name: string; value: number }[], unit = "%"): Verdict {
  if (!vals.length) return {text:"No verified reference scores", leader:null, behind:[], tied:[]};
  if (vals.length === 1) return {text:"Only " + vals[0].name + " has a rankable score", leader:null, behind:[], tied:[]};
  const best = Math.max(...vals.map(v => v.value));
  const leaders = vals.filter(v => v.value === best).map(v => v.name);
  return {text:leaders.join(" and ") + (leaders.length > 1 ? " tied" : " leads") + " · " + sourceScore(best,unit),
    leader:leaders.length === 1 ? leaders[0] : null, behind:vals.filter(v => v.value < best).map(v => v.name), tied:leaders.length > 1 ? leaders : []};
}

const list = (names: string[]) => (names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names[names.length - 1]);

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
  const update = (next: string[]) => {
    setIds(next);
    setArenaParams({ models: next.join(",") });
    setComparePicks(next);
  };
  const families = familyById(arena);
  const benchmark = benchmarkId(arena, arenaParams().get("benchmark"));
  const protocol = arena.protocols[benchmark];
  const aggregate = aggregateSuite(protocol);
  const index = publishedIndex(arena, benchmark);
  const used = new Set<string>();
  const entries: Entry[] = ids.map((id) => {
    const model = arena.models.find((m) => m.id === id)!;
    let color = families.get(model.family)?.color ?? SPARE[0];
    if (used.has(color.toUpperCase())) color = SPARE.find((c) => !used.has(c.toUpperCase())) ?? color;
    used.add(color.toUpperCase());
    return { model, color, lib: index.get(id) };
  });
  const others = arena.models.filter((m) => !ids.includes(m.id));

  const header = (
    <><ArenaNav arena={arena} refresh={refresh} active="compare" description="Two to four models side by side on one benchmark." />
    <div className="page-header arc-top">
      <h2 className="arc-h">Compare</h2><Select value={benchmark} aria-label="Comparison benchmark" onValueChange={v => navigateInApp(arenaHref("compare", {models: ids.join(","), benchmark:v}))}>
        {Object.entries(arena.protocols).map(([id, proto]) => <option key={id} value={id}>{proto.label}</option>)}
      </Select>
      {entries.map((e) => (
        <span key={e.model.id} className="arc-pick" style={{ borderColor: e.color + "66", background: e.color + "14" }}>
          <FamilyMark model={e.model} family={families.get(e.model.family)} size={20} />
          <a href={arenaHref("model", { model: e.model.id, benchmark })}>{e.model.name}</a>
          <button type="button" className="icon-btn" aria-label={"Remove " + e.model.name} title={"Remove " + e.model.name} onClick={() => update(ids.filter((x) => x !== e.model.id))}>
            <Icon name="close" size={14} />
          </button>
        </span>
      ))}
      <span title={ids.length >= MAX ? "Up to four models can be compared. Remove one to add another." : undefined}>
        <Select value="" onValueChange={(v) => v && update([...ids, v])} disabled={ids.length >= MAX} aria-label="Add model" className="arc-add">
          <option value="">Add model</option>
          {others.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </Select>
      </span>
      <span className="spacer" />
      <button type="button" className="btn" onClick={() => navigator.clipboard?.writeText(location.href).then(() => toast({ tone: "success", title: "Link copied" }), () => toast({ tone: "danger", title: "Could not copy the link" }))}>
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
  const { ranks } = referenceRanks(arena,benchmark);
  const sources = sourceById(arena);
  const head = (e: Entry) => e.lib?.get(aggregate?.id ?? "");
  const comparable = (e: Entry) => eligible(head(e));

  // Protocol banner, from the published values themselves.
  const shared = entries.filter((e) => comparable(e));
  const third = entries.filter((e) => comparable(e) && head(e)!.third_party);
  const deviating = entries.filter((e) => head(e)?.protocol === "deviation");
  const missing = entries.filter((e) => !head(e));
  const toCheck = entries.reduce((n, e) => n + [...(e.lib?.values() ?? [])].filter(needsReview).length, 0);

  const rows = suites.map((s) => {
    const vals = entries.flatMap((e) => {
      const p = e.lib?.get(s.id);
      return p && eligible(p) ? [{ name: e.model.name, value: p.value }] : [];
    });
    return { suite: s, verdict: verdict(vals,suiteUnit(s)) };
  });
  const color = (name: string) => entries.find((e) => e.model.name === name)?.color;

  const notes = entries.flatMap(e => {
    const wins = rows.filter(r => r.verdict.leader === e.model.name).map(r => r.suite.label);
    return wins.length ? [{c:e.color, h:e.model.name, t:"Highest reported score on " + list(wins) + "."}] : [];
  });
  // Specifications
  const spec: { k: string; v: (e: Entry) => ReactNode; text: (e: Entry) => string }[] = [
    { k: "Parameters", v: (e) => <><span>{paramsText(e.model.params.value)}</span><Prov {...e.model.params} /></>, text: (e) => paramsText(e.model.params.value) },
    { k: "Inputs", v: (e) => <><InputIcons inputs={e.model.inputs} /><span className="label">{inputsText(e.model.inputs)}</span></>, text: (e) => inputsText(e.model.inputs) },
    { k: "Arms", v: (e) => armsText(e.model.arms), text: (e) => armsText(e.model.arms) },
    { k: "License", v: (e) => (e.model.open_weights === false ? "Weights not released · " : "") + (e.model.license ?? "Not stated"), text: (e) => String(e.model.open_weights) + e.model.license },
    { k: "Released", v: (e) => monthText(e.model.released), text: (e) => monthText(e.model.released) },
    {
      k: "Published source",
      v: (e) => {
        const p = head(e);
        if (!p) return <span className="ar-muted">None</span>;
        const s = sources.get(p.source);
        return <a className="arp-src" href={p.evidence_url || s?.url} target="_blank" rel="noreferrer" title={s?.title}><SourceId id={p.source} /><span>{p.third_party ? "Third-party run" : "Self-reported"}</span></a>;
      },
      text: (e) => (head(e)?.source ?? "") + String(head(e)?.third_party),
    },
    { k: "Lab checkpoints", v: (e) => String(arena.checkpoints.filter((c) => c.base_model === e.model.id).length), text: (e) => String(arena.checkpoints.filter((c) => c.base_model === e.model.id).length) },
  ];
  const specRows = spec.filter((r) => !onlyDiff || new Set(entries.map(r.text)).size > 1);
  const cols = { gridTemplateColumns: `minmax(140px, 1fr) repeat(${entries.length}, minmax(110px, 1fr))`, minWidth: 140 + entries.length * 110 };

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
            <span><b>{shared.length === entries.length ? "Same protocol for all " + entries.length + ":" : `${list(shared.map((e) => e.model.name))} share the reference protocol:`}</b>{" "}
              <span className="arp-muted">{protocol?.reference}.</span></span>
          )}
          {third.length > 0 && <span className="arp-muted">{third.map((e) => `${e.model.name}'s published numbers are a third-party run (source ${head(e)!.source}).`).join(" ")}</span>}
          {deviating.length > 0 && <span className="arp-muted">{deviating.map((e) => `${e.model.name} is not compared on rank: ${head(e)!.deviation}.`).join(" ")}</span>}
          {missing.length > 0 && <span className="arp-muted">{list(missing.map((e) => e.model.name))} {missing.length > 1 ? "have" : "has"} no published {protocol?.label} result.</span>}
          {toCheck > 0 && <span className="arp-warn">{toCheck} reported scores have changed or need evidence review.</span>}
        </div>
      </section>

      <section className="arc-cards" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(${entries.length > 3 ? 220 : 260}px, 1fr))` }}>
        {entries.map((e) => {
          const p = e.lib?.get(aggregate?.id ?? "");
          const r = ranks.get(e.model.id);

          const sim = HW_ROWS.filter((h) => h.computer === "simulation");
          return (
            <div key={e.model.id} className="card arc-card" style={{ background: `radial-gradient(420px 160px at 0% 0%, ${e.color}29, transparent 70%), var(--surface)` }}>
              <span className="arc-stripe" style={{ background: `linear-gradient(90deg, ${e.color}, ${e.color}00)` }} />
              <div className="arc-card-head">
                <FamilyMark model={e.model} family={families.get(e.model.family)} size={36} />
                <span className="arc-name"><a href={arenaHref("model", { model: e.model.id, benchmark })}>{e.model.name}</a><span className="label">{families.get(e.model.family)?.name} · {paramsText(e.model.params.value)}</span></span>
                <RankBadge rank={p?.official_rank ?? r?.rank} official={p?.official_rank != null} total={p?.ranked_entries} tied={!p?.official_rank && r?.tied} deviation={p?.deviation} />
              </div>
              <div className="arc-nums">
                <span><span className="label">{aggregate?.label ?? "Reported score"}</span>
                  <span className="mono arc-big" style={{ color: e.color }}>{p ? sourceScore(p.value,p.metric_unit ?? suiteUnit(aggregate)) : "—"}</span>
                  {p && needsReview(p) && <span className="arp-warn label">Review source</span>}
                </span>
                <span><span className="label">Memory to run</span>
                  <span className="mono arc-big small">{memoryText(e.model.memory.inference)}</span>
                  <span className="label">bf16 inference</span>
                </span>
              </div>
              <div className="arp-chips">
                {sim.map((h) => {
                  const f: Fit = fit(e.model.memory[h.key], arena.computers.simulation.gb);
                  return <span key={h.key} className={"ar-chip fit-" + f} title={arena.computers.simulation.label + " · " + h.label + ": " + memoryText(e.model.memory[h.key])}>{h.label.split(" ·")[0].replace(" fine-tune", "")}: {fitLabel[f]}</span>;
                })}
              </div>
            </div>
          );
        })}
      </section>

      <section className="card arp-card">
        <div className="arp-head wrap">
          <h2 className="h2">Suite by suite</h2>
          <span className="spacer" />
          <span className="arc-legend label">{entries.map((e) => <span key={e.model.id}><i style={{ background: e.color }} />{e.model.name}</span>)}</span>
        </div>
        <span className="label">Scores use a 0–100 axis. Units are shown for each suite. Rankings use verified reference scores. Open a point to inspect its source.</span>
        <div className="table-scroll">
          <div className="arc-plot">
            {rows.map(({ suite: s, verdict: v }) => (
              <div key={s.id} className={"arc-plot-row" + (s.id === "average" ? " avg" : "")}>
                <span className="arp-suite"><span>{s.label}</span><span className="label">{suiteUnit(s)} · {protocol?.label}</span></span>
                <span className="arp-track tall" style={{ height: entries.length * 24 }}>
                  {entries.map((e, i) => {
                    const p = e.lib?.get(s.id);
                    if (!p) return null;
                    const tip = `${e.model.name} · ${sourceScore(p.value,p.metric_unit ?? suiteUnit(s))}${p.deviation ? " · other protocol" : ""}${needsReview(p) ? " · review source" : ""}`;
                    return <a key={e.model.id} href={p.evidence_url || sources.get(p.source)?.url} target="_blank" rel="noreferrer"
                      className="arc-score-point" style={{ left: p.value + "%", top: i * 24, color: e.color }} title={tip} aria-label={tip + " · source " + p.source}>
                      <i style={{ backgroundColor: eligible(p) ? e.color : "var(--surface)" }} />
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
      </section>

      <section className="arp-two">
        <div className="card arp-table-card">
          <div className="arp-head pad"><h2 className="h2">Hardware fit</h2><span className="label">Memory needed · fit on each computer</span></div>
          <div className="table-scroll">
            <div className="arc-grid" style={cols}>
              <span />
              {entries.map((e) => <span key={e.model.id} className="label arc-colhead"><i style={{ background: e.color }} />{e.model.name}</span>)}
              {HW_ROWS.map((h) => (
                <Cells key={h.computer + h.key} k={h.label} d={arena.computers[h.computer].label + " · " + arena.computers[h.computer].capacity_gib + " GiB"}>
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

function Cells({ k, d, children }: { k: string; d?: string; children: ReactNode }) {
  return (
    <>
      <span className="arc-rowhead"><span>{k}</span>{d && <span className="label">{d}</span>}</span>
      {children}
    </>
  );
}
