// The hardware library: registered models, their packages and linked sources. Served by web/hardware_library.py.
import { useMemo } from "react";
import { usePoll } from "../data";
import { readJson } from "../access/api";
import { site } from "../site";
import type { IconName } from "../ui";
import { matchingReading, monitoredState, useDeviceParticipation, useInstanceReadings } from "./DeviceParticipation";

export const libraryPath = "/api/hardware/library";

export type CheckCounts = { pass: number; review: number; fail: number };
export type PackageSummary = {
  id: string; entry: string | null; format: string | null; formats: string[];
  bytes: number; files: number; checks: CheckCounts; missing?: false; picture?: string | null;
};
export type Provenance = { kind: "github" | "huggingface"; repository: string; commit: string; group?: string; path?: string };
export type Entry = {
  id: string; name: string; manufacturer: string; category: string; revision: string;
  kind: string; tags: string[]; description: string; license: string; version: string;
  package: PackageSummary | { id: string; missing: true } | null; source: Provenance | null; source_verified?: boolean | null; devices: string[];
};
export type Device = { id: string; name: string; model_id: string; role: string; interface: string; identifier: string; observation: string | null };
export type Source = {
  id: string; kind: "github" | "huggingface"; repository: string; group: string; revision: string;
  commit: string; label: string; added_by: string; added: number;
};
export type Suggested = { kind: "github" | "huggingface"; repository: string; label: string; formats: string[] };
export type Library = {
  can_edit: boolean; categories: string[]; kinds: Record<string, string[]>; entries: Entry[]; devices: Device[];
  sources: Source[]; suggested_sources: Suggested[]; upload_bytes: number; counts: Counts;
};
export type Counts = { entries: number; devices: number; sources: number };
/** What the My devices tab reads: the devices and each model's name, without reading any package. */
export type DevicesPart = Pick<Library, "can_edit" | "devices" | "counts"> & { models: { id: string; name: string }[] };
/** What the Sources tab reads: the linked sources and how many models were uploaded instead. */
export type SourcesPart = Pick<Library, "can_edit" | "sources" | "suggested_sources" | "counts"> & { uploads: number };
export type Check = { id: string; label: string; status: "pass" | "review" | "fail"; detail: string };
export type Joint = { unit?: "rad" | "m"; name: string; type: string; parent?: string; child?: string; lower?: number | null; upper?: number | null; effort?: number | null; velocity?: number | null };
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
export type TreeEntry = { name: string; path: string; size: number; type: "file" | "folder"; files?: number };

const headers = { "Content-Type": "application/json", "X-Workcell-Action": "hardware-library" };

export function useLibrary(revision = 0, enabled = true) {
  return usePoll<Library>(enabled ? libraryPath : null, site.ui.catalog_poll_ms, revision);
}
export function useLibraryPart<T extends DevicesPart | SourcesPart>(part: "devices" | "sources" | null, revision = 0) {
  return usePoll<T>(part && libraryPath + "?part=" + part, site.ui.catalog_poll_ms, revision);
}

export function post<T = Library & { package?: Manifest }>(body: Record<string, unknown>) {
  return readJson<T>(libraryPath, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(site.ui.action_timeout_ms, 300_000)),
  });
}

export function uploadArchive(file: File) {
  return readJson<Manifest>(libraryPath + "/packages", {
    method: "POST", headers: { "Content-Type": "application/zip", "X-Workcell-Action": "hardware-library" }, body: file,
    signal: AbortSignal.timeout(Math.max(site.ui.action_timeout_ms, 300_000)),
  });
}

export const manifestPath = (id: string) => `${libraryPath}/packages/${id}`;
export const fileUrl = (id: string, path: string) => `${manifestPath(id)}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
export const catalogPath = (source: string) => `${libraryPath}/sources/${source}/catalog`;
export const sourceImageUrl = (source: string, path: string) => `${libraryPath}/sources/${source}/image?path=${encodeURIComponent(path)}`;
export const treePath = (source: string, path: string) => `${libraryPath}/sources/${source}${path ? "?path=" + encodeURIComponent(path) : ""}`;

export function bytes(n: number) {
  if (n < 1024) return n + " B";
  const units = ["KB", "MB", "GB"];
  let value = n / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return value.toFixed(value < 10 ? 1 : 0) + " " + units[unit];
}

export function sourceName(source: { kind: string } | null) {
  return !source ? "Lab upload" : source.kind === "huggingface" ? "Hugging Face" : "GitHub";
}

export function sourceUrl(s: Provenance | Source) {
  const commit = s.commit;
  const path = "path" in s && s.path ? "/" + s.path : "";
  if (s.kind === "github") return `https://github.com/${s.repository}/tree/${commit}${path}`;
  return `https://huggingface.co/${s.group === "datasets" ? "datasets/" : ""}${s.repository}/tree/${commit}${path}`;
}

export const categoryIcon: Record<string, IconName> = {
  "Robot arm": "arm", Gripper: "gripper", Humanoid: "agent", "Mobile robot": "target", Camera: "camera",
  Sensor: "signal", Computer: "chip", Other: "layers",
};

export function hardwareHref(params: Record<string, string> = {}) {
  const q = new URLSearchParams(params).toString();
  return location.pathname + (q ? "?" + q : "") + "#hardware";
}

export function availablePackage(entry: Entry) {
  return entry.package?.missing ? null : entry.package;
}

/** Look up every row from the same authenticated instance snapshot. */
export function useLibraryStatus(devices: Device[]) {
  const readings = useInstanceReadings(devices.length > 0);
  const admission = useDeviceParticipation();
  return useMemo(() => {
    const bindings = new Map(admission.instances.map(instance => [instance.id, instance]));
    const samples = new Map(readings.data?.instances.map(row => [row.id, row]));
    return (device: Device) => {
      const binding = bindings.get(device.id);
      const waiting = { label: readings.error ? "Unavailable" : "Waiting for status", status: "", at: null };
      if (!binding || binding.model_id !== device.model_id || binding.observation !== device.observation) return waiting;
      const row = matchingReading(binding,samples.get(device.id));
      const older = !!readings.data && admission.revision !== null && readings.data.revision < admission.revision;
      const delayed = older || readings.delayed || !!readings.error;
      const label = monitoredState(row, admission.included(binding.key), delayed);
      const status = label === "Online" ? "online" : label === "No signal" ? "offline" : row?.enabled && (delayed || row.state === "stale") ? "warning" : "";
      return { label, status, at: row?.last_seen ?? null };
    };
  }, [readings.data, readings.delayed, readings.error, admission.instances, admission.included, admission.revision]);
}
export type LibraryStatus = ReturnType<typeof useLibraryStatus>;
