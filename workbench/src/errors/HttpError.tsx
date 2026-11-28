import { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { NotFoundPage } from "./pages";
import { ErrorPage, type ErrorAction } from "./ErrorPage";
import { LoadingState } from "../ui/LoadingState";
import type { SceneKind } from "./errorScenes";
import "../theme.css";
import "../ui/ui.css";

const reload = () => location.reload();
const workbench = { label: "Open workbench", href: "/workbench/" };

function HttpError({status}: {status: string}) {
  useLayoutEffect(() => { document.getElementById("boot")?.remove(); }, []);
  if (status === "404") return <NotFoundPage standalone />;
  const updating = status === "503" && document.querySelector<HTMLMetaElement>('meta[name="dozo-updating"]')?.content === "true";
  let kind: SceneKind = "serverError";
  let title = "This page could not open";
  let message = "The gateway could not complete this request. Try again or open the workbench.";
  let actions: ErrorAction[] = [{ label: "Try again", primary: true, onClick: reload }, workbench];
  if (status === "403") {
    kind = "forbidden";
    title = "Access required";
    message = "Your account does not have access to this page. Check your workspace or ask a platform administrator for access.";
    actions = [{ label: "Account & access", primary: true, href: "/workbench/#access" }, workbench];
  } else if (status === "405") {
    title = "This request is not supported";
    message = "Open the page from the workbench to continue.";
    actions = [workbench];
  } else if (updating) {
    kind = "updating";
    title = "DOZO is updating";
    message = "The research gateway is activating a release. Try again when it is ready.";
  } else if (status === "503" || status === "502" || status === "504") {
    kind = "offline";
    title = "The service is unavailable";
    message = "The research gateway could not reach the service for this page. Try again in a moment.";
  }
  return <ErrorPage standalone kind={kind} status={"Error " + status} title={title} actions={actions}
    extra={updating && <LoadingState label="Waiting for the release" />}
    details={[["Requested", location.pathname + location.search + location.hash]]}><p>{message}</p></ErrorPage>;
}

export function renderHttpError(status: string) {
  createRoot(document.getElementById("root")!).render(<main><HttpError status={status} /></main>);
}
