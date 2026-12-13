// Episode timeline: subtask segments, box keyframes per object and two recorded signals.
import { useRef, useState, type ReactNode } from "react";
import { ChartTip } from "../../ui/ChartInspector";
import type { Box, Segment } from "../api";
import type { SampleWindow } from "./media";
import { displayMetric } from "../api";

/** Pointer movement inspects the loaded page. Only a deliberate seek opens the replay or another page. */
function FrameLane({ frame, last, seek, label, description, reading, children }: {
  frame: number;
  last: number;
  seek: (frame: number) => void;
  label: string;
  description?: string;
  reading: (frame: number) => string;
  children?: ReactNode;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const shown = hover ?? (focused ? frame : null);
  function inspect(e: React.PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const f = Math.round(Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * last);
    setHover(f);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) seek(f);
  }
  return (
    <div ref={anchor} className={"ds-lane " + (children ? "ds-signal" : "ds-ruler")}
      role="slider" tabIndex={0} aria-label={label} aria-description={description} aria-valuemin={0}
      aria-valuemax={last} aria-valuenow={frame} aria-valuetext={reading(frame)}
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        inspect(e);
      }}
      onPointerMove={inspect}
      onPointerLeave={() => setHover(null)}
      onPointerCancel={() => setHover(null)}
      onFocus={e => setFocused(e.currentTarget.matches(":focus-visible"))}
      onBlur={() => setFocused(false)}
      onKeyDown={e => {
        const by = e.shiftKey ? 10 : 1;
        const target: Record<string, number> = { ArrowLeft: frame - by, ArrowDown: frame - by,
          ArrowRight: frame + by, ArrowUp: frame + by, Home: 0, End: last };
        if (e.key === "Escape" && shown != null) { e.stopPropagation(); setHover(null); setFocused(false); }
        if (target[e.key] == null || e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        setHover(null);
        setFocused(true);
        seek(Math.max(0, Math.min(last, target[e.key])));
      }}>
      {children}
      {shown != null && <>
        <span className="ds-probe" style={{ left: 100 * shown / Math.max(1, last) + "%" }} />
        <ChartTip anchor={anchor} reading={reading(shown)} fraction={shown / Math.max(1, last)} />
      </>}
    </div>
  );
}

export function Timeline({
  frames,
  frame,
  seek,
  segments,
  selectedSegment,
  selectSegment,
  boxes,
  colors,
  rows,
  features,
  units,
}: {
  frames: number;
  frame: number;
  seek: (frame: number) => void;
  segments: Segment[];
  selectedSegment: number | null;
  selectSegment: (index: number) => void;
  boxes: Box[];
  colors: (label: string) => string;
  rows?: SampleWindow;
  features: string[];
  units: string[];
}) {
  const last = Math.max(0, frames - 1);
  const pct = (f: number) => (100 * f) / Math.max(1, last) + "%";
  const objects = Array.from(new Set(boxes.map((b) => b[5])));
  // Prefer gripper signals; they show grasp phases. Otherwise the first two features.
  const picked = features
    .map((f, i) => [f, i] as const)
    .sort((a, b) => Number(/gripper|lift/.test(b[0])) - Number(/gripper|lift/.test(a[0])))
    .slice(0, 2);
  return (
    <div className="ds-timeline">
      <div className="ds-track">
        <span className="label mono">
          {frame} / {last}
        </span>
        <FrameLane frame={frame} last={last} seek={seek} label="Frame" reading={f => "Frame " + f} />
      </div>
      <div className="ds-track">
        <span className="label">Subtask</span>
        <div className="ds-lane ds-seglane">
          {segments.map(([start, end, name], i) => (
            <button
              key={i}
              className="ds-seg"
              aria-pressed={selectedSegment === i}
              aria-label={`Segment ${name}, frames ${start} to ${end}`}
              style={{ left: pct(start), width: `calc(${pct(end - start)} - 2px)` }}
              onClick={() => {
                selectSegment(i);
                seek(start);
              }}
            >
              {name}
            </button>
          ))}
          {!segments.length && <span className="label ds-lanehint">Press S to start a segment at the playhead</span>}
        </div>
      </div>
      {(objects.length ? objects : [null]).map((label) => {
        const keys = boxes.filter((b) => b[5] === label).map((b) => b[0]);
        const c = label ? colors(label) : "var(--faint)";
        return (
          <div className="ds-track" key={label ?? "none"}>
            <span className="label ds-clip" title={label ?? undefined}>
              {label ? "Box · " + label : "Boxes"}
            </span>
            <div className="ds-lane ds-boxlane" style={{ color: c }}>
              {keys.length > 0 && <span className="ds-span" style={{ left: pct(Math.min(...keys)), right: 0 }} />}
              {keys.map((f) => (
                <button key={f} type="button" className="ds-diamond" style={{ left: pct(f) }}
                  aria-label={label + " · keyframe " + f} title={"Keyframe " + f} onClick={() => seek(f)} />
              ))}
              {!label && <span className="label ds-lanehint">Draw a box with B; it is held until the next keyframe</span>}
            </div>
          </div>
        );
      })}
      {last > 0 && picked.map(([name, i], n) => {
        const page = rows?.preview ?? [], offset = rows?.offset ?? 0;
        const values = page.length ? [...page.map((r) => r.state[i]), page[page.length - 1].next_state[i]] : [];
        const numbers = values.filter(Number.isFinite);
        const lo = Math.min(...numbers), hi = Math.max(...numbers);
        const description = numbers.length
          ? `Frames ${offset}–${offset + page.length}, from ${displayMetric(lo)} to ${displayMetric(hi)} ${units[i] ?? ""}`
          : "No measurements loaded";
        const d = values.map((v, k) => {
          if (!Number.isFinite(v)) return "";
          const x = 300 * (offset + k) / last;
          const y = 21 - (hi > lo ? 16 * (v - lo) / (hi - lo) : 8);
          const start = !Number.isFinite(values[k - 1]);
          const isolated = start && !Number.isFinite(values[k + 1]);
          return (start ? "M" : "L") + x.toFixed(2) + " " + y.toFixed(2) + (isolated ? "v0" : "");
        }).join("");
        function reading(f: number) {
          const k = f - offset;
          const value = !rows ? "Not loaded" : k < 0 || k >= values.length ? "Select to load"
            : Number.isFinite(values[k]) ? [displayMetric(values[k]), units[i]].filter(Boolean).join(" ") : "No measurement";
          return `Frame ${f} · ${name} · ${value}`;
        }
        return (
          <div className="ds-track" key={name}>
            <span className="label ds-clip" title={name}>
              {name}
            </span>
            <FrameLane frame={frame} last={last} seek={seek} label={name} description={description} reading={reading}>
              <svg viewBox="0 0 300 24" preserveAspectRatio="none" aria-hidden="true">
                <path d={d} fill="none" stroke={`var(--series-${n + 1})`} strokeWidth={1.5} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
              </svg>
            </FrameLane>
          </div>
        );
      })}
      <span className="ds-playhead" style={{ "--f": frame / Math.max(1, last) } as React.CSSProperties} />
    </div>
  );
}
