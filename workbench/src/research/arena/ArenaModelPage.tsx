// One model: published benchmark results with their sources, hardware fit and lab checkpoints built on it.
// Source: design/prototype/ArenaModel.dc.html.
import type { ReactNode } from "react";
import { Select } from "../../ui/Select";
import { navigateInApp } from "../../appNavigation";
import { EmptyState, Icon } from "../../ui";
import type { ArenaProps } from "./ArenaPage";
import ArenaNav from "./ArenaNav";
import type { Arena, LabResult, Memory, Model, Published } from "./arenaApi";
import {
  arenaHref, benchmarkId, aggregateSuite, sourceScore, suiteUnit, eligible, needsReview, familyById, fit, metricLabel, labValue, nativeStageHref, memoryText, paramsText, publishedIndex, rankWithTies, scoreColor, sourceById,

} from "./arenaModel";
import { FamilyMark, FitChip, InputIcons, MemoryBar, Prov, RankBadge, ScoreCell, SourceId } from "./parts";
import { runHref } from "./labResults";
import "./pages.css";

// ---- Helpers shared by the model, compare and sources pages ----

/** A capture time in seconds: relative within a day, then a date. */
export function when(at: number | null | undefined) {
  if (!at) return "—";
  const s = Date.now() / 1000 - at;
  if (s < 60) return "just now";
  if (s < 3600) return Math.round(s / 60) + " min ago";
  if (s < 86400) return Math.round(s / 3600) + " h ago";
  const d = new Date(at * 1000);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}) });
}
/** "2024-06" → "Jun 2024". */
export function monthText(released: string | null) {
  if (!released) return "Not stated";
  const [y, m] = released.split("-").map(Number);
  return m ? new Date(y, m - 1).toLocaleDateString("en-US", { month: "short", year: "numeric" }) : String(y);
}
export function armsText(arms: string | null) {
  if (!arms) return "Not stated";
  return arms === "single" ? "Single arm" : arms[0].toUpperCase() + arms.slice(1);
}
export function licenseText(m: Model) {
  return (m.open_weights == null ? "Weight availability not stated" : m.open_weights ? "Open weights" : "Weights not released") + (m.license ? " · " + m.license : "");
}
const inputNames = { language: "language", third_person: "third-person camera", wrist: "wrist camera", proprio: "proprioception" } as const;
export function inputsText(inputs: Model["inputs"]) {
  if (!inputs?.length) return "Not stated";
  const t = inputs.map((i) => inputNames[i]).join(", ");
  return t[0].toUpperCase() + t.slice(1);
}
export function referenceRanks(arena: Arena, benchmark: string) {
  const suite = aggregateSuite(arena.protocols[benchmark])?.id;
  const rows = [...publishedIndex(arena,benchmark)].flatMap(([id,cells]) => {
    const cell = cells.get(suite ?? "");
    return cell && eligible(cell) ? [{id,value:cell.value}] : [];
  });
  return { ranks: rankWithTies(rows), count: rows.length };
}
export function suiteLabel(arena: Arena, id: string) {
  return arena.lab_suites.find((s) => s.id === id)?.label ?? id;
}

export function statusText(p: Published, by = true) {
  if (p.status === "confirmed") return "Confirmed" + (by && p.confirmed_by ? " by " + p.confirmed_by : "") + (p.confirmed_at ? " · " + when(p.confirmed_at) : "");
  return p.status === "changed" ? "Source update awaiting review" : p.verification === "publisher_snapshot" ? "Verified publisher snapshot" : "Awaiting evidence review";
}
/** The two reference budgets cover different modes. */
export const HW_ROWS: { computer: keyof Arena["computers"]; key: keyof Model["memory"]; label: string }[] = [
  { computer: "simulation", key: "inference", label: "Inference · bf16" },
  { computer: "simulation", key: "lora", label: "LoRA fine-tune" },
  { computer: "simulation", key: "full", label: "Full fine-tune" },
  { computer: "onboard", key: "inference", label: "Inference · bf16" },
  { computer: "onboard", key: "int4", label: "Inference · 4-bit" },
];
export function provText(m: Memory) {
  if (!m) return "Not known";
  return m.kind === "stated" ? "Stated" + (m.source ? " · source " + m.source : "") + (m.bound === "min" ? " · lower bound" : "") : m.kind === "measured" ? "Measured" : "Estimated from parameters";
}

// ---- Page ----

export default function ArenaModelPage({ arena, refresh }: ArenaProps) {
  const id = new URLSearchParams(location.search).get("model") ?? "";
  const model = arena.models.find((m) => m.id === id);
  if (!model)
    return (
      <EmptyState icon="search" title="No model with this name in the arena" action={<a className="btn" href={arenaHref("board")}>Back to the arena</a>}>
        {id ? <>The link names “{id}”, which is not in the registry.</> : "The link does not name a model."}
      </EmptyState>
    );

  const family = familyById(arena).get(model.family);
  const sources = sourceById(arena);
  const requested = new URLSearchParams(location.search).get("benchmark");
  const benchmark = benchmarkId(arena, requested ?? arena.published.find(p => p.model === model.id)?.benchmark ?? null);
  const protocol = arena.protocols[benchmark];
  const suites = protocol?.suites ?? [];
  const aggregate = aggregateSuite(protocol);
  const published = publishedIndex(arena, benchmark).get(model.id);
  const avg = aggregate && published?.get(aggregate.id);
  const { ranks, count } = referenceRanks(arena, benchmark);
  const rank = ranks.get(model.id);
  const checkpoints = arena.checkpoints.filter((c) => c.base_model === model.id);
  const labRows = arena.lab.filter((r) => checkpoints.some((c) => c.id === r.checkpoint));
  const latest = [...labRows].sort((a,b) => (b.at ?? 0) - (a.at ?? 0))[0] ?? null;
  const color = family?.color ?? "#A5B1FF";
  const values = [...(published?.values() ?? [])];
  const otherReports = arena.published.filter(p => p.model === id && p.benchmark === benchmark && p.key !== published?.get(p.suite)?.key);
  const verified = values.filter(p => p.verification || p.status === "confirmed").length;
  const stageHref = nativeStageHref(model);
  const resource = model.resource_profile;
  const artifact = model.checkpoint_metadata;
  const mapped = (arena.imports ?? []).flatMap(board => board.rows.filter(row => row.model === model.id).map(row => ({board, row})));

  if (model.workspace_registration) return <>
    <ArenaNav arena={arena} refresh={refresh} active={null} description={family?.name ?? "Workspace models and algorithms"}
      crumbs={<><a href={arenaHref("matrix")}>← Overview</a><span aria-hidden="true">›</span><span>{model.name}</span></>} />
    <section className="card arp-card"><h1>{model.name}</h1><p>{model.summary}</p></section>
      {mapped.length > 0 ? <section className="card arp-card"><h2 className="h2">Workspace leaderboard results</h2>
        <div className="ab-scroll"><table className="data-table"><thead><tr><th>Leaderboard</th><th>Source entry</th><th>Metric</th><th>Value</th><th>Workspace rank</th></tr></thead>
          <tbody>{mapped.map(({board,row}) => <tr key={board.id}><td><a href={arenaHref("imports", {board:board.id})}>{board.label}</a></td>
            <td>{row.name}</td><td>{board.metric}</td><td>{sourceScore(row.value, board.unit)}</td><td>#{row.rank}/{board.total_rows ?? board.rows.length}</td></tr>)}</tbody>
        </table></div></section> : <p>No measured result is linked to this registration.</p>}
  </>;
  return (
    <>
      <ArenaNav arena={arena} refresh={refresh} active={null} description="One model: results, sources and what it needs to run." crumbs={<>
        <a href={arenaHref("matrix")}>← Overview</a>
        <span aria-hidden="true">›</span>
        <span className="arp-crumb-fam"><FamilyMark family={family} size={16} />{family?.name ?? "Unknown family"}</span>
        <span aria-hidden="true">›</span>
        <span aria-current="page" className="arp-crumb-here">{model.name}</span>
      </>} />

      <section className="card arp-hero" style={{ background: `radial-gradient(640px 240px at 0% 0%, ${color}24, transparent 70%), var(--surface)` }}>
        <div className="arp-hero-top">
          <FamilyMark model={model} family={family} size={64} />
          <div className="arp-hero-text">
            <div className="arp-title">
              <h1>{model.name}</h1>
              {model.hf_repo && (
                <a className="mono label" href={"https://huggingface.co/" + model.hf_repo} target="_blank" rel="noreferrer" title="Open the model card on Hugging Face">
                  {model.hf_repo}
                </a>
              )}
            </div>
            <span className="arp-summary">{model.summary}</span>
            <div className="arp-chips">
              <span className={"ar-chip" + (model.open_weights ? " fit-fits" : "")}>{licenseText(model)}</span>
              <span className="ar-chip">{armsText(model.arms)}</span>
              <span className="ar-chip">{model.released ? "Released " + monthText(model.released) : "Release date not stated"}</span>
              {checkpoints.length > 0 && <span className="ar-chip st-reading">Base of {checkpoints.length} lab checkpoint{checkpoints.length > 1 ? "s" : ""}</span>}
            </div>
          </div>
          <div className="arp-actions">
            {stageHref && (
              <a className="btn primary" href={stageHref!}><Icon name="play" size={16} />Fine-tune in the lab</a>
            )}
            <a className="btn" href={arenaHref("compare", { models: model.id, benchmark })} title="Open the comparison with this model; add others there"><Icon name="compare" size={16} />Compare</a>
            <a className="btn" href={arenaHref("sources")}>Sources</a>
          </div>
        </div>
        <div className="arp-stats">
          <Stat k={(protocol?.label ?? "Benchmark") + " · " + (aggregate?.label ?? "Published")} v={avg ? String(avg.value) : "—"} u={avg ? avg.metric_unit ?? suiteUnit(aggregate) : ""}
            d={!avg ? "No published value for this model" : avg.deviation ? "Other protocol · " + avg.deviation : avg.official_rank != null ? `Publisher rank ${avg.official_rank}${avg.ranked_entries ? " of " + avg.ranked_entries : ""}` : rank ? `Arena rank ${rank.tied ? "=" : ""}${rank.rank} of ${count}` : "Awaiting verified reference evidence"} />
          <Stat k="Latest lab measurement" v={latest ? labValue(latest.value, latest.unit) : "—"} u=""
            d={latest ? metricLabel(latest.metric) + " · " + suiteLabel(arena, latest.suite) : "No measured outcome"} accent={!!latest} />
          <Stat k="Parameters" v={paramsText(model.params.value)} u="" d={<Prov {...model.params} />} />
          <Stat k="Published values" v={values.length ? `${verified}/${values.length}` : "—"} u={values.length ? "verified" : ""}
            d={!values.length ? "None in the registry" : verified === values.length ? "Each score has versioned evidence" : "See missing evidence on Sources"} warn={verified < values.length} />
        </div>
      </section>



      <section className="arp-two">
        <div className="card arp-card">
          <div className="arp-head"><h2 className="h2">Model</h2><span className="label">Each value names where it came from</span></div>
          <Kv k="Organization" v={family?.name ?? "Unknown"} p={family?.logo_source ? <a href={family.logo_source} target="_blank" rel="noreferrer">Publisher</a> : <span className="ar-prov">Registry</span>} />
          {model.series && <Kv k="Series" v={model.series} p={<span className="ar-prov">Registry</span>}/>}
          {model.parent_model && <Kv k="Base release" v={<a href={arenaHref("model",{model:model.parent_model,benchmark})}>{arena.models.find(m => m.id === model.parent_model)?.name ?? model.parent_model}</a>} p={null}/>}
          {model.weights_url && <Kv k="Model weights" v={<a href={model.weights_url} target="_blank" rel="noreferrer">Publisher files ↗</a>} p={null}/>}
          <Kv k="Parameters" v={paramsText(model.params.value)} p={<Prov {...model.params} />} />
          <Kv k="Architecture" v={model.summary} p={<span className="ar-prov">Registry</span>} />
          <Kv k="Inputs" v={<><InputIcons inputs={model.inputs} /><span>{inputsText(model.inputs)}</span></>} p={<span className="ar-prov">Registry</span>} />
          <Kv k="Arms" v={armsText(model.arms)} p={<span className="ar-prov">Registry</span>} />
          <Kv k="Weights and license" v={licenseText(model)} p={<span className="ar-prov">Registry</span>} />
          <Kv k="Released" v={monthText(model.released)} p={<span className="ar-prov">Registry</span>} />
          {artifact && <>
            <Kv k="Publisher checkpoint" v={<a href={artifact.url} target="_blank" rel="noreferrer">{artifact.label} ↗</a>} p={<span className="ar-prov">{artifact.format}</span>}/>
            <Kv k="Weight files" v={(artifact.bytes/1e9).toFixed(2) + " GB · " + artifact.file_count + " files"} p={<span className="ar-prov" title={artifact.revision}>Revision {artifact.revision.slice(0,10)}</span>}/>
            {artifact.parameter_count != null && <Kv k="Tensor inventory" v={artifact.parameter_count.toLocaleString("en-US") + " parameters"} p={<span className="ar-prov">Checkpoint</span>}/>}
          </>}
          {model.checkpoints?.length ? (
            <Kv k="Published checkpoints" v={
              <span className="arp-ckpts">
                {model.checkpoints.map((c) => <a key={c} className="mono" href={"https://huggingface.co/" + c} target="_blank" rel="noreferrer">{c}</a>)}
              </span>} p={<span className="ar-prov">Registry</span>} />
          ) : null}
        </div>

        <div className="card arp-card arp-hw">
          <div className="arp-head"><h2 className="h2">Hardware fit</h2><span className="label">Reference memory budgets for inference and training</span></div>
          {(Object.keys(arena.computers) as (keyof Arena["computers"])[]).map((c) => (
            <div key={c} className="arp-hw-group">
              <div className="arp-hw-name"><Icon name={c === "simulation" ? "chip" : "memory"} size={16} /><b>{arena.computers[c].label}</b><span className="mono label">{arena.computers[c].card} · {arena.computers[c].capacity_gib} GiB</span></div>
              {HW_ROWS.filter((r) => r.computer === c).map((r) => {
                const mem = model.memory[r.key];
                return (
                  <div key={r.key} className="arp-hw-row">
                    <span className="arp-hw-k"><span>{r.label}</span><span className="label">{provText(mem)}</span></span>
                    <MemoryBar need={mem?.gb ?? null} capacity={arena.computers[c].gb} label={memoryText(mem)} />
                    <FitChip fit={fit(mem, arena.computers[c].gb)} />
                  </div>
                );
              })}
            </div>
          ))}
          <span className="label">Bars show memory capacity only. A published lower bound or parameter estimate does not establish runtime compatibility.</span>
        </div>
      </section>

      {resource && <section className="card arp-card">
        <div className="arp-head"><h2 className="h2">Training and model files</h2>{resource.source_url && <a href={resource.source_url} target="_blank" rel="noreferrer">Official code ↗</a>}</div>
        <div className="arp-chips">{resource.weights.map(w => <a key={w.id} className="ar-chip" href={w.url} target="_blank" rel="noreferrer">{w.label} ↗</a>)}</div>
        {resource.artifact_bytes != null && <p className="label">All native training assets · {(resource.artifact_bytes/1e9).toFixed(2)} GB on disk</p>}
        {resource.modes.length ? <div className="ab-scroll"><table className="data-table"><thead><tr><th>Training mode</th><th>GPU count</th><th>GPU memory floor</th><th>Guidance</th></tr></thead>
          <tbody>{resource.modes.map(mode => <tr key={mode.stage + mode.variant}><td>{mode.stage === "pretrain" ? "Pre-training" : "Fine-tuning"}{mode.variant ? " · " + mode.variant : ""}</td>
            <td>≥ {mode.min_gpus}</td><td>{mode.min_total_memory_gib != null ? mode.min_total_memory_gib + " GiB total" : "Unspecified"}{mode.min_memory_gib_per_gpu ? " · " + mode.min_memory_gib_per_gpu + " GiB/card" : ""}</td>
            <td>{mode.guidance}{mode.source_url && <> · <a href={mode.source_url} target="_blank" rel="noreferrer">Source</a></>}</td></tr>)}</tbody></table></div> : <p className="label">{resource.notes || "No native training recipe registered."}</p>}
      </section>}

      <section className="card arp-table-card">
        <div className="arp-head pad"><h2 className="h2">Published results</h2><Select aria-label="Published benchmark" value={benchmark} onValueChange={v => navigateInApp(arenaHref("model",{model:id, benchmark:v}))}>{Object.entries(arena.protocols).map(([k,proto])=><option key={k} value={k}>{proto.label}</option>)}</Select><span className="label">{protocol?.reference}</span></div>
        {!values.length ? (
          <p className="arp-none">No published {protocol?.label} score for this model.</p>
        ) : (
          <div className="table-scroll">
            <div className="arp-res" role="table" aria-label="Published results">
              <div className="arp-res-row head label" role="row">
                <span role="columnheader">Suite</span><span role="columnheader">Score (0–100)</span><span role="columnheader">Published</span>
                <span role="columnheader">Source</span><span role="columnheader">Status</span><span role="columnheader">Protocol</span>
              </div>
              {suites.map((s) => {
                const p = published?.get(s.id);
                const src = p ? sources.get(p.source) : undefined;
                return (
                  <div key={s.id} className={"arp-res-row" + (s.id === "average" ? " avg" : "")} role="row">
                    <span role="cell" className="arp-suite"><span>{s.label} · {suiteUnit(s)}</span><span className="label">{p?.episodes ? p.episodes.toLocaleString("en-US") + " reported episodes" : "Reported score"}</span></span>
                    <span role="cell" className="arp-track">{p ? <Dot value={p.value} ci={null} lo={0} title={s.label + " · " + sourceScore(p.value,p.metric_unit ?? suiteUnit(s))} /> : null}</span>
                    <span role="cell">
                      <ScoreCell value={p?.value} marks={{ pending: !!p && needsReview(p), thirdParty: p?.third_party, deviation: p?.deviation,
                        title: p ? statusText(p) : "No published value" }} />
                    </span>
                    <span role="cell">
                      {src ? (
                        <div className="ar-citation"><a className="arp-src" href={p?.evidence_url || src.url} target="_blank" rel="noreferrer" title={src.title}><SourceId id={src.id} /><span>{p?.locator || hostOf(src.url)}</span></a>
                          {p && <details><summary>Evidence</summary><dl>
                            <dt>Reported model</dt><dd>{p.reported_model || model.name}</dd>
                            <dt>Score</dt><dd>{sourceScore(p.value,p.metric_unit ?? suiteUnit(s))}{p.successes != null && p.episodes ? " · " + p.successes + " / " + p.episodes : ""}</dd>
                            {p.edition && <><dt>Leaderboard edition</dt><dd>{p.edition}</dd></>}
                            {p.contributor && <><dt>Contributor</dt><dd>{p.contributor}</dd></>}
                            {p.artifact_url && <><dt>Publisher artifact</dt><dd><a href={p.artifact_url} target="_blank" rel="noreferrer">Open source data ↗</a></dd></>}
                            {p.protocol_note && <><dt>Evaluation</dt><dd>{p.protocol_note}</dd></>}
                            {p.source_revision && <><dt>Revision</dt><dd>{p.source_revision}</dd></>}
                            {p.source_sha256 && <><dt>Source SHA-256</dt><dd className="mono">{p.source_sha256}</dd></>}
                            {p.checked_at && <><dt>Checked</dt><dd>{new Date(p.checked_at * 1000).toLocaleString()}</dd></>}
                          </dl></details>}</div>
                      ) : p ? <SourceId id={p.source} /> : <span className="ar-muted">—</span>}
                    </span>
                    <span role="cell" className={p && needsReview(p) ? "arp-warn" : "arp-muted"}>{p ? statusText(p) : "—"}</span>
                    <span role="cell">
                      {!p ? <span className="ar-muted">—</span> : p.deviation ? <span className="arp-warn" title={p.deviation}>≠ {p.deviation}</span>
                        : p.third_party ? <span className="ar-chip" title="Run by someone other than the model's authors">Reference · third-party run</span>
                        : <span className="ar-chip fit-fits">Reference</span>}
                    </span>
                  </div>
                );
              })}
              <div className="arp-res-row axis" aria-hidden="true"><span /><span className="arp-axis mono">{[0, 20, 40, 60, 80, 100].map((v) => <span key={v}>{v}</span>)}</span></div>
            </div>
          </div>
        )}
      </section>

      {!!otherReports.length && <section className="card arp-table-card">
        <div className="arp-head pad"><h2 className="h2">Additional published reports</h2></div>
        <div className="table-scroll"><table className="data-table"><thead><tr><th>Suite</th><th>Score</th><th>Protocol</th><th>Source</th></tr></thead>
          <tbody>{otherReports.map(r => <tr key={r.key}><td>{suites.find(s=>s.id===r.suite)?.label || r.suite}</td><td>{sourceScore(r.value,r.metric_unit ?? suiteUnit(suites.find(s => s.id === r.suite)))}</td><td>{r.deviation || r.protocol}</td>
            <td><a href={r.evidence_url || sources.get(r.source)?.url} target="_blank" rel="noreferrer">{r.locator || sources.get(r.source)?.title || r.source}</a></td></tr>)}</tbody></table></div>
      </section>}

      <section className="card arp-table-card">
        <div className="arp-head pad">
          <h2 className="h2">In the lab</h2>
          <span className="label">Checkpoints built on {model.name}, on lab benchmark suites. These are not the published reference protocol, so they are not compared with the values above.</span>
        </div>
        {!checkpoints.length ? (
          <p className="arp-none">
            No lab checkpoint is built on this model yet.
            {stageHref && <> <a href={stageHref!}>Fine-tune it in the lab</a>.</>}
          </p>
        ) : (
          checkpoints.map((c) => {
            const rows = labRows.filter((r) => r.checkpoint === c.id);
            return (
              <div key={c.id} className="arp-lab">
                <div className="arp-lab-head">
                  <Icon name="checkpoint" size={16} />
                  <span className="arp-lab-name"><b>{c.label}</b><span className="mono label" title={c.id}>{c.id}</span></span>
                  <span className="label">{c.created_at ? "Trained " + when(c.created_at) : ""}</span>
                </div>
                {!!c.compatible_suites?.length && <a className="arp-link" href={arenaHref("board",{tab:"lab:" + c.compatible_suites[0], checkpoint:c.id})}>Open local benchmark</a>}
                {!rows.length ? <p className="arp-none">No benchmark result for this checkpoint yet.</p> : (
                  <div className="table-scroll">
                    <div className="arp-lab-rows">
                      {rows.map((r) => {
                        return (
                          <div key={r.run_id} className="arp-lab-row">
                            <span className="arp-suite"><span>{suiteLabel(arena, r.suite)}</span><span className="label">Lab suite · {r.suite_kind ?? "benchmark"}</span></span>
                            {r.unit && r.unit !== "%" ? <span className="mono">{labValue(r.value,r.unit)}</span> : <ScoreCell value={r.value} marks={{ours:true, title:metricLabel(r.metric) + " · " + r.value + "%"}}/>}
                            <span className="mono label">{metricLabel(r.metric)} · {r.metric !== "success_rate" ? (r.samples ?? "—") + " samples" : (r.episodes ?? "—") + " episodes"}</span>
                            <span className="label">{when(r.at)}</span>
                            <a className="arp-link" href={runHref(r.run_id)}>Open run <Icon name="right" size={14} /></a>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </>
  );
}

function hostOf(url: string) {
  try {
    const u = new URL(url);
    return u.host + u.pathname.replace(/\/$/, "");
  } catch {
    return url;
  }
}

function Stat({ k, v, u, d, accent, warn }: { k: string; v: string; u: string; d: ReactNode; accent?: boolean; warn?: boolean }) {
  return (
    <div className="arp-stat">
      <span className="label">{k}</span>
      <span className="arp-stat-v"><span className={"mono" + (accent ? " accent" : warn ? " warn" : "")}>{v}</span><span className="mono label">{u}</span></span>
      <span className="label arp-stat-d">{d}</span>
    </div>
  );
}

function Kv({ k, v, p }: { k: string; v: ReactNode; p: ReactNode }) {
  return (
    <div className="arp-kv">
      <span className="label">{k}</span>
      <span className="arp-kv-v">{v}</span>
      {p}
    </div>
  );
}

/** A value with its 95% interval on an axis from `lo` to 100. Values below the axis sit at its left edge with an arrow. */
export function Dot({ value, ci, lo, color, hollow, title, top }: { value: number; ci: number | null; lo: number; color?: string; hollow?: boolean; title?: string; top?: number }) {
  const x = (v: number) => Math.min(100, Math.max(0, ((v - lo) / (100 - lo)) * 100));
  const c = color ?? scoreColor(value);
  const below = value < lo;
  return (
    <span className="arp-dotrow" style={top == null ? undefined : { top, transform: "none" }}>
      {ci != null && <i className="arp-whisker" style={{ left: x(value - ci) + "%", width: x(value + ci) - x(value - ci) + "%", background: c }} />}
      {below ? (
        <b className="arp-below" style={{ color: c }} title={title}>◂</b>
      ) : (
        <i className="arp-dot" title={title} style={{ left: x(value) + "%", borderColor: c, background: hollow ? "var(--surface)" : c }} />
      )}
    </span>
  );
}
