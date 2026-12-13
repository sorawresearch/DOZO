// Create and start an RSI line.
import { useState, type ReactNode } from "react";
import { errorText } from "../../access/api";
import { Banner, Dialog, Icon, Segmented } from "../../ui";
import { Select } from "../../ui/Select";
import { askToDiscard } from "../../navigationDecision";
import { useDraftNavigationGuard } from "../../ui/useDraftNavigationGuard";
import { parseParameter } from "../studies/api";
import { createLine, needsReload, type RsiApproval, type RsiCatalog, type RsiGateName, type RsiLine } from "./api";

const DISCARD = "Discard the settings you entered for this line?";
const FORM = "rsi-new-line";
// Any change of address leaves the dialog: the guard asks first, then the page closes it.
const staysInDialog = () => false;

/** What each choice does, in the words of the RSI manual. */
const CREDIT: Record<string, string> = {
  outcome: "Charges every rule a case consulted when the deployed correction did not succeed.",
  forecast_miss: "Charges a rule for each readout outside the forecast of a decision that consulted it.",
  random: "Picks an open rule at random. A baseline for comparison.",
};
const PROPOSER: Record<string, string> = {
  single_rule: "Edits the rule credit picks. With a sequential gate the predictor chooses the option; otherwise it is drawn.",
  search: "Scores every reachable artifact with the predictor and puts the best forward when its forecast gain is large enough.",
};
const GATE: Record<RsiGateName, string> = {
  paired_fixed: "A fixed number of paired development checks, then a margin test. Both values must be entered.",
  paired_sequential: "Adds paired checks one at a time and stops once the evidence decides. An early promotion stays provisional.",
};

const sequentialHelp: Record<string, string> = {
  accept: "Probability of a gain needed for early promotion. Must exceed reject.",
  reject: "Stop early if the probability of a gain falls to this threshold.",
  final_accept: "Probability needed for promotion after the last case.",
  rollback: "Roll back a provisional result if its probability of a gain falls to this threshold.",
  min_signal: "Minimum predicted gain in prior standard deviations.",
  outcome_variance_floor: "Lower bound on the variance of paired differences.",
  untrusted_bias: "Forecast bias assumed before enough deployment results are available.",
};

/** A whole number in a range, or the reason it cannot be sent. */
function whole(text: string, min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): { value?: number; problem?: string } {
  const value = Number(text);
  if (!/^[+-]?\d+$/.test(text.trim())) return { problem: "Enter a whole number." };
  if (!Number.isSafeInteger(value)) return { problem: `Enter a value from ${min} to ${max}.` };
  if (value < min && max === Number.MAX_SAFE_INTEGER) return { problem: `Enter ${min} or more.` };
  if (value < min || value > max) return { problem: `Enter a value from ${min} to ${max}.` };
  return { value };
}

function finite(text: string): { value?: number; problem?: string } {
  const value = Number(text);
  if (text.trim() === "") return { problem: "This gate needs a value." };
  return Number.isFinite(value) ? { value } : { problem: "Enter a number." };
}

/** A group of option cards with one choice, as native radios. */
function Options<T extends string>({ name, label, value, options, onChange, mono = true }: {
  name: string; label: string; value: T; options: [T, ReactNode, string][]; onChange: (value: T) => void; mono?: boolean;
}) {
  return (
    <fieldset className="rsi-options" role="radiogroup" aria-label={label}>
      <legend className="rsi-sec">{label}</legend>
      <div className="rsi-option-row">
        {options.map(([id, title, text]) => (
          <label key={id} className="rsi-opt" data-on={id === value || undefined}>
            <input type="radio" name={name} value={id} checked={id === value} onChange={() => onChange(id)} />
            <b className={mono ? "mono" : undefined}>{title}</b>
            <span className="label">{text}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function Part({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="rsi-part" aria-label={title}>
      <div className="rsi-row"><span className="rsi-num mono">{n}</span><h3>{title}</h3></div>
      {children}
    </section>
  );
}

export function NewLineDialog({ catalog, lines, writable, onClose, onReload, created }: {
  catalog: RsiCatalog;
  /** The workspace's lines, to say whether the first generation starts at once. */
  lines: RsiLine[];
  /** A stale or failed catalog read cannot authorize a line. */
  writable: boolean;
  onClose: () => void;
  /** Read the catalog again after a stale or missing revision. */
  onReload: () => void;
  created: (line: RsiLine) => void;
}) {
  const [pluginId, setPluginId] = useState("");
  const [title, setTitle] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [credit, setCredit] = useState("");
  const [proposer, setProposer] = useState("");
  const [gateChoice, setGate] = useState("");
  const [gateValues, setGateValues] = useState<Record<string, string>>({});
  const [approval, setApproval] = useState<RsiApproval>("editor");
  const [generations, setGenerations] = useState(String(Math.min(8, catalog.limits.max_generations)));
  const [seed, setSeed] = useState("0");
  const [streamKey, setStreamKey] = useState(String(catalog.line_defaults.stream_key));
  const [touched, setTouched] = useState(false);
  // Gate fields the user has edited, and whether a start was attempted: an error shows after either.
  const [edited, setEdited] = useState<Set<string>>(() => new Set());
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; reload: boolean } | null>(null);
  const dirty = touched;
  const committed = useDraftNavigationGuard(dirty, DISCARD, staysInDialog, busy);

  const plugin = catalog.plugins.find((p) => p.id === pluginId);
  // A choice the plug-in does not list falls back to its first entry.
  const pick = <T extends string>(chosen: string, allowed: T[]) => (allowed.includes(chosen as T) ? (chosen as T) : allowed[0]);
  const creditRule = plugin ? pick(credit, plugin.credit) : "";
  const proposerName = plugin ? pick(proposer, plugin.proposers) : "";
  const gate: RsiGateName | undefined = plugin ? pick(gateChoice, plugin.gates) : undefined;
  const gateDefaults = gate ? catalog.gate_defaults[gate] ?? {} : {};
  const parameters = plugin?.parameters ?? [];
  const parsed = parameters.map((spec) => ({ spec, ...parseParameter(spec, values[spec.name] ?? String(spec.default)) }));
  const gateFields = Object.entries(gateDefaults).map(([name, fallback]) => {
    const key = gate + "." + name;
    const text = gateValues[key] ?? (fallback == null ? "" : String(fallback));
    const checked = finite(text);
    if (checked.value != null) {
      if (["healthy_loss_tolerance", "untrusted_bias", "min_signal"].includes(name) && checked.value < 0)
        checked.problem = "Enter a value of zero or more.";
      if (["reject", "accept", "final_accept", "rollback"].includes(name) && !(checked.value > 0 && checked.value < 1))
        checked.problem = "Enter a probability strictly between 0 and 1.";
      if (name === "outcome_variance_floor" && checked.value <= 0) checked.problem = "Enter a positive value.";
    }
    let warning = "";
    if (checked.value != null && name === "gain_margin") {
      if (Math.abs(checked.value) > 1) warning = "A rate difference cannot exceed 1 in magnitude. For 5 percentage points, enter 0.05.";
      else if (checked.value < 0) warning = "A negative margin allows a drop in verified rate.";
    }
    if (checked.value != null && name === "healthy_loss_tolerance" && checked.value > 1)
      warning = "Above 1 allows all losses. For 3%, enter 0.03.";
    return { name, key, fallback, text, warning, ...checked, shown: attempted || edited.has(key) ? checked.problem : undefined };
  });
  const reject = gateFields.find(g => g.name === "reject")?.value;
  const accept = gateFields.find(g => g.name === "accept")?.value;
  const reversed = reject != null && accept != null && reject >= accept;
  const titleProblem = title.trim() === "" ? "Enter a title." : title.length > 120 ? "A title has at most 120 characters." : "";
  const generationsParsed = whole(generations, 1, catalog.limits.max_generations);
  const seedParsed = whole(seed);
  const streamParsed = whole(streamKey, 0);
  const invalid = !plugin || reversed || !!titleProblem || parsed.some((p) => p.problem) || gateFields.some((g) => g.problem)
    || !!generationsParsed.problem || !!seedParsed.problem || !!streamParsed.problem;
  const caution = gateFields.some(g => g.warning);
  const missing = gateFields.filter((g) => g.problem).map((g) => g.name);
  const running = lines.filter((row) => row.active_run).length;
  const room = running < catalog.limits.max_active_lines_per_workspace;
  const defaults = catalog.line_defaults;

  const change = <T,>(set: (value: T) => void) => (value: T) => { set(value); setTouched(true); };
  function choosePlugin(id: string) {
    setPluginId(id);
    setCredit("");
    setProposer("");
    setGate("");
    setGateValues({});
    setEdited(new Set());
    setValues({});
    setTouched(true);
  }
  async function close() {
    if (busy || (dirty && !await askToDiscard(DISCARD))) return;
    onClose();
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !writable || !plugin || !gate) return;
    if (invalid) {
      setAttempted(true);
      return;
    }
    const form = event.currentTarget;
    setBusy(true);
    setProblem(null);
    try {
      const line = await createLine({
        plugin: plugin.id, title: title.trim(),
        params: Object.fromEntries(parsed.map((p) => [p.spec.name, p.value!])),
        credit: creditRule, proposer: proposerName, gate,
        gate_params: Object.fromEntries(gateFields.map((g) => [g.name, g.value!])),
        approval, generations: generationsParsed.value!, seed: seedParsed.value!, stream_key: streamParsed.value!,
      }, catalog.revision);
      if (!form.isConnected) return;
      committed();
      created(line);
    } catch (e) {
      setProblem({ message: errorText(e), reload: needsReload(e) });
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={close} title="New line" icon="improve" wide
      subtitle="Choose what to improve, how each generation improves it and who keeps the result. The line pins every choice, so the same settings replay the same line."
      footer={<>
        <span className={caution ? "label tone-warn" : "label"}>{!writable ? "Waiting for a current RSI catalog."
          : caution ? "Review the highlighted gate values before starting." : "Starting a line needs editor access to the workspace."}</span>
        <span className="spacer" />
        <button type="button" className="btn" disabled={busy} onClick={close}>Close</button>
        <button type="submit" form={FORM} className="btn primary" disabled={busy || !writable || invalid}>
          <Icon name="play" size={15} />{busy ? "Starting…" : "Start line"}</button>
      </>}>
      <div className="rsi-create">
        <form id={FORM} className="rsi-form" onSubmit={(e) => void submit(e)}>
          {!writable && <Banner tone="warn">The RSI catalog could not be read again. A line can be started once it is current.</Banner>}
          {catalog.plugins.length === 0 ? <Banner tone="warn">No plug-ins are available. Ask the site operator to register one in configs/robot_learning/rsi.local.json.</Banner> : <>
            <Part n={1} title="What to improve">
              <div className="rsi-option-row column" role="radiogroup" aria-label="Plug-in">
                {catalog.plugins.map((p) => (
                  <label key={p.id} className="rsi-opt wide" data-on={p.id === plugin?.id || undefined}>
                    <input type="radio" name="plugin" value={p.id} checked={p.id === plugin?.id} onChange={() => choosePlugin(p.id)} />
                    <span className="rsi-row wrap"><b>{p.title}</b><span className="chip mono">{p.artifact_kind}</span>
                      {p.predictor && <span className="chip tone-success">has a predictor</span>}
                      <span className="chip">{p.needs_gpu ? `GPU${p.gpu_memory_gb ? " · " + p.gpu_memory_gb + " GB" : ""}` : "CPU"}</span></span>
                    <span className="label">{p.description}</span>
                  </label>
                ))}
              </div>
              <label className="field"><span>Title</span>
                <span className="rsi-row"><input className="input" name="title" aria-label="Title" maxLength={120} value={title} aria-invalid={(touched || attempted) && !!titleProblem}
                  placeholder="What this line improves" onChange={(e) => change(setTitle)(e.target.value)} />
                  <span className="mono label">{title.length} / 120</span></span>
                {(touched || attempted) && titleProblem && <span className="field-error">{titleProblem}</span>}
              </label>
              {parsed.map(({ spec, problem: issue }) => {
                const value = values[spec.name] ?? String(spec.default);
                return (
                  <div className="field rsi-param" key={spec.name}>
                    <span className="mono">{spec.name}</span>
                    {spec.type === "choice" && spec.choices!.length <= 5 ? (
                      <div className="rsi-row wrap"><Segmented label={spec.name} value={value} className="mono"
                        options={spec.choices!.map((choice) => [choice, choice] as const)} onChange={(next) => change(setValues)({ ...values, [spec.name]: next })} />
                        <span className="label">{spec.doc}</span></div>
                    ) : spec.type === "choice" ? (
                      <Select aria-label={spec.name} value={value} onValueChange={(next) => change(setValues)({ ...values, [spec.name]: next })}>
                        {spec.choices!.map((choice) => <option key={choice} value={choice}>{choice}</option>)}
                      </Select>
                    ) : (
                      <span className="rsi-row"><input className="input mono" name={spec.name} aria-label={spec.name + (spec.unit ? " (" + spec.unit + ")" : "")}
                        inputMode={spec.type === "string" ? "text" : "decimal"} value={value} aria-invalid={!!issue}
                        onChange={(e) => change(setValues)({ ...values, [spec.name]: e.target.value })} />
                        <span className="label">{spec.type === "int" || spec.type === "float" ? spec.min + " – " + spec.max : "text"}{spec.unit ? " " + spec.unit : ""} · default {String(spec.default)}</span></span>
                    )}
                    {spec.type !== "choice" && <span className="label">{spec.doc}</span>}
                    {issue && <span className="field-error">{issue}</span>}
                  </div>
                );
              })}
            </Part>

            {plugin && <>
            <Part n={2} title="How each generation improves it">
              <Options name="credit" label="Credit rule · which rules take the blame" value={creditRule} onChange={change(setCredit)}
                options={(plugin?.credit ?? []).map((name) => [name, name, CREDIT[name] ?? "A credit rule supplied by the plug-in."])} />
              <Options name="proposer" label="Proposer · how the edit is chosen" value={proposerName} onChange={change(setProposer)}
                options={(plugin?.proposers ?? []).map((name) => [name, name, PROPOSER[name] ?? "A proposer supplied by the plug-in."])} />
              {gate && <Options name="gate" label="Gate · when a candidate replaces the incumbent" value={gate} onChange={change(setGate)}
                options={(plugin?.gates ?? []).map((name) => [name, name, GATE[name]])} />}
              {gate && gateFields.length > 0 && (
                <fieldset className="rsi-gate" aria-label={gate + " settings"}>
                  {gateFields.map((g) => (
                    <label className="field" key={g.key}><span className="mono">{g.name}</span>
                      <input className="input mono" inputMode="decimal" aria-label={g.name} value={g.text} aria-invalid={!!g.shown}
                        onChange={(e) => {
                          change(setGateValues)({ ...gateValues, [g.key]: e.target.value });
                          setEdited((keys) => new Set(keys).add(g.key));
                        }} />
                      <span className={"label" + (g.fallback == null ? " required" : "")}>{g.fallback == null ? "Required: no default" : "default " + g.fallback}</span>
                      {gate === "paired_sequential" && sequentialHelp[g.name] && <span className="label">{sequentialHelp[g.name]}</span>}
                      {g.name === "gain_margin" && <span className="label">Minimum gain in verified rate over assigned cases. For example, 0.05 means 5 percentage points.</span>}
                      {g.name === "healthy_loss_tolerance" && <span className="label">
                        Maximum fraction of {gate === "paired_fixed" ? "all paired healthy starts" : "previously passing healthy starts"} that can go from pass to fail. Zero allows none.
                      </span>}
                      {g.warning && <span className="tone-warn">{g.warning}</span>}
                      {g.shown && <span className="field-error">{g.shown}</span>}
                    </label>
                  ))}
                </fieldset>
              )}
              {reversed && <Banner tone="warn">The reject threshold must be lower than accept.</Banner>}
            </Part>

            <Part n={3} title="Who keeps the result">
              <Options name="approval" label="Approval" value={approval} onChange={change(setApproval)} mono={false} options={[
                ["editor", <><Icon name="user" size={15} />An editor approves</>, "A promotion or an automatic rollback waits for an editor before it changes the current revision."],
                ["auto", <><Icon name="bolt" size={15} />Automatic</>, "The gate's decision changes the current revision without an editor. Suited to long unattended lines."],
              ]} />
            </Part>

            <Part n={4} title="Length and replay">
              <div className="rsi-three">
                <label className="field"><span>Generations</span>
                  <input className="input mono" inputMode="numeric" aria-label="Generations" value={generations} aria-invalid={!!generationsParsed.problem}
                    onChange={(e) => change(setGenerations)(e.target.value)} />
                  <span className="label">1 to {catalog.limits.max_generations}</span>
                  {generationsParsed.problem && <span className="field-error">{generationsParsed.problem}</span>}
                </label>
                <label className="field"><span>Seed</span>
                  <input className="input mono" inputMode="numeric" aria-label="Seed" value={seed} aria-invalid={!!seedParsed.problem}
                    onChange={(e) => change(setSeed)(e.target.value)} />
                  <span className="label">Whole number from {Number.MIN_SAFE_INTEGER} to {Number.MAX_SAFE_INTEGER}</span>
                  {seedParsed.problem && <span className="field-error">{seedParsed.problem}</span>}
                </label>
                <label className="field"><span>Stream key</span>
                  <input className="input mono" inputMode="numeric" aria-label="Stream key" value={streamKey} aria-invalid={!!streamParsed.problem}
                    onChange={(e) => change(setStreamKey)(e.target.value)} />
                  <span className="label">default {defaults.stream_key}</span>
                  {streamParsed.problem && <span className="field-error">{streamParsed.problem}</span>}
                </label>
              </div>
              <span className="rsi-note label"><Icon name="sliders" size={14} />Case counts from the profile: ledger {defaults.ledger_cases} · promotion {defaults.promotion_cases} ·
                library {defaults.library_cases} · shortlist {defaults.shortlist} of {defaults.shortlist_cases} · minimum forecast gain {defaults.min_predicted_gain}</span>
            </Part>
            </>}
          </>}
          {problem && (
            <Banner tone="danger" action={problem.reload
              ? <button type="button" className="btn sm" onClick={() => { setProblem(null); onReload(); }}>Reload</button> : undefined}>
              {problem.message}
            </Banner>
          )}
        </form>

        <aside className="rsi-summary" aria-label="This line">
          <span className="rsi-sec">This line</span>
          <div className="rsi-cell"><b>{title.trim() || "Untitled line"}</b>
            <span className="label">{plugin?.title}{parsed.length ? " · " + parsed.map((p) => `${p.spec.name} ${values[p.spec.name] ?? p.spec.default}`).join(" · ") : ""}</span></div>
          {!plugin ? <span className="label">{catalog.plugins.length
            ? "Choose a plug-in to configure the line and review its settings."
            : "A registered plug-in is required to start a line."}</span> : <>
          <ol className="rsi-flow">
            <li><b>Handle {defaults.ledger_cases} development failures</b><span className="label">with the current revision</span></li>
            <li><b>Blame by <span className="mono">{creditRule}</span></b><span className="label">which rules caused the misses</span></li>
            <li><b>Propose by <span className="mono">{proposerName}</span></b><span className="label">{proposerName === "search" ? `best forecast gain of at least ${defaults.min_predicted_gain}` : "one edit to the blamed rule"}</span></li>
            <li data-k="gate"><b>Gate by <span className="mono">{gate}</span></b><span className="label">up to {defaults.promotion_cases} paired checks</span>
              {gateFields.map(g => <span className={g.warning ? "label tone-warn" : "label"} key={g.key}>
                {g.name} · {g.value ?? "—"}{g.warning && <strong> · {g.warning}</strong>}
              </span>)}
            </li>
            <li data-k={approval}><b>{approval === "editor" ? "An editor approves" : "Applied automatically"}</b><span className="label">each promotion and rollback</span></li>
          </ol>
          <span className="label rsi-repeat"><Icon name="retry" size={13} />repeat for <b className="mono">{generationsParsed.value ?? "—"}</b> generations</span>
          <div className="rsi-cell"><span className="rsi-sec">Pinned at start</span>
            <span className="label">Plug-in digest, profile revision, every setting, seed <span className="mono">{seedParsed.value ?? "—"}</span> and stream key <span className="mono">{streamParsed.value ?? "—"}</span>. Each generation runs as one study and keeps its inputs and cases.</span></div>
          {missing.length > 0 && <Banner tone="warn">{gate} needs {missing.join(" and ")}.</Banner>}
          {!invalid && writable && <span className={"rsi-note label" + (room ? "" : " tone-warn")}><Icon name="info" size={14} />{room
            ? `${running} of ${catalog.limits.max_active_lines_per_workspace} generation runs are in use in this workspace, so generation 0 starts right away.`
            : `All ${catalog.limits.max_active_lines_per_workspace} generation runs of this workspace are in use. Generation 0 waits for one to end.`}</span>}
          </>}
        </aside>
      </div>
    </Dialog>
  );
}
