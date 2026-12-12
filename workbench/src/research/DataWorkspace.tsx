import { routeHref } from "../routes";
import { navigateInApp } from "../appNavigation";
import { PhysicalTraining, type PhysicalRelease } from "./PhysicalTraining";
import { LoadingState } from "../ui/LoadingState";
import { Select } from "../ui/Select";
// Dataset library. Source: design/prototype/Data.dc.html.
import { ResearchSettings, useResearchSettings } from "./ResearchSettings";
import { useEffect, useMemo, useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, Skeleton } from "../ui";
import {
  channelName,
  sourceHint,
  datasetChannels,
  initialParam,
  recordHref,
  rememberSelection,
  timestamp,
  versionsPath,
  type Dataset,
  type DatasetDetail,
  type Source,
} from "./api";
import { DatasetBuilder, type BuilderStart } from "./DatasetBuilder";
import { DatasetInspector } from "./DatasetInspector";
import { DataHeader, SplitBar } from "./data/media";
import "./data/data.css";

export default function DataWorkspace() {
  return (
    <ResearchSettings>
      <Workspace />
    </ResearchSettings>
  );
}

function builderFromLocation(): BuilderStart | null {
  const source = initialParam("source");
  return source ? { name: "", sourceIds: [source], channel: initialParam("channel") } : null;
}

function channelFromLocation() {
  return initialParam("source") ? "" : initialParam("channel");
}

function Workspace() {
  const config = useResearchSettings();
  const [revision, refresh] = useState(0),
    [selected, select] = useState(() => initialParam("version"));
  const [create, setCreate] = useState(builderFromLocation);
  const [requestedChannel, setRequestedChannel] = useState(channelFromLocation);
  // The shell keeps Datasets mounted when only its query changes. A cancelled
  // traversal is stopped by the editor guard before this listener runs.
  useEffect(() => {
    const current = location.href;
    function restore() {
      if (location.hash !== "#data" || location.href === current) return;
      select(initialParam("version"));
      setCreate(builderFromLocation());
      setRequestedChannel(channelFromLocation());
    }
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [create, selected, requestedChannel]);
  const { data, error } = usePoll<{ operator: boolean; versions: Dataset[] }>(
    versionsPath,
    config.ui.versions_poll_ms,
    revision,
  );
  const versions = data?.versions || [];
  function open(id: string | null) {
    select(id || "");
    rememberSelection("data", id);
    window.scrollTo(0, 0);
  }
  if (create !== null && data?.operator && config.ready)
    return (
      <DatasetBuilder
        key={create.from ?? create.sourceIds?.[0]}
        start={create}
        versions={versions}
        onClose={() => {
          setCreate(null);
          rememberSelection("data", selected || null);
        }}
        onSaved={(v) => {
          setCreate(null);
          refresh((n) => n + 1);
          open(v.id);
        }}
      />
    );
  if (selected)
    return (
      <DatasetInspector
        key={selected}
        id={selected}
        versions={versions}
        canEdit={!!data?.operator}
        back={() => open(null)}
        open={open}
        newVersion={(d: DatasetDetail) =>
          setCreate({ name: d.name, channel: d.channel, sourceIds: d.sources.map((s) => s.run_id), from: d.id })
        }
      />
    );
  return (
    <Library
      data={data}
      requestedChannel={requestedChannel}
      error={error}
      open={open}
      create={(start) => setCreate(start)}
    />
  );
}

function Library({
  data,
  requestedChannel,
  error,
  open,
  create,
}: {
  data?: { operator: boolean; versions: Dataset[] } | null;
  requestedChannel: string;
  error?: string | null;
  open: (id: string) => void;
  create: (start: BuilderStart) => void;
}) {
  const config = useResearchSettings();
  const [query, search] = useState("");
  const [showPhysical, setShowPhysical] = useState(false);
  const physical = usePoll<{ episodes: PhysicalRelease[] }>(
    showPhysical ? "/api/scenes/worlds/development-episodes" : null, config.ui.sources_poll_ms, 0, false);
  const [sourceCheck, checkSources] = useState(0);
  const sources = usePoll<{ sources: Source[] }>(
    sourceCheck ? "/api/data/sources" : null, config.ui.sources_poll_ms, sourceCheck, false,
  );
  const versions = data?.versions || [];
  const families = useMemo(() => {
    const byName = new Map<string, Dataset[]>();
    for (const version of [...(data?.versions ?? [])].sort((a, b) => b.version - a.version)) {
      const family = byName.get(version.name);
      if (family) family.push(version);
      else byName.set(version.name, [version]);
    }
    return Array.from(byName.values());
  }, [data?.versions]);
  // A recipe can link to its channel before the first version is saved.
  const channels = Array.from(new Set([...datasetChannels.keys(), ...versions.map((v) => v.channel)]));
  const channel = channels.includes(requestedChannel) ? requestedChannel : "";
  function setChannel(next: string) {
    if (next !== requestedChannel) navigateInApp(next ? recordHref("data", { channel: next }) : routeHref("data"));
  }
  // A dataset name can span channels. Pick the latest compatible version, even when it is older.
  const matches = channel ? families.map(family => family.filter(v => v.channel === channel)) : families;
  const term = query.trim().toLowerCase();
  const shown = matches.filter(([latest]) => latest && (latest.name + " " + latest.id).toLowerCase().includes(term));
  const unversioned = sources.data?.sources.every((s) => typeof s.versioned === "boolean")
    ? sources.data.sources.filter((s) => !s.versioned).length
    : null;
  const operator = !!data?.operator;
  return (
    <div className="page ds-page">
      <DataHeader title="Datasets" sub="Versioned trajectories from recorded experiments.">
        <label className="search ds-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="Find a dataset"
            placeholder="Find a dataset"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <Select
          className="btn ds-select"
          aria-label="Data channel"
          value={channel}
          onValueChange={setChannel}
        >
          <option value="">All channels</option>
          {channels.map((c) => (
            <option key={c} value={c}>
              {channelName(c)}
            </option>
          ))}
        </Select>
        {operator && <a className="btn" href={location.pathname + "?tab=hub&import=dataset#integrations"}>Import from Hub</a>}
        <button className="btn primary lg" disabled={!operator} onClick={() => create({ name: "", channel })}>
          <Icon name="plus" stroke={2} />
          Create dataset
        </button>
      </DataHeader>
      <details onToggle={event => setShowPhysical(event.currentTarget.open)}><summary>Reviewed physical development episodes</summary>
        {physical.error && <Banner tone="warn">{physical.error}</Banner>}
        {showPhysical && !physical.data && !physical.error && <p>Loading physical episodes…</p>}
        {physical.data?.episodes.length === 0 && <p>No released development episodes.</p>}
        {physical.data?.episodes.map(ep => <p key={ep.family_id + ep.trial_id}>
          <a href={"/api/scenes/worlds/" + ep.family_id + "/trials/" + ep.trial_id + "/development"} download>
            {ep.family_name} · {ep.trial_id.slice(-8)} · {ep.verdict}</a> · {ep.release_reason} · <a href={"/api/scenes/worlds/" + ep.family_id + "/trials/" + ep.trial_id + "/views"} download>Download learning views</a></p>)}
        {showPhysical && operator && physical.data && !physical.unavailable && <PhysicalTraining episodes={physical.data.episodes} revision={config.revision} refreshMs={config.ui.versions_poll_ms}/>}
      </details>
      {error && <Banner tone="danger">{error}</Banner>}
      {data && !operator && (
        <Banner tone="neutral" icon="lock">
          Read-only access. A workspace editor can create dataset versions.
        </Banner>
      )}
      <section className="ds-stats" aria-label="Dataset summary">
        {[
          ["Datasets", data ? families.length : null],
          ["Saved versions", data ? versions.length : null],
          [
            "Transitions in latest versions",
            data ? families.reduce((n, [v]) => n + v.sample_count, 0) : null,
          ],
        ].map(([k, v]) => (
          <div className="card" key={k}>
            <span className="label">{k}</span>
            <span className="stat-value">
              {v == null ? "—" : v.toLocaleString()}
            </span>
          </div>
        ))}
        <div className="card">
          <span className="label">Eligible runs not in any version</span>
          {sourceCheck > 0 && !sources.data && !sources.error
            ? <LoadingState label="Checking eligible runs…" />
            : <>
              {sourceCheck > 0 && <span className="stat-value">{unversioned?.toLocaleString() ?? "—"}</span>}
              <button className="text-btn" type="button" onClick={() => checkSources(n => n + 1)}>
                {sourceCheck ? "Check again" : "Check eligible runs"}
              </button>
            </>}
          {sources.error && <span role="alert">{sources.error}</span>}
        </div>
      </section>
      {!data && !error && (
        <section className="ds-cards" aria-label="Dataset catalog">
          {[0, 1].map((i) => (
            <div className="card ds-dcard" key={i}>
              <Skeleton width="60%" height={18} />
              <Skeleton width="40%" />
              {i === 0 ? <LoadingState label="Loading datasets…" /> : <Skeleton height={6} />}
            </div>
          ))}
        </section>
      )}
      {data && !versions.length && (
        <div className="card">
          <EmptyState
            icon="data"
            title="Build a dataset from runs"
            action={
              <div className="empty-actions">
                {operator && (
                  <button className="btn primary lg" onClick={() => create({ name: "", channel })}>
                    <Icon name="plus" stroke={2} />
                    Create dataset
                  </button>
                )}
                <a className={"btn lg" + (operator ? "" : " primary")} href={routeHref("simulation")}>Open Simulation</a>
              </div>
            }
          >
            {sourceHint(channel)} Scene Studio demonstrations go directly to{" "}
            <a href={recordHref("training", {view: "runs", launch: "scene"})}>scene training</a>. Register compatible Hub imports under{" "}
            <a href={routeHref("foundation")}>Foundation models</a>.
          </EmptyState>
        </div>
      )}
      {data && versions.length > 0 && !shown.length && (
        <div className="card">
          <EmptyState icon="search" title="No datasets match these filters." action={
            <button className="btn" onClick={() => { search(""); setChannel(""); }}>Clear filters</button>
          } />
        </div>
      )}
      <section className="ds-cards" aria-label="Datasets">
        {shown.map((family) => (
          <DatasetCard key={family[0].name} family={family} open={open} />
        ))}
      </section>
      {unversioned ? (
        <Banner
          tone="info"
          action={
            operator && (
              <button className="text-btn tone-info" onClick={() => create({ name: "", channel })}>
                Review runs
              </button>
            )
          }
        >
          {unversioned} completed {unversioned === 1 ? "run" : "runs"} with usable trajectories{" "}
          {unversioned === 1 ? "is" : "are"} not in any dataset version yet.
        </Banner>
      ) : null}
    </div>
  );
}

function DatasetCard({ family, open }: { family: Dataset[]; open: (id: string) => void }) {
  const [latest, previous] = family;
  const labeled = latest.labels ? latest.labels.labeled + latest.labels.review : null;
  let delta = "First version";
  if (previous && previous.channel !== latest.channel) {
    delta = "Channel changed since v" + previous.version;
  } else if (previous) {
    const runs = latest.run_count - previous.run_count,
      samples = latest.sample_count - previous.sample_count;
    delta = runs
      ? (runs > 0 ? "+" : "−") + Math.abs(runs) + " runs since v" + previous.version
      : samples
        ? (samples > 0 ? "+" : "−") + Math.abs(samples).toLocaleString() + " transitions since v" + previous.version
        : "Same size as v" + previous.version;
  }
  return (
    <article className="card ds-dcard">
      <div className="ds-dcard-head">
        <span className="ds-glyph">
          <Icon name="data" size={20} />
        </span>
        <div className="ds-dcard-title">
          <h2>
            <a
              href={"?version=" + encodeURIComponent(latest.id) + "#data"}
              className="ds-stretch"
              onClick={(e) => {
                e.preventDefault();
                open(latest.id);
              }}
            >
              {latest.name}
            </a>
            <span className="chip mono ds-chip-on">v{latest.version}</span>
          </h2>
          <span className="label">
            {channelName(latest.channel)} · saved {timestamp(latest.created_at)}
          </span>
        </div>
        <Icon name="right" className="ds-faint" />
      </div>
      <dl className="ds-dcard-facts">
        <div>
          <dt className="label">Transitions</dt>
          <dd className="mono">{latest.sample_count.toLocaleString()}</dd>
        </div>
        <div>
          <dt className="label">Source runs</dt>
          <dd className="mono">{latest.run_count}</dd>
        </div>
        <div>
          <dt className="label">Annotated</dt>
          <dd className="mono">{labeled == null ? "—" : labeled + " / " + latest.run_count}</dd>
        </div>
      </dl>
      <SplitBar train={latest.splits.train} validation={latest.splits.validation} />
      <div className="ds-dcard-foot">
        {family
          .slice(0, 5)
          .reverse()
          .map((v) => (
            <button
              key={v.id}
              className={"chip mono ds-raise" + (v === latest ? " ds-chip-on" : "")}
              aria-label={"Open " + v.name + " v" + v.version}
              onClick={() => open(v.id)}
            >
              v{v.version}
            </button>
          ))}
        <span className="spacer" />
        <span className="label ds-inline">
          <Icon name="branch" size={13} />
          {delta}
        </span>
      </div>
    </article>
  );
}
