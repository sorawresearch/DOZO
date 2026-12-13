// DOZO interface icons share a 24-unit grid, round joins and an open silhouette at small sizes.
// Each is one stroked SVG path. Every area of the workbench has its own icon, assigned in routes.ts, and a link to
// an area reuses its route's icon. The status icons (running, ok, fail, warn, info, queued, ban, dot) always appear
// with text, as in StatusBadge, Banner and the toasts.
import type { CSSProperties } from "react";

// Path helpers: C is a circle of radius r centered at (x, y), drawn as two arcs; R is a rectangle with its top-left
// corner at (x, y), size w by h and corner radius r. All values are in grid units.
const C = (x: number, y: number, r: number) =>
  `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const R = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z`;

const paths = {
  book: "M12 5c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-1-10 1zm0 0v14",
  // robot and workcell
  arm: "M3 21h12M6 21l1-4h4l1 4M9 17v-3M7.6 10.7 5.4 7.3M6.4 5.2l8.1 3.6M18.5 8l3-1M18.5 10l2.5 2.5" + C(9, 12, 2) + C(5, 5.5, 1.8) + C(16.5, 9, 2),
  gripper: "M12 3v5M7 8h10M7 8v6l2.5 3v3M17 8v6l-2.5 3v3",
  joint: C(12, 12, 3) + "M4 20l5.8-5.8M14.2 9.8L20 4M18.5 13.5a7 7 0 0 1-5 5.5",
  // Three axes from one origin: the measured workcell in space. The simulation icon keeps the cube.
  spatial: "M9 15V3.5M6.5 6 9 3.5 11.5 6M9 15h11.5M18 12.5l2.5 2.5-2.5 2.5M9 15l-5.5 5.5M3.5 17v3.5H7" + C(9, 15, 1.2),
  home: "M3 10.5 12 3l9 7.5V19a2 2 0 0 1-2 2h-4.5v-7h-5v7H5a2 2 0 0 1-2-2z",
  depth: R(2.5, 8, 19, 8, 4) + C(8, 12, 1.8) + C(16, 12, 1.8) + "M11.9 12h.2",
  camera: R(3, 7, 18, 12, 2.5) + C(12, 13, 3) + "M9 7l1.2-2.2h3.6L15 7",
  video: R(3, 6, 13, 12, 2.5) + "M16 10.5l5-3v9l-5-3",
  points: C(6, 8, 1) + C(12, 5, 1) + C(18, 9, 1) + C(8, 15, 1) + C(15, 14, 1) + C(11, 20, 1) + C(19, 18, 1),
  crosshair: C(12, 12, 7) + "M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4",
  scan: "M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M7.5 12h9",
  // experiments, data and models
  sim: "M12 2.5 19 6.4v7.2l-7 3.9-7-3.9V6.4zM5 6.4l7 3.9 7-3.9M12 10.3v7.2M3 16.8l9 4.7 9-4.7",
  history: "M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5M12 8v4.5l3 1.8",
  episode: C(12, 12, 9) + "M10 8.5l5 3.5-5 3.5z",
  data: "M4 6.5a8 2.8 0 1 0 16 0a8 2.8 0 1 0-16 0M4 6.5v11a8 2.8 0 0 0 16 0v-11M4 12a8 2.8 0 0 0 16 0",
  tag: "M4 5a1 1 0 0 1 1-1h6l9 9-7 7-9-9z" + C(8.5, 8.5, 1.2),
  branch: C(6, 6, 2.2) + C(6, 18, 2.2) + C(18, 8, 2.2) + "M6 8.2v7.6M18 10.2c0 4.2-12 1.6-12 5.6",
  curve: "M3 3.5V20h18M6.5 6c3.5 0 3 8.5 8 8.5H20",
  bars: "M3 20h18M6 16v-5M12 16V4M18 16V8",
  queue: "M3 5h16M3 11h7M3 17h7M14 10l7 4.5-7 4.5z",
  gauge: "M4 19a9 9 0 1 1 16 0H4zM12 14l4-4M6 14h.7M12 8v.7M17.3 14h.7",
  target: C(12, 12, 9) + C(12, 12, 5) + C(12, 12, 1),
  compare: "M12 4v16M8 20h8M5 7h14M5 7l-2.5 6.5a2.6 2.6 0 0 0 5 0zM19 7l-2.5 6.5a2.6 2.6 0 0 0 5 0z",
  checkpoint: "M5 21V3.5h15L16 9l4 5.5H5",
  layers: "M12 4l8 4-8 4-8-4zM4 12l8 4 8-4M4 16l8 4 8-4",
  agent: R(5, 8, 14, 11, 3) + "M12 8V5.2M9.5 12.5v2M14.5 12.5v2M3 12.5v3M21 12.5v3" + C(12, 4, 1.2),
  world: C(12, 12, 9) + "M3 12h18M12 3c-3.6 3-3.6 15 0 18M12 3c3.6 3 3.6 15 0 18",
  flow: R(3, 4, 7, 5, 1.5) + R(14, 15, 7, 5, 1.5) + "M6.5 9v4.5a2 2 0 0 0 2 2H14",
  // A study: one experiment run in phases.
  flask: "M9 3h6M10 3v6.2L4.6 18.4A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.4-2.6L14 9.2V3M7.2 15h9.6",
  task: "M4 7l2 2 3.5-4M13 7h7M4 16l2 2 3.5-4M13 16h7",
  grid: R(4, 4, 6.5, 6.5, 1.5) + R(13.5, 4, 6.5, 6.5, 1.5) + R(4, 13.5, 6.5, 6.5, 1.5) + R(13.5, 13.5, 6.5, 6.5, 1.5),
  table: R(3, 3, 18, 18, 2.5) + "M9 3v18M15 3v18M3 9h18M3 15h18",
  hash: "M9 4L7 20M17 4l-2 16M4.5 9h16M3.5 15h16",
  image: R(3, 5, 18, 14, 2.5) + "M3.5 16.5l5-5 4 4 3-3 5 5" + C(8.5, 9.5, 1.3),
  pair: R(3, 7, 7, 10, 1.5) + R(14, 7, 7, 10, 1.5) + "M10 12h4M12.5 10.5L14 12l-1.5 1.5",
  bbox: "M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" + R(8.5, 8.5, 7, 7, 1),
  edit: "M4 20l1-4.5L16 4.5l3.5 3.5L8.5 19zM14 6.5l3.5 3.5",
  wand: "M4 20L15 9M13 7l4 4M18 3v3M16.5 4.5h3M20 10v2M19 11h2M9 3v2M8 4h2",
  language: "M4 5h16v11H10l-4 4v-4H4zM8 9h8M8 12h5",
  // research assistant
  chat: "M6 4.5h12a2.5 2.5 0 0 1 2.5 2.5v7.5a2.5 2.5 0 0 1-2.5 2.5h-6.5L7 20.5V17H6a2.5 2.5 0 0 1-2.5-2.5V7A2.5 2.5 0 0 1 6 4.5z",
  send: "M4 11.5L20 4l-7.5 16-2.3-6.2zM10.2 13.8L20 4",
  attach: "M19.5 11.5l-7.6 7.6a4.8 4.8 0 0 1-6.8-6.8l8-8a3.2 3.2 0 0 1 4.5 4.5l-8 8a1.6 1.6 0 0 1-2.3-2.3l7.3-7.3",
  key: C(8, 15.5, 4) + "M10.9 12.6L20 3.5M16 7.5l2.8 2.8M13.6 9.9l1.8 1.8",
  // The research assistant: a robot head on a two-link arm, with the DOZO cube at its base. Source: RAIcon.dc.html.
  bot: "M11.5 3.5h6a3 3 0 0 1 3 3v3a3 3 0 0 1-3 3h-6a3 3 0 0 1-3-3v-3a3 3 0 0 1 3-3zM12.5 6.9v1.6M16.5 6.9v1.6M14.5 12.5V15L8.5 18v3M5.5 21h6M17.1 17.3h1.8a.8 .8 0 0 1 .8 .8v1.8a.8 .8 0 0 1-.8 .8h-1.8a.8 .8 0 0 1-.8-.8v-1.8a.8 .8 0 0 1 .8-.8z",
  spark: "M11 3.5l1.9 5.6 5.6 1.9-5.6 1.9L11 18.5l-1.9-5.6L3.5 11l5.6-1.9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z",
  // recursive self-improvement: one turn of the loop that lifts the artifact
  improve: "M20 12a8 8 0 1 1-2.6-5.9M20 4v4.5h-4.5M12 16V8.5M9 11.5l3-3 3 3",
  // hardware telemetry
  chip: R(6, 6, 12, 12, 2) + R(9.5, 9.5, 5, 5, 0.8) + "M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3",
  memory: R(3, 7, 18, 10, 2) + "M7 10v4M11 10v4M15 10v4M6 17v3M12 17v3M18 17v3",
  disk: R(3, 6, 18, 12, 2.5) + "M3 13h18M7 16h2",
  signal: "M4 18v-2M9 18v-6M14 18V8M19 18V4",
  activity: "M3 12h4l2.5-6 5 12 2.5-6h4",
  thermo: "M10 5a2 2 0 0 1 4 0v8.2a4 4 0 1 1-4 0zM12 10v6",
  bolt: "M13 3L5 13.5h6l-1 7.5 9-11h-6z",
  timer: C(12, 13.5, 7.5) + "M12 9.5v4M9.5 3h5M12 3v3",
  clock: C(12, 12, 9) + "M12 7v5l3.5 2",
  // actions
  play: "M7 4.5l12 7.5-12 7.5z",
  pause: "M8 5v14M16 5v14",
  stop: R(5, 5, 14, 14, 2.5),
  retry: "M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5",
  undo: "M9 7l-4.5 4.5L9 16M4.5 11.5H15a4.5 4.5 0 0 1 0 9h-3",
  redo: "M15 7l4.5 4.5L15 16M19.5 11.5H9a4.5 4.5 0 0 0 0 9h3",
  record: C(12, 12, 8.5) + C(12, 12, 3),
  download: "M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14",
  upload: "M12 15.5v-11M7.5 9L12 4.5 16.5 9M5 20h14",
  trash: "M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6.5 7l1 12a1.5 1.5 0 0 0 1.5 1.4h6a1.5 1.5 0 0 0 1.5-1.4l1-12M10 11v5M14 11v5",
  search: C(10.5, 10.5, 7.5) + "M16 16l5 5",
  filter: "M4 5h16l-6 7.5v6l-4-2v-4z",
  sort: "M8 5v14M4.5 15.5L8 19l3.5-3.5M16 19V5M12.5 8.5L16 5l3.5 3.5",
  copy: R(8, 8, 12, 12, 2.5) + "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  external: "M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4",
  expand: "M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5",
  minus: "M5 12h14",
  "maximize-window": R(4, 4, 16, 16, 1),
  "restore-window": R(4, 8, 12, 12, 1) + "M8 8V4h12v12h-4",
  minimize: "M20 4l-6 6M14 5.5V10h4.5M4 20l6-6M10 18.5V14H5.5",
  fullscreen: "M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4",
  split: R(3, 4, 18, 16, 2.5) + "M12 4v16",
  panel: R(3, 4, 18, 16, 2.5) + "M9 4v16",
  "sidebar-close": R(3, 4, 18, 16, 2.5) + "M9 4v16M16 9l-3 3 3 3",
  "sidebar-open": R(3, 4, 18, 16, 2.5) + "M9 4v16M14 9l3 3-3 3",
  sliders: "M4 7h9M17 7h3M4 17h3M11 17h9" + C(15, 7, 2) + C(9, 17, 2),
  more: C(5, 12, 1.1) + C(12, 12, 1.1) + C(19, 12, 1.1),
  menu: "M3 6h18M3 12h18M3 18h18",
  list: "M4 6h.5M4 12h.5M4 18h.5M9 6h11M9 12h11M9 18h11",
  grip: "M8 5h.1M16 5h.1M8 12h.1M16 12h.1M8 19h.1M16 19h.1",
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  check: "M5 12.5l4.5 4.5L19 7",
  down: "M6 9l6 6 6-6",
  up: "M6 15l6-6 6 6",
  right: "M9 6l6 6-6 6",
  left: "M15 6l-6 6 6 6",
  "arrow-right": "M5 12h14M13 6l6 6-6 6",
  "arrow-up": "M12 19V5M6 11l6-6 6 6",
  "arrow-down": "M12 5v14M6 13l6 6 6-6",
  eye: "M2.5 12c2.5-4.5 5.7-6.5 9.5-6.5s7 2 9.5 6.5c-2.5 4.5-5.7 6.5-9.5 6.5s-7-2-9.5-6.5z" + C(12, 12, 2.8),
  "eye-off": "M4 4l16 16M9.9 5.8A9.6 9.6 0 0 1 12 5.5c3.8 0 7 2 9.5 6.5a17 17 0 0 1-2.6 3.5M6.6 6.9C5 8 3.7 9.7 2.5 12c2.5 4.5 5.7 6.5 9.5 6.5 1.6 0 3.1-.4 4.4-1.1M10 10a2.8 2.8 0 0 0 4 4",
  bell: "M5 10a7 7 0 0 1 14 0c0 4 1 5 2 7H3c1-2 2-3 2-7zM10 20a2.5 2.5 0 0 0 4 0",
  podium: "M7 3h10v5a5 5 0 0 1-10 0zM7 5H3v1a5 5 0 0 0 5 5M17 5h4v1a5 5 0 0 1-5 5M12 13v4M8 21l1-4h6l1 4z",
  "log-out": "M10 4H6.5A2.5 2.5 0 0 0 4 6.5v11A2.5 2.5 0 0 0 6.5 20H10M15 8l4 4-4 4M19 12H9.5",
  user: C(12, 8, 3.5) + "M5 20a7 7 0 0 1 14 0",
  file: "M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM14 3v5h5",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  terminal: R(3, 4, 18, 16, 2.5) + "M7 9.5l3 2.5-3 2.5M12.5 15H17",
  lock: R(5, 10.5, 14, 9.5, 2.5) + "M8 10.5V8a4 4 0 0 1 8 0v2.5",
  star: "M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z",
  contrast: C(12, 12, 9) + "M12 3v18M12 7.5h7.8M12 12h9M12 16.5h7.8",
  // status
  running: "M12 3.5a8.5 8.5 0 1 1-8.5 8.5",
  ok: C(12, 12, 9) + "M8 12.3l2.8 2.8L16 9.5",
  fail: C(12, 12, 9) + "M9 9l6 6M15 9l-6 6",
  warn: "M12 4l9 15.5H3zM12 10v4.5M12 16.9v.2",
  info: C(12, 12, 9) + "M12 11v5.5M12 7.6v.2",
  queued: C(12, 12, 9) + "M8 12h.2M12 12h.2M16 12h.2",
  ban: C(12, 12, 9) + "M5.7 18.3L18.3 5.7",
  dot: C(12, 12, 2),
} as const;

/** The name of an icon in the set. */
export type IconName = keyof typeof paths;
/** Every icon name, in the order of the set. */
export const iconNames = Object.keys(paths) as IconName[];

/**
 * A decorative icon. Pass `label` when the icon is the only content of its control.
 *
 * Drawn as an inline SVG stroked in `currentColor`, so it takes the color of the text or control around it.
 * @param name The icon. "running" also turns (`.icon-spin`), and stands still under reduced motion.
 * @param size The edge length in px at the base scale, 16 by default. It is written in rem, so the icon follows the
 *   interface scale (the theme.css root font size) like the text beside it.
 * @param stroke The stroke width in grid units: 2 below 16px and 1.8 from 16px by default, so small icons keep
 *   their visual weight.
 * @param label Gives the SVG role="img" and this accessible name. Without it the icon is aria-hidden and the text
 *   or the control's own aria-label names it; an icon-only button usually carries the label on the button.
 * @param className Classes added after `icon`.
 * @param style Inline style, e.g. a color for one instance.
 */
export function Icon({
  name,
  size = 16,
  stroke = size < 16 ? 2 : 1.8,
  label,
  className,
  style,
}: {
  name: IconName;
  size?: number;
  stroke?: number;
  label?: string;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      className={"icon" + (name === "running" ? " icon-spin" : "") + (className ? " " + className : "")}
      width={size / 16 + "rem"}
      height={size / 16 + "rem"}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <path d={paths[name]} />
    </svg>
  );
}
