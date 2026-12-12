// The research assistant mark: a small robot drawn with the DOZO mark's parts (line, joints, iris cube).
// Design: design/prototype/RAIcon.dc.html. Two figures share the states; each person picks one in Settings → Launcher.
//   arm      a head on a two-link arm, the cube at its base (default)
//   antenna  a head whose antenna holds the cube, with jointed ears
import { useId } from "react";
import type { RAEvent, TurnState } from "./raApi";

export type RAState = "ready" | "reading" | "thinking" | "approval" | "done" | "offline";
export type RAFigure = "arm" | "antenna";

export function conversationMark(state:TurnState | "idle", events:RAEvent[]): RAState {
  if (state === "running") return events.some(event => event.type === "approval" && event.state === "waiting") ? "approval" : "thinking";
  if (state === "done") return "done";
  return "ready";
}

const R = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
const pair = (x: number, y: number, w: number, h: number, r: number, gap: number) => R(x, y, w, h, r) + R(x + gap, y, w, h, r);

type Figure = {
  lines: string; width: number; joints: [number, number][]; cube: [number, number];
  eyes: Partial<Record<RAState, string>>; stroked: Partial<Record<RAState, string>>; strokedWidth: number;
};
const FIGURES: Record<RAFigure, Figure> = {
  arm: {
    lines: R(28, 8, 46, 34, 11) + "M51 42V56L30 70V86M16 87H44", width: 8.5,
    joints: [[51, 56], [30, 70]], cube: [58, 74],
    eyes: { ready: pair(39, 19, 8, 12, 4, 16), approval: pair(39, 19, 8, 12, 4, 16),
      reading: pair(42, 19, 8, 12, 4, 16), thinking: pair(39, 16, 8, 9, 4, 16) },
    stroked: { done: "M38 28Q43 20 48 28M54 28Q59 20 64 28", offline: "M39 25H47M55 25H63" }, strokedWidth: 6,
  },
  antenna: {
    lines: R(18, 36, 60, 48, 16) + "M48 36V26M8 53V67M88 53V67", width: 9,
    joints: [[8, 60], [88, 60]], cube: [41.5, 8],
    eyes: { ready: pair(33, 51, 10, 17, 5, 20), approval: pair(33, 51, 10, 17, 5, 20),
      reading: pair(37, 51, 10, 17, 5, 20), thinking: pair(33, 47, 10, 13, 5, 20) },
    stroked: { done: "M32 62Q38 52 44 62M52 62Q58 52 64 62", offline: "M33 60H43M53 60H63" }, strokedWidth: 7,
  },
};

/** Draws in `currentColor`; the cube uses `--ra-cube` (ivory on the iris tile by default). */
export function RAMark({ size = 24, state = "ready", figure = "arm" }: {
  size?: number; state?: RAState; figure?: RAFigure;
}) {
  const mask = "ra-mark-" + useId().replace(/:/g, "");
  const f = FIGURES[figure] ?? FIGURES.arm;
  const eyes = f.eyes[state], stroked = f.stroked[state];
  return (
    <svg className={"ra-mark st-" + state} data-figure={figure} width={size / 16 + "rem"} height={size / 16 + "rem"} viewBox="0 0 96 96" fill="none"
      aria-hidden="true">
      <defs>
        <mask id={mask} maskUnits="userSpaceOnUse" x="-8" y="-8" width="112" height="112">
          <rect x="-8" y="-8" width="112" height="112" fill="#fff" />
          {f.joints.map(([x, y]) => <circle key={x + "," + y} cx={x} cy={y} r="2.6" fill="#000" />)}
        </mask>
      </defs>
      <g mask={`url(#${mask})`}>
        <path d={f.lines} stroke="currentColor" strokeWidth={f.width} strokeLinecap="round" strokeLinejoin="round" />
        {eyes && <path className="ra-mark-eyes" d={eyes} fill="currentColor" />}
        {stroked && <path d={stroked} stroke="currentColor" strokeWidth={f.strokedWidth} strokeLinecap="round" />}
      </g>
      <rect className="ra-mark-cube" x={f.cube[0]} y={f.cube[1]} width="13" height="13" rx="3" />
    </svg>
  );
}
