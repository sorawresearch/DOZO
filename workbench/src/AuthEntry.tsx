import React from "react";
import { createRoot } from "react-dom/client";
import { acknowledgeSessionEnd, finishRecovery, refreshAuth, useAuth } from "./auth";
import { CrashPage, NotFoundPage, SessionEndedPage, UnreachablePage } from "./errors/pages";
import { isProtectedDocument, loginDestination } from "./loginDestination";
import { routeFromLocation } from "./routes";
import "./theme.css";
import { Login } from "./Login";

const Application = React.lazy(() => import("./main"));

class StartupBoundary extends React.Component<{children:React.ReactNode}, {failed:boolean}> {
  state = {failed:false};
  static getDerivedStateFromError() { return {failed:true}; }
  render() {
    if (this.state.failed) return <main role="alert"><CrashPage standalone /></main>;
    return this.props.children;
  }
}

// The static public frame remains until the first real screen commits. A later
// account change may need a short fallback after the original frame is gone.
function PendingEntry() {
  return document.getElementById("boot") ? null : <div className="auth-wait" role="status">Opening workbench…</div>;
}
function Ready({children}: {children: React.ReactNode}) {
  React.useLayoutEffect(() => { document.getElementById("boot")?.remove(); }, []);
  return children;
}

// Signed-in navigation belongs to the workbench. Its draft guard must run
// before any page reader sees a tentative Back or Forward destination.
const handledInWorkbench = () => () => {};
function onNavigation(update: () => void) {
  window.addEventListener("hashchange", update);
  window.addEventListener("popstate", update);
  return () => {
    window.removeEventListener("hashchange", update);
    window.removeEventListener("popstate", update);
  };
}

/** Protected pages mount after the Simulation Computer accepts the browser session. */
function Entry() {
  const { status, user, workspace, admin, access, workspaces, recoveryCodes, ended } = useAuth();
  const lastUser = React.useRef<string | null>(null);
  if (user) lastUser.current = user;
  const retry = React.useCallback(() => void refreshAuth(), []);
  const [, canonicalized] = React.useReducer(n => n + 1, 0);
  const authorized = status === "signed-in" || status === "open";
  const address = React.useSyncExternalStore(authorized ? handledInWorkbench : onNavigation, () => location.href);
  const here = new URL(address);
  const login = here.pathname === "/login";
  const missing = !login && routeFromLocation(here.hash, here.search) === null;
  const restore = authorized && ["/", "/workbench", "/login"].includes(here.pathname);
  React.useLayoutEffect(() => {
    if (status === "signed-out" && !missing && !login) {
      const next = loginDestination(here.href);
      history.replaceState(null, "", "/login?" + new URLSearchParams({next}));
      canonicalized();
    } else if (restore) {
      const next = login ? loginDestination(here.searchParams.get("next"), here.hash) : loginDestination(here.href);
      if (isProtectedDocument(new URL(next, here.origin).pathname)) {
        location.replace(next);
        return;
      }
      history.replaceState(login ? null : history.state, "", next);
      canonicalized();
    }
  }, [status, restore, address]);
  if (status === "recovery") return <Ready><main className="auth-recovery"><section>
    <span className="label">Step 3 of 3</span><h1>Save your recovery codes</h1><p>Store these in your password manager. Each recovery code works once. To sign in with your authenticator, wait for its next code.</p>
    <ul>{recoveryCodes?.map(code=><li className="mono" key={code}>{code}</li>)}</ul>
    <button className="btn primary" onClick={finishRecovery}>I saved my codes · Sign in</button></section></main></Ready>;
  if (status === "unavailable") return <Ready><main role="alert"><UnreachablePage onRetry={retry} /></main></Ready>;
  if (status === "signed-out" && missing) return <Ready><main><NotFoundPage standalone /></main></Ready>;
  if (status === "signed-out" && ended) return <Ready><main><SessionEndedPage user={lastUser.current} onSignIn={acknowledgeSessionEnd} /></main></Ready>;
  if (restore || status === "checking") return <PendingEntry />;
  // Home is where sign-in leads anyway, so only a deeper page counts as requested.
  const requested = loginDestination(login ? here.searchParams.get("next") : here.href, login ? here.hash : "");
  if (status === "signed-out") return <Ready><Login signInRequired={!["/workbench/", "/workbench/#home"].includes(requested)} /></Ready>;
  return <React.Fragment key={JSON.stringify([user,workspace,admin,access,workspaces.find(w=>w.id===workspace)?.role])}><React.Suspense fallback={<PendingEntry />}><Ready><Application /></Ready></React.Suspense></React.Fragment>;
}

createRoot(document.getElementById("root")!).render(<StartupBoundary><Entry /></StartupBoundary>);
