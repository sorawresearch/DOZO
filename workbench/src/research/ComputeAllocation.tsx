import { useId, useState } from "react";
import { Select } from "../ui/Select";
import type { VlaIndex } from "./vlaApi";

export type ComputeRequest = { gpu_indices?: number[]; wall_time_s?: number };

export function useComputeAllocation(execution: VlaIndex["execution"], allowDistributed: boolean, timed = true,
  bounds?: { min: number; max: number | null; memoryGiB?: number; totalMemoryGiB?: number }, work = "training") {
  const id = useId();
  const [distributed, setDistributed] = useState(false);
  const [chosen, setChosen] = useState<number[] | null>(null);
  const [limit, setLimit] = useState<string | null>(null);
  const cards = execution?.devices ?? [];
  const minimumMemory = bounds?.memoryGiB ?? 0;
  const deviceIssue = (card: (typeof cards)[number]) => !card.ready ? " · busy" :
    card.memory_mib < minimumMemory * 1024 ? " · below memory requirement" : "";
  const available = cards.filter(card => !deviceIssue(card));
  const first = available.find(card => card.index === execution?.default_gpu_index) ?? available[0];
  const min = bounds?.min ?? 1;
  const max = bounds?.max ?? Infinity;
  const canDistribute = allowDistributed && (bounds ? max >= 2 : !!execution?.ddp_available);
  const multi = min > 1 || (canDistribute && distributed);
  const indices = chosen ?? (multi ? available.slice(0, Math.max(2, min)).map(card => card.index) : first ? [first.index] : []);
  const selected = multi ? indices : indices.slice(0, 1);
  const totalMemoryGiB = bounds?.totalMemoryGiB ?? 0;
  const selectedGiB = cards.filter(card => selected.includes(card.index)).reduce((sum, card) => sum + card.memory_mib / 1024, 0);
  const insufficientMemory = selectedGiB < totalMemoryGiB;
  const wall = Number(limit ?? execution?.default_wall_time_s);
  const valid = !execution || ((!multi || canDistribute) && selected.length >= (multi ? Math.max(2, min) : min) && selected.length <= max && !insufficientMemory
    && selected.every(index => available.some(card => card.index === index))
    && (!timed || (Number.isInteger(wall) && wall >= 1 && wall <= execution.max_wall_time_s)));
  const request: ComputeRequest = execution ? {gpu_indices:selected, ...(timed ? {wall_time_s:wall} : {})} : {};
  const controls = execution && (
    <fieldset className="field compute-allocation">
      <legend>Compute allocation</legend>
      <label htmlFor={id + "-mode"}>Execution mode</label>
      <Select id={id + "-mode"} value={multi ? "ddp" : "single"} onValueChange={mode => {
        setDistributed(mode === "ddp");
        setChosen(mode === "ddp" ? available.slice(0, Math.max(2, min)).map(card => card.index) : null);
      }}>
        <option value="single" disabled={min > 1}>Single GPU</option>
        <option value="ddp" disabled={!canDistribute || available.length < Math.max(2, min)}>{bounds ? "Multi-GPU · native trainer" : "Multi-GPU · distributed data parallel"}</option>
      </Select>
      {multi ? (
        <fieldset className="field"><legend>Participating GPUs</legend>
          {cards.map(card => <label key={card.uuid}><input type="checkbox" checked={indices.includes(card.index)}
            disabled={(!!deviceIssue(card) || indices.length >= max) && !indices.includes(card.index)} onChange={event => setChosen(event.target.checked
              ? [...indices, card.index] : indices.filter(i => i !== card.index))} />
            GPU {card.index} · {card.name} · {Math.round(card.memory_mib/1024)} GiB{deviceIssue(card)}
          </label>)}
        </fieldset>
      ) : <>
        <label htmlFor={id + "-card"}>GPU device</label>
        <Select id={id + "-card"} value={selected.length ? String(selected[0]) : ""} onValueChange={v => setChosen([Number(v)])}>
          {!selected.length && <option value="">No available GPU</option>}
          {cards.map(card => <option key={card.uuid} value={String(card.index)} disabled={!!deviceIssue(card)}>
            GPU {card.index} · {card.name} · {Math.round(card.memory_mib/1024)} GiB{deviceIssue(card)}
          </option>)}
        </Select>
      </>}
      {timed && <><label htmlFor={id + "-time"}>Wall time limit (seconds)</label>
      <input id={id + "-time"} type="number" className="input mono" min={1} max={execution.max_wall_time_s} step={1}
        value={limit ?? execution.default_wall_time_s} onChange={e => setLimit(e.target.value)} /></>}
      {!valid && <span className="field-error">{!available.length ? (!cards.length ? `The Simulation Computer reports no CUDA GPU, so this ${work} cannot run on this installation.`
        : minimumMemory ? "No free GPU meets this recipe's memory requirement." : "Every GPU on the Simulation Computer is busy. Try again when one is free.") :
        insufficientMemory ? `This recipe needs ${totalMemoryGiB.toLocaleString(undefined, {maximumFractionDigits: 1})} GiB of GPU memory and the selected `
          + `${selected.length === 1 ? "GPU has" : "GPUs have"} ${selectedGiB.toFixed(1)} GiB. `
          + (canDistribute && available.length > selected.length ? "Add GPUs under Multi-GPU, or choose another model." : "Choose another model or stage.") :
        timed ? "Review available devices and the wall time limit." : "Choose one available GPU."}</span>}
    </fieldset>
  );
  return { controls, valid, noGpu: !!execution && !cards.length, request, edited: distributed || chosen !== null || limit !== null, label:selected.length ? "GPU " + selected.join(", ") : "GPU runner" };
}
