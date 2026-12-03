import { useRef, useState } from "react";
import { Select } from "../ui/Select";
import { sceneRequest } from "./sceneApi";
import { asBase64, handoverStatus, type Transfer } from "./worldTransfer";

type Delivery = { files: Record<string, string>; missing: string[] };
type Props = {
  family: Transfer; path: string; revision: string; canEdit: boolean; busy: boolean; maxBytes: number;
  perform: (label: string, work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  updated: (family: Transfer) => void;
};

export function PhysicalEpisodes({ family, path, revision, canEdit, busy, maxBytes, perform, updated }: Props) {
  const [batch, setBatch] = useState(""), [criterion, setCriterion] = useState("");
  const [purpose, setPurpose] = useState("development"), [steps, setSteps] = useState(1);
  const [source, setSource] = useState("autonomous_policy");
  const [chosen, setChosen] = useState("");
  const nextId = useRef("");
  const packages = family.events.filter(e => e.event === "handover" && handoverStatus(family, e) === null);
  const selected = packages.find(e => e.receipt.package_sha256 === chosen) ?? packages.at(-1);
  const planned = family.events.filter(e => e.event === "trial_planned");
  const arrived = family.events.filter(e => e.event === "physical_trial");
  const waiting = planned.filter(p => !arrived.some(e => e.receipt.trial_id === p.receipt.trial_id));
  const reviewed = family.events.filter(e => e.event === "physical_assessment");
  const delivered = family.events.filter(e => e.event === "physical_episode");
  const tracesV2 = arrived.filter(e => e.receipt.trial?.schema === "dozo.physical.trial.v2");
  async function post(endpoint: string, body: object, signal: AbortSignal) {
    const result = await sceneRequest<Transfer>(path + "/" + endpoint, revision, { revision: family.revision, ...body }, signal);
    if (!signal.aborted) updated(result);
  }
  if (!packages.length && !planned.length && !arrived.length) return null;
  return <section aria-label="Physical trial register">
    <h3>Physical trial register</h3>
    <p>{planned.length} planned · {waiting.length} awaiting station return · {arrived.length} reported · {arrived.filter(e => e.receipt.outcome === "interrupted").length} interrupted · {tracesV2.length - delivered.length} awaiting frame confirmation · {arrived.length - reviewed.length} awaiting review · {reviewed.length} reviewed</p>
    {canEdit && selected && <details><summary>Register a trial</summary>
      <form className="world-form" onSubmit={e => {
        e.preventDefault();
        void perform("Registering physical trial", async signal => {
          if (!nextId.current) nextId.current = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
          await post("trial-plan", { trial_id: nextId.current, package_sha256: selected.receipt.package_sha256,
            batch, purpose, criterion, steps, recording_source: source }, signal);
          nextId.current = "";
        });
      }}>
        <label className="field">Station handover<Select value={selected.receipt.package_sha256} onValueChange={setChosen}>
          {packages.map(e => <option key={e.receipt.package_sha256} value={e.receipt.package_sha256}>{e.receipt.device_id} · {e.receipt.package_sha256?.slice(0, 12)}</option>)}
        </Select></label>
        <label className="field">Batch<input required maxLength={96} value={batch} onChange={e => setBatch(e.target.value)} /></label>
        <label className="field">Purpose<Select value={purpose} onValueChange={setPurpose}><option value="development">Development</option><option disabled={source !== "autonomous_policy"} value="independent_evaluation">Independent evaluation</option></Select></label>
        <label className="field">Recording source<Select value={source} onValueChange={value => {
          setSource(value);
          if (value !== "autonomous_policy") setPurpose("development");
        }}><option value="autonomous_policy">Autonomous policy</option><option value="human_demonstration">Observed human demonstration</option><option value="operator_takeover">Observed operator takeover</option></Select></label>
        <label className="field">Planned steps<input type="number" required min={1} max={selected.receipt.limits?.max_steps} value={steps} onChange={e => setSteps(Number(e.target.value))}/></label>
        <label className="field">Task criterion<input required maxLength={500} value={criterion} onChange={e => setCriterion(e.target.value)} /></label>
        <button className="btn sm" disabled={busy}>Register trial</button>
      </form></details>}
    {planned.map(e => <p key={e.receipt.trial_id}>{e.receipt.batch} · {e.receipt.purpose} · {e.receipt.recording_source} · <a href={path + "/trials/" + e.receipt.trial_id + "/plan"} download={"plan-" + e.receipt.trial_id + ".json"}>Download plan {e.receipt.trial_id?.slice(-8)}</a></p>)}
    {tracesV2.map(e => {
      const id = e.receipt.trial_id!, endpoint = "trials/" + id;
      const confirmed = delivered.find(done => done.receipt.trial_id === id)?.receipt;
      const canRelease = planned.some(p => p.receipt.trial_id === id && p.receipt.purpose === "development") &&
        reviewed.some(review => review.receipt.trial_id === id) && !family.events.some(row => row.event === "development_episode" && row.receipt.trial_id === id);
      return <details key={id}><summary>Station frames · {id.slice(-8)} · {confirmed ? "confirmed" : "pending"}</summary>
        {confirmed && Object.entries(confirmed.files ?? {}).map(([name, sha]) => <p key={name}><a target="_blank" rel="noreferrer" href={path + "/" + endpoint + "/frames/" + sha + ".png"}>{name}</a></p>)}
        {canEdit && !confirmed && <form onSubmit={event => {
          event.preventDefault();
          const files = (event.currentTarget.elements.namedItem("frames") as HTMLInputElement).files;
          void perform("Confirming station evidence", async signal => {
            const status = await sceneRequest<Delivery>(path + "/" + endpoint + "/delivery", undefined, undefined, signal);
            for (const sha of status.missing) {
              const file = Array.from(files ?? []).find(f => status.files[f.name] === sha);
              if (!file) throw Error("Select the original station PNGs. Missing " + Object.keys(status.files).find(name => status.files[name] === sha));
              if (file.size > maxBytes) throw Error("Frame exceeds the capture limit.");
              await sceneRequest(path + "/" + endpoint + "/frame", revision, { sha256: sha, png: await asBase64(file) }, signal);
            }
            await post(endpoint + "/finalize", {}, signal);
          });
        }}><label className="field">Original station frames<input name="frames" type="file" multiple accept="image/png" /></label><button className="btn sm" disabled={busy}>Resume and confirm delivery</button></form>}
        {canEdit && confirmed && canRelease && <form onSubmit={event => {
          event.preventDefault();
          const reason = String(new FormData(event.currentTarget).get("reason"));
          void perform("Releasing development episode", signal => post(endpoint + "/release", { reason }, signal));
        }}><label className="field">Reason for development use<input required name="reason" maxLength={500}/></label><button className="btn sm" disabled={busy}>Release for development</button></form>}
        {canEdit && family.events.some(row => row.event === "development_episode" && row.receipt.trial_id === id && row.receipt.verdict === "failure") &&
          !family.events.some(row => row.event === "development_revision" && row.receipt.trial_id === id) && <form onSubmit={event => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void perform("Linking measured placement revision", signal => post(endpoint + "/revision",
              { revised_family_id: data.get("family"), hypothesis: data.get("hypothesis") }, signal));
          }}><label className="field">Revised measured family ID<input required name="family" /></label>
          <label className="field">Placement hypothesis<input required name="hypothesis" maxLength={500} /></label>
          <button className="btn sm" disabled={busy}>Link target remeasurement</button></form>}
      </details>;
    })}
  </section>;
}
