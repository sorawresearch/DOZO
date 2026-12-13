// Online package library: the "Browse" tab of the asset source dialog in the Scene editor.
// It pages through a Hugging Face dataset's package directories (GET /api/scenes/discover), previews the
// selected package (GET /api/scenes/asset-preview, its thumbnail, mesh and material URLs) and, for a platform
// administrator, downloads and installs it into the local asset library (POST /api/scenes/assets/download).
// The asset catalog and publisher files are shared lab infrastructure, so reads are not workspace scoped;
// installing is administrator only. AssetSourceDialog mounts it and owns the manual package-details form.
import { useEffect, useLayoutEffect, useState, type FormEvent } from "react";
import { temporaryReadFailure } from "../catalogReads";
import { site } from "../site";
import { Banner, Icon, useToast } from "../ui";
import { rememberOnlineLibrary, sceneApi, sceneRequest, type Asset, type Catalog } from "./sceneApi";
import { AssetModelPreview } from "./AssetModelPreview";
import { AssetThumbnail } from "./AssetThumbnail";
import type { SourceForm } from "./AssetSourceDialog";
import { plural } from "../ui/plural";

/** The submitted search. `offset` is the index of the first package on the page; an empty revision means latest. */
type Search = {
  repository: string;
  revision: string;
  q: string;
  offset: number;
};
/**
 * One page of GET /api/scenes/discover. `revision` is the resolved 40-character commit, `packages` the
 * directory names on this page in the publisher's sorted order, `matches` the count after the search words
 * filter, and `next_offset` null on the last page.
 */
type Index = {
  repository: string;
  revision: string;
  packages: string[];
  total: number;
  matches: number;
  offset: number;
  next_offset: number | null;
};
/**
 * GET /api/scenes/asset-preview for one package. Sizes are bytes. `installable` is false when the package
 * exceeds the download limit or names no license; `asset_id` is set once the package is registered locally.
 * `geometry_first` asks the viewer to show the bare mesh before materials that are not cached yet.
 */
type Preview = {
  source: SourceForm;
  catalog_revision: string;
  package_bytes: number;
  package_files: number;
  thumbnail_url: string | null;
  poster_url?: string | null;
  mesh_url?: string | null;
  material_url?: string | null;
  geometry_first?: boolean;
  publisher_url: string;
  asset_id: string | null;
  installed: boolean;
  installable: boolean;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// The last path segment with underscores and dashes read as spaces, for tile captions.
const prettyName = (name: string) =>
  name.split("/").pop()!.replace(/[_-]+/g, " ");

// Discovery returns a sorted page of directory names, with no taxonomy.
// Keep the publisher's order and use its prefixes (e.g. airSystem_compressor_d01).
function packageSections(packages: string[]) {
  const sections: { label: string; packages: string[] }[] = [];
  for (const pkg of packages) {
    const prefix = pkg.match(/^([^/ _-]+)[/ _-]/)?.[1] || pkg[0];
    const label = prefix.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, c => c.toUpperCase());
    const section = sections.at(-1);
    if (section?.label === label) section.packages.push(pkg);
    else sections.push({ label, packages: [pkg] });
  }
  return sections;
}

/**
 * Search, preview and download panel for online USD packages.
 *
 * The first search comes from the page address (`assetRepository`, `assetRevision`, `assetSearch`) or the
 * first configured source, and each submitted search is written back with `rememberOnlineLibrary`. A late
 * response from an earlier search or selection is dropped through its AbortController, and the download
 * action only appears once the preview matches the selected package at the resolved revision.
 *
 * @param props.hidden Hides the panel while the dialog shows the manual form; state and requests are kept.
 * @param props.catalog The scene catalog: configured sources, `can_manage_assets` (administrator) and the
 *   paging, preview cache and download limits.
 * @param props.onInstalled Called with the installed asset ID after a successful download; awaited before
 *   the busy state clears.
 * @param props.onBusy Reports whether a download is in progress so the dialog can hold its close action.
 * @param props.onSelection Reports the package an administrator can still edit before registering it.
 * @param props.edit Opens the manual package-details form prefilled from the selected package.
 * @param props.close Closes the dialog (Back to editor after an install).
 */
export function OnlineAssets({
  hidden,
  catalog,
  onInstalled,
  onBusy,
  onSelection,
  edit,
  close,
}: {
  hidden: boolean;
  catalog: Catalog;
  onInstalled: (id: string) => Promise<void>;
  onBusy: (value: boolean) => void;
  // Undefined means a selection is resolving. Null permits manual entry.
  onSelection: (source: SourceForm | null | undefined) => void;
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
  const [preview, setPreview] = useState<Preview | null>(null),
    [retry, retryPreview] = useState(0);
  const [loading, setLoading] = useState(true),
    [installing, setInstalling] = useState(false);
  const [searchError, setSearchError] = useState(""),
    [detailError, setDetailError] = useState("");
  const toast = useToast();
  const [selectedTile, setSelectedTile] = useState("");

  const index = result?.key === searchKey ? result.index : null;
  const repository = index?.repository, revision = index?.revision;
  const usdEnabled = site.research_components?.usd !== false;

  // Read the search page. Discovery can wait on the publisher, so sceneRequest sends it without the shared
  // cache and the abort on a newer search is the only stale-response guard. A temporary failure keeps the
  // last page on screen; a definite one (unknown repository, bad offset) clears it.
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
          setSelectedTile("");
          // Keep the selection when it is still on the page, otherwise preview the first package.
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

  // Read the selected package's preview card at the page's resolved revision. `retry` re-reads it after
  // Retry preview or a failed download.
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

  // Download and install the previewed package. The catalog revision from the preview goes in the
  // X-Dozo-Config header, so the server rejects the write if the catalog changed since the preview.
  async function download() {
    if (!card || !canDownload) return;
    const { repository, revision, package: pkg } = card.source;
    setInstalling(true);
    onBusy(true);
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
      toast({ tone: "danger", title: "Package download failed", body: message(e) });
      // Re-read the card: the package may have been registered or installed before the failure.
      retryPreview((n) => n + 1);
    } finally {
      setInstalling(false);
      onBusy(false);
    }
  }

  // Submit a search from the form. A different repository, revision or query clears the selection so the old
  // preview cannot carry over; the search is also kept in the page address for reload and back navigation.
  function find(e: FormEvent) {
    e.preventDefault();
    if (!installing && repo.trim()) {
      const next = {repository: repo.trim(), revision: rev.trim(), q: q.trim()};
      if (JSON.stringify({...next, offset: 0}) !== searchKey) { select(""); setPreview(null); }
      rememberOnlineLibrary(true, next);
      setSearch({...next, offset: 0});
    }
  }
  // Move to another page of the same search, pinned to the commit the first page resolved.
  function page(offset: number) {
    if (index) {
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
  const pending = Boolean(selected && index && !card && !detailError);
  // Editing and downloading need an administrator and a settled page and preview; downloading also needs an
  // installable package and the USD runtime on the Simulation Computer.
  const canEdit = Boolean(card && catalog.can_manage_assets && !installing && !loading && !searchError && !detailError);
  const canDownload = canEdit && card?.installable && usdEnabled;
  // undefined while the selection resolves, the package source when it can be edited, otherwise null.
  const editable = pending ? undefined : canEdit && card && !card.installed ? card.source : null;
  useLayoutEffect(() => { onSelection(editable); }, [onSelection, editable]);
  // Older gateways may advertise list tiles without a distinct poster rendition.
  const thumbnail = card?.thumbnail_url;
  const poster = card?.poster_url || (thumbnail?.startsWith(sceneApi + "/") && catalog.limits.thumbnail_tile_edge
    ? thumbnail + (thumbnail.includes("?") ? "&tile=1" : "?tile=1") : undefined);
  return (
    <section className="online-assets" aria-label="Online packages" hidden={hidden}>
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
            placeholder="Package name"
          />
        </label>
        <button className="btn" disabled={installing || !repo.trim()}>
          <Icon name="search" size={15} /> Search packages
        </button>
      </form>
      {searchError && <Banner tone="danger">{searchError}</Banner>}
      {loading && !index && (
        <p className="label" role="status">
          Reading the publisher’s catalog…
        </p>
      )}
      <div className="online-results" hidden={!index}>
        {index && (
          <div className="online-list">
            <span className="label">
              {index.matches.toLocaleString()} {index.matches === 1 ? "package" : "packages"} ·{" "}
              {index.revision.slice(0, 8)}
            </span>
            {index.matches === 0 && <p>No packages match this search.</p>}
            <div className="online-choices">
              {packageSections(index.packages).map(section => (
                <section key={section.packages[0]} aria-label={section.label}>
                  <h3 className="cap">{section.label}</h3>
                  {section.packages.map(pkg => (
                    <button
                      type="button"
                      key={index.repository + "/" + index.revision + "/" + pkg}
                      aria-label={pkg}
                      title={pkg}
                      aria-pressed={selected === pkg}
                      disabled={installing}
                      onClick={event => {
                        if (pkg !== selected) {
                          // Show the loaded tile image as the poster while the new preview card is read.
                          const image = event.currentTarget.querySelector("img");
                          setSelectedTile(image?.naturalWidth ? image.src : "");
                          setPreview(null);
                          setDetailError("");
                          select(pkg);
                        }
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
                </section>
              ))}
            </div>
            {index.matches > index.packages.length && (
              <div className="online-pages">
                <button
                  className="btn sm"
                  disabled={installing || !index.offset}
                  onClick={() => page(Math.max(0, index.offset - catalog.limits.source_page_size))}
                >
                  Previous
                </button>
                <span className="label">
                  {index.offset + 1}–{index.offset + index.packages.length} of {index.matches.toLocaleString()}
                </span>
                <button
                  className="btn sm"
                  disabled={installing || index.next_offset === null}
                  onClick={() => index.next_offset !== null && page(index.next_offset)}
                >
                  Next
                </button>
              </div>
            )}
          </div>
        )}
        <div className="online-card" hidden={!selected} aria-label="Package preview" aria-live="polite" aria-busy={pending}>
          <AssetModelPreview
            meshUrl={card?.mesh_url}
            materialUrl={card?.material_url}
            geometryFirst={card?.geometry_first}
            thumbnail={thumbnail}
            poster={pending ? selectedTile || undefined : poster}
            pending={pending}
            cacheBudget={catalog.limits.preview_browser_cache_bytes}
            label={card?.source.label ?? prettyName(selected)}
            selectionDelay={catalog.limits.preview_selection_delay_ms}
          />
          <div className="online-details">
            <h3>{card?.source.label ?? prettyName(selected)}</h3>
            <p className="label">
              {card ? (
                <>
                  {(card.package_bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 1 })}{" "}
                  MiB · {plural(card.package_files, "file")} · {card.source.license || "License unspecified"}
                </>
              ) : "— MiB · — files · —"}
            </p>
            <div className="online-links">
              <a href={card?.publisher_url} aria-disabled={!card} target="_blank" rel="noreferrer">
                Publisher files ↗
              </a>
              {catalog.can_manage_assets && !card?.installed && (
                <button className="online-edit" disabled={!canEdit} onClick={() => card && edit(card.source)}>
                  Edit package details
                </button>
              )}
            </div>
            {detailError && (
              <Banner tone="warn">
                {detailError}{" "}
                <button className="btn sm" onClick={() => retryPreview(n => n + 1)}>Retry preview</button>
              </Banner>
            )}
            {card?.installed ? (
              <div className="online-local">
                <span><Icon name="check" size={15} /> In local library</span>
                <button className="btn sm" onClick={close}>Back to editor</button>
              </div>
            ) : (
              <div className="online-actions">
                <button className="btn primary" disabled={!canDownload} onClick={download}>
                  <Icon name={installing ? "running" : "download"} size={15} />
                  {installing ? "Downloading and checking…" : "Download to library"}
                </button>
                <div className="label">
                  {card && !card.installable && (card.package_bytes > catalog.limits.max_package_bytes
                    ? <p>Preview only. This package exceeds the {(catalog.limits.max_package_bytes / 1048576).toLocaleString()} MiB download limit.</p>
                    : <p>Confirm the license in package details before downloading.</p>)}
                  {!usdEnabled && <p>Downloads require the USD runtime, which is disabled on this Simulation Computer.</p>}
                  {usdEnabled && card?.installable && !catalog.can_manage_assets && <p>A platform administrator can download this package.</p>}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
