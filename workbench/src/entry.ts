import { isWorkbenchPath, loginDestination } from "./loginDestination";
import { routeFromLocation } from "./routes";

const original = new URL(location.href);
const httpError = document.querySelector<HTMLMetaElement>('meta[name="dozo-http-status"]')?.content;
const returning = original.pathname === "/login" && original.searchParams.has("next");
const destination = returning ? new URL(loginDestination(original.searchParams.get("next"), original.hash), original.origin) : original;
const workbench = isWorkbenchPath(destination.pathname);

function showError(status: string) {
  // A gateway response includes its own HTML fallback if the interactive scene cannot load.
  import("./errors/HttpError").then(({renderHttpError}) => renderHttpError(status)).catch(() => {
    const message = document.getElementById("boot-status");
    if (message) message.textContent = status === "404" ? "This page isn’t on the table" : "This page could not open";
    document.getElementById("boot-retry")?.removeAttribute("hidden");
  });
}

if (httpError) {
  showError(httpError);
} else if (returning && workbench && !routeFromLocation(destination.hash, destination.search)) {
  // The fragment of a bookmarked workbench URL first reaches us on the browser's login redirect.
  history.replaceState(null, "", destination);
  window.addEventListener("hashchange", () => location.reload(), {once: true});
  showError("404");
} else {
  if (returning && original.hash) {
    // A redirect cannot put the browser-only fragment inside its encoded next parameter.
    const next = destination.pathname + destination.search + destination.hash;
    history.replaceState(null, "", "/login?" + new URLSearchParams({next}));
  }
  const siteModule = "/workbench/site.js";
  // Start the session check as soon as the profile and auth code are available.
  Promise.all([import(/* @vite-ignore */ siteModule), import("./auth"), import("./AuthEntry")]).catch(() => {
    const status = document.getElementById("boot-status");
    document.getElementById("boot-retry")?.removeAttribute("hidden");
    document.getElementById("boot")?.setAttribute("data-failed", "");
    if (status) status.textContent = "The workbench could not start. Check the connection and reload.";
  });
}
