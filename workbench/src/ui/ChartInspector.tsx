import { useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import "./chartInspector.css";

type Props<T> = {
  items: readonly T[];
  label: string;
  className?: string;
  /** Fraction across the graphic. Accept uneven sampling and margins around a plot. */
  position?: (item: T, index: number) => number;
  identify?: (item: T, index: number) => number | string;
  describe: (item: T, index: number) => string;
  children: ReactNode;
};

/** One cursor for all series of a small, pre-rendered plot. Never interpolate a missing reading. */
export function ChartInspector<T>({ items, label, className = "", position, identify, describe, children }: Props<T>) {
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const last = items.length - 1;
  const at = (i: number) => position ? position(items[i], i) : (i + 0.5) / items.length;
  const key = (i: number) => identify ? identify(items[i], i) : i;
  const [hover, setHover] = useState(-1);
  const [pin, setPin] = useState<number | string | null>(null);
  // A rolling window can move a pinned sample to a different index or drop it altogether.
  const pinned = pin === null ? -1 : items.findIndex((_, i) => key(i) === pin);
  const index = pinned >= 0 ? pinned : hover <= last ? hover : -1;
  const clear = () => { setPin(null); setHover(-1); };
  function nearest(host: HTMLElement, clientX: number) {
    const rect = host.getBoundingClientRect();
    const x = (clientX - rect.left) / rect.width;
    let low = 0, high = last;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((at(mid) + at(mid + 1)) / 2 <= x) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return <div ref={anchor} className={"chart-inspector " + className} role="img" aria-label={label} tabIndex={last >= 0 ? 0 : undefined}
    aria-description="Hover or use the arrow keys to inspect samples. Click to pin a reading. Escape clears it."
    aria-describedby={index >= 0 ? id : undefined}
    onPointerMove={e => { if (last >= 0 && pinned < 0) setHover(nearest(e.currentTarget, e.clientX)); }}
    onPointerLeave={() => setHover(-1)}
    onClick={e => {
      if (last < 0) return;
      const i = nearest(e.currentTarget, e.clientX);
      e.currentTarget.focus({ preventScroll: true });
      setHover(-1);
      setPin(i === pinned ? null : key(i));
    }}
    onFocus={e => { if (e.currentTarget.matches(":focus-visible")) setHover(last); }}
    onBlur={clear}
    onKeyDown={e => {
      if (e.key === "Escape" && index >= 0) { e.preventDefault(); e.stopPropagation(); clear(); return; }
      if (last < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
      const next = e.key === "ArrowLeft" ? Math.max(0, index - 1) : e.key === "ArrowRight" ? Math.min(last, index + 1)
        : e.key === "Home" ? 0 : e.key === "End" ? last : null;
      if (next === null) return;
      e.preventDefault();
      e.stopPropagation();
      setHover(-1);
      setPin(key(next));
    }}>
    {children}
    {index >= 0 && <>
      <span className="chart-inspector-cursor" aria-hidden="true" style={{ left: at(index) * 100 + "%" }} />
      <ChartTip id={id} anchor={anchor} fraction={at(index)} pinned={pinned >= 0} reading={describe(items[index], index)} />
    </>}
  </div>;
}

/** Keep readings outside the clipping and stacking contexts of small dashboard cards. */
export function ChartTip({ anchor, reading, fraction = 0.5, id, pinned, className = "" }: {
  anchor: RefObject<Element | null>;
  reading: string;
  fraction?: number;
  id?: string;
  pinned?: boolean;
  className?: string;
}) {
  const popup = useRef<HTMLSpanElement>(null);
  const container = () => {
    const plot = anchor.current, owner = plot?.ownerDocument ?? document;
    return plot?.closest("dialog, :fullscreen") ?? owner.body;
  };
  const [portal, setPortal] = useState(container);
  const place = useEffectEvent(() => {
    const plot = anchor.current, box = popup.current;
    if (!plot || !box) return;
    const { innerHeight, innerWidth } = plot.ownerDocument.defaultView ?? window;
    const { left, top, bottom, width } = plot.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = box;
    // Keep a live value or header above a compact plot readable while inspecting history.
    const frame = plot.closest("[data-chart-frame]")?.getBoundingClientRect();
    const above = frame?.top ?? top;
    const y = above > h + 16 ? above - h - 8 : (frame?.bottom ?? bottom) + 8;
    box.style.visibility = bottom < 0 || top > innerHeight || !width ? "hidden" : "visible";
    box.style.left = Math.max(8, Math.min(innerWidth - w - 8, left + width * fraction - w / 2)) + "px";
    box.style.top = Math.max(8, Math.min(innerHeight - h - 8, y)) + "px";
  });
  useLayoutEffect(() => { place(); }, [fraction, reading, pinned, portal]);
  useLayoutEffect(() => {
    const plot = anchor.current;
    if (!plot) return;
    const view = plot.ownerDocument.defaultView ?? window;
    const relocate = () => setPortal(container());
    const size = new ResizeObserver(place);
    size.observe(plot);
    plot.ownerDocument.addEventListener("fullscreenchange", relocate);
    view.addEventListener("scroll", place, true);
    view.addEventListener("resize", place);
    return () => {
      size.disconnect();
      plot.ownerDocument.removeEventListener("fullscreenchange", relocate);
      view.removeEventListener("scroll", place, true);
      view.removeEventListener("resize", place);
    };
  }, [anchor]);
  return createPortal(<span className={"chart-inspector-reading " + className} role="tooltip" id={id} ref={popup} aria-live={pinned ? "polite" : "off"}>
    {pinned && <strong>Pinned · </strong>}{reading}
  </span>, portal);
}
