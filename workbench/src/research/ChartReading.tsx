import { useRef, useState, type ComponentPropsWithoutRef } from "react";
import { ChartTip } from "../ui/ChartInspector";
import "./chartReading.css";

/** One measured bar or point. Hover to inspect, click or tap to keep the reading until blur. */
export function ChartMark({ reading, children, className = "", ...props }: ComponentPropsWithoutRef<"button"> & { reading: string }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"preview" | "pinned" | null>(null);
  return (
    <button {...props} type="button" className={"research-mark " + className}
      ref={anchor} aria-label={reading} aria-pressed={mode === "pinned"}
      onPointerEnter={e => { if (e.pointerType !== "touch" && !mode) setMode("preview"); }}
      onPointerLeave={() => { if (mode === "preview") setMode(null); }}
      onFocus={e => { if (e.currentTarget.matches(":focus-visible")) setMode("preview"); }}
      onBlur={() => setMode(null)}
      onKeyDown={e => { if (e.key === "Escape" && mode) { e.preventDefault(); e.stopPropagation(); setMode(null); } }}
      onClick={e => {
        e.currentTarget.focus({ preventScroll: true });
        setMode(mode === "pinned" ? null : "pinned");
      }}>
      {children}
      {mode && <ChartTip anchor={anchor} reading={reading} pinned={mode === "pinned"} />}
    </button>
  );
}
