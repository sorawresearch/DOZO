import { useEffect, useState, type FormEvent } from "react";
import { temporaryReadFailure } from "../catalogReads";
import { Banner, Icon } from "../ui";
import { rememberOnlineLibrary, sceneApi, sceneRequest, type Asset, type Catalog } from "./sceneApi";
import { AssetModelPreview } from "./AssetModelPreview";
import { AssetThumbnail } from "./AssetThumbnail";
import type { SourceForm } from "./AssetSourceDialog";

type Search = {
  repository: string;
  revision: string;
  q: string;
  offset: number;
};
type Index = {
  repository: string;
  revision: string;
  packages: string[];
  total: number;
  matches: number;
  offset: number;
  next_offset: number | null;
};
type Preview = {
  source: SourceForm;
  catalog_revision: string;
  package_bytes: number;
  package_files: number;
  thumbnail_url: string | null;
  poster_url?: string | null;
  mesh_url?: string | null;
  material_url?: string | null;
  publisher_url: string;
  asset_id: string | null;
  installed: boolean;
  installable: boolean;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const prettyName = (name: string) =>
  name.split("/").pop()!.replace(/[_-]+/g, " ");

export function OnlineAssets({
  catalog,
  onInstalled,
  onBusy,
  edit,
  close,
}: {
  catalog: Catalog;
  onInstalled: (id: string) => Promise<void>;
  onBusy: (value: boolean) => void;
  edit: (source: SourceForm) => void;
  close: () => void;
}) {
  const params = new URLSearchParams(location.search);
  const initialRepo = params.get("assetRepository") || catalog.sources[0]?.repository || "";
  const initialQuery = params.get("assetSearch") || "";
  const initialRevision = params.get("assetRevision") || "";
  const [repo, setRepo] = useState(initialRepo),
    [rev, setRev] = useState(initialRevision),
    [q, setQuery] = useState(initialQuery);
  const [search, setSearch] = useState<Search>({
    repository: initialRepo,
    revision: initialRevision,
    q: initialQuery,
    offset: 0,
  });
  const searchKey = JSON.stringify(search);
  const [result, setResult] = useState<{ key: string; index: Index } | null>(null),
    [selected, select] = useState("");
  const [showModel, setShowModel] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null),
    [retry, retryPreview] = useState(0);
  const [loading, setLoading] = useState(true),
    [installing, setInstalling] = useState(false);
  const [searchError, setSearchError] = useState(""),
    [detailError, setDetailError] = useState("");
  const [downloadError, setDownloadError] = useState("");

  const index = result?.key === searchKey ? result.index : null;
  const repository = index?.repository, revision = index?.revision;

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setSearchError("");
    const params = new URLSearchParams({
      ...search,
      offset: String(search.offset),
    });
    sceneRequest<Index>(
      sceneApi + "/discover?" + params,
      undefined,
      undefined,
      ctl.signal,
    )
      .then((result) => {
        if (!ctl.signal.aborted) {
          setResult({ key: searchKey, index: result });
          select(previous => result.packages.includes(previous) ? previous : result.packages[0] ?? "");
        }
      })
      .catch((e) => {
        if (!ctl.signal.aborted) {
          if (!temporaryReadFailure(e)) { setResult(null); setPreview(null); }
          setSearchError(message(e));
        }
      })
      .finally(() => {
        if (!ctl.signal.aborted) setLoading(false);
      });
    return () => ctl.abort();
  }, [search, searchKey]);

  useEffect(() => {
    const ctl = new AbortController();
    setDetailError("");
    if (!selected || !repository || !revision) return;
    const params = new URLSearchParams({
      repository,
      revision,
      package: selected,
    });
    sceneRequest<Preview>(
      sceneApi + "/asset-preview?" + params,
      undefined,
      undefined,
      ctl.signal,
    )
      .then((card) => {
        if (!ctl.signal.aborted) setPreview(card);
      })
      .catch((e) => {
        if (!ctl.signal.aborted) {
          if (!temporaryReadFailure(e)) setPreview(null);
          setDetailError(message(e));
        }
      });
    return () => ctl.abort();
  }, [repository, revision, selected, retry]);

  async function download() {
    if (!card || !catalog.can_manage_assets || installing || loading || searchError || detailError) return;
    const { repository, revision, package: pkg } = card.source;
    setInstalling(true);
    onBusy(true);
    setDownloadError("");
    try {
      const asset = await sceneRequest<Asset>(
        sceneApi + "/assets/download",
        card.catalog_revision,
        { repository, revision, package: pkg },
      );
      if (!asset.installed)
        throw new Error("The package did not finish installing.");
      setPreview({ ...card, installed: true, asset_id: asset.id });
      await onInstalled(asset.id);
    } catch (e) {
      setDownloadError(message(e));
      retryPreview((n) => n + 1);
    } finally {
      setInstalling(false);
      onBusy(false);
    }
  }

  function find(e: FormEvent) {
    e.preventDefault();
    if (!installing && repo.trim()) {
      setDownloadError("");
      const next = {repository: repo.trim(), revision: rev.trim(), q: q.trim()};
      if (JSON.stringify({...next, offset: 0}) !== searchKey) { setShowModel(false); select(""); setPreview(null); }
      rememberOnlineLibrary(true, next);
      setSearch({...next, offset: 0});
    }
  }
  function page(offset: number) {
    if (index) {
      setDownloadError("");
      setShowModel(false);
      select("");
      setPreview(null);
      setSearch({ ...search, revision: index.revision, offset });
    }
  }
  // Never expose the previous selection's download action while its successor is resolving.
  const card =
    preview?.source.package === selected &&
    preview.source.revision === index?.revision &&
    preview.source.repository === index?.repository
      ? preview
      : null;
  // Older gateways may advertise list tiles without a distinct poster rendition.
  const thumbnail = card?.thumbnail_url;
  const poster = card?.poster_url || (thumbnail?.startsWith(sceneApi + "/") && catalog.limits.thumbnail_tile_edge
    ? thumbnail + (thumbnail.includes("?") ? "&tile=1" : "?tile=1") : undefined);
  return (
    <section className="online-assets" aria-label="Online packages">
      <form className="online-source" onSubmit={find}>
        <label className="field">
          <span>Dataset URL or repository</span>
          <input
            className="input"
            required
            value={repo}
            disabled={installing}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="organization/dataset"
          />
        </label>
        <label className="field">
          <span>Commit (optional)</span>
          <input
            className="input"
            value={rev}
            disabled={installing}
            onChange={(e) => setRev(e.target.value)}
            placeholder="Latest revision"
            pattern="[0-9a-f]{40}"
          />
        </label>
        <label className="field online-search">
          <span>Find packages</span>
          <input
            className="input"
            type="search"
            value={q}
            disabled={installing}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search by package name"
          />
        </label>
        <button className="btn" disabled={installing || !repo.trim()}>
          <Icon name="search" size={15} /> Search packages
        </button>
      </form>
      {searchError && <Banner tone="danger">{searchError}</Banner>}
      {downloadError && <Banner tone="danger">{downloadError}</Banner>}
      {loading && !index && (
        <p className="label" role="status">
          Reading the publisher’s catalog…
        </p>
      )}
      <div className="online-results" hidden={!index}>
          {index && <div className="online-list">
            <span className="label">
              {index.matches.toLocaleString()} {index.matches === 1 ? "package" : "packages"} ·{" "}
              {index.revision.slice(0, 8)}
            </span>
            {index.matches === 0 && <p>No packages match this search.</p>}
            <div className="online-choices">
              {index.packages.map((pkg) => (
                <button
                  type="button"
                  key={index.repository + "/" + index.revision + "/" + pkg}
                  aria-label={pkg}
                  aria-pressed={selected === pkg}
                  disabled={installing}
                  onClick={() => {
                    select(pkg);
                    setShowModel(true);
                    setDownloadError("");
                  }}
                >
                  <AssetThumbnail
                    className="online-thumb"
                    src={sceneApi + "/asset-thumbnail?" + new URLSearchParams({
                      repository: index.repository, revision: index.revision, package: pkg,
                    })}
                  />
                  <span>{prettyName(pkg)}</span>
                </button>
              ))}
            </div>
            {index.matches > index.packages.length && (
              <div className="online-pages">
                <button
                  className="btn sm"
                  disabled={installing || !index.offset}
                  onClick={() =>
                    page(
                      Math.max(
                        0,
                        index.offset - catalog.limits.source_page_size,
                      ),
                    )
                  }
                >
                  Previous
                </button>
                <button
                  className="btn sm"
                  disabled={installing || index.next_offset === null}
                  onClick={() =>
                    index.next_offset !== null && page(index.next_offset)
                  }
                >
                  Next
                </button>
              </div>
            )}
          </div>}
            <div
              className="online-card"
              hidden={!selected}
              aria-label="Package preview"
              aria-live="polite"
            >
              {detailError && (
                <Banner tone="warn">
                  {detailError}{" "}
                  <button
                    className="btn sm"
                    onClick={() => retryPreview((n) => n + 1)}
                  >
                    Retry preview
                  </button>
                </Banner>
              )}
              {!card && !detailError && (
                <p className="label">Loading package preview…</p>
              )}
              <AssetModelPreview meshUrl={showModel ? card?.mesh_url : null} materialUrl={showModel ? card?.material_url : null} thumbnail={thumbnail} poster={poster}
                onRequest3D={!showModel && (card?.mesh_url || card?.material_url) ? () => setShowModel(true) : undefined}
                cacheBudget={catalog.limits.preview_browser_cache_bytes} label={card?.source.label ?? ""} selectionDelay={catalog.limits.preview_selection_delay_ms} />
              {card && (
                <>
                  <h3>{card.source.label}</h3>
                  <p className="label">
                    {(card.package_bytes / 1048576).toLocaleString(undefined, {
                      maximumFractionDigits: 1,
                    })}{" "}
                    MiB · {card.package_files} files ·{" "}
                    {card.source.license || "License unspecified"}
                  </p>
                  <a href={card.publisher_url} target="_blank" rel="noreferrer">
                    Publisher files ↗
                  </a>
                  {card.installed ? (
                    <div className="online-local">
                      <span>
                        <Icon name="check" size={15} /> In local library
                      </span>
                      <button className="btn sm" onClick={close}>
                        Back to editor
                      </button>
                    </div>
                  ) : (
                    <button
                      className="btn primary"
                      disabled={
                        installing || loading || !!searchError || !!detailError || !card.installable || !catalog.can_manage_assets
                      }
                      onClick={download}
                    >
                      <Icon
                        name={installing ? "running" : "download"}
                        size={15}
                      />
                      {installing
                        ? "Downloading and checking…"
                        : "Download to library"}
                    </button>
                  )}
                  {!card.installed && !card.installable && (
                    <span className="label">
                      Check the publisher’s license and the package size limit
                      before importing.
                    </span>
                  )}
                  {!card.installed && !catalog.can_manage_assets && (
                    <span className="label">
                      A platform administrator can download this package.
                    </span>
                  )}
                  {catalog.can_manage_assets && !installing && !card.installed && (
                    <button
                      className="online-edit"
                      onClick={() => edit(card.source)}
                    >
                      Edit package details
                    </button>
                  )}
                </>
              )}
            </div>
        </div>
    </section>
  );
}
