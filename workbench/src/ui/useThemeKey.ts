import { useEffect, useState } from "react";

/** Changes whenever the light or dark theme is applied, so canvases can redraw with the new tokens. */
export function useThemeKey() {
  const [key, setKey] = useState(() => document.documentElement.dataset.theme ?? "");
  useEffect(() => {
    const sync = () => setKey(document.documentElement.dataset.theme ?? "");
    const watch = new MutationObserver(sync);
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("dozo-preferences", sync);
    return () => {
      watch.disconnect();
      window.removeEventListener("dozo-preferences", sync);
    };
  }, []);
  return key;
}
