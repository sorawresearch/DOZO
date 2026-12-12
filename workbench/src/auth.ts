// The authority sets and revokes the HttpOnly cookie. Browser storage carries no credentials.
import { useSyncExternalStore } from "react";
import { site } from "./site";

export type Workspace = { id: string; name: string; role: string };
export type EffectiveAccess = {
  platform_admin: boolean;
  workspace_view: boolean;
  workspace_edit: boolean;
  workcell_view: boolean;
  workcell_edit: boolean;
};

export type AuthState = {
  status: "checking" | "signed-out" | "signed-in" | "open" | "unavailable" | "recovery";
  user: string | null;
  admin: boolean;
  workspace: string | null;
  workspaces: Workspace[];
  expires: number;
  idle_expires?: number;
  mfa_enabled: boolean;
  deployment_managed: boolean;
  password_limits?: { min: number; max: number };
  access?: EffectiveAccess;
  recoveryCodes?: string[];
  /** A live session expired or was revoked (not a deliberate sign-out); the entry shows “Your session ended”. */
  ended?: boolean;
};
const empty: AuthState = {
  status: "checking",
  user: null,
  admin: false,
  workspace: null,
  workspaces: [],
  expires: 0,
  mfa_enabled: false,
  deployment_managed: false,
};
let state = empty;
export const submissionScope = () => [state.user, state.workspace];
let hadSession = false;
let revision = 0;
let nextObservation = 0;
let lastAppliedObservation = 0;
let inFlight: Promise<void> | undefined;
let expiry: ReturnType<typeof setTimeout> | undefined;
let retrySession: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const bus = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("dozo:identity");
const nativeFetch = window.fetch.bind(window);
const notice = "The account service could not be reached. Try again.";
// Remove credentials left by a previous workbench build.
try {
  localStorage.removeItem("dozo.session");
  sessionStorage.removeItem("dozo.session");
} catch {
  /* Private storage. */
}

function publish(next: AuthState) {
  const contextChanged =
    state.user !== next.user ||
    state.status !== next.status ||
    state.workspace !== next.workspace ||
    state.admin !== next.admin ||
    JSON.stringify(state.access) !== JSON.stringify(next.access) ||
    state.workspaces.find(w => w.id === state.workspace)?.role !== next.workspaces.find(w => w.id === next.workspace)?.role ||
    state.workspaces.some(old => !next.workspaces.some(w => w.id === old.id && (w.role === old.role || w.role === "editor")));
  state = next;
  if (next.status === "signed-in") hadSession = true;
  else if (next.status === "signed-out" && !next.ended) hadSession = false;
  if (contextChanged) window.dispatchEvent(new Event("dozo:session-changed"));
  clearTimeout(expiry);
  clearTimeout(retrySession);
  if (next.status === "signed-in") {
    const remaining = Math.max(
      0,
      Math.min(next.expires, next.idle_expires ?? next.expires) * 1000 - Date.now(),
    );
    expiry = setTimeout(
      () => {
        void refreshAuth();
      },
      Math.min(remaining + 100, 2_000_000_000),
    );
  }
  listeners.forEach((listener) => listener());
}
function receive(value: Partial<AuthState> & { required?: boolean }) {
  if (value.required === false) {
    publish({ ...empty, status: "open" });
    return;
  }
  if (
    !value.user ||
    typeof value.admin !== "boolean" ||
    !Array.isArray(value.workspaces) ||
    typeof value.expires !== "number" ||
    Math.min(value.expires, value.idle_expires ?? value.expires) * 1000 <= Date.now()
  )
    throw Error("Invalid session.");
  publish({
    status: "signed-in",
    user: value.user,
    admin: value.admin,
    workspace: value.workspace ?? null,
    workspaces: value.workspaces,
    expires: value.expires,
    idle_expires: value.idle_expires,
    mfa_enabled: value.mfa_enabled === true,
    deployment_managed: value.deployment_managed === true,
    password_limits: value.password_limits,
    access: value.access,
  });
}
export function useAuth() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}
export function useWorkcellAccess() {
  const { status, admin, workspace } = useAuth();
  return status === "open" || (status === "signed-in" && (admin || workspace === "workcell"));
}
function sessionStillValid() {
  return state.status === "signed-in" && Math.min(state.expires, state.idle_expires ?? state.expires) * 1000 > Date.now();
}
function invalidatePendingAuth() {
  revision++;
  inFlight = undefined;
}
function endSession() {
  invalidatePendingAuth();
  const ended = hadSession || state.ended === true;
  hadSession = false;
  publish({ ...empty, status: "signed-out", ended });
}
/** Leave “Your session ended” for the sign-in form. */
export function acknowledgeSessionEnd() {
  if (state.ended) publish({ ...state, ended: false });
}
// Activity and session checks can overlap. An older successful read cannot
// restore a role, workspace or deadline replaced by a newer observation.
function receiveObservation(order: number, value: Parameters<typeof receive>[0]) {
  if (order <= lastAppliedObservation) return;
  receive(value);
  lastAppliedObservation = order;
}
export function refreshAuth(): Promise<void> {
  if (state.status === "recovery") return Promise.resolve();
  if (state.status === "signed-in" && !sessionStillValid()) publish({...empty});
  if (inFlight) return inFlight;
  const current = revision;
  const order = ++nextObservation;
  inFlight = (async () => {
    try {
      const r = await nativeFetch("/api/auth/session", {
        // Querying the sign-in screen's state is an ordinary read, including when nobody is signed in.
        headers: {"X-Dozo-Session-Status": "1"},
        cache: "no-store",
        credentials: "same-origin",
        signal: AbortSignal.timeout(site.ui.request_timeout_ms),
      });
      if (current !== revision) return;
      if (r.status === 401 || r.status === 403) { endSession(); return; }
      if (!r.ok) throw Object.assign(new Error(notice), {status:r.status});
      const value = await r.json();
      if (revision !== current || order <= lastAppliedObservation) return;
      if (value.required === true && value.signed_out === true && value.user === null) endSession();
      else receiveObservation(order, value);
    } catch (error) {
      if (current !== revision || order < lastAppliedObservation) return;
      const status = (error as {status?: number})?.status;
      const transient = error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError") ||
        status === 408 || status === 429 || (status !== undefined && status >= 500);
      if (transient && sessionStillValid()) {
        // A background network failure must not unmount the workspace or extend its deadline.
        clearTimeout(retrySession);
        retrySession = setTimeout(() => { if (!document.hidden) void refreshAuth(); }, site.ui.library_poll_ms);
      } else publish({ ...empty, status: "unavailable" });
    }
  })().finally(() => {
    if (current === revision) inFlight = undefined;
  });
  return inFlight;
}

async function authChange(endpoint: string, body: Record<string, unknown>) {
  const current = revision;
  let response: Response;
  try {
    response = await nativeFetch("/api/auth/" + endpoint, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Workcell-Action": "auth" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(site.ui.action_timeout_ms),
    });
  } catch {
    throw Error(notice);
  }
  const value = await response.json().catch(() => ({}));
  if (response.status === 401 && value.signed_out === true && current === revision && state.status === "signed-in") endSession();
  if (response.status === 401 && value.mfa_required) throw new FactorRequired(value.error);
  if (endpoint === "login" && response.status === 401 && body.code) {
    throw Error("Verification failed. Try the current authenticator code or an unused recovery code.");
  }
  if (!response.ok) throw Error(typeof value.error === "string" ? value.error : "The account request failed.");
  invalidatePendingAuth();
  return value;
}
function notify() {
  bus?.postMessage("refresh");
}
export class FactorRequired extends Error {}
export async function signIn(user: string, password: string, remember: boolean, code?: string) {
  receive(await authChange("login", { user, password, remember, ...(code ? { code } : {}) }));
  notify();
}
export async function signOut() {
  if (!window.dispatchEvent(new Event("dozo:before-account-change", { cancelable: true }))) return false;
  await authChange("logout", {});
  publish({ ...empty, status: "signed-out" });
  notify();
  return true;
}
export async function selectWorkspace(workspace: string) {
  if (workspace === state.workspace) return true;
  if (!window.dispatchEvent(new Event("dozo:before-account-change", { cancelable: true }))) return false;
  receive(await authChange("workspace", { workspace }));
  notify();
  return true;
}
export async function changePassword(current_password: string, new_password: string) {
  await authChange("password", { current_password, new_password });
  publish({ ...empty, status: "signed-out" });
  notify();
}
export async function startMfa(
  current_password: string,
): Promise<{ secret: string; uri: string; expires: number }> {
  return await authChange("mfa/start", { current_password });
}
export async function confirmMfa(code: string) {
  const result = await authChange("mfa/confirm", { code });
  if (!Array.isArray(result.recovery_codes) || !result.recovery_codes.length)
    throw Error("Recovery codes were unavailable.");
  publish({ ...empty, status: "recovery", recoveryCodes: result.recovery_codes });
  notify();
}
export function finishRecovery() {
  publish({ ...empty, status: "signed-out" });
}
export async function disableMfa(current_password: string, code: string) {
  await authChange("mfa/disable", { current_password, code });
  publish({ ...empty, status: "signed-out" });
  notify();
}
export function directoryChanged(resetSession = false) {
  invalidatePendingAuth();
  void refreshAuth();
  // A directory edit usually leaves the other tabs' identity and drafts intact.
  // Never broadcast the mutation itself. It may contain a password.
  bus?.postMessage(resetSession ? "refresh" : "directory-changed");
}
bus?.addEventListener("message", (event) => {
  if (event.data === "catalog-write" || event.data?.type === "catalog-write") {
    window.dispatchEvent(new CustomEvent("dozo:catalog-write", {detail:event.data.path}));
    return;
  }
  if (event.data === "directory-changed") {
    invalidatePendingAuth();
    void refreshAuth();
    window.dispatchEvent(new Event("dozo:directory-changed"));
    return;
  }
  // Another tab changed the account on purpose (sign-in, sign-out, password); a resulting 401 is not an expired session.
  hadSession = false;
  invalidatePendingAuth();
  publish({...empty});
  void refreshAuth();
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted && state.status !== "recovery") {
    invalidatePendingAuth();
    publish({ ...empty });
    void refreshAuth();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refreshAuth();
});

// A camera stream or chart poll is not operator activity. Only foreground input renews inactivity.
let activityAfter = 0;
async function activeInput(event: Event) {
  if (!event.isTrusted || document.hidden || state.status !== "signed-in" || Date.now() < activityAfter) return;
  const current = revision;
  const order = ++nextObservation;
  const remaining = (state.idle_expires ?? state.expires) * 1000 - Date.now();
  activityAfter = Date.now() + Math.max(1000, Math.min(60_000, remaining / 3));
  try {
    const response = await nativeFetch("/api/auth/activity", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Workcell-Action": "auth" },
      body: "{}",
      signal: AbortSignal.timeout(site.ui.request_timeout_ms),
    });
    if (current !== revision || state.status !== "signed-in") return;
    if (response.status === 401) {
      endSession();
      return;
    }
    if (response.ok) {
      const value = await response.json();
      if (current === revision && state.status === "signed-in") receiveObservation(order, value);
    }
  } catch {
    /* The authority still enforces the expiry time. */
  }
}
for (const event of ["pointerdown", "keydown", "wheel"]) {
  window.addEventListener(event, activeInput, { capture: true, passive: true });
}

// Include the displayed workspace on writes so a concurrent switch in another tab can be rejected.
window.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return nativeFetch(input, init);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (
    state.status === "signed-in" &&
    !["GET", "HEAD", "OPTIONS"].includes(method) &&
    !url.pathname.startsWith("/api/auth/") &&
    !url.pathname.startsWith("/api/admin/")
  ) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("X-Dozo-Workspace", state.workspace ?? "");
    init = { ...init, headers };
  }
  const sentRevision = revision;
  const response = await nativeFetch(input, init);
  if (sentRevision !== revision) return response;
  if (response.ok && !["GET", "HEAD", "OPTIONS"].includes(method) && !url.pathname.startsWith("/api/auth/")) {
    window.dispatchEvent(new CustomEvent("dozo:catalog-write", {detail:url.pathname}));
    bus?.postMessage({type:"catalog-write", path:url.pathname});
  }
  // A denied write can reflect a role change made by another administrator.
  const deniedWrite = response.status === 403 && !["GET", "HEAD", "OPTIONS"].includes(method);
  if (state.status === "signed-in" && response.status === 401) endSession();
  else if (state.status === "signed-in" && deniedWrite) void refreshAuth();
  return response;
};
void refreshAuth();
