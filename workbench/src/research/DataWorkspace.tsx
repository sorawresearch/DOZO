// Datasets page (#data), the dataset library. Source: design/prototype/Data.dc.html.
// Reads the dataset versions the active workspace can see (GET /api/data/versions, newest saved first) and shows
// one card per dataset name. From here an editor opens a version (DatasetInspector), creates a dataset or its next
// version (DatasetBuilder, which posts to the same path), counts eligible simulation runs that are in no version
// yet (GET /api/data/sources, read on request) and reviews released physical development episodes
// (GET /api/scenes/worlds/development-episodes, read while that section is open). A viewer gets the same views
// read-only. The view is kept in the address (?version=ID, ?create=new|version, ?source=RUN, ?channel=ID) so
// Back, reloads and deep links restore it.
import { routeHref } from "../routes";
import { navigateInApp } from "../appNavigation";
import { PhysicalTraining, type PhysicalRelease } from "./PhysicalTraining";
import { LoadingState } from "../ui/LoadingState";
import { Select } from "../ui/Select";
import { ResearchSettings, useResearchSettings } from "./ResearchSettings";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, Skeleton, Time } from "../ui";
import {
  channelName,
  sourceHint,
  datasetChannels,
  initialParam,
  recordHref,
  rememberSelection,
  resource,
  versionsPath,
  type Dataset,
  type DatasetDetail,
  type Source,
} from "./api";
import { DatasetBuilder, type BuilderStart } from "./DatasetBuilder";
import { DatasetInspector } from "./DatasetInspector";
import { DataHeader, SplitBar } from "./data/media";
import "./data/data.css";

/**
 * The Datasets page. `ResearchSettings` supplies the workspace defaults (GET /api/research/workspace-defaults) to
 * every view below: poll cadences at once, and the dataset limits and the settings revision a write carries once
 * they have loaded.
 */
export default function DataWorkspace() {
  return (
    <ResearchSettings>
      <Workspace />
    </ResearchSettings>
  );
}

// The builder has its own address so Back leaves it: ?create=new for a dataset,
// ?version=ID&create=version for the next version of ID, ?source=RUN from a run.
// Returns null when the address does not ask for the builder. A next version carries only the parent's ID here:
// its name, channel and sources are read from the parent's detail before the builder mounts.
function builderFromLocation(): BuilderStart | null {
  const source = initialParam("source"), create = initialParam("create"), version = initialParam("version");
  if (source) return { name: "", sourceIds: [source], channel: initialParam("channel") };
  if (create === "version" && version) return { name: "", from: version };
  return create === "new" ? { name: "", channel: initialParam("channel") } : null;
}
/** The builder address for `start`, the inverse of `builderFromLocation`. Its name and source runs are not encoded. */
const builderHref = (start: BuilderStart) => recordHref("data", start.from ? { version: start.from, create: "version" }
  : { create: "new", ...(start.channel ? { channel: start.channel } : {}) });

// Links that end in #annotation or #augmentation open that tab of the linked version, or of the
// newest version once the list arrives. adoptLegacyLink rewrites such an address to #data?tab=…
// in place (no new history entry). The capturing popstate listener rewrites an in-app link before
// Datasets and its version view read the address; the first render calls it for a page load.
function adoptLegacyLink() {
  const tab = location.hash.slice(1);
  if (tab !== "annotation" && tab !== "augmentation") return;
  const url = new URL(location.href);
  url.hash = "data";
  url.searchParams.set("tab", tab);
  history.replaceState(history.state, "", url);
}
window.addEventListener("popstate", adoptLegacyLink, true);
// The tab ("annotation" or "augmentation") a rewritten link asked for when it named no version, so the page opens
// that tab of the newest version once the list arrives. Empty when the address names a version or another tab.
const newestTab = () => !initialParam("version") && ["annotation", "augmentation"].includes(initialParam("tab")) ? initialParam("tab") : "";

// The library's channel filter from ?channel=. With ?source= the channel names the run's channel for the
// builder instead, so the library is not filtered by it.
function channelFromLocation() {
  return initialParam("source") ? "" : initialParam("channel");
}

/**
 * Chooses the view from the address: the builder (?create or ?source, editors only), one version (?version) or
 * the library. Reads GET /api/data/versions at the workspace's versions_poll_ms; bumping `revision` after a save
 * forces an immediate re-read so the new version is listed before the builder hands over to it.
 */
function Workspace() {
  const config = useResearchSettings();
  const [legacyTab, setLegacyTab] = useState(() => { adoptLegacyLink(); return newestTab(); });
  const [revision, refresh] = useState(0),
    [selected, select] = useState(() => initialParam("version"));
  const [create, setCreate] = useState(builderFromLocation);
  const [requestedChannel, setRequestedChannel] = useState(channelFromLocation);
  // The shell keeps Datasets mounted when only its query changes. A canceled
  // traversal is stopped by the editor guard before this listener runs.
  // The listener is registered again after each view change so `current` is the address that view opened at;
  // a popstate that leaves #data or keeps the same address changes nothing here.
  useEffect(() => {
    const current = location.href;
    function restore() {
      if (location.hash !== "#data" || location.href === current) return;
      select(initialParam("version"));
      setLegacyTab(newestTab());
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
  // The server lists the newest saved version first. A tab link without a version opens on it once the list
  // arrives: the address is replaced (no new history entry) so Back skips the intermediate state.
  const newest = legacyTab && versions[0]?.id;
  useEffect(() => {
    if (!newest) return;
    history.replaceState(history.state, "", recordHref("data", { version: newest, tab: legacyTab }));
    select(newest);
    setLegacyTab("");
  }, [newest, legacyTab]);
  // A new version starts from its parent's name, channel and sources (GET /api/data/versions/ID). `start` stays
  // null until the detail of exactly that parent has answered, so the builder never mounts with another version's
  // runs after the address changes.
  const parent = usePoll<DatasetDetail>(create?.from ? resource(versionsPath, create.from) : null, config.ui.detail_poll_ms);
  const start: BuilderStart | null = create?.from
    ? parent.data?.id !== create.from ? null : {
      name: parent.data!.name, channel: parent.data!.channel, sourceIds: parent.data!.sources.map((s) => s.run_id), from: create.from }
    : create;
  // Opens version `id`, or the library for null. The address is replaced rather than pushed (rememberSelection),
  // keeping a library channel filter, and the window returns to the top of the new view.
  function open(id: string | null) {
    select(id || "");
    rememberSelection("data", id);
    window.scrollTo(0, 0);
  }
  // Closing a form this page opened returns to the entry it came from, so Back is not doubled.
  const opened = useRef(false);
  // navigateInApp asks the unsaved-draft guard first; `opened` is set only once the push goes ahead.
  const openBuilder = (next: BuilderStart) => void navigateInApp(builderHref(next), () => { opened.current = true; });
  // A builder reached by a deep link or a reload has no entry of this page behind it, so it navigates forward to
  // the parent version, the filtered library or the plain library instead of going back.
  useEffect(() => { if (!create) opened.current = false; }, [create]);
  function closeBuilder() {
    if (opened.current) history.back();
    else void navigateInApp(selected && start?.from ? recordHref("data", { version: selected })
      : requestedChannel ? recordHref("data", { channel: requestedChannel }) : routeHref("data"));
  }
  // The builder needs an editor (the list's `operator` flag) and the loaded workspace defaults, whose limits it
  // enforces and whose revision its POST carries. Until both hold, a builder address falls through to the version
  // or library view below.
  if (create?.from && !start && data?.operator && config.ready)
    return <div className="page ds-page">
      {parent.error ? <Banner tone="danger">{parent.error}</Banner> : <LoadingState label="Opening dataset version…" />}
    </div>;
  // The key remounts the builder, and so drops its draft, when it is asked to start from another version or run.
  // After a save, opening the new version replaces the builder's history entry, so Back does not reopen the form.
  if (start && data?.operator && config.ready)
    return (
      <DatasetBuilder
        key={start.from ?? start.sourceIds?.[0]}
        start={start}
        versions={versions}
        onClose={closeBuilder}
        onSaved={(v) => {
          opened.current = false;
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
        newVersion={(d: DatasetDetail) => openBuilder({ name: d.name, from: d.id })}
      />
    );
  return (
    <Library
      data={data}
      requestedChannel={requestedChannel}
      error={error}
      open={open}
      create={openBuilder}
    />
  );
}

/**
 * The dataset library: summary counts, a name filter, a channel filter and one card per dataset name.
 *
 * @param data The GET /api/data/versions answer; undefined or null while the first read is pending. Its
 *   `operator` flag says whether the caller may create versions (a workspace editor).
 * @param requestedChannel The ?channel= filter, or "" for every channel. A channel no version or built-in
 *   channel uses is ignored.
 * @param error The message of the last failed list read, shown above the retained list.
 * @param open Opens a version by ID.
 * @param create Opens the builder for a new dataset in the selected channel.
 */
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
  // Physical development episodes are read only while their section is open, once per opening (live = false).
  const physical = usePoll<{ episodes: PhysicalRelease[] }>(
    showPhysical ? "/api/scenes/worlds/development-episodes" : null, config.ui.sources_poll_ms, 0, false);
  // Listing eligible runs scans the run archive, so it waits for "Check eligible runs". Each click bumps
  // `sourceCheck`, which forces one fresh read; the list is not polled afterwards.
  const [sourceCheck, checkSources] = useState(0);
  const sources = usePoll<{ sources: Source[] }>(
    sourceCheck ? "/api/data/sources" : null, config.ui.sources_poll_ms, sourceCheck, false,
  );
  const versions = data?.versions || [];
  // One family per dataset name, each ordered from the highest version number down, so family[0] is the latest.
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
  // Null (shown as "—") when a host omits the `versioned` flag, so an unknown count is never read as zero.
  const unversioned = sources.data?.sources.every((s) => typeof s.versioned === "boolean")
    ? sources.data.sources.filter((s) => !s.versioned).length
    : null;
  const operator = !!data?.operator;
  // Create dataset stays disabled for a viewer; the read-only banner under the header says why.
  return (
    <div className="page ds-page">
      <DataHeader title="Datasets" sub="Versioned trajectories from recorded experiments.">
        {operator && <a className="btn" href={location.pathname + "?tab=hub&import=dataset#integrations"}>Import from Hugging Face</a>}
        <button className="btn primary lg" disabled={!operator} onClick={() => create({ name: "", channel })}>
          <Icon name="plus" stroke={2} />
          Create dataset
        </button>
      </DataHeader>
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
          <div key={k}>
            <span className="label">{k}</span>
            <span className="stat-value">
              {v == null ? "—" : v.toLocaleString()}
            </span>
          </div>
        ))}
        <div>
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
      <div className="ds-toolbar ds-library-filter" role="search" aria-label="Filter datasets">
        <h2 className="h2">Dataset versions</h2>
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
      </div>
      {!data && !error && (
        <section className="ds-cards" aria-label="Dataset catalog">
          {[0, 1].map((i) => (
            <div className="card ds-dcard ds-loading" key={i}>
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
            action={<a className={"btn lg" + (operator ? "" : " primary")} href={routeHref("simulation")}>Open Simulation</a>}
          >
            {sourceHint(channel)} Scene editor demonstrations go directly to{" "}
            <a href={recordHref("training", {view: "runs", launch: "scene"})}>scene training</a>. Register compatible Hugging Face imports under{" "}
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
      <details className="ds-reviewed" onToggle={event => setShowPhysical(event.currentTarget.open)}><summary>Reviewed physical development episodes</summary>
        {physical.error && <Banner tone="warn">{physical.error}</Banner>}
        {showPhysical && !physical.data && !physical.error && <p>Loading physical episodes…</p>}
        {physical.data?.episodes.length === 0 && <p>No released development episodes.</p>}
        {physical.data?.episodes.map(ep => <p key={ep.family_id + ep.trial_id}>
          <a href={"/api/scenes/worlds/" + ep.family_id + "/trials/" + ep.trial_id + "/development"} download>
            {ep.family_name} · {ep.trial_id.slice(-8)} · {ep.verdict}</a> · {ep.release_reason} · <a href={"/api/scenes/worlds/" + ep.family_id + "/trials/" + ep.trial_id + "/views"} download>Download learning views</a></p>)}
        {showPhysical && operator && physical.data && !physical.unavailable && <PhysicalTraining episodes={physical.data.episodes} revision={config.revision} refreshMs={config.ui.versions_poll_ms}/>}
      </details>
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

/**
 * One dataset name in the library: its latest version's facts and split, chips for its five newest versions
 * (oldest on the left) and how the latest differs from the version before it (channel, source runs, then
 * transitions).
 *
 * @param family The versions sharing one name, highest version number first; never empty.
 * @param open Opens a version by ID. The title link also carries a real ?version= address for a new tab.
 */
function DatasetCard({ family, open }: { family: Dataset[]; open: (id: string) => void }) {
  const [latest, previous] = family;
  // Episodes with working labels, whether settled or marked for review; null when the host reports no label counts.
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
            {channelName(latest.channel)} · saved <Time at={latest.created_at} />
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
