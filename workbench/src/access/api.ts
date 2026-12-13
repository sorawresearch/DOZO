// Request helpers and record types for Account & access. The Access page reads the account directory
// (GET and POST /api/admin/directory, web/account_directory.py through web/auth_routes.py), the resource
// inventory and file uploads (/api/access/resources and /api/access/files) and the audit log
// (/api/access/audit), the last three served by serve_management in web/workspace_scope.py.
// readJson, errorText and unavailableRead are also the shared JSON helpers of most other pages
// (Compute, Integrations, Notifications, Settings, Studies, Hardware and the assistant).
import { site } from "../site";
import { readSnapshot } from "../responseCache";

/**
 * One account of the directory, as GET /api/admin/directory lists it. Retired accounts are not listed.
 * - `user`: the account ID, fixed at creation, used as the sign-in name and in every grant and audit row.
 * - `admin`: a platform administrator, who reaches every workspace without a grant.
 * - `enabled`: false for a deactivated account, which cannot sign in and can be reactivated.
 * - `mfa_enabled`: an authenticator app is enrolled for the account.
 * - `deployment_managed`: the built-in administrator kept by the deployment; it stays an enabled administrator, so
 *   those flags are locked.
 */
export type Account = {
  user: string; admin: boolean; enabled: boolean; mfa_enabled?: boolean; deployment_managed?: boolean;
  /** Unix seconds of the last successful sign-in, or null before the first one. */
  last_sign_in?: number | null;
};
/** A named group of accounts. A workspace grant to the team applies to every member. */
export type Team = { id: string; name: string; members: string[] };
/** A workspace role: a viewer reads, an editor reads and writes. */
export type Permission = "viewer" | "editor";
/**
 * A workspace and its grants. `users` maps an account ID to its direct grant and `teams` maps a team ID to the
 * grant its members share. The workspace "legacy" holds historical resources and only administrators reach it.
 */
export type WorkspaceRecord = {
  id: string;
  name: string;
  users: Record<string, Permission>;
  teams: Record<string, Permission>;
};
/** The whole account directory an administrator manages, as GET /api/admin/directory and each POST return it. */
export type Directory = {
  accounts: Account[];
  teams: Team[];
  workspaces: WorkspaceRecord[];
  /** The latest 100 account events, newest first. The Audit log tab reads the full log from /api/access/audit. */
  audit: AuditEvent[];
};
/** One account event in the directory: `at` in Unix seconds, the acting account, the stored action code and its target. */
export type AuditEvent = { at: number; actor: string; action: string; target?: string };
/**
 * One row of GET /api/access/audit: account and resource events, newest first. `at` is Unix seconds; `source` is
 * "a" for an account event and "r" for a resource event, and `id` is unique within its source. `action` is the
 * stored code and `label` its wording for people. `workspace` is null for an event outside any workspace.
 */
export type AuditEntry = {
  at: number; source: "a" | "r"; id: number; actor: string; action: string; label: string;
  target: string; workspace: string | null; workspace_name: string | null;
};
/**
 * One page of the audit log. `next` is the cursor of the following, older page (sent back as `before`), or null
 * after the oldest event. `actions` lists every action code with its label for the Action filter.
 */
export type AuditPage = { events: AuditEntry[]; next: string | null; actions: { id: string; label: string }[] };
/** The body of POST /api/admin/directory: an `action` such as "create_account" or "grant_workspace" and its fields. */
export type Mutation = { action: string; [field: string]: unknown };
/**
 * One row of GET /api/access/resources. `kind` is one of scene, run, scene-run, dataset, training, vla or file.
 * `owner` is null when unassigned. `workspace` is null or "legacy" for a historical resource. `state` is active,
 * archived or trashed (a scene in its library's trash). `bytes` is null when the size is unknown. `url` is the
 * record's page or the file's download, or null when it has none. `actions` lists what this caller may do to it;
 * the server decides them from the caller's role.
 */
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

/**
 * Fetch JSON from the gateway with the session cookie and no browser cache.
 *
 * - A GET of the directory, the resource list or the audit log goes through `readSnapshot`, so concurrent readers
 *   share one request, ETags revalidate and the cache clears on an identity or workspace change. Those reads
 *   always use the site profile's request timeout and ignore `timeoutMs`.
 * - Any other GET is aborted after `timeoutMs` (milliseconds, default the site profile's request timeout) or when
 *   `init.signal` aborts. A write has no timeout of its own; pass a signal to bound it.
 *
 * Rejects with an Error that carries `httpStatus` and, when the server names a rejected form value, `field`, so a
 * dialog can show the message under that field. A 2xx answer whose body is not JSON also rejects.
 */
export async function readJson<T>(route: string, init: RequestInit = {}, timeoutMs = site.ui.request_timeout_ms): Promise<T> {
  const read = !init.method || init.method === "GET";
  if (read && ["/api/access/resources", "/api/access/audit", "/api/admin/directory"].includes(route.split("?")[0]))
    return readSnapshot<T>(route, init.signal ?? undefined);
  const timeout = read ? AbortSignal.timeout(timeoutMs) : null;
  const signal = timeout && init.signal ? AbortSignal.any([timeout, init.signal]) : timeout ?? init.signal;
  const response = await fetch(route, { cache: "no-store", credentials: "same-origin", ...init, signal });
  const value = await response.json().catch(() => null);
  if (!response.ok) {
    // A rejected form value names its field, so the dialog can show the message beside it.
    throw Object.assign(new Error(value?.error || "Request failed (" + response.status + ")."),
      {httpStatus: response.status, field: typeof value?.field === "string" ? value.field : undefined});
  }
  if (value === null) throw new Error("The server returned an unreadable response.");
  return value as T;
}
/**
 * POST a JSON body to an access endpoint, such as a directory change to /api/admin/directory or a resource action
 * to /api/access/resources. `X-Workcell-Action: access` names the workbench action; the gateway rejects any write
 * whose Origin is not the workbench's own.
 */
export function postJson<T>(path: string, body: Mutation) {
  return readJson<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Workcell-Action": "access" },
    body: JSON.stringify(body),
  });
}
/**
 * Whether a failed read means the data is no longer the caller's to see: 401, 403, 404 or 410. Accepts an HTTP
 * status or an error from `readJson`. A caller clears the protected content on true and keeps the last value
 * through any other failure, such as a timeout or a 5xx.
 */
export function unavailableRead(error: unknown) {
  const status = typeof error === "number" ? error : error && typeof error === "object" && "httpStatus" in error ? Number(error.httpStatus) : 0;
  return status === 401 || status === 403 || status === 404 || status === 410;
}
/** The message of a thrown Error for a toast or banner, or a generic sentence for anything else. */
export function errorText(e: unknown) {
  return e instanceof Error ? e.message : "The request failed.";
}
/** A byte count in binary units with one decimal ("512 B", "1.5 MiB", "2.0 GiB"); null or non-finite reads "—". */
export function sizeLabel(size: number | null) {
  if (size == null || !Number.isFinite(size)) return "—";
  if (size < 1024) return size + " B";
  if (size < 1024 ** 2) return (size / 1024).toFixed(1) + " KiB";
  if (size < 1024 ** 3) return (size / 1024 ** 2).toFixed(1) + " MiB";
  return (size / 1024 ** 3).toFixed(1) + " GiB";
}
