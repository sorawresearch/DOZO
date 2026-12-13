// Model arena → one model (?view=model&model=<id>&benchmark=<protocol>): published results on one benchmark with
// their sources and evidence, other reports, hardware fit against the reference memory budgets, native training
// resources, and the lab checkpoints built on the model with their measured runs. It reads the /api/arena snapshot
// that ArenaPage requests with ?models=<id>, so the model is present even in the tracked model list; nothing here
// writes. The operator switches the benchmark, opens sources and runs, starts a comparison or the Training page's
// foundation stage. A workspace registration (a model or algorithm registered in this workspace) shows only its
// summary and the imported leaderboard rows mapped to it.
// The helpers below are also used by the Compare view. Source: design/prototype/ArenaModel.dc.html.
import type { ReactNode } from "react";
import { Select } from "../../ui/Select";
import { navigateInApp } from "../../appNavigation";
import { EmptyState, Icon, Time, formatAgo } from "../../ui";
import type { ArenaProps } from "./ArenaPage";
import ArenaNav from "./ArenaNav";
import type { Arena, LabResult, Memory, Model, Published } from "./arenaApi";
import {
  arenaHref, benchmarkId, aggregateSuite, sourceScore, suiteUnit, eligible, needsReview, familyById, fit, metricLabel, labValue, nativeStageHref, memoryText, paramsText, publishedIndex, rankWithTies, scoreColor, sourceById,

} from "./arenaModel";
import { ChartMark } from "../ChartReading";
import { FamilyMark, FitChip, InputIcons, MemoryBar, Prov, RankBadge, ScoreCell, SourceId } from "./parts";
import { runHref } from "./labResults";
import "./pages.css";

// ---- Helpers shared by the model and compare pages ----

/** A registry release month as words: "2024-06" → "Jun 2024". A bare year stays as it is; null is "Not stated". */
export function monthText(released: string | null) {
  if (!released) return "Not stated";
  const [y, m] = released.split("-").map(Number);
  return m ? new Date(y, m - 1).toLocaleDateString("en-US", { month: "short", year: "numeric" }) : String(y);
}
/** The registry's arm configuration: "single" reads "Single arm", any other value is shown capitalized; null is "Not stated". */
export function armsText(arms: string | null) {
  if (!arms) return "Not stated";
  return arms === "single" ? "Single arm" : arms[0].toUpperCase() + arms.slice(1);
}
/** Weight availability and license on one line, such as "Open weights · Apache-2.0". Unknown availability says so. */
export function licenseText(m: Model) {
  return (m.open_weights == null ? "Weight availability not stated" : m.open_weights ? "Open weights" : "Weights not released") + (m.license ? " · " + m.license : "");
}
/** Lowercase names of the inputs a model can state, in the order inputsText lists them. */
const inputNames = { language: "language", third_person: "third-person camera", wrist: "wrist camera", proprio: "proprioception" } as const;
/** The model's inputs as one sentence-case list, such as "Language, wrist camera"; empty or null is "Not stated". */
export function inputsText(inputs: Model["inputs"]) {
  if (!inputs?.length) return "Not stated";
  const t = inputs.map((i) => inputNames[i]).join(", ");
  return t[0].toUpperCase() + t.slice(1);
}
/**
 * Arena ranks on a benchmark's aggregate suite. Only models whose primary citation there is eligible (reference
 * protocol with confirmed or verified evidence) take part; equal values share a rank (rankWithTies, higher is better).
 * @returns `ranks` by model ID and `count`, the number of ranked models, for "rank n of count".
 */
export function referenceRanks(arena: Arena, benchmark: string) {
  const suite = aggregateSuite(arena.protocols[benchmark])?.id;
  const rows = [...publishedIndex(arena,benchmark)].flatMap(([id,cells]) => {
    const cell = cells.get(suite ?? "");
    return cell && eligible(cell) ? [{id,value:cell.value}] : [];
  });
  return { ranks: rankWithTies(rows), count: rows.length };
}
/** The label of a lab benchmark suite, or its ID when the arena does not list the suite. */
export function suiteLabel(arena: Arena, id: string) {
  return arena.lab_suites.find((s) => s.id === id)?.label ?? id;
}

/**
 * One line on a published value's review state: "Confirmed by <reviewer> · <recency>" once confirmed (`by` false
 * leaves out the reviewer), "Source update awaiting review" when a pull found a different value, "Verified publisher
 * snapshot" for snapshot evidence, otherwise "Awaiting evidence review". The recency comes from formatAgo, which
 * gives a date in the Settings → Time zone once the confirmation is more than a week old.
 */
export function statusText(p: Published, by = true) {
  if (p.status === "confirmed") return "Confirmed" + (by && p.confirmed_by ? " by " + p.confirmed_by : "") + (p.confirmed_at ? " · " + formatAgo(p.confirmed_at) : "");
  return p.status === "changed" ? "Source update awaiting review" : p.verification === "publisher_snapshot" ? "Verified publisher snapshot" : "Awaiting evidence review";
}
/**
 * Hardware fit rows in display order. The two reference budgets cover different modes: the Simulation Computer
 * budget is checked for bf16 inference, LoRA and full fine-tuning, the Onboard Computer budget for bf16 and 4-bit
 * inference. `computer` names the budget in arena.computers and `key` the model's memory figure.
 */
export const HW_ROWS: { computer: keyof Arena["computers"]; key: keyof Model["memory"]; label: string }[] = [
  { computer: "simulation", key: "inference", label: "Inference · bf16" },
  { computer: "simulation", key: "lora", label: "LoRA fine-tune" },
  { computer: "simulation", key: "full", label: "Full fine-tune" },
  { computer: "onboard", key: "inference", label: "Inference · bf16" },
  { computer: "onboard", key: "int4", label: "Inference · 4-bit" },
];
/** Where a memory figure comes from: stated by a source (marked as a lower bound when it is one), measured, or estimated from the parameter count. */
export function provText(m: Memory) {
  if (!m) return "Not known";
  return m.kind === "stated" ? "Stated" + (m.source ? " · source " + m.source : "") + (m.bound === "min" ? " · lower bound" : "") : m.kind === "measured" ? "Measured" : "Estimated from parameters";
}

// ---- Page ----

/**
 * The model page. The model comes from ?model=; the benchmark from ?benchmark=, else the benchmark of the model's
 * first published value, else the first protocol (benchmarkId). An ID the snapshot does not list shows an empty
 * state with a link to the leaderboards.
 * @param arena The /api/arena snapshot from ArenaPage.
 * @param refresh Read the arena again; passed to ArenaNav for its pull and model list controls.
 */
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
  // The primary citation per suite (publishedIndex prefers eligible, then self-reported, then confirmed values).
  const published = publishedIndex(arena, benchmark).get(model.id);
  const avg = aggregate && published?.get(aggregate.id);
  const { ranks, count } = referenceRanks(arena, benchmark);
  const rank = ranks.get(model.id);
  // Lab checkpoints whose registered base model is this one, and the runs that measured them in this workspace
  // (the server lists only lab results the active workspace may read).
  const checkpoints = arena.checkpoints.filter((c) => c.base_model === model.id);
  const labRows = arena.lab.filter((r) => checkpoints.some((c) => c.id === r.checkpoint));
  const latest = [...labRows].sort((a,b) => (b.at ?? 0) - (a.at ?? 0))[0] ?? null;
  // The publisher's color tints the hero; an unknown family falls back to a neutral indigo.
  const color = family?.color ?? "#A5B1FF";
  const values = [...(published?.values() ?? [])];
  // Every report that is not a suite's primary citation: a second source, a third-party run or another protocol.
  const otherReports = arena.published.filter(p => p.model === id && p.benchmark === benchmark && p.key !== published?.get(p.suite)?.key);
  // Values with versioned evidence: confirmed by a reviewer, or carrying a publisher snapshot or operator verification.
  const verified = values.filter(p => p.verification || p.status === "confirmed").length;
  // The Training page's foundation stage for this model, when the registry links it to a native recipe.
  const stageHref = nativeStageHref(model);
  const resource = model.resource_profile;
  const artifact = model.checkpoint_metadata;
  // Rows of this workspace's imported leaderboards that a person mapped to this model.
  const mapped = (arena.imports ?? []).flatMap(board => board.rows.filter(row => row.model === model.id).map(row => ({board, row})));

  // A workspace registration has no curated results, hardware figures or lab section: show what the workspace's
  // imported leaderboards say about it.
  if (model.workspace_registration) return <>
    <ArenaNav arena={arena} refresh={refresh} active={null} description={family?.name ?? "Workspace models and algorithms"}
      crumbs={<><a href={arenaHref("matrix")}>← Overview</a><span aria-hidden="true">›</span><span>{model.name}</span></>} />
    <section className="card arp-card"><h2 className="h2">{model.name}</h2><p>{model.summary}</p></section>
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
              <h2>{model.name}</h2>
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
        {/* The benchmark figure's detail: another protocol first, then the publisher's rank, then the arena rank. */}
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

        {/* One group per reference budget with its modes (HW_ROWS); each bar compares the figure with the budget. */}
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

      {/* The primary citation per suite on a fixed 0–100 axis; Evidence lists the value's recorded provenance. */}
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
                            {p.checked_at && <><dt>Checked</dt><dd><Time at={p.checked_at} /></dd></>}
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
            // This checkpoint's measured runs. Open local benchmark opens the Leaderboards lab tab of its first
            // compatible suite with the checkpoint already chosen.
            const rows = labRows.filter((r) => r.checkpoint === c.id);
            return (
              <div key={c.id} className="arp-lab">
                <div className="arp-lab-head">
                  <Icon name="checkpoint" size={16} />
                  <span className="arp-lab-name"><b>{c.label}</b><span className="mono label" title={c.id}>{c.id}</span></span>
                  <span className="label">{c.created_at ? <>Trained <Time at={c.created_at} ago /></> : ""}</span>
                </div>
                {!!c.compatible_suites?.length && <a className="arp-link" href={arenaHref("board",{tab:"lab:" + c.compatible_suites[0], checkpoint:c.id})}>Open local benchmark</a>}
                {!rows.length ? <p className="arp-none">No benchmark result for this checkpoint yet.</p> : (
                  <div className="table-scroll">
                    <div className="arp-lab-rows">
                      {rows.map((r) => {
                        // A percent result gets the score tile; any other unit is shown as text with its unit.
                        return (
                          <div key={r.run_id} className="arp-lab-row">
                            <span className="arp-suite"><span>{suiteLabel(arena, r.suite)}</span><span className="label">Lab suite · {r.suite_kind ?? "benchmark"}</span></span>
                            {r.unit && r.unit !== "%" ? <span className="mono">{labValue(r.value,r.unit)}</span> : <ScoreCell value={r.value} marks={{ours:true, title:metricLabel(r.metric) + " · " + r.value + "%"}}/>}
                            <span className="mono label">{metricLabel(r.metric)} · {r.metric !== "success_rate" ? (r.samples ?? "—") + " samples" : (r.episodes ?? "—") + " episodes"}</span>
                            <span className="label"><Time at={r.at || null} ago /></span>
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

/** A compact citation: host and path without a trailing slash, or the text itself when it is not a URL. */
function hostOf(url: string) {
  try {
    const u = new URL(url);
    return u.host + u.pathname.replace(/\/$/, "");
  } catch {
    return url;
  }
}

/**
 * One figure of the hero strip: label `k`, value `v` in monospace with unit `u`, and the detail line `d`.
 * `accent` marks a lab measurement; `warn` (used when `accent` is off) marks values that still lack evidence.
 */
function Stat({ k, v, u, d, accent, warn }: { k: string; v: string; u: string; d: ReactNode; accent?: boolean; warn?: boolean }) {
  return (
    <div className="arp-stat">
      <span className="label">{k}</span>
      <span className="arp-stat-v"><span className={"mono" + (accent ? " accent" : warn ? " warn" : "")}>{v}</span><span className="mono label">{u}</span></span>
      <span className="label arp-stat-d">{d}</span>
    </div>
  );
}

/** A row of the Model card: label `k`, value `v` and `p`, the chip or link naming where it came from (null for none). */
function Kv({ k, v, p }: { k: string; v: ReactNode; p: ReactNode }) {
  return (
    <div className="arp-kv">
      <span className="label">{k}</span>
      <span className="arp-kv-v">{v}</span>
      {p}
    </div>
  );
}

/**
 * A value with its 95% interval on an axis from `lo` to 100, drawn as a ChartMark: a button labeled with the
 * reading that shows it on hover or focus and keeps it on click.
 * Values below the axis sit at its left edge as an arrow; values above 100 are clamped to the right edge.
 * @param value The score, in the axis unit (0–100).
 * @param ci Half-width of the 95% interval in the same unit, or null to draw no whisker.
 * @param lo The left end of the axis.
 * @param color The mark color; defaults to the success scale color of `value` (scoreColor).
 * @param hollow Draw a ring on the surface color instead of a filled dot.
 * @param title The reading for the mark; defaults to the value. The interval is appended when `ci` is set.
 * @param top Offset in px from the top of the track; when given, the row is not centered vertically.
 */
export function Dot({ value, ci, lo, color, hollow, title, top }: { value: number; ci: number | null; lo: number; color?: string; hollow?: boolean; title?: string; top?: number }) {
  const x = (v: number) => Math.min(100, Math.max(0, ((v - lo) / (100 - lo)) * 100));
  const c = color ?? scoreColor(value);
  const below = value < lo;
  return (
    <ChartMark className="arp-dotrow" style={top == null ? undefined : { top, transform: "none" }}
      reading={(title ?? String(value)) + (ci == null ? "" : " · 95% interval ±" + ci)}>
      {ci != null && <i className="arp-whisker" style={{ left: x(value - ci) + "%", width: x(value + ci) - x(value - ci) + "%", background: c }} />}
      {below ? (
        <b className="arp-below" style={{ color: c }}>◂</b>
      ) : (
        <i className="arp-dot" style={{ left: x(value) + "%", borderColor: c, background: hollow ? "var(--surface)" : c }} />
      )}
    </ChartMark>
  );
}
