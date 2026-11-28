import { Select } from "../ui/Select";
import { useResearchSettings } from "./ResearchSettings";
import { useState } from "react";
import type uPlot from "uplot";
import { Icon } from "../ui";
import { usePoll } from "../data";
import {
  displayMetric,
  resource,
  splitName,
  versionsPath,
  type DatasetDetail,
  type Sample,
} from "./api";
import { Loading, Notice } from "./WorkspaceTools";
import { SignalPlot } from "./SignalPlot";

const measurements = ["Measured state"] as const;
const controls = ["Measured state", "Command target"] as const;
type Page = { preview: Sample[]; offset: number; total: number; limit: number };

function channelStrings(detail: DatasetDetail, key: string): string[] {
  const value =
    typeof detail.schema === "object" ? detail.schema[key] : undefined;
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? value
    : [];
}
function ChannelTable({
  sample,
  features,
  units,
  commands,
}: {
  sample: Sample;
  features: string[];
  units: string[];
  commands: string[];
}) {
  return (
    <div className="r-tablewrap">
      <table className="data-table" aria-label="All transition signals">
        <thead>
          <tr>
            <th>Measured signal</th>
            <th>Unit</th>
            <th>Current</th>
            {sample.action && <th>Executed command</th>}
            <th>Next</th>
          </tr>
        </thead>
        <tbody>
          {features.map((f, i) => (
            <tr key={f}>
              <td>
                <code>{f}</code>
              </td>
              <td>{units[i] || "—"}</td>
              <td>{displayMetric(sample.state[i])}</td>
              {sample.action && (
                <td>
                  <code>{commands[i]}</code> {displayMetric(sample.action[i])}
                </td>
              )}
              <td>{displayMetric(sample.next_state[i])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function SamplePreview({ detail }: { detail: DatasetDetail }) {
  const config = useResearchSettings();
  const pageSize = config.dataset.preview_page_size;
  const [runId, selectRun] = useState(detail.sources[0]?.run_id || "");
  const [offset, setOffset] = useState(0),
    [signal, setSignal] = useState(0),
    [selected, inspect] = useState<number | null>(null);
  const [showValues, setShowValues] = useState(false);
  const source = detail.sources.find((s) => s.run_id === runId);
  const count = source?.sample_count || 0;
  // The version detail already contains its first page; a later source or page is served on demand.
  const initial =
    offset === 0 ? (detail.preview ?? []).filter((s) => s.run_id === runId) : [];
  const hasInitial =
    offset === 0 && initial.length === Math.min(count, pageSize);
  const query = new URLSearchParams({
    run_id: runId,
    offset: String(offset),
    limit: String(pageSize),
  });
  const { data, error } = usePoll<Page>(
    !runId || hasInitial
      ? null
      : resource(versionsPath, detail.id) + "/preview?" + query,
    config.ui.detail_poll_ms, 0, false,
  );
  const rows = hasInitial ? initial : data?.preview;
  const total = data?.total ?? count,
    pages = Math.ceil(total / pageSize);
  const units = channelStrings(detail, "units"),
    commands = channelStrings(detail, "action_features");
  const hasAction = !!rows?.[0]?.action;
  const active = selected != null ? rows?.[selected] : undefined;
  function move(next: number) {
    setOffset(next);
    inspect(null);
  }
  const plot: uPlot.AlignedData = [[], []];
  if (rows?.length) {
    const last = rows[rows.length - 1];
    // A transition stores x(t), u(t) and x(t+dt). Include the final measured state;
    // its command is unknown until the following transition.
    plot[0] = [...rows.map((s) => s.t_s), last.t_s + last.dt_s];
    plot[1] = [...rows.map((s) => s.state[signal]), last.next_state[signal]];
    if (hasAction)
      plot.push([...rows.map((s) => s.action?.[signal] ?? null), null]);
  }
  return (
    <section className="r-preview" aria-label="Trajectory explorer">
      <h2 className="h2">Trajectory explorer</h2>
      <div className="r-previewcontrols">
        <label className="r-field">
          Source run
          <Select
            value={runId}
            onValueChange={(value) => {
              selectRun(value);
              move(0);
            }}
          >
            {detail.sources.map((s) => (
              <option key={s.run_id} value={s.run_id}>
                {s.run_id} · {s.sample_count.toLocaleString()} transitions
              </option>
            ))}
          </Select>
        </label>
        <label className="r-field">
          Signal
          <Select
            value={signal}
            onValueChange={(value) => setSignal(Number(value))}
          >
            {detail.features.map((f, i) => (
              <option key={f} value={i}>
                {f}
                {units[i] ? " (" + units[i] + ")" : ""}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <div className="r-pager">
        <span aria-live="polite">
          {offset + 1}–{Math.min(total, offset + pageSize)} of{" "}
          {total.toLocaleString()} transitions ·{" "}
          {source ? splitName(source.split) : "—"}
        </span>
        <div className="r-actions">
          <button
            className="btn icon-btn bordered"
            aria-label="Previous transitions"
            disabled={offset === 0}
            onClick={() => move(offset - pageSize)}
          >
            <Icon name="left" size={15} />
          </button>
          <form
            key={offset}
            onSubmit={(e) => {
              e.preventDefault();
              const page = Number(new FormData(e.currentTarget).get("page"));
              if (page >= 1 && page <= pages) move((page - 1) * pageSize);
            }}
          >
            <input
              className="input"
              aria-label="Page number"
              type="number"
              name="page"
              min={1}
              max={Math.max(pages, 1)}
              step={1}
              defaultValue={offset / pageSize + 1}
              required
            />{" "}
            / {pages}
            <button className="btn">Go</button>
          </form>
          <button
            className="btn icon-btn bordered"
            aria-label="Next transitions"
            disabled={offset + pageSize >= total}
            onClick={() => move(offset + pageSize)}
          >
            <Icon name="right" size={15} />
          </button>
        </div>
      </div>
      {error && !hasInitial && <Notice error={error} />}
      {!rows && !error && <Loading text="Loading recorded transitions" />}
      {rows && rows.length > 0 && (
        <>
          <SignalPlot
            key={hasAction ? "control" : "state"}
            description={"Page trajectory of " + detail.features[signal]}
            xLabel="Simulated time (s)"
            series={hasAction ? controls : measurements}
            defaultIndex={rows.length - 1}
            data={plot}
          />
          <details className="r-disclosure" open={showValues} onToggle={e => setShowValues(e.currentTarget.open)}><summary>Transition values</summary>
          <div className="r-tablewrap">
            <table className="data-table" aria-label="Transition preview">
              <thead>
                <tr>
                  <th>Transition</th>
                  <th>Time (s)</th>
                  <th>Δt (s)</th>
                  <th>Current</th>
                  {hasAction && <th>Command target</th>}
                  <th>Next</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s, i) => (
                  <tr key={s.t_s}>
                    <td>
                      <button
                        className="r-rowaction"
                        aria-expanded={selected === i}
                        aria-label={"Inspect transition " + (offset + i + 1)}
                        onClick={() => inspect(selected === i ? null : i)}
                      >
                        <Icon name="down" size={13} />
                        {offset + i + 1}
                      </button>
                    </td>
                    <td>{displayMetric(s.t_s)}</td>
                    <td>{displayMetric(s.dt_s)}</td>
                    <td>{displayMetric(s.state[signal])}</td>
                    {hasAction && <td>{displayMetric(s.action?.[signal])}</td>}
                    <td>{displayMetric(s.next_state[signal])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {active && (
            <>
              <h3 className="h2">All signals · transition {offset + selected! + 1}</h3>
              <ChannelTable
                sample={active}
                features={detail.features}
                units={units}
                commands={commands}
              />
            </>
          )}</details>
        </>
      )}
    </section>
  );
}
