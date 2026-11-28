// SVG overlay for boxes and keypoints on one frame. Coordinates are normalized to the frame.
import { useEffect, useRef, useState } from "react";
import type { Box, Point } from "../api";

export type Tool = "select" | "box" | "point";
export type Selection = { kind: "box"; label: string } | { kind: "point"; index: number } | null;
/** A box shown on the current frame: drawn there (keyframe) or held from an earlier keyframe. */
export type ShownBox = { label: string; x: number; y: number; w: number; h: number; from: number; key: boolean };

type Drag =
  | { mode: "draw"; x0: number; y0: number; x1: number; y1: number }
  | { mode: "move"; label: string; dx: number; dy: number; box: ShownBox }
  | { mode: "resize"; label: string; ax: number; ay: number; box: ShownBox }
  | { mode: "point"; index: number; x: number; y: number };

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const MIN = 0.01;

/** The latest keyframe of each object at or before `frame`. */
export function shownBoxes(boxes: Box[], frame: number): ShownBox[] {
  const latest = new Map<string, Box>();
  for (const b of boxes) if (b[0] <= frame && (latest.get(b[5])?.[0] ?? -1) < b[0]) latest.set(b[5], b);
  return Array.from(latest.values()).map(([f, x, y, w, h, label]) => ({ label, x, y, w, h, from: f, key: f === frame }));
}

export function FrameEditor({
  tool,
  boxes,
  points,
  frame,
  colors,
  hidden,
  selection,
  select,
  objectLabel,
  setBox,
  addPoint,
  movePoint,
  onCursor,
  readOnly,
}: {
  tool: Tool;
  boxes: Box[];
  points: Point[];
  frame: number;
  colors: (label: string) => string;
  hidden: Set<string>;
  selection: Selection;
  select: (s: Selection) => void;
  objectLabel: string;
  setBox: (label: string, rect: [number, number, number, number]) => void;
  addPoint: (x: number, y: number) => void;
  movePoint: (index: number, x: number, y: number) => void;
  onCursor: (p: { x: number; y: number } | null) => void;
  readOnly: boolean;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 1, h: 1 });
  const [drag, setDrag] = useState<Drag | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setSize({ w: el.clientWidth || 1, h: el.clientHeight || 1 }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const shown = shownBoxes(boxes, frame).filter((b) => !hidden.has(b.label));
  const here = points.map((p, index) => ({ p, index })).filter(({ p }) => p[0] === frame && !hidden.has(p[3]));
  const selectedBox = selection?.kind === "box" ? shown.find((b) => b.label === selection.label) : undefined;
  function at(e: React.PointerEvent) {
    const r = ref.current!.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
  }
  const near = (a: number, b: number, scale: number) => Math.abs(a - b) * scale < 9;
  function down(e: React.PointerEvent<SVGSVGElement>) {
    if (readOnly || e.button !== 0) return;
    const p = at(e);
    ref.current!.setPointerCapture(e.pointerId);
    if (tool === "box") return setDrag({ mode: "draw", x0: p.x, y0: p.y, x1: p.x, y1: p.y });
    if (tool === "point") return addPoint(p.x, p.y);
    if (selectedBox) {
      const b = selectedBox;
      for (const [cx, cy, ax, ay] of [
        [b.x, b.y, b.x + b.w, b.y + b.h],
        [b.x + b.w, b.y, b.x, b.y + b.h],
        [b.x, b.y + b.h, b.x + b.w, b.y],
        [b.x + b.w, b.y + b.h, b.x, b.y],
      ])
        if (near(p.x, cx, size.w) && near(p.y, cy, size.h))
          return setDrag({ mode: "resize", label: b.label, ax, ay, box: b });
    }
    const point = here.find(({ p: q }) => near(p.x, q[1], size.w) && near(p.y, q[2], size.h));
    if (point) {
      select({ kind: "point", index: point.index });
      return setDrag({ mode: "point", index: point.index, x: p.x, y: p.y });
    }
    const hit = [...shown].reverse().find((b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h);
    if (hit) {
      select({ kind: "box", label: hit.label });
      return setDrag({ mode: "move", label: hit.label, dx: p.x - hit.x, dy: p.y - hit.y, box: hit });
    }
    select(null);
  }
  function move(e: React.PointerEvent<SVGSVGElement>) {
    const p = at(e);
    onCursor(p);
    if (!drag) return;
    if (drag.mode === "draw") setDrag({ ...drag, x1: p.x, y1: p.y });
    else if (drag.mode === "move")
      setDrag({
        ...drag,
        box: {
          ...drag.box,
          x: Math.min(1 - drag.box.w, Math.max(0, p.x - drag.dx)),
          y: Math.min(1 - drag.box.h, Math.max(0, p.y - drag.dy)),
        },
      });
    else if (drag.mode === "resize")
      setDrag({
        ...drag,
        box: { ...drag.box, x: Math.min(p.x, drag.ax), y: Math.min(p.y, drag.ay), w: Math.abs(p.x - drag.ax), h: Math.abs(p.y - drag.ay) },
      });
    else setDrag({ ...drag, x: p.x, y: p.y });
  }
  function up() {
    if (!drag) return;
    if (drag.mode === "draw") {
      const w = Math.abs(drag.x1 - drag.x0),
        h = Math.abs(drag.y1 - drag.y0);
      if (w > MIN && h > MIN && objectLabel) {
        setBox(objectLabel, [Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1), w, h]);
        select({ kind: "box", label: objectLabel });
      }
    } else if (drag.mode === "point") movePoint(drag.index, drag.x, drag.y);
    else {
      // Moving a held box writes a new keyframe here; a click without movement changes nothing.
      const { x, y, w, h } = drag.box;
      const b = shown.find((s) => s.label === drag.label);
      if (w > MIN && h > MIN && b && (b.x !== x || b.y !== y || b.w !== w || b.h !== h)) setBox(drag.label, [x, y, w, h]);
    }
    setDrag(null);
  }
  /** Keyboard editing: Alt+arrows move the selection, Alt+Shift+arrows resize, Enter adds. Plain arrows change frames. */
  function key(e: React.KeyboardEvent<SVGSVGElement>) {
    if (readOnly) return;
    const step = 2 / Math.max(size.w, size.h);
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (e.key === "Enter" && (tool === "box" || tool === "point")) {
      e.preventDefault();
      e.stopPropagation();
      if (tool === "point") return addPoint(0.5, 0.5);
      if (!objectLabel) return;
      setBox(objectLabel, [0.4, 0.4, 0.2, 0.2]);
      return select({ kind: "box", label: objectLabel });
    }
    if (!d || !e.altKey) return;
    if (selectedBox) {
      e.preventDefault();
      e.stopPropagation();
      const b = selectedBox;
      if (e.shiftKey) {
        const w = Math.min(1 - b.x, Math.max(MIN, b.w + d[0])),
          h = Math.min(1 - b.y, Math.max(MIN, b.h + d[1]));
        setBox(b.label, [b.x, b.y, w, h]);
      } else setBox(b.label, [Math.min(1 - b.w, Math.max(0, b.x + d[0])), Math.min(1 - b.h, Math.max(0, b.y + d[1])), b.w, b.h]);
    } else if (selection?.kind === "point" && points[selection.index]) {
      e.preventDefault();
      e.stopPropagation();
      const [, x, y] = points[selection.index];
      movePoint(selection.index, clamp(x + d[0]), clamp(y + d[1]));
    }
  }
  const W = size.w,
    H = size.h;
  const live = drag && drag.mode !== "draw" && drag.mode !== "point" ? drag.box : null;
  return (
    <svg
      ref={ref}
      className={"ds-overlay tool-" + tool}
      viewBox={`0 0 ${W} ${H}`}
      tabIndex={0}
      role="application"
      aria-label={
        "Frame canvas. " +
        (tool === "box" ? "Drag to draw a box, or press Enter to add one. " : tool === "point" ? "Click or press Enter to add a keypoint. " : "") +
        "Alt with arrow keys moves the selection; Alt and Shift with arrow keys resizes it."
      }
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerLeave={() => onCursor(null)}
      onKeyDown={key}
    >
      {shown.map((b) => {
        const box = live && live.label === b.label ? live : b;
        const on = selection?.kind === "box" && selection.label === b.label;
        const c = colors(b.label);
        return (
          <g key={b.label} style={{ color: c }}>
            <rect
              x={box.x * W}
              y={box.y * H}
              width={box.w * W}
              height={box.h * H}
              rx={4}
              fill={on ? "color-mix(in srgb, currentColor 12%, transparent)" : "none"}
              stroke="currentColor"
              strokeWidth={2}
              strokeDasharray={b.key ? undefined : "6 4"}
            />
            <g transform={`translate(${box.x * W} ${Math.max(0, box.y * H - 20)})`}>
              <rect width={label(b).length * 6.6 + 12} height={18} rx={4} fill="currentColor" />
              <text x={6} y={13} className="ds-boxlabel">
                {label(b)}
              </text>
            </g>
            {on &&
              !readOnly &&
              [
                [box.x, box.y],
                [box.x + box.w, box.y],
                [box.x, box.y + box.h],
                [box.x + box.w, box.y + box.h],
              ].map(([x, y], i) => (
                <rect key={i} x={x * W - 4} y={y * H - 4} width={8} height={8} rx={2} className="ds-handle" />
              ))}
          </g>
        );
      })}
      {here.map(({ p, index }) => {
        const moving = drag?.mode === "point" && drag.index === index ? drag : null;
        const on = selection?.kind === "point" && selection.index === index;
        return (
          <g key={index} style={{ color: colors(p[3]) }}>
            <circle
              cx={(moving ? moving.x : p[1]) * W}
              cy={(moving ? moving.y : p[2]) * H}
              r={on ? 7 : 5}
              fill="currentColor"
              stroke="var(--bg)"
              strokeWidth={2}
            />
            <text x={(moving ? moving.x : p[1]) * W + 9} y={(moving ? moving.y : p[2]) * H + 4} className="ds-pointlabel">
              {p[3]}
            </text>
          </g>
        );
      })}
      {drag?.mode === "draw" && (
        <rect
          x={Math.min(drag.x0, drag.x1) * W}
          y={Math.min(drag.y0, drag.y1) * H}
          width={Math.abs(drag.x1 - drag.x0) * W}
          height={Math.abs(drag.y1 - drag.y0) * H}
          rx={4}
          fill="none"
          stroke={colors(objectLabel)}
          strokeWidth={2}
          strokeDasharray="6 4"
        />
      )}
    </svg>
  );
}

function label(b: ShownBox) {
  return b.key ? b.label : b.label + " · held from " + b.from;
}
