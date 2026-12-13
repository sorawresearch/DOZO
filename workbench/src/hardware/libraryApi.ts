// The hardware library client: registered models, their packages and linked sources, served by web/hardware_library.py
// under /api/hardware/library. The library is lab-wide rather than workspace-scoped: a member with workcell view reads
// it and only platform administrators change it. The Hardware page, its tabs and dialogs, Spatial, World transfer and
// page search share these types, paths and helpers.
import { useCallback } from "react";
import { usePoll } from "../data";
import { readJson } from "../access/api";
import { site } from "../site";
import type { IconName } from "../ui";
import { useLabStatus } from "./labStatus";

/**
 * The library endpoint. GET returns the whole `Library`, or one tab's part with `?part=devices` or `?part=sources`.
 * POST takes one `action` (`save_entry`, `remove_entry`, `link_source`, `remove_source`, `import`) and answers with
 * the whole library after the change. Packages, files and linked sources live under the same prefix.
 */
export const libraryPath = "/api/hardware/library";

/** How many of a package's checks passed, need review or failed. */
export type CheckCounts = { pass: number; review: number; fail: number };
/**
 * A stored package as a library entry lists it. `id` is the package's content digest (64 hex characters). `entry`
 * is the description file the checks used and `format` its kind; both are null when the package holds no URDF,
 * MJCF, glTF or USD file. `formats` lists every description kind found, `bytes` and `files` count the whole
 * package, and `picture` is a root-level image path to show for it, or null.
 */
export type PackageSummary = {
  id: string; entry: string | null; format: string | null; formats: string[];
  bytes: number; files: number; checks: CheckCounts; missing?: false; picture?: string | null;
};
/**
 * Where an imported package came from: an `owner/name` repository at the resolved `commit`, the Hugging Face
 * repository type in `group` ("models" or "datasets"; absent for GitHub) and the imported folder in `path`
 * (absent for the repository root).
 */
export type Provenance = { kind: "github" | "huggingface"; repository: string; commit: string; group?: string; path?: string };
/**
 * One library model. `revision` is the record version a save or removal must name. `package` is null without model
 * files and `{ missing: true }` when its stored package can no longer be read. `source` is null for a lab upload;
 * `source_verified` is null without a source and false when no pinned import receipt matches it. `devices` lists
 * the IDs of registered devices of this model.
 */
export type Entry = {
  id: string; name: string; manufacturer: string; category: string; revision: string;
  kind: string; tags: string[]; description: string; license: string; version: string;
  package: PackageSummary | { id: string; missing: true } | null; source: Provenance | null; source_verified?: boolean | null; devices: string[];
};
/**
 * A registered unit. `observation` names what observes it: a built-in stream ID (`research`, `workcell`, `camera`,
 * `arm_A`, `arm_B`), `usb:<digest>`, `external:<source>`, or null for a registration without monitoring. The server
 * blanks `identifier` (serial or asset tag) for readers who are not platform administrators.
 */
export type Device = { id: string; name: string; model_id: string; role: string; interface: string; identifier: string; observation: string | null;
  /** The record version a removal must name. */
  revision: string };
/**
 * A linked repository. `revision` is the branch, tag or commit the administrator entered and `commit` the commit it
 * resolved to when linked; every import from this link reads that commit. `added` is seconds since the epoch.
 */
export type Source = {
  id: string; kind: "github" | "huggingface"; repository: string; group: string; revision: string;
  commit: string; label: string; added_by: string; added: number;
};
/** A public library the site profile suggests linking, with the description formats it offers. */
export type Suggested = { kind: "github" | "huggingface"; repository: string; label: string; formats: string[] };
/**
 * The whole library. `can_edit` is true for platform administrators. `kinds` maps each category to its allowed
 * types. `upload_bytes` is the largest archive the server accepts.
 */
export type Library = {
  can_edit: boolean; categories: string[]; kinds: Record<string, string[]>; entries: Entry[]; devices: Device[];
  sources: Source[]; suggested_sources: Suggested[]; upload_bytes: number; counts: Counts;
};
/** Library totals for the tab labels. Every part carries them, so each tab can label all tabs. */
export type Counts = { entries: number; devices: number; sources: number };
/** What the Devices tab reads: the devices and each model's name, without reading any package. */
export type DevicesPart = Pick<Library, "can_edit" | "devices" | "counts"> & { models: { id: string; name: string }[] };
/** What the Sources tab reads: the linked sources and how many models were uploaded instead. */
export type SourcesPart = Pick<Library, "can_edit" | "sources" | "suggested_sources" | "counts"> & { uploads: number };
/** One package check: a stable `id`, its label, the verdict and a sentence explaining it. */
export type Check = { id: string; label: string; status: "pass" | "review" | "fail"; detail: string };
/**
 * One joint of a parsed description. URDF joints carry `parent` and `child`, and movable ones `effort` and `velocity`
 * as the file states them. `unit` is present on movable joints; MJCF limits are converted to radians when the file
 * uses degrees. `lower` and `upper` are radians for rotary joints and meters for linear ones; null or absent means
 * the file sets no limit.
 */
export type Joint = { unit?: "rad" | "m"; name: string; type: string; parent?: string; child?: string; lower?: number | null; upper?: number | null; effort?: number | null; velocity?: number | null };
/**
 * A package's full manifest from `manifestPath(id)`. `files` lists every stored file with its size in bytes and
 * SHA-256. `preview` is the description the browser can draw (null when no complete URDF or glTF passed its
 * check); `simulation` is the description a simulator would load. `robot` summarizes a parsed URDF or MJCF; `meshes`
 * and `textures` map each reference in the description to its path inside the package.
 */
export type Manifest = {
  id: string; entry: string | null; format: string | null; formats: string[]; bytes: number;
  files: { path: string; size: number; sha256: string }[]; checks: Check[];
  preview?: { entry: string; format: "URDF" | "glTF" } | null;
  simulation?: { entry: string; format: "URDF" | "MJCF" | "USD" } | null;
  robot: { textures?: Record<string,string>; name: string; links: number; joints: Joint[]; mass_kg?: number; meshes?: Record<string, string> } | null;
};
/** A model in a linked library's public gallery, with the category, type and maker the site profile assigns. */
export type CatalogEntry = {
  folder: string; name: string; section: string; dofs: number | null; license: string | null; preview: string | null;
  category: string | null; kind: string | null; maker: string | null;
};
/**
 * One row of a linked source's folder listing at its pinned commit. `size` is in bytes. A GitHub folder also carries
 * the number of files below it and their total size; a Hugging Face folder does not, so its `size` is not meaningful.
 */
export type TreeEntry = { name: string; path: string; size: number; type: "file" | "folder"; files?: number };

// The server refuses a library write (403) that lacks this action header.
const headers = { "Content-Type": "application/json", "X-Workcell-Action": "hardware-library" };

/**
 * Poll the whole library at the site profile's catalog cadence. A changed `revision` forces an immediate re-read
 * (after a save); `enabled` false stops the poll, as when a tab reads only its own part.
 */
export function useLibrary(revision = 0, enabled = true) {
  return usePoll<Library>(enabled ? libraryPath : null, site.ui.catalog_poll_ms, revision);
}
/**
 * Poll one tab's part of the library, which reads no package manifest. A null `part` reads nothing; a changed
 * `revision` forces an immediate re-read.
 */
export function useLibraryPart<T extends DevicesPart | SourcesPart>(part: "devices" | "sources" | null, revision = 0) {
  return usePoll<T>(part && libraryPath + "?part=" + part, site.ui.catalog_poll_ms, revision);
}

/**
 * Send one library action as an administrator. Resolves with the whole library after the change, plus the stored
 * `package` manifest for an `import`. Rejects with the server's message: 403 without administrator access, 409 when
 * the record or source changed since it was read, 400 for an invalid field. An import downloads a folder from the
 * linked repository, so the timeout is at least five minutes.
 */
export function post<T = Library & { package?: Manifest }>(body: Record<string, unknown>) {
  return readJson<T>(libraryPath, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(site.ui.action_timeout_ms, 300_000)),
  });
}

/**
 * Upload a zipped model folder as an administrator. The server unpacks and checks it, stores it by content digest
 * as a draft, and answers with its manifest. A draft that no saved entry takes up expires after the profile's
 * retention period. The server rejects an archive above `Library.upload_bytes` with 413.
 */
export function uploadArchive(file: File) {
  return readJson<Manifest>(libraryPath + "/packages", {
    method: "POST", headers: { "Content-Type": "application/zip", "X-Workcell-Action": "hardware-library" }, body: file,
    signal: AbortSignal.timeout(Math.max(site.ui.action_timeout_ms, 300_000)),
  });
}

/** The full `Manifest` of a stored package, by content digest. */
export const manifestPath = (id: string) => `${libraryPath}/packages/${id}`;
/**
 * One file of a stored package, by its path inside the package. Each segment is encoded separately so the slashes
 * stay path separators. The server serves only files the manifest lists and revalidates access on every read.
 */
export const fileUrl = (id: string, path: string) => `${manifestPath(id)}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
/** A linked source's public gallery, as `{ entries: CatalogEntry[] }`. */
export const catalogPath = (source: string) => `${libraryPath}/sources/${source}/catalog`;
/** A gallery preview image from a linked source at its pinned commit. */
export const sourceImageUrl = (source: string, path: string) => `${libraryPath}/sources/${source}/image?path=${encodeURIComponent(path)}`;
/** A linked source's folder listing at its pinned commit, as `{ entries: TreeEntry[] }`; an empty path is the root. */
export const treePath = (source: string, path: string) => `${libraryPath}/sources/${source}${path ? "?path=" + encodeURIComponent(path) : ""}`;

/** A byte count for display in binary units: "512 B", "3.4 KB", "120 MB" (one decimal below 10). */
export function bytes(n: number) {
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB"];
  let value = n / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return value.toFixed(value < 10 ? 1 : 0) + " " + units[unit];
}

/** The host name of an entry's source, or "Lab upload" when it has none. Also the library's Source filter value. */
export function sourceName(source: { kind: string } | null) {
  return !source ? "Lab upload" : source.kind === "huggingface" ? "Hugging Face" : "GitHub";
}

/** The repository page at the pinned commit, and the imported folder when a provenance names one. */
export function sourceUrl(s: Provenance | Source) {
  const commit = s.commit;
  const path = "path" in s && s.path ? "/" + s.path : "";
  if (s.kind === "github") return `https://github.com/${s.repository}/tree/${commit}${path}`;
  return `https://huggingface.co/${s.group === "datasets" ? "datasets/" : ""}${s.repository}/tree/${commit}${path}`;
}

/** The icon for each hardware category. Callers fall back to "layers" for a category missing here. */
export const categoryIcon: Record<string, IconName> = {
  "Robot arm": "arm", Gripper: "gripper", Humanoid: "agent", "Mobile robot": "target", Camera: "camera",
  Sensor: "signal", Computer: "chip", Other: "layers",
};

/**
 * A Hardware page link in this document: `view` picks a tab and `model` opens one model's page. No parameters is
 * the default view, which is Status on a lab with a workcell and the library otherwise.
 */
export function hardwareHref(params: Record<string, string> = {}) {
  const q = new URLSearchParams(params).toString();
  return location.pathname + (q ? "?" + q : "") + "#hardware";
}

/** Hardware → Status: every machine and device from one status source. */
export const statusHref = () => hardwareHref({ view: "status" });
/** The library itself, which is not the default view on a lab with a workcell. */
export const libraryHref = () => hardwareHref({ view: "library" });

/** An entry's readable package summary, or null when it has no package or its stored package is missing. */
export function availablePackage(entry: Entry) {
  return entry.package?.missing ? null : entry.package;
}

/**
 * A registered device's state from the shared lab status. A unit on a shared stream has that stream's state.
 * This hook subscribes to the shared status only while `devices` is non-empty. The returned function gives `label` (the state name,
 * or "Waiting for status" / "Unavailable" while no matching row exists), `online`, and `at`, the last time the
 * device was seen in seconds since the epoch, or null.
 */
export function useLibraryStatus(devices: Device[]) {
  const status = useLabStatus(devices.length > 0);
  return useCallback((device: Device) => {
    const row = status.forDevice(device);
    if (!row) return { label: status.error ? "Unavailable" : "Waiting for status", online: false, at: null };
    return { label: row.state, online: row.state === "Online", at: row.lastSeen };
  }, [status]);
}
/** The device-state lookup `useLibraryStatus` returns. */
export type LibraryStatus = ReturnType<typeof useLibraryStatus>;
