// Trajectory explorer on a dataset version's Signals tab. Pages through one source run's recorded transitions
// (GET /api/data/versions/ID/preview?run_id=&offset=&limit=) and plots one measured signal against simulated time,
// with the executed command beside it when the channel records actions. The operator picks the run, the signal and
// the page, and can expand a transition to see every signal with its unit and command name. Read-only.
import { Select } from "../ui/Select";
import { useLoadedResearchSettings } from "./ResearchSettings";
import { useState } from "react";
import { Icon } from "../ui";
import { usePoll } from "../data";
import {
  channelStrings,
  displayMetric,
  resource,
  splitName,
  versionsPath,
  type DatasetDetail,
  type Sample,
} from "./api";
import { Loading, Notice } from "./WorkspaceTools";
import { SignalPlot } from "./SignalPlot";
import { plural } from "../ui/plural";

// Plot series names: the measured state alone, or with the command target when transitions carry actions.
const measurements = ["Measured state"] as const;
const controls = ["Measured state", "Command target"] as const;
/** One preview page: `limit` transitions of the run from zero-based `offset`, out of `total` in that run. */
type Page = { preview: Sample[]; offset: number; total: number; limit: number };

/**
 * Every signal of one transition: its current value, the executed command (when recorded) and the next value.
 *
 * @param sample The transition to show.
 * @param features Signal names in state-vector order (the version's `features`).
 * @param units Units by the same index, from the channel schema; "" or missing shows "—".
 * @param commands Command names by the same index (the schema's `action_features`).
 */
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
/**
 * The trajectory explorer for one dataset version. Mounts only after the workspace defaults have loaded, because
 * the page size is the workspace's `preview_page_size`.
 *
 * @param detail The version detail. Its `preview` holds the first page of the first source run when it was read
 *   from GET /api/data/versions/ID; the manifest form has none, and every page is then read on demand.
 */
export function SamplePreview({ detail }: { detail: DatasetDetail }) {
  const config = useLoadedResearchSettings();
  const pageSize = config.dataset.preview_page_size;
  const [runId, selectRun] = useState(detail.sources[0]?.run_id || "");
  // `offset` is the zero-based first transition of the page, `signal` an index into `features`, and `selected` the
  // row (within the page) whose full signal table is open.
  const [offset, setOffset] = useState(0),
    [signal, setSignal] = useState(0),
    [selected, inspect] = useState<number | null>(null);
  const [showValues, setShowValues] = useState(false);
  const source = detail.sources.find((s) => s.run_id === runId);
  const count = source?.sample_count || 0;
  // The version detail already contains its first page; a later source or page is served on demand.
  // The embedded rows count only when they fill the whole first page of this run; otherwise the page is read.
  const initial =
    offset === 0 ? (detail.preview ?? []).filter((s) => s.run_id === runId) : [];
  const hasInitial =
    offset === 0 && initial.length === Math.min(count, pageSize);
  const query = new URLSearchParams({
    run_id: runId,
    offset: String(offset),
    limit: String(pageSize),
  });
  // A saved version does not change, so each page is read once (live = false). Changing the run or page changes
  // the URL, which drops the previous page so it is never shown under the new controls.
  const { data, error } = usePoll<Page>(
    !runId || hasInitial
      ? null
      : resource(versionsPath, detail.id) + "/preview?" + query,
    config.ui.detail_poll_ms, 0, false,
  );
  const rows = hasInitial ? initial : data?.preview;
  // The server's total wins; until a page answers, the run's pinned sample count stands in.
  const total = data?.total ?? count,
    pages = Math.ceil(total / pageSize);
  const units = channelStrings(detail, "units"),
    commands = channelStrings(detail, "action_features");
  const hasAction = !!rows?.[0]?.action;
  const active = selected != null ? rows?.[selected] : undefined;
  // Moves to the page starting at transition `next` and closes the expanded row, whose index belonged to the old page.
  function move(next: number) {
    setOffset(next);
    inspect(null);
  }
  // Include the final measured state. There is no command for the next transition.
  // x is simulated time in seconds (t_s); the extra point sits at t_s + dt_s of the page's last transition.
  const plot = (hasAction ? controls : measurements).map((label, i) => {
    const points = (rows ?? []).map(s => ({
      x: s.t_s, shown: i === 0 ? s.state[signal] : s.action?.[signal] ?? null,
    }));
    const last = rows?.[rows.length - 1];
    if (last) points.push({ x: last.t_s + last.dt_s, shown: i === 0 ? last.next_state[signal] : null });
    return { label, points };
  });
  return (
    <section className="r-preview" aria-label="Trajectory explorer">
      <h2 className="h2">Trajectory explorer</h2>
      <div className="r-previewcontrols">
        <label className="r-field">
          Source run
          <Select className="input"
            value={runId}
            onValueChange={(value) => {
              selectRun(value);
              move(0);
            }}
          >
            {detail.sources.map((s) => (
              <option key={s.run_id} value={s.run_id}>
                {s.run_id} · {plural(s.sample_count, "transition")}
              </option>
            ))}
          </Select>
        </label>
        <label className="r-field">
          Signal
          <Select className="input"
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
          {plural(total, "transition")} ·{" "}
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
          {/* Keyed by offset so the page field resets to the current page after every move; out-of-range input is ignored. */}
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
      {/* The plot remounts when the series set changes between state only and state with commands. */}
      {rows && rows.length > 0 && (
        <>
          <SignalPlot
            key={hasAction ? "control" : "state"}
            description={"Page trajectory of " + detail.features[signal]}
            xLabel="Simulated time (s)"
            series={plot}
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
