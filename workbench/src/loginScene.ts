// Login illustration. Distances are in meters from the center of the base, with y up.
// The arm works in a vertical plane that rotates around the base. It always grasps from above.
export type Spot = { dx: number; dz: number; height: number };
type Stack = Spot & { n: number; a: number; done?: number };
type Goal = Spot & { st: Stack | null; y?: number };
export type Scene = {
  p: { th: number; r: number; y: number };
  spd: number; phase: number; hold: number; grip: number;
  stacks: Stack[]; src: number; count: number; time: number; held: boolean;
  goal: Goal;
};

/** The NVIDIA SimReady tomato soup can: radius and height. The hand holds it GRASP above its base. */
export const CAN = { r: 0.0335, h: 0.1018 };
export const GRASP = 0.07;
export const BASE_HEIGHT = 0.027;
export const SRC: Spot = { dx: 0.32, dz: 0.355, height: 0.016 };
export const TRAY: Spot = { dx: 0.635, dz: -0.15, height: 0.027 };

/** FR3 joint origins from franka_description, parent to child: x, y, z and roll. The flange is 0.107 above joint 7. */
export const FR3: [number, number, number, number][] = [
  [0, 0, 0.333, 0], [0, 0, 0, -Math.PI / 2], [0, -0.316, 0, Math.PI / 2], [0.0825, 0, 0, Math.PI / 2],
  [-0.0825, 0.384, 0, -Math.PI / 2], [0, 0, 0, Math.PI / 2], [0.088, 0, 0, Math.PI / 2],
];
/** From the flange to the point between the fingertips. */
export const TCP = 0.107 + 0.1034;

/** Open in mid-carry. This is also the still pose for reduced motion. */
export function newScene(): Scene {
  return {
    p: { th: 0.1, r: 0.507, y: 0.285 }, spd: 0, phase: 4, hold: 0, grip: 1, stacks: [], src: -1,
    count: 0, time: 0, held: true, goal: { ...TRAY, st: null },
  };
}

/** Constrain the pointer to the reachable part of the table, clear of the feed pad and tray lip. */
export function dropPoint(x: number, z: number): Spot {
  const th = Math.min(0.4, Math.max(-0.52, Math.atan2(z, x)));
  const r = Math.max(0.42, Math.min(0.7, Math.hypot(x, z)));
  const dx = r * Math.cos(th), dz = r * Math.sin(th);
  if (Math.abs(dx - TRAY.dx) < 0.16 && Math.abs(dz - TRAY.dz) < 0.16) return TRAY;
  return { dx, dz, height: 0 };
}

export function step(s: Scene, dt: number, target: Spot = TRAY) {
  const C = CAN.h, HOVER = 0.30;
  s.time += dt;
  if (!s.held) s.src = Math.min(1, s.src + dt * 2);

  // A can aimed near an unfinished stack goes on top of it. Finished stacks fade; at most five stay.
  let live = 0, st: Stack | null = null, best = 0.15;
  for (let i = s.stacks.length - 1; i >= 0; i--) {
    const k = s.stacks[i];
    if (k.done != null) {
      k.a = 1 - Math.min(1, Math.max(0, (s.time - k.done - 0.9) / 0.5));
      if (k.a <= 0) s.stacks.splice(i, 1);
      continue;
    }
    if (++live > 5) {
      k.done = s.time - 0.9;
      continue;
    }
    const d = Math.hypot(k.dx - target.dx, k.dz - target.dz);
    if (d < best) {
      best = d;
      st = k;
    }
  }
  if (s.phase < 5) s.goal = { ...(st ?? target), st };
  const gl = s.goal, top = (gl.st ? gl.st.n : 0) * C;

  // 0 reach, 1 lower, 2 grasp, 3 lift, 4 carry, 5 place, 6 release, 7 retreat
  const spot = s.phase < 4 ? SRC : gl;
  let height = HOVER;
  if (s.phase === 1 || s.phase === 2) height = GRASP + SRC.height - BASE_HEIGHT;
  if (s.phase === 4) height = Math.max(HOVER, top + GRASP + 0.12);
  if (s.phase === 5 || s.phase === 6) height = gl.y!;
  if (s.phase === 7) height = Math.max(HOVER, gl.y! + 0.15);
  const p = s.p, dth = Math.atan2(spot.dz, spot.dx) - p.th;
  const radius = Math.hypot(spot.dx, spot.dz), dr = radius - p.r, dy = height - p.y;
  const dist = Math.hypot((dth * (p.r + radius)) / 2, dr, dy);
  s.spd += (Math.min(1.15, dist * 5.5 + 0.04) - s.spd) * Math.min(1, dt * 6);
  const q = dist > 1e-6 ? Math.min(1, (s.spd * dt) / dist) : 1;
  p.th += dth * q;
  p.r += dr * q;
  p.y += dy * q;

  if (s.phase === 2 || s.phase === 6) {
    s.hold += dt;
    s.grip = s.phase === 2 ? Math.min(1, s.hold / 0.26) : Math.max(0, 1 - s.hold / 0.26);
    if (s.hold > 0.34) {
      if (s.phase === 2) {
        s.held = true;
        s.src = -1;
      }
      s.phase = (s.phase + 1) % 8;
      s.hold = 0;
    }
  } else if (dist * (1 - q) < 0.004) {
    if (s.phase === 4) gl.y = top + GRASP + gl.height - BASE_HEIGHT;
    if (s.phase === 5) {
      if (!gl.st) {
        gl.st = { dx: gl.dx, dz: gl.dz, height: gl.height, n: 0, a: 1 };
        s.stacks.push(gl.st);
      }
      gl.st.n++;
      s.count++;
      s.held = false;
      if (gl.st.n >= 3) gl.st.done = s.time;
    }
    s.phase = (s.phase + 1) % 8;
  }
}

/** FR3 joint angles that put the tool at p with the hand pointing down. Joints 3 and 5 stay at zero,
 *  so the arm works in one upright plane through the base. Joint 7 cancels the base turn, so the
 *  fingers always close along the table's x axis and a held can keeps its heading. */
export function pose(p: { th: number; r: number; y: number }) {
  const A = Math.hypot(0.316, 0.0825), B = Math.hypot(0.384, 0.0825);
  const wx = p.r - FR3[6][0], wz = p.y + TCP - FR3[0][2];
  const d = Math.min(Math.hypot(wx, wz), (A + B) * 0.999);
  const bend = Math.acos(Math.min(1, Math.max(-1, (d * d - A * A - B * B) / (2 * A * B))));
  const upper = Math.atan2(wx, wz) - Math.atan2(B * Math.sin(bend), A + B * Math.cos(bend));
  const q2 = upper - Math.atan2(0.0825, 0.316), fore = upper + bend + Math.atan2(0.0825, 0.384);
  const q1 = Math.PI / 2 - p.th;
  return [q1, q2, 0, q2 - fore, 0, fore, q1 + Math.PI / 4];
}
