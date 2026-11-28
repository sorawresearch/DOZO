import { site } from "../site";
import { readSnapshot } from "../responseCache";

export type Account = { user: string; admin: boolean; enabled: boolean; mfa_enabled?: boolean; deployment_managed?: boolean };
export type Team = { id: string; name: string; members: string[] };
export type Permission = "viewer" | "editor";
export type WorkspaceRecord = {
  id: string;
  name: string;
  users: Record<string, Permission>;
  teams: Record<string, Permission>;
};
export type Directory = {
  accounts: Account[];
  teams: Team[];
  workspaces: WorkspaceRecord[];
  audit: AuditEvent[];
};
export type AuditEvent = { at: number; actor: string; action: string; target?: string };
export type Mutation = { action: string; [field: string]: unknown };
export type ManagedResource = {
  kind: string;
  id: string;
  name: string;
  owner: string | null;
  workspace: string | null;
  state: string;
  bytes: number | null;
  url: string | null;
  actions: ("archive" | "restore" | "assign" | "rename" | "purge")[];
};

export async function readJson<T>(route: string, init: RequestInit = {}, timeoutMs = site.ui.request_timeout_ms): Promise<T> {
  const read = !init.method || init.method === "GET";
  if (read && ["/api/access/resources", "/api/access/audit", "/api/admin/directory"].includes(route.split("?")[0]))
    return readSnapshot<T>(route, init.signal ?? undefined);
  const timeout = read ? AbortSignal.timeout(timeoutMs) : null;
  const signal = timeout && init.signal ? AbortSignal.any([timeout, init.signal]) : timeout ?? init.signal;
  const response = await fetch(route, { cache: "no-store", credentials: "same-origin", ...init, signal });
  const value = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(new Error(value?.error || "Request failed (" + response.status + ")."), {httpStatus: response.status});
  }
  if (value === null) throw new Error("The server returned an unreadable response.");
  return value as T;
}
export function postJson<T>(path: string, body: Mutation) {
  return readJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workcell-Action": "access" },
    body: JSON.stringify(body),
  });
}
export function unavailableRead(error: unknown) {
  const status = typeof error === "number" ? error : error && typeof error === "object" && "httpStatus" in error ? Number(error.httpStatus) : 0;
  return status === 401 || status === 403 || status === 404 || status === 410;
}
export function errorText(e: unknown) {
  return e instanceof Error ? e.message : "The request failed.";
}
export function sizeLabel(size: number | null) {
  if (size == null || !Number.isFinite(size)) return "—";
  if (size < 1024) return size + " B";
  if (size < 1024 ** 2) return (size / 1024).toFixed(1) + " KiB";
  if (size < 1024 ** 3) return (size / 1024 ** 2).toFixed(1) + " MiB";
  return (size / 1024 ** 3).toFixed(1) + " GiB";
}
