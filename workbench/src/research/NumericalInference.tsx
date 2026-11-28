import { useEffect, useRef, useState } from "react";
import { temporaryReadFailure } from "../catalogReads";
import { readSnapshot } from "../responseCache";
import { Banner, Dialog } from "../ui";
import { Select } from "../ui/Select";
import { displayMetric, jobsPath, resource, versionsPath, type DatasetDetail, type Job, type Sample } from "./api";

type Prediction = {
  sample: Sample;
  prediction: number[];
  error: number[];
  features: string[];
  units: string[];
  checkpoint_sha256: string;
};

type Props = { job: Pick<Job, "id" | "version_id">; onClose: () => void };

export function NumericalInference(props: Props) {
  return <PredictionDialog key={JSON.stringify([props.job.id, props.job.version_id])} {...props} />;
}

function PredictionDialog({ job, onClose }: Props) {
  const [sources, setSources] = useState<DatasetDetail["sources"]>([]);
  const [source, setSource] = useState("");
  const [index, setIndex] = useState("0");
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<Prediction>();
  useEffect(() => {
    const controller = new AbortController();
    readSnapshot<DatasetDetail>(resource(versionsPath, job.version_id) + "/manifest", controller.signal)
      .then((manifest) => {
        setSources(manifest.sources);
        setSource((manifest.sources.find((s) => s.split === "validation") ?? manifest.sources[0])?.run_id || "");
      })
      .catch((e) => { if (!controller.signal.aborted) setFailure(String(e)); });
    return () => { controller.abort(); pending.current?.abort(); };
  }, [job.version_id]);
  const row = sources.find((s) => s.run_id === source);
  const path = resource(jobsPath, job.id) + "/prediction?" + new URLSearchParams({ run_id: source, offset: index });
  const valid = !!row && /^\d+$/.test(index) && Number(index) < row.sample_count;
  async function predict() {
    setBusy(true);
    setFailure("");
    const controller = new AbortController();
    pending.current = controller;
    try {
      const prediction = await readSnapshot<Prediction>(path, controller.signal);
      if (!controller.signal.aborted) setResult(prediction);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!temporaryReadFailure(error)) setResult(undefined);
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setBusy(false); }
    }
  }
  return <Dialog open title="Checkpoint inference" onClose={onClose} footer={<>
    {result && <a className="btn" href={path} target="_blank" rel="noreferrer">Result JSON</a>}
    <button className="btn primary" type="button" onClick={predict} disabled={!valid || busy}>
      {busy ? "Predicting…" : "Predict next state"}
    </button>
  </>}>
    <div className="r-previewcontrols">
      <label className="r-field">Recorded source
        <Select disabled={busy || !sources.length} value={source} onValueChange={(s) => {
          setSource(s); setIndex("0"); setResult(undefined); setFailure("");
        }}>{sources.map((s) => <option key={s.run_id} value={s.run_id}>{s.split} · {s.run_id}</option>)}</Select>
      </label>
      <label className="r-field">Transition index
        <input type="number" min={0} max={row ? row.sample_count - 1 : 0} step={1} disabled={busy} value={index}
          onChange={(e) => { setIndex(e.target.value); setResult(undefined); setFailure(""); }}/>
      </label>
    </div>
    {row && <p className="label">{row.sample_count} recorded transitions · indices 0–{row.sample_count - 1}</p>}
    {failure && <Banner tone={result ? "warn" : "danger"}>{result ? "Showing the last prediction for this transition. " : ""}{failure}</Banner>}
    {result && <>
      <p className="label">Frame time {displayMetric(result.sample.t_s)} s · interval {displayMetric(result.sample.dt_s)} s · checkpoint {result.checkpoint_sha256.slice(0, 12)}</p>
      <div className="table-scroll"><table className="data-table" aria-label="Checkpoint prediction">
        <thead><tr><th>Signal</th><th>Unit</th><th>Current</th>{result.sample.action && <th>Command</th>}
          <th>Predicted</th><th>Measured next</th><th>Signed error</th></tr></thead>
        <tbody>{result.features.map((feature, i) => <tr key={feature}>
          <th scope="row">{feature}</th><td>{result.units[i]}</td><td>{displayMetric(result.sample.state[i])}</td>
          {result.sample.action && <td>{displayMetric(result.sample.action[i])}</td>}
          <td>{displayMetric(result.prediction[i])}</td><td>{displayMetric(result.sample.next_state[i])}</td><td>{displayMetric(result.error[i])}</td>
        </tr>)}</tbody>
      </table></div>
    </>}
  </Dialog>;
}
