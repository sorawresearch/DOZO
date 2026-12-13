// One dataset version on the Datasets page (#data?version=ID). Source: design/prototype/DatasetInspector.dc.html.
// Reads the version's manifest (GET /api/data/versions/ID/manifest, once per opening) and its episode index
// (GET /api/data/versions/ID/episodes?view=registry, through useEpisodes). The tabs show episodes and their media,
// state/action pairs, a paged signal explorer, source lineage with downloads, the changes against the previous
// version, and the Annotation and Augmentation editors. An editor can also open "Train on this version" and start
// the next version from Version details. The selected tab is kept in ?tab= so reloads and Back restore it.
import { Select } from "../ui/Select";
import { useResearchSettings } from "./ResearchSettings";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon, Time } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import { useWorkbenchPrompt } from "../ui/useWorkbenchPrompt";
import {
  channelName,
  initialParam,
  recordHref,
  resource,
  splitName,
  versionsPath,
  type Dataset,
  type DatasetDetail,
} from "./api";
import { DetailDialog } from "./WorkspaceTools";
// The signal explorer and the two editors load with their tab, so opening a version fetches only the episode views.
const SamplePreview = lazy(() => import("./SamplePreview").then(m => ({default: m.SamplePreview})));
const AnnotationTab = lazy(() => import("./AnnotationWorkspace"));
const AugmentationTab = lazy(() => import("./AugmentationWorkspace"));
import { EpisodeGrid } from "./data/EpisodeGrid";
import { PairPreview } from "./data/PairPreview";
import { useEpisodes } from "./data/media";
import "./data/data.css";

/** The version's views in tab order, each with its icon name. The label's kebab-case form is its ?tab= key. */
const tabs = [
  ["Episodes", "video"],
  ["Pairs", "pair"],
  ["Signals", "curve"],
  ["Sources", "branch"],
  ["Version changes", "tag"],
  ["Annotation", "edit"],
  ["Augmentation", "wand"],
] as const;
/** A tab's label, which also names its ?tab= key. */
type Tab = (typeof tabs)[number][0];

/** The ?tab= value of a tab, e.g. "version-changes". The training page receives it as `datasetTab`. */
function tabKey(tab: Tab) {
  return tab.toLowerCase().replaceAll(" ", "-");
}

/** The tab named by ?tab=, or Episodes for a missing or unknown key. */
function tabFromLocation(): Tab {
  const key = initialParam("tab");
  return tabs.find(([name]) => tabKey(name) === key)?.[0] ?? "Episodes";
}

/**
 * One dataset version. The parent remounts it (key = id) for each version, so every read and draft belongs to one ID.
 *
 * @param id The version ID to show.
 * @param versions The listed versions of the workspace. They name the version before its manifest answers and
 *   supply the version picker and the previous version for Version changes.
 * @param canEdit Whether the caller is a workspace editor (the list's `operator` flag). It shows "Train on this
 *   version" and "New version"; the server checks the role again on every write.
 * @param newVersion Opens the builder for the next version of this one.
 * @param back Returns to the library.
 * @param open Opens another version by ID.
 */
export function DatasetInspector({
  id,
  versions,
  canEdit,
  newVersion,
  back,
  open,
}: {
  id: string;
  versions: Dataset[];
  canEdit: boolean;
  newVersion: (dataset: DatasetDetail) => void;
  back: () => void;
  open: (id: string) => void;
}) {
  const config = useResearchSettings();
  const [showDetails, setDetails] = useState(false);
  const [tab, setTab] = useState(tabFromLocation);
  // Back and Forward between entries of this version restore their tab. A popstate to another page or version
  // is left to the parent, which remounts this view.
  useEffect(() => {
    const restore = () => {
      if (location.hash === "#data" && initialParam("version") === id) setTab(tabFromLocation());
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [id]);
  // Annotation and Augmentation keep drafts; leaving their tab or this version asks first.
  // The editors report their dirty state through onDirty; a ref is enough because only these handlers read it.
  const drafted = useRef(false);
  const onDirty = useCallback((dirty: boolean) => { drafted.current = dirty; }, []);
  const { ask, prompt } = useWorkbenchPrompt();
  // Resolves true when there is no draft or the user chose to discard it.
  async function leave() {
    return !drafted.current || !!await ask({
      title: tab === "Annotation" ? "Discard unsaved labels?" : "Discard unsaved recipe changes?", action: "Discard changes" });
  }
  // Writes ?tab= into the current history entry (replace, not push), so tabs do not add Back steps.
  function rememberTab(next: Tab) {
    const url = new URL(location.href);
    url.searchParams.set("tab", tabKey(next));
    history.replaceState(history.state, "", url);
  }
  async function change(next: Tab) {
    if (next === tab || !await leave()) return;
    rememberTab(next);
    setTab(next);
  }
  // The run the Pairs tab shows; set when an episode card opens its pairs.
  const [pairRun, setPairRun] = useState<string | null>(null);
  // A saved version is immutable, so its manifest is read once (live = false) rather than polled.
  const { data: detail, error } = usePoll<DatasetDetail>(resource(versionsPath, id) + "/manifest", config.ui.detail_poll_ms, 0, false);
  // Passing `id` starts the episode index read beside the manifest instead of after it.
  const { episodes, indexed } = useEpisodes(detail, 0, id);
  // The list the page came from already names this version and its counts.
  const head: Dataset | undefined = detail ?? versions.find((v) => v.id === id);
  const family = versions.filter((v) => head && v.name === head.name).sort((a, b) => b.version - a.version);
  // `family` is ordered newest first, so the first lower number is the version just before this one. Its manifest
  // is read only while Version changes is open.
  const previous = family.find((v) => head && v.version < head.version);
  const prior = usePoll<DatasetDetail>(
    tab === "Version changes" && previous ? resource(versionsPath, previous.id) + "/manifest" : null,
    config.ui.detail_poll_ms, 0, false,
  );
  // A version that cannot be read has no frame to show: the page says so in place of the dataset.
  if (!detail && error)
    return (
      <div className="page ds-page">
        <header className="page-header">
          <button className="icon-btn bordered" onClick={back} aria-label="Back to Datasets">
            <Icon name="left" />
          </button>
          <div className="page-title">
            <h1>Dataset version</h1>
          </div>
        </header>
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      </div>
    );
  // Label and media counts are meaningful only from the episode index; the manifest fallback has neither, so
  // they show "—" until `indexed`.
  const labeled = episodes?.filter((e) => e.annotation).length;
  const withFrames = indexed ? episodes!.filter((e) => e.media && !e.media.reason).length : null;
  const cameras = new Set(episodes?.flatMap((e) => e.media?.cameras ?? []));
  const oldSources = new Map(prior.data?.sources.map((s) => [s.run_id, s]));
  const sources = detail?.sources ?? [];
  const currentSources = new Map(sources.map((s) => [s.run_id, s]));
  // A kept run whose pinned native data, channel projection or result digest differs from the previous version.
  const updated = sources.filter((s) => {
    const p = oldSources.get(s.run_id);
    return p && (s.sha256 !== p.sha256 || s.channel_sha256 !== p.channel_sha256 || s.result_sha256 !== p.result_sha256);
  });
  const reassigned = sources.filter((s) => oldSources.has(s.run_id) && oldSources.get(s.run_id)?.split !== s.split);
  // The training link carries this version and the open tab, so Back and Cancel on the training form return here.
  const version = { version: id };
  return (
    <article className="page ds-page" aria-label="Dataset details">
      {prompt}
      <header className="page-header">
        <button className="icon-btn bordered" onClick={async () => { if (await leave()) back(); }} aria-label="Back to Datasets">
          <Icon name="left" />
        </button>
        <div className="page-title">
          <div className="ds-inline ds-wrap">
            <h1>{head?.name ?? "Dataset version"}</h1>
            {family.length > 1 ? (
              <Select
                className="btn mono ds-vselect"
                aria-label="Version"
                value={id}
                onValueChange={async (next) => {
                  if (!await leave()) return;
                  open(next);
                  // The other version opens on the same tab. This runs after open(), whose address rewrite
                  // drops ?tab=, and before the remounted view reads the address.
                  rememberTab(tab);
                }}
              >
                {family.map((v) => (
                  <option key={v.id} value={v.id}>
                    v{v.version}
                  </option>
                ))}
              </Select>
            ) : head && (
              <span className="chip mono">v{head.version}</span>
            )}
          </div>
          {head && <span className="mono label">
            {channelName(head.channel)} · saved <Time at={head.created_at} /> · fp {head.digest.slice(0, 4)}…
            {head.digest.slice(-4)}
          </span>}
        </div>
        <div className="page-tools">
          <button type="button" className="btn" disabled={!detail} onClick={() => setDetails(true)}>
            <Icon name="file" size={14} />
            Version details
          </button>
          {canEdit && (
            <a className="btn primary lg" href={recordHref("training", { ...version, datasetTab: tabKey(tab) })}>
              Train on this version
              <Icon name="arrow-right" size={14} stroke={2} />
            </a>
          )}
        </div>
      </header>
      <section className="stat-grid" aria-label="Version summary">
        {[
          ["Episodes", head?.run_count.toLocaleString() ?? "—"],
          ["Transitions", head?.sample_count.toLocaleString() ?? "—"],
          ["Training", head?.splits.train.toLocaleString() ?? "—"],
          ["Validation", head?.splits.validation.toLocaleString() ?? "—"],
          [
            "Episodes with frames",
            withFrames == null ? "—" : withFrames,
            withFrames == null ? "" : cameras.size ? cameras.size + (cameras.size === 1 ? " camera" : " cameras") : "",
          ],
          [
            "Annotated",
            indexed ? labeled : "—",
            indexed && head ? "/ " + head.run_count + " · " + (head.run_count - (labeled ?? 0)) + " to do" : "",
            true,
          ],
        ].map(([k, v, unit, accent]) => (
          <div key={String(k)}>
            <span className="label">{k}</span>
            <span className="stat-value">
              {v}
              {unit && <span className={"label ds-unit" + (accent ? " ds-accent" : "")}>{unit}</span>}
            </span>
          </div>
        ))}
      </section>
      <nav className="line-tabs" role="tablist" aria-label="Dataset views">
        {tabs.map(([t, icon]) => (
          <button type="button" role="tab" key={t} aria-selected={tab === t} onClick={() => change(t)}>
            <Icon name={icon} size={14} />
            {t}
            {t === "Episodes" && <span className="mono label">{head?.run_count ?? "—"}</span>}
          </button>
        ))}
      </nav>
      {!detail && (
        <section className="card ds-pad" aria-label={tab}>
          <LoadingState label="Loading dataset version…" />
        </section>
      )}
      {detail && tab === "Episodes" && (
        <EpisodeGrid
          detail={detail}
          episodes={episodes}
          indexed={indexed}
          openPair={(run) => {
            setPairRun(run);
            change("Pairs");
          }}
        />
      )}
      {detail && tab === "Pairs" && episodes && (
        <PairPreview detail={detail} episodes={episodes} runId={pairRun} onRun={setPairRun} />
      )}
      {/* The explorer pages by the workspace preview size, so it waits for the loaded workspace defaults. */}
      {detail && tab === "Signals" && (
        <section className="card ds-pad">
          <Suspense fallback={<p role="status">Loading sample…</p>}>{config.ready ? <SamplePreview detail={detail} /> : <p role="status">Loading sample…</p>}</Suspense>
        </section>
      )}
      {/* Each pinned source downloads as its native trajectory (JSONL) and its result record (JSON), as frozen into this version. */}
      {/* Both come from /api/data/versions/ID/sources/RUN/native and /result. */}
      {detail && tab === "Sources" && (
        <section className="card ds-table-card" aria-labelledby="lineage-title">
          <div className="card-head">
            <h2 id="lineage-title">Source lineage</h2>
            <span className="label">Pinned native data, result and channel objects for each run.</span>
          </div>
          <div className="table-scroll">
            <table className="data-table" aria-label="Source lineage">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Method</th>
                  <th>Split</th>
                  <th className="num">Transitions</th>
                  <th>Source SHA-256</th>
                  <th>Saved artifacts</th>
                </tr>
              </thead>
              <tbody>
                {detail.sources.map((s) => (
                  <tr key={s.run_id}>
                    <td>
                      <span className="ds-cell">
                        <a target="_top" href={recordHref("simulation", { run: s.run_id })}>
                          {s.run_id}
                        </a>
                        <span className="label">
                          {s.simulator} · {s.task}
                        </span>
                      </span>
                    </td>
                    <td>
                      <span className="ds-cell">
                        {s.method}
                        <span className="label">{s.model}</span>
                      </span>
                    </td>
                    <td>{splitName(s.split)}{s.group_label && <div className="label">{s.group_label}</div>}</td>
                    <td className="num mono">{s.sample_count.toLocaleString()}</td>
                    <td>
                      <code className="mono" title={s.sha256}>
                        {s.sha256.slice(0, 12)}
                      </code>
                    </td>
                    <td>
                      <span className="ds-inline">
                        {(["native", "result"] as const).map((kind) => (
                          <a
                            key={kind}
                            className="ds-link"
                            download
                            href={resource(versionsPath, id) + "/sources/" + encodeURIComponent(s.run_id) + "/" + kind}
                          >
                            <Icon name="download" size={13} />
                            {kind === "native" ? "Native data" : "Result"}
                          </a>
                        ))}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {/* The editors report unsaved drafts through onDirty, so tab and version changes can ask before discarding. */}
      {detail && (tab === "Annotation" || tab === "Augmentation") && (
        <Suspense fallback={<LoadingState label={"Loading " + tab.toLowerCase() + "…"} />}>
          {tab === "Annotation" ? <AnnotationTab version={detail} onDirty={onDirty} />
            : <AugmentationTab version={detail} onDirty={onDirty} />}
        </Suspense>
      )}
      {/* Counts compare with the listed summary of the previous version; source lists compare with its manifest. */}
      {/* After a failed re-read the last comparison stays on screen with a note. */}
      {detail && tab === "Version changes" && (
        <section className="card ds-pad ds-changes">
          <h2 className="h2">Version changes</h2>
          {!previous ? (
            <EmptyState icon="tag" title="First version">
              This is the first version of this dataset.
            </EmptyState>
          ) : prior.error && !prior.data ? (
            <Banner tone="danger">{prior.error}</Banner>
          ) : !prior.data ? (
            <span className="label" role="status">
              Loading previous version
            </span>
          ) : (
            <>
              {prior.error && <span className="label" role="status">Showing the last version comparison.</span>}
              <span className="label ds-inline">
                <Icon name="branch" size={13} /> v{previous.version} → v{detail.version}
              </span>
              <div className="stat-grid">
                {[
                  ["Transitions", detail.sample_count - previous.sample_count],
                  ["Training", detail.splits.train - previous.splits.train],
                  ["Validation", detail.splits.validation - previous.splits.validation],
                ].map(([k, v]) => (
                  <div key={k}>
                    <span className="label">{k}</span>
                    <span className={"stat-value " + (+v > 0 ? "delta-up" : +v < 0 ? "delta-down" : "")}>
                      {+v > 0 ? "+" : ""}
                      {v.toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
              <dl className="ds-rows">
                {[
                  ["Added sources", detail.sources.filter((s) => !oldSources.has(s.run_id)).map((s) => s.run_id)],
                  ["Removed sources", Array.from(oldSources.keys()).filter((r) => !currentSources.has(r))],
                  ["Updated source contents", updated.map((s) => s.run_id)],
                  ["Reassigned split", reassigned.map((s) => s.run_id)],
                ].map(([label, ids]) => (
                  <div key={String(label)}>
                    <dt className="label">{label}</dt>
                    <dd className="mono ds-wrapcell">{(ids as string[]).join(", ") || "None"}</dd>
                  </div>
                ))}
                <div>
                  <dt className="label">Split plan</dt>
                  <dd className="mono">{detail.split_policy?.plan_id ?? "Historical per-version assignment"}</dd>
                </div>
                <div>
                  <dt className="label">Labels frozen into this version</dt>
                  <dd className="mono">
                    {detail.annotations
                      ? detail.annotations.count + (detail.annotations.count === 1 ? " episode" : " episodes") + ", carried from v" + (versions.find((v) => v.id === detail.annotations!.from_version)?.version ?? detail.annotations.from_version)
                      : "None"}
                  </dd>
                </div>
              </dl>
            </>
          )}
        </section>
      )}
      {/* Version details: identity, the settings revision it was built under (GET /api/research/config/REV), */}
      {/* the pinned labels, the channel schema, and downloads of the manifest and of every transition as JSONL */}
      {/* (GET /api/data/versions/ID/samples). */}
      {detail && showDetails && (
        <DetailDialog title="Version details" close={() => setDetails(false)}>
          <h3>
            {detail.name} · v{detail.version}
          </h3>
          <dl className="r-lineage">
            <div>
              <dt>Version ID</dt>
              <dd>
                <a href={recordHref("data", { version: id })} target="_top">
                  {id}
                </a>
              </dd>
            </div>
            <div>
              <dt>Fingerprint</dt>
              <dd>
                <code>{detail.digest}</code>
              </dd>
            </div>
            <div>
              <dt>Settings revision</dt>
              <dd>
                {detail.config_revision ? (
                  <a href={resource("/api/research/config", detail.config_revision)} target="_blank" rel="noreferrer">
                    <code>{detail.config_revision}</code>
                  </a>
                ) : (
                  "Unrecorded (legacy)"
                )}
              </dd>
            </div>
            <div>
              <dt>Channel</dt>
              <dd>{detail.channel}</dd>
            </div>
            <div>
              <dt>Pinned labels</dt>
              <dd>{detail.annotations ? (
                <><a href={resource(versionsPath, id) + "/pinned-labels.json"} download>Download pinned labels</a>{" "}
                  <code>{detail.annotations.sha256}</code></>
              ) : "None"}</dd>
            </div>
          </dl>
          <details className="r-disclosure">
            <summary>Channel schema</summary>
            <pre className="r-json">{JSON.stringify(detail.schema, null, 2)}</pre>
          </details>
          <div className="r-actions r-dialog-actions">
            <a href={resource(versionsPath, id) + "/manifest"} download>
              <Icon name="download" size={14} /> Manifest
            </a>
            <a href={resource(versionsPath, id) + "/samples"} download>
              <Icon name="download" size={14} /> Download JSONL
            </a>
            {canEdit && (
              <button
                type="button"
                onClick={() => {
                  setDetails(false);
                  newVersion(detail);
                }}
              >
                <Icon name="plus" size={14} /> New version
              </button>
            )}
          </div>
        </DetailDialog>
      )}
    </article>
  );
}
