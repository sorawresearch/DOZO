import { useRef, useState } from "react";
import { usePoll } from "../data";
import { Banner } from "../ui";
import { Select } from "../ui/Select";
import { useComputeAllocation } from "./ComputeAllocation";
import { submitVlaRun } from "./VlaLaunch";
import { recordHref } from "./api";
import { vlaPath, type VlaIndex } from "./vlaApi";

export type PhysicalRelease = {
  family_id: string; family_name: string; trial_id: string; episode_sha256: string;
  verdict: string; release_reason: string; capture_source?: string; imitation_eligible?: boolean;
};

export function PhysicalTraining({ episodes, revision, refreshMs }: {
  episodes: PhysicalRelease[]; revision: string; refreshMs: number;
}) {
  const index = usePoll<VlaIndex>(vlaPath, refreshMs);
  const recipe = index.data?.recipes.find(r => r.id === "openvla-world-lora");
  const compute = useComputeAllocation(index.data?.execution, recipe?.multi_gpu ?? false);
  const [train, setTrain] = useState(""), [validation, setValidation] = useState("");
  const [busy, setBusy] = useState(false), [error, fail] = useState(""), [job, setJob] = useState("");
  const working = useRef(false);
  const eligible = episodes.filter(row => row.imitation_eligible);
  const locate = (id: string) => eligible.find(row => row.family_id + "/" + row.trial_id === id);
  const ready = !busy && train !== validation && locate(train) && locate(validation) && compute.valid && index.data?.operator &&
    index.data.readiness.ready && !index.error && !index.delayed && index.lastRead && recipe && recipe.readiness?.ready !== false;
  if (!eligible.length) return null;
  return <details><summary>Fine-tune on human demonstrations</summary><form className="world-form" onSubmit={async event => {
    event.preventDefault();
    if (!ready || working.current || !recipe || !index.data) return;
    working.current = true; setBusy(true); fail("");
    try {
      const physical_sources = ([["train", train], ["validation", validation]] as const).map(([split, id]) => {
        const row = locate(id)!;
        return {family_id:row.family_id, trial_id:row.trial_id, episode_sha256:row.episode_sha256, split};
      });
      const result = await submitVlaRun({kind:"finetune",recipe:recipe.id,physical_sources,...compute.request},
        {settings:revision,vla:index.data.revision});
      setJob(result.id);
    } catch (err) { fail(err instanceof Error ? err.message : String(err)); }
    finally { working.current = false; setBusy(false); }
  }}>
    {([["Training demonstration", train, setTrain], ["Validation demonstration", validation, setValidation]] as const).map(([label, value, set]) =>
      <label className="field" key={label}>{label}<Select value={value} onValueChange={set}><option value="">Select recorded trial</option>
        {eligible.map(row => <option key={row.family_id + row.trial_id} value={row.family_id + "/" + row.trial_id}>{row.family_name} · {row.trial_id.slice(-8)}</option>)}
      </Select></label>)}
    <p className="label">Choose successful human demonstrations recorded in separate batches and on separate workcell UTC days.</p>
    {compute.controls}
    <button className="btn sm" disabled={!ready}>Start physical demonstration fine-tuning</button>
    {error && <Banner tone="danger">{error}</Banner>}
    {job && <a href={recordHref("training",{job})}>Open training run</a>}
  </form></details>;
}
