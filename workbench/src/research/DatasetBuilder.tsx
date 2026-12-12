import { routeHref } from "../routes";
import { Select } from "../ui/Select";
import { useDraftNavigationGuard } from "../ui/useDraftNavigationGuard";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
// Create a dataset or its next version. Source: design/prototype/DatasetBuilder.dc.html.
import { useLoadedResearchSettings } from "./ResearchSettings";
import { useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, Skeleton } from "../ui";
import {
  channelName,
  sourceHint,
  outcomeView,
  resource,
  splitName,
  submit,
  taskName,
  versionsPath,
  type Dataset,
  type DatasetDetail,
  type Source,
} from "./api";
import { DataHeader, SplitBar } from "./data/media";
import "./data/data.css";

export type BuilderStart = { name: string; channel?: string; sourceIds?: string[]; from?: string };
const PAGE = 25;
const discardTitle = "Discard unsaved dataset changes?";

export function DatasetBuilder({
  start,
  versions,
  onSaved,
  onClose,
}: {
  start: BuilderStart;
  versions: Dataset[];
  onSaved: (dataset: Dataset) => void;
  onClose: () => void;
}) {
  const config = useLoadedResearchSettings();
  const { data, error } = usePoll<{ operator: boolean; sources: Source[] }>(
    "/api/data/sources",
    config.ui.sources_poll_ms,
  );
  const existingName = start.name;
  const parent = usePoll<DatasetDetail>(start.from ? resource(versionsPath, start.from) : null, config.ui.detail_poll_ms);
  const parentLabels = usePoll<{ items: { run_id: string }[] }>(
    start.from ? resource(versionsPath, start.from) + "/annotations" : null,
    config.ui.detail_poll_ms,
  );
  const [name, setName] = useState(existingName),
    [query, search] = useState(""),
    [simulator, setSimulator] = useState(""),
    [offset, setOffset] = useState(0),
    [chosen, setChosen] = useState<string[]>(start.sourceIds || []);
  const [busy, setBusy] = useState(false),
    [failed, fail] = useState("");
  const [groups, setGroups] = useState<Record<string, string>>({});
  const [splitMode, setSplitMode] = useState("inherit");
  const [seedText, setSeedText] = useState("");
  const newPlan = splitMode === "new";
  const seed = Number(seedText);
  const priorSeed = parent.data?.split_policy?.seed;
  const validSeed = /^\d+$/.test(seedText) && Number.isSafeInteger(seed) && seed <= 2147483647 && seed !== priorSeed;
  const [picked, pick] = useState(start.channel || "");
  const channels = Array.from(new Set([start.channel, ...(data?.sources || []).map(row => row.channel)]
    .filter((id): id is string => !!id)));
  const channel = picked || channels[0] || "";
  const eligible = (data?.sources || []).filter((row) => row.channel === channel);
  const chosenSet = new Set(chosen);
  const selected = eligible.filter(row => chosenSet.has(row.id));
  const selectedIds = selected.map(row => row.id);
  const selectedSet = new Set(selectedIds);
  const missing = data ? chosen.filter((id) => !selectedSet.has(id)) : [];
  const simulators = Array.from(new Set(eligible.map((r) => r.simulator)));
  const term = query.trim().toLowerCase();
  const shown = eligible.filter(
    (row) =>
      (!simulator || row.simulator === simulator) &&
      [row.id, row.task, row.method, row.simulator, row.model].some((value) =>
        String(value || "")
          .toLowerCase()
          .includes(term),
      ),
  );
  const page = shown.slice(offset, offset + PAGE);
  const max = config.dataset.max_sources;
  const before = new Map(parent.data?.sources.map((s) => [s.run_id, s]));
  const kept = selectedIds.filter((id) => before.has(id));
  const labelsCarried = parentLabels.data?.items.filter((l) => selectedSet.has(l.run_id)).length;
  const features = versions.find((v) => v.channel === channel)?.features;
  const fraction = (config.dataset as { validation_fraction?: number }).validation_fraction;
  const nextVersion = existingName
    ? Math.max(0, ...versions.filter((v) => v.name === existingName).map((v) => v.version)) + 1
    : null;
  const invalid = !data?.operator || busy || missing.length > 0 || selectedIds.length > max || !selectedIds.length
    || !name.trim() || (newPlan && (!validSeed || (!!start.from && (!parent.data || !!parent.error))));
  function groupLabel(id: string) {
    const prior = before.get(id)?.group_label;
    return newPlan && prior ? prior : groups[id] ?? prior ?? "";
  }
  // Compare the draft to the original selection, independent of filtering, polling and row order.
  const initialIds = new Set(start.sourceIds);
  const dirty = name !== existingName || newPlan || channel !== (start.channel || channels[0] || "")
    || chosen.length !== initialIds.size
    || chosen.some(id => !initialIds.has(id) || groupLabel(id) !== (before.get(id)?.group_label ?? ""));
  useDraftNavigationGuard(dirty, discardTitle);
  const { ask, prompt } = useWorkbenchPrompt();
  async function close() {
    if (!busy && (!dirty || await ask({ title: discardTitle, action: "Discard changes" }))) onClose();
  }
  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (invalid) return;
    const form = e.currentTarget;
    setBusy(true);
    fail("");
    try {
      const saved = await submit<Dataset>(
        versionsPath,
        "dataset",
        { name: name.trim(), run_ids: selectedIds,
          split_groups: Object.fromEntries(selectedIds.map(id => [id, (newPlan ? groupLabel(id) : groups[id] ?? "").trim()])
            .filter(([, label]) => label)),
          ...(start.from ? { labels_from: start.from } : {}),
          ...(newPlan ? { split_seed: seed } : start.from ? { split_from: start.from } : {}) },
        config.revision,
      );
      // A confirmed exit during the request must not redirect the next page.
      if (form.isConnected) onSaved(saved);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const statusLabel = parent.data ? "In v" + parent.data.version : "Status";
  const visibleIds = new Set(shown.map(r => r.id));
  const allVisible = shown.length > 0 && shown.every(row => chosenSet.has(row.id));
  return (
    <>
    {prompt}
    <form className="page ds-page" onSubmit={save} aria-labelledby="dataset-form-title">
      <DataHeader
        back={{ onClick: close, label: "Back to Datasets" }}
        title={
          <>
            <span className="label">{existingName ? "Datasets · " + existingName : "Datasets"}</span>
            <h1 id="dataset-form-title">{existingName ? "Create dataset version" : "Create dataset"}</h1>
          </>
        }
      />
      <div className="ds-builder" inert={busy}>
        <div className="ds-builder-main">
          <section className="card ds-pad ds-fields">
            <label className="field">
              <span>Dataset name</span>
              <span className="ds-inputwrap">
                <input
                  className="input"
                  aria-label="Dataset name"
                  required
                  maxLength={config.dataset.max_name_length}
                  readOnly={!!existingName}
                  placeholder="e.g. Yellow cube grasp trials"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <span className="mono label">
                  {name.length} / {config.dataset.max_name_length}
                </span>
              </span>
            </label>
            <label className="field">
              <span>Data channel</span>
              <Select
                className="input"
                aria-label="Data channel"
                value={channel}
                disabled={!!(start.channel && (start.from || start.sourceIds)) || !channels.length}
                onValueChange={(value) => {
                  pick(value);
                  setSimulator("");
                  setChosen([]);
                  setOffset(0);
                }}
              >
                {!channels.length && <option value={channel}>{data ? "No eligible trajectories" : "Waiting for trajectories"}</option>}
                {channels.map((c) => (
                  <option key={c} value={c}>
                    {channelName(c)}
                  </option>
                ))}
              </Select>
              {features && <span className="label mono ds-clip">{features.join(" · ")}</span>}
            </label>
          </section>
          <section className="card ds-table-card" aria-labelledby="source-runs-title">
            <div className="card-head">
              <div className="ds-grow">
                <h2 id="source-runs-title">Source runs</h2>
                <span className="label">Choose the complete set of recorded trajectories for this version.</span>
              </div>
              {!!eligible.length && <label className="search ds-search sm">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  aria-label="Search eligible runs"
                  placeholder="Search eligible runs"
                  value={query}
                  onChange={(e) => {
                    search(e.target.value);
                    setOffset(0);
                  }}
                />
              </label>}
              {simulators.length > 1 && (
                <Select
                  className="btn ds-select"
                  aria-label="Simulator"
                  value={simulator}
                  onValueChange={(value) => {
                    setSimulator(value);
                    setOffset(0);
                  }}
                >
                  <option value="">All simulators</option>
                  {simulators.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </Select>
              )}
              {!!eligible.length && <button
                type="button"
                className="btn"
                disabled={!visibleIds.size || (!allVisible && new Set([...chosen, ...visibleIds]).size > max)}
                onClick={() =>
                  setChosen((old) =>
                    allVisible ? old.filter((id) => !visibleIds.has(id)) : Array.from(new Set([...old, ...visibleIds])),
                  )
                }
              >
                {allVisible ? "Clear " + visibleIds.size : "Select all " + visibleIds.size}
              </button>}
            </div>
            {missing.length > 0 && (
              <div className="ds-pad-x">
                <Banner
                  tone="warn"
                  action={
                    <button type="button" className="text-btn tone-warn" onClick={() => setChosen(selectedIds)}>
                      Use available sources
                    </button>
                  }
                >
                  {missing.length} previously selected {missing.length === 1 ? "run is" : "runs are"} no longer in the
                  active archive or not eligible for this channel. Review the remaining selection before saving.
                </Banner>
              </div>
            )}
            {(!data || !!shown.length) && <div className="table-scroll">
              <table className="data-table ds-runs">
                <thead>
                  <tr>
                    <th>
                      <span className="sr-only">Include</span>
                    </th>
                    <th>Task</th>
                    <th>Simulator · method</th>
                    <th>Capture session</th>
                    <th className="num">Transitions</th>
                    <th>Outcome</th>
                    <th>{statusLabel}</th>
                  </tr>
                </thead>
                <tbody>
                  {page.map((row) => {
                    const on = chosenSet.has(row.id);
                    const prior = before.get(row.id);
                    const outcome = outcomeView(typeof row.outcome === "string" ? row.outcome : null);
                    return (
                      <tr key={row.id} aria-selected={on}>
                        <td className="ds-run-check">
                          <input
                            type="checkbox"
                            aria-label={"Include " + row.id}
                            value={row.id}
                            checked={on}
                            disabled={!on && selectedIds.length >= max}
                            onChange={(e) =>
                              setChosen((old) => (e.target.checked ? [...old, row.id] : old.filter((id) => id !== row.id)))
                            }
                          />
                        </td>
                        <td className="ds-run-task">
                          <span className="ds-cell">
                            <span>{taskName(row.task)}</span>
                            <code className="label mono">{row.id}</code>
                          </span>
                        </td>
                        <td className="ds-run-method ds-muted ds-clip">{[row.simulator, row.method].filter(Boolean).join(" · ")}</td>
                        <td className="ds-run-session" data-label="Capture session">
                          <input className="input" aria-label={"Capture session for " + row.id} maxLength={128} disabled={!on}
                            placeholder="Optional" value={groupLabel(row.id)}
                            readOnly={prior?.group_origin === "recorded_session" || (newPlan && !!prior?.group_label)}
                            onChange={event => setGroups({...groups, [row.id]: event.target.value})} />
                        </td>
                        <td className="ds-run-count num mono" data-label="Transitions">{prior ? prior.sample_count.toLocaleString() : "On save"}</td>
                        <td className={"ds-run-outcome ds-tone-" + outcome.tone}>{outcome.text}</td>
                        <td className="ds-run-status label" data-label={statusLabel}>
                          {prior ? splitName(prior.split) : on && parent.data ? <span className="ds-accent">New</span> : row.versioned ? "In a version" : "Unversioned"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>}
            {!data && !error && (
              <div className="ds-pad" aria-busy="true">
                <span className="label" role="status">Loading trajectories</span>
                <Skeleton />
              </div>
            )}
            {data && !shown.length && (
              query || simulator ? <EmptyState icon="search" title="No matching trajectories." /> :
              <EmptyState icon="data" title="No completed runs with usable trajectories."
                action={<a className="btn" href={routeHref("simulation")}>Open Simulation</a>}>
                {sourceHint(channel)}
              </EmptyState>
            )}
            {!!shown.length && <div className="ds-pager">
              <span className="mono label">
                {shown.length ? offset + 1 + "–" + Math.min(shown.length, offset + PAGE) : 0} of {shown.length} eligible runs
              </span>
              <button type="button" className="btn" disabled={offset === 0} onClick={() => setOffset(offset - PAGE)}>
                Previous
              </button>
              <button type="button" className="btn" disabled={offset + PAGE >= shown.length} onClick={() => setOffset(offset + PAGE)}>
                Next
              </button>
            </div>}
          </section>
        </div>
        <aside className="card ds-pad ds-summary" aria-label="Version summary">
          <div className="ds-inline">
            <h2 className="h2">{nextVersion ? "Version " + nextVersion : "New dataset"}</h2>
            {parent.data && <span className="label">compared with v{parent.data.version}</span>}
          </div>
          <div className="ds-meter">
            <div className="mono ds-meter-row">
              <span>
                {selectedIds.length} / {max} sources
              </span>
              <span className="label">{Math.round((100 * selectedIds.length) / max)}%</span>
            </div>
            <div className="progress">
              <span style={{ width: (100 * selectedIds.length) / max + "%", background: "var(--text)" }} />
            </div>
          </div>
          <dl className="ds-rows">
            <div>
              <dt className="label">Transitions</dt>
              <dd className="mono">Counted when saved</dd>
            </div>
            {parent.data && (
              <>
                <div>
                  <dt className="label">Kept from v{parent.data.version}</dt>
                  <dd className="mono">{kept.length}</dd>
                </div>
                <div>
                  <dt className="label">Added sources</dt>
                  <dd className="mono">{selectedIds.length - kept.length}</dd>
                </div>
                <div>
                  <dt className="label">Removed sources</dt>
                  <dd className="mono">
                    {parent.data.sources.length - kept.length}
                    {missing.length > 0 && <span className="ds-warn"> · {missing.length} unavailable</span>}
                  </dd>
                </div>
                <div>
                  <dt className="label">Labels carried over</dt>
                  <dd className="mono">{labelsCarried ?? "—"}</dd>
                </div>
              </>
            )}
            <div>
              <dt className="label">Settings revision</dt>
              <dd className="mono" title={config.revision}>
                {config.revision.slice(0, 8)}
              </dd>
            </div>
          </dl>
          {fraction != null && (
            <div className="field">
              <span>Train / validation split</span>
              <SplitBar train={Math.round(100 - fraction * 100)} validation={Math.round(fraction * 100)} suffix="%" />
              <span className="label">
                {Math.round(fraction * 100)}% is the target for independent groups. Use one label for runs from the same capture session.
              </span>
              {(() => {
                // Whole groups go to one split, so a handful of groups cannot approach the target share.
                const identities = selected.map(({ id, capture_session_id }) => {
                  const prior = before.get(id);
                  const recorded = capture_session_id || (prior?.group_origin === "recorded_session" && prior.group_label);
                  if (recorded) return "recorded:" + recorded;
                  const label = groupLabel(id).trim();
                  if (label) return "declared:" + label;
                  return !newPlan && prior?.split_group || null;
                });
                if (identities.includes(null)) return <span className="label" role="note">
                  The independent group count is unknown until the split plan is saved.</span>;
                const count = new Set(identities).size;
                return count > 0 && count < 5 && <span className="label t-warn" role="note">
                  With {count} independent group{count === 1 ? "" : "s"} the split moves whole groups, so the share can be far from
                  {" "}{Math.round(fraction * 100)}%. Add runs from more capture sessions for a representative validation split.</span>;
              })()}
            </div>
          )}
          <label className="field">Split plan
            <Select aria-label="Split plan" value={splitMode} onValueChange={setSplitMode}>
              <option value="inherit">{start.from ? "Extend the current split plan" : "Use the default split plan"}</option>
              <option value="new">Start a split plan with a new seed</option>
            </Select>
          </label>
          {newPlan && <label className="field">New split seed
            <input aria-label="New split seed" className="input" type="number" min={0} max={2147483647} step={1} required value={seedText}
              onChange={event => setSeedText(event.target.value)} />
            <span className="label">Enter an integer from 0 to 2147483647. Capture sessions stay grouped.
              {priorSeed != null && ` Current seed: ${priorSeed}.`}</span>
          </label>}
          {newPlan && parent.error && <Banner tone="danger">{parent.error}</Banner>}
          {parent.data && (
            <span className="label">
              Labels carry over for kept runs whose recorded episode is unchanged. They are frozen into the new version.
            </span>
          )}
          {(error || failed) && <Banner tone="danger">{error || failed}</Banner>}
          {data && !data.operator && (
            <Banner tone="neutral" icon="lock">
              Workspace editor access is required to create a dataset.
            </Banner>
          )}
          <button className="btn primary lg" disabled={invalid}>
            <Icon name="tag" size={14} />
            {busy ? "Saving version…" : "Save version"}
          </button>
          <button type="button" className="btn lg" disabled={busy} onClick={close}>
            Cancel
          </button>
        </aside>
      </div>
    </form>
    </>
  );
}
