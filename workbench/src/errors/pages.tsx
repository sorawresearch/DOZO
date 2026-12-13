// The full-page errors with their copy: not found, forbidden, crash, unreachable gateway, offline workcell, ended
// session and updating. They act out the six error scenes; the two offline pages share one. They read nothing from
// the server. AuthEntry and HttpError use the public ones before sign-in (standalone), main.tsx the ones inside the
// shell, PageBoundary around each signed-in page, and ?error-preview=<kind> shows any of them for review.
// Design: design/prototype/Errors.dc.html.
import { Component, useEffect, useState, type ReactNode } from "react";
import { ErrorPage } from "./ErrorPage";
import type { SceneKind } from "./errorScenes";

// Back when there is somewhere to go back to, else Home.
const back = () => (history.length > 1 ? history.back() : location.assign("/workbench/#home"));

/** 404: an unknown page or record link. Sets the document title. `standalone` is the public variant outside the
 *  shell (before sign-in or from the gateway's own 404), which names the full requested path; inside the shell the
 *  requested hash route is what is unknown. */
export function NotFoundPage({standalone = false}: {standalone?: boolean}) {
  useEffect(() => { document.title = "Page not found · DOZO"; }, []);
  return <ErrorPage kind="notFound" status="Error 404" title="This page isn’t on the table" standalone={standalone}
    actions={[{ label: "Go back", primary: true, onClick: back }, { label: "Open Home", href: "/workbench/#home" }]}
    details={[["Requested", standalone ? location.pathname + location.search + location.hash : location.hash || location.pathname]]}>
    <p>The link may be old, or the page was moved or removed. Check the address, or {standalone ? "open the workbench" : "pick a page from the sidebar"}.</p>
  </ErrorPage>;
}

/** 403 for the workcell pages. `user` is the signed-in account (null without one), `workspace` and `role` the
 *  active workspace and the account's role in it, shown as what the account has against what the page needs. */
export function ForbiddenPage({ user, role, workspace }: { user: string | null; role?: string; workspace: string | null }) {
  // Kept as “Workcell access required”: the live cameras and robot telemetry belong to the workcell workspace.
  return <ErrorPage kind="forbidden" status="Error 403" title="Workcell access required"
    actions={[{ label: "Account & access", primary: true, href: "./#access" }, { label: "Go back", onClick: back }]}
    details={[["Needs", "Workcell · viewer"], ["You have", workspace ? `${workspace}${role ? " · " + role : ""}` : "No workspace"]]}>
    <p>The live cameras and robot telemetry are available in the workcell workspace.</p>
    {user && <p>You are signed in as {user}. Ask a workspace editor or a platform administrator for access.</p>}
  </ErrorPage>;
}

/** The shared seconds format in UTC. Error pages load without the site profile or browser preferences. */
const crashTime = () => new Date().toISOString().slice(0, 19).replace("T", " ") + " UTC";

/**
 * A page that threw while rendering or whose code failed to load. `error` gives the first 160 characters of its
 * message in the details; `onRetry` remounts the page (PageBoundary). A missing code chunk (usually after a release
 * replaced the assets) offers only Reload workbench: React.lazy caches a rejected import, so only a user-initiated
 * reload requests the current asset manifest. `standalone` drops the Open Home link outside the shell.
 */
export function CrashPage({ error, standalone = false, onRetry }: { error?: unknown; standalone?: boolean; onRetry?: () => void }) {
  const message = error instanceof Error ? error.message : "";
  const missingAsset = /dynamically imported module|importing a module script failed|loading chunk|preload css/i.test(message);
  const retry = missingAsset ? undefined : onRetry;
  return <ErrorPage kind="serverError" status="Error" title="This page could not open" standalone={standalone}
    actions={[{ label: retry ? "Try again" : "Reload workbench", primary: true, onClick: retry ?? (() => location.reload()) },
      ...(standalone ? [] : [{ label: "Open Home", href: "/workbench/#home" }])]}
    details={[...(message ? [["Error", message.slice(0, 160)] as [string, string]] : []), ["Time", crashTime()]]}>
    <p>{missingAsset ? "Part of the workbench could not load. Reload this page to request the current version."
      : "The page stopped rendering. Check the last saved record before repeating a change. If this continues, copy the details for an administrator."}</p>
  </ErrorPage>;
}

/** An error boundary around one signed-in page: a render error shows CrashPage in the page's place while the shell
 *  stays usable. Try again clears the error and renders the children again. Callers key it by page so navigating
 *  away clears a crash. */
export class PageBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state = { error: undefined as unknown };
  // A thrown undefined or null still counts as a crash: `undefined` is the no-error state.
  static getDerivedStateFromError(error: unknown) { return { error: error ?? new Error("Unknown error") }; }
  render() {
    if (this.state.error !== undefined) return <CrashPage error={this.state.error} onRetry={() => this.setState({ error: undefined })} />;
    return this.props.children;
  }
}

/** The browser cannot reach the research gateway. Calls `onRetry` (AuthEntry's session check) every 15 s on its own
 *  and counts down in a status line. Always standalone: the shell needs the gateway. */
export function UnreachablePage({ onRetry }: { onRetry: () => void }) {
  const [seconds, setSeconds] = useState(15);
  useEffect(() => {
    const timer = setInterval(() => setSeconds(s => {
      if (s > 1) return s - 1;
      onRetry();
      return 15;
    }), 1000);
    return () => clearInterval(timer);
  }, [onRetry]);
  return <ErrorPage kind="offline" status="Offline" title="DOZO can’t reach the Simulation Computer" standalone
    actions={[{ label: "Retry connection", primary: true, onClick: onRetry }]}
    extra={<div className="err-retry" role="status"><i />Trying again in {seconds} s</div>}
    details={[["Address", location.host]]}>
    <p>The research gateway is not answering. It may be restarting, or this network may not reach the lab. Nothing on the Simulation Computer has changed.</p>
  </ErrorPage>;
}

/** The Onboard Computer is not answering. Meant for a page that needs the live workcell; ErrorPreview is its only
 *  caller. `lastSeen` is a preformatted time of the last contact; `onRetry` adds Retry now. */
export function WorkcellOfflinePage({ lastSeen, onRetry }: { lastSeen?: string; onRetry?: () => void }) {
  return <ErrorPage kind="offline" status="Offline" title="The workcell is offline"
    actions={[...(onRetry ? [{ label: "Retry now", primary: true, onClick: onRetry }] : []), { label: "View recorded runs", href: "./#runs" }]}
    details={lastSeen ? [["Last contact", lastSeen]] : []}>
    <p>The Onboard Computer is not answering. DOZO keeps trying. Recorded runs and data are still available.</p>
  </ErrorPage>;
}

/** 401 after the session expired or was revoked. `user` names the account that was signed in; `onSignIn` returns to
 *  the sign-in form. Always standalone. */
export function SessionEndedPage({ user, onSignIn }: { user?: string | null; onSignIn: () => void }) {
  return <ErrorPage kind="signedOut" status="Error 401" title="Your session ended" standalone
    actions={[{ label: "Sign in again", primary: true, onClick: onSignIn }]}
    details={user ? [["Account", user]] : []}>
    <p>Sessions end after a period without activity, or when an administrator signs you out. Sign in again to continue where you left off.</p>
  </ErrorPage>;
}

/** A release is being installed. `step` of `steps` drives the progress bar (role "progressbar" with its value range),
 *  the step count and the cubes the scene's arm has laid; `label` names the current step. ErrorPreview is its only caller; the gateway's own 503 page
 *  during a release is drawn by HttpError. */
export function UpdatingPage({ step = 5, steps = 8, label = "Restarting the research gateway" }: { step?: number; steps?: number; label?: string }) {
  return <ErrorPage kind="updating" status="Updating" title="DOZO is updating" progress={[step, steps]}
    extra={<div className="err-progress" role="progressbar" aria-valuemin={0} aria-valuemax={steps} aria-valuenow={step} aria-label="Release progress">
      <div>{Array.from({ length: steps }, (_, i) => <i key={i} className={i < step ? "on" : ""} />)}</div>
      <span><span>{label}</span><span className="mono">{step} of {steps}</span></span></div>}>
    <p>A new release is being installed on the Simulation Computer. This usually takes about 2 minutes. The page reloads when it is ready.</p>
  </ErrorPage>;
}

/** Every error page, reachable from ?error-preview=kind for review on a live installation, with sample details.
 *  `kind` is a scene kind (notFound, serverError, forbidden, offline, signedOut, updating); anything else shows 404. */
export function ErrorPreview({ kind }: { kind: string }) {
  const pages: Record<SceneKind, ReactNode> = {
    notFound: <NotFoundPage />,
    serverError: <CrashPage error={new Error("Preview of the crash page")} />,
    forbidden: <ForbiddenPage user="alex" role="viewer" workspace="research" />,
    offline: <WorkcellOfflinePage lastSeen="2 min ago" onRetry={() => undefined} />,
    signedOut: <SessionEndedPage user="alex" onSignIn={() => undefined} />,
    updating: <UpdatingPage />,
  };
  return <>{pages[kind as SceneKind] ?? pages.notFound}</>;
}
