import { useEffect, useState } from "react";

/** The interface scale theme.css sets through the root font size: 1 at the base step. Canvas charts size their
 *  fonts, axes and heights with it, as the CSS lengths around them do. */
export const uiScale = () => parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1;

/** The interface scale, updated when the window crosses a step. */
export function useUiScale() {
  const [scale, setScale] = useState(uiScale);
  useEffect(() => {
    const sync = () => setScale(uiScale());
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);
  return scale;
}
