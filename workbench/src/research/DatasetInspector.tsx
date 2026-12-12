import { Select } from "../ui/Select";
// One dataset version. Source: design/prototype/DatasetInspector.dc.html.
import { useResearchSettings } from "./ResearchSettings";
import { lazy, Suspense, useEffect, useState } from "react";
import { usePoll } from "../data";
import { Banner, EmptyState, Icon } from "../ui";
import { LoadingState } from "../ui/LoadingState";
import {
  channelName,
  initialParam,
  recordHref,
  resource,
  splitName,
  timestamp,
  versionsPath,
  type Dataset,
  type DatasetDetail,
} from "./api";
import { DetailDialog } from "./WorkspaceTools";
const SamplePreview = lazy(() => import("./SamplePreview").then(m => ({default: m.SamplePreview})));
import { EpisodeGrid } from "./data/EpisodeGrid";
import { PairPreview } from "./data/PairPreview";
import { useEpisodes } from "./data/media";
import "./data/data.css";

const tabs = [
  ["Episodes", "video"],
  ["Pairs", "pair"],
  ["Signals", "curve"],
  ["Sources", "branch"],
  ["Version changes", "tag"],
] as const;
type Tab = (typeof tabs)[number][0];

function tabKey(tab: Tab) {
  return tab.toLowerCase().replaceAll(" ", "-");
}

function tabFromLocation(): Tab {
  const key = initialParam("tab");
  return tabs.find(([name]) => tabKey(name) === key)?.[0] ?? "Episodes";
}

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
  useEffect(() => {
    const restore = () => {
      if (location.hash === "#data" && initialParam("version") === id) setTab(tabFromLocation());
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [id]);
  function change(next: Tab) {
    const url = new URL(location.href);
    url.searchParams.set("tab", tabKey(next));
    history.replaceState(history.state, "", url);
    setTab(next);
  }
  const [pairRun, setPairRun] = useState<string | null>(null);
  const { data: detail, error } = usePoll<DatasetDetail>(resource(versionsPath, id) + "/manifest", config.ui.detail_poll_ms, 0, false);
  const { episodes, indexed } = useEpisodes(detail, 0, id);
  // The list the page came from already names this version and its counts.
  const head: Dataset | undefined = detail ?? versions.find((v) => v.id === id);
  const family = versions.filter((v) => head && v.name === head.name).sort((a, b) => b.version - a.version);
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
  const labeled = episodes?.filter((e) => e.annotation).length;
  const withFrames = indexed ? episodes!.filter((e) => e.media && !e.media.reason).length : null;
  const cameras = new Set(episodes?.flatMap((e) => e.media?.cameras ?? []));
  const oldSources = new Map(prior.data?.sources.map((s) => [s.run_id, s]));
  const sources = detail?.sources ?? [];
  const currentSources = new Map(sources.map((s) => [s.run_id, s]));
  const updated = sources.filter((s) => {
    const p = oldSources.get(s.run_id);
    return p && (s.sha256 !== p.sha256 || s.channel_sha256 !== p.channel_sha256 || s.result_sha256 !== p.result_sha256);
  });
  const reassigned = sources.filter((s) => oldSources.has(s.run_id) && oldSources.get(s.run_id)?.split !== s.split);
  const version = { version: id };
  return (
    <article className="page ds-page" aria-label="Dataset details">
      <header className="page-header">
        <button className="icon-btn bordered" onClick={back} aria-label="Back to Datasets">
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
                onValueChange={open}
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
            {channelName(head.channel)} · saved {timestamp(head.created_at)} · fp {head.digest.slice(0, 4)}…
            {head.digest.slice(-4)}
          </span>}
        </div>
        <div className="page-tools">
          <button type="button" className="btn" disabled={!detail} onClick={() => setDetails(true)}>
            <Icon name="file" size={14} />
            Version details
          </button>
          <a className="btn" href={recordHref("annotation", version)} target="_top">
            <Icon name="edit" size={14} />
            Annotate
          </a>
          <a className="btn" href={recordHref("augmentation", version)} target="_top">
            <Icon name="wand" size={14} />
            Augment
          </a>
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
      {detail && tab === "Signals" && (
        <section className="card ds-pad">
          <Suspense fallback={<p role="status">Loading sample…</p>}>{config.ready ? <SamplePreview detail={detail} /> : <p role="status">Loading sample…</p>}</Suspense>
        </section>
      )}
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
