
export function navigateInApp(url: string | URL) {
  const next = new URL(url, location.href);
  if (next.origin !== location.origin) { location.assign(next); return true; }
  if (!window.dispatchEvent(new CustomEvent("dozo:before-route", {cancelable:true, detail:next.href}))) return false;
  history.pushState(null, "", next);
  window.dispatchEvent(new PopStateEvent("popstate", {state:history.state}));
  return true;
}

// Keep ordinary workbench links inside one document. Downloads, separate windows,
// fragment anchors in documents and links to external sites retain browser behavior.
export function installAppNavigation() {
  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (!link || link.hasAttribute("download")) return;
    const target = link.getAttribute("target");
    if (target && target !== "_self") return;
    // HTML and SVG anchors expose their href properties with different browser types.
    const next = new URL(link.getAttribute("href")!, location.href);
    if (next.origin !== location.origin || !["/", "/workbench/", "/workbench/index.html"].includes(next.pathname)
        || !next.hash || next.searchParams.has("panel") || new URLSearchParams(location.search).has("panel")) return;
    if (next.href === location.href) { event.preventDefault(); return; }
    event.preventDefault();
    navigateInApp(next);
  });
}
