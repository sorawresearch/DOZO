import { useLayoutEffect, useRef } from "react";
import "./windowResize.css";

// A centered window grows on both sides. A docked window keeps its outer edge fixed.
const movement = {
  center: [2, 2],
  drawer: [-1, 0],
  left: [1, -1],
  right: [-1, -1],
} as const;

function reset(panel: HTMLElement) {
  delete panel.dataset.windowSize;
  panel.style.removeProperty("--window-width");
  panel.style.removeProperty("--window-height");
  panel.style.removeProperty("--window-start-height");
}

/** Mount last, directly inside the window. Resizing does not re-render its contents. */
export function WindowResize({ anchor = "center" }: { anchor?: keyof typeof movement }) {
  const handle = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ x: number; y: number; rect: DOMRect } | null>(null);
  const [horizontal, vertical] = movement[anchor];
  const help = (vertical ? "Drag or use the arrow keys." : "Drag or use Left and Right.") +
    " Double-click or press Enter to restore the default size.";

  useLayoutEffect(() => {
    const panel = handle.current!.parentElement!;
    return () => reset(panel);
  }, [anchor]);

  function resize(panel: HTMLElement, rect: DOMRect, dx: number, dy: number) {
    if (!panel.dataset.windowSize) panel.style.setProperty("--window-start-height", rect.height + "px");
    panel.dataset.windowSize = vertical ? "both" : "width";
    panel.style.setProperty("--window-width", rect.width + dx * horizontal + "px");
    if (vertical) panel.style.setProperty("--window-height", rect.height + dy * vertical + "px");
  }

  return <button ref={handle} type="button" className="window-resize" data-anchor={anchor}
    aria-label="Resize window" aria-description={help} title={help}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch") return;
      event.preventDefault();
      const button = event.currentTarget;
      button.setPointerCapture(event.pointerId);
      drag.current = { x: event.clientX, y: event.clientY, rect: button.parentElement!.getBoundingClientRect() };
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const dx = event.clientX - start.x, dy = event.clientY - start.y;
      if (Math.abs(dx) + (vertical ? Math.abs(dy) : 0) < 2) return;
      resize(event.currentTarget.parentElement!, start.rect, dx, dy);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={event => {
      const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
      const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
      if (!dx && !(dy && vertical)) return;
      event.preventDefault();
      event.stopPropagation();
      const panel = event.currentTarget.parentElement!;
      resize(panel, panel.getBoundingClientRect(), dx * 12, dy * 12);
    }}
    onDoubleClick={event => reset(event.currentTarget.parentElement!)}
    onClick={event => { if (!event.detail) reset(event.currentTarget.parentElement!); }}
  />;
}
