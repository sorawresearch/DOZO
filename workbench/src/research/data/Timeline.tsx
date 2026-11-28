// Episode timeline: subtask segments, box keyframes per object and two recorded signals.
import type { Box, Segment } from "../api";
import type { SampleWindow } from "./media";
import { displayMetric } from "../api";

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
}) {
  const last = Math.max(1, frames - 1);
  const pct = (f: number) => (100 * f) / last + "%";
  const objects = Array.from(new Set(boxes.map((b) => b[5])));
  // Prefer gripper signals; they show grasp phases. Otherwise the first two features.
  const picked = features
    .map((f, i) => [f, i] as const)
    .sort((a, b) => Number(/gripper|lift/.test(b[0])) - Number(/gripper|lift/.test(a[0])))
    .slice(0, 2);
  function scrub(e: React.PointerEvent<HTMLDivElement>) {
    if (e.type === "pointermove" && !e.buttons) return;
    const r = e.currentTarget.getBoundingClientRect();
    seek(Math.round(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * last));
  }
  return (
    <div className="ds-timeline">
      <div className="ds-track">
        <span className="label mono">
          {frame} / {last}
        </span>
        <div
          className="ds-lane ds-ruler"
          role="slider"
          tabIndex={-1}
          aria-label="Frame"
          aria-valuemin={0}
          aria-valuemax={last}
          aria-valuenow={frame}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            scrub(e);
          }}
          onPointerMove={scrub}
        />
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
                <span key={f} className="ds-diamond" style={{ left: pct(f) }} title={"Keyframe " + f} />
              ))}
              {!label && <span className="label ds-lanehint">Draw a box with B; it is held until the next keyframe</span>}
            </div>
          </div>
        );
      })}
      {rows?.preview.length
        ? picked.map(([name, i], n) => {
            const page = rows.preview;
            const values = [...page.map((r) => r.state[i]), page[page.length - 1].next_state[i]];
            const lo = Math.min(...values),
              hi = Math.max(...values);
            const d = values
              .map((v, k) => (k ? "L" : "M") + ((300 * (rows.offset + k)) / last).toFixed(2) + " " + (21 - (hi > lo ? (16 * (v - lo)) / (hi - lo) : 8)).toFixed(2))
              .join("");
            return (
              <div className="ds-track" key={name}>
                <span className="label ds-clip" title={name}>
                  {name}
                </span>
                <svg viewBox="0 0 300 24" preserveAspectRatio="none" aria-label={`${name}, frames ${rows.offset}–${rows.offset + page.length}, from ${displayMetric(lo)} to ${displayMetric(hi)}`} role="img">
                  <path d={d} fill="none" stroke={`var(--series-${n + 1})`} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
                </svg>
              </div>
            );
          })
        : null}
      <span className="ds-playhead" style={{ "--f": frame / last } as React.CSSProperties} />
    </div>
  );
}
