// The login page background: a point-cloud table where a Franka FR3 stacks soup cans.
// Source: design/prototype/Login.dc.html. Lengths are in metres. The camera is 1.15 m up and
// looks level, so everything on the table stays under the horizon, below the page copy.
// This module moves the tool and draws the table. loginArm draws the arm and the cans over it.

type P3 = [number, number, number];
type P2 = [number, number, number]; // screen x, y and pixels per metre at that depth
export type Pointer = { x: number; y: number; inside: boolean };
export type View = { W: number; H: number; horizon: number; f: number; camH: number; cx: number; bx: number; bz: number };
type Stack = { dx: number; dz: number; n: number; a: number; done?: number };
type Goal = { dx: number; dz: number; st: Stack | null; y?: number };
export type Scene = {
  p: { th: number; r: number; y: number };
  spd: number; phase: number; hold: number; grip: number;
  stacks: Stack[]; slot: number; src: number; count: number; time: number; held: boolean;
  goal: Goal; glow: number; tx: number; ty: number; read: P3;
};

/** The NVIDIA SimReady tomato soup can: radius and height. The hand holds it GRASP above its base. */
export const CAN = { r: 0.0335, h: 0.1018 };
export const GRASP = 0.07;
/** Where new cans appear, in the tool's cylinder coordinates: angle and radius. */
export const SRC = { th: 0.3, r: 0.62 };
/** FR3 joint origins from franka_description, parent to child: x, y, z and roll. The flange is 0.107 above joint 7. */
export const FR3: [number, number, number, number][] = [
  [0, 0, 0.333, 0], [0, 0, 0, -Math.PI / 2], [0, -0.316, 0, Math.PI / 2], [0.0825, 0, 0, Math.PI / 2],
  [-0.0825, 0.384, 0, -Math.PI / 2], [0, 0, 0, Math.PI / 2], [0.088, 0, 0, Math.PI / 2],
];
/** From the flange to the point between the fingertips. */
export const TCP = 0.107 + 0.1034;

/** Phases of one pick and place, as the page names them. */
export const phases = ["Reaching for", "Lowering to", "Grasping", "Lifting", "Carrying", "Placing", "Released", "Released"];

export function newScene(): Scene {
  return {
    p: { th: 1.3, r: 0.52, y: 0.4 }, spd: 0, phase: 0, hold: 0, grip: 0, stacks: [], slot: 0, src: 1,
    count: 0, time: 0, held: false, goal: { dx: 0, dz: 0.5, st: null }, glow: 0, tx: 0, ty: 0, read: [0, 0, 0],
  };
}

/** The arm stands in the middle of the space left of a sign-in column `card` pixels wide. */
export function view(W: number, H: number, card: number): View {
  const horizon = Math.max(H * 0.4, 300), f = W * 0.62, camH = 1.15, cx = W * 0.5;
  const bz = Math.max(2.3, (camH * f) / ((H - horizon) * 0.74));
  const bx = W >= 900 ? (((W - card) / 2 - cx) * bz) / f : 0;
  return { W, H, horizon, f, camH, cx, bx, bz };
}

const pr = (v: View, x: number, y: number, z: number): P2 => {
  const k = v.f / z;
  return [v.cx + x * k, v.horizon + (v.camH - y) * k, k];
};

/** One step of the task. The tool moves in cylinder coordinates around the base
 *  (th: 0 = right, pi/2 = toward the camera), so it swings around the base, never through it. */
export function step(s: Scene, dt: number, m: Pointer, v: View) {
  const C = CAN.h, HOVER = 0.4, PI = Math.PI;
  s.time += dt;
  s.src = Math.min(1, s.src + dt * 2);

  // Where the next can goes: under the pointer, or the next idle slot.
  const slots = [[-0.32, 0.4], [-0.56, 0.24], [-0.68, -0.02]];
  let [gdx, gdz] = slots[s.slot % 3];
  if (m.inside && m.y > v.horizon + 16) {
    const Z = (v.camH * v.f) / (m.y - v.horizon), dx = ((m.x - v.cx) * Z) / v.f - v.bx, dz = v.bz - Z;
    let th = Math.atan2(dz, dx), r = Math.min(0.7, Math.max(0.42, Math.hypot(dx, dz)));
    if (th < -PI / 2) th += 2 * PI;
    th = Math.min(3.4, Math.max(1, th));
    if (r * Math.sin(th) > 0.42) r = 0.42 / Math.sin(th);
    gdx = r * Math.cos(th);
    gdz = r * Math.sin(th);
  }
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
    const d = Math.hypot(k.dx - gdx, k.dz - gdz);
    if (d < best) {
      best = d;
      st = k;
    }
  }
  if (s.phase < 5) s.goal = st ? { dx: st.dx, dz: st.dz, st } : { dx: gdx, dz: gdz, st: null };
  const gl = s.goal, top = (gl.st ? gl.st.n : 0) * C;
  let gth = Math.atan2(gl.dz, gl.dx);
  if (gth < -PI / 2) gth += 2 * PI;

  // 0 reach, 1 lower, 2 grasp, 3 lift, 4 carry, 5 place, 6 release, 7 retreat
  const tg = s.phase < 4
    ? { th: SRC.th, r: SRC.r, y: s.phase === 0 || s.phase === 3 ? HOVER : GRASP }
    : { th: gth, r: Math.hypot(gl.dx, gl.dz), y: s.phase === 4 ? Math.max(HOVER, top + GRASP + 0.12) : s.phase === 7 ? Math.max(HOVER, (gl.y ?? 0) + 0.15) : gl.y ?? 0 };
  const p = s.p, dth = tg.th - p.th, dr = tg.r - p.r, dy = tg.y - p.y;
  const dist = Math.hypot((dth * (p.r + tg.r)) / 2, dr, dy);
  s.spd += (Math.min(1.15, dist * 5.5 + 0.04) - s.spd) * Math.min(1, dt * 6);
  const q = dist > 1e-6 ? Math.min(1, (s.spd * dt) / dist) : 1;
  p.th += dth * q;
  p.r += dr * q;
  p.y += dy * q;
  s.read = [p.r * Math.cos(p.th), p.y, p.r * Math.sin(p.th)];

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
    if (s.phase === 4) gl.y = top + GRASP;
    if (s.phase === 5) {
      if (!gl.st) {
        gl.st = { dx: gl.dx, dz: gl.dz, n: 0, a: 1 };
        s.stacks.push(gl.st);
      }
      gl.st.n++;
      s.count++;
      s.held = false;
      if (gl.st.n >= 3) {
        gl.st.done = s.time;
        s.slot++;
      }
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

export function draw(ctx: CanvasRenderingContext2D, v: View, s: Scene, m: Pointer) {
  const ivory = "237,233,224", iris = "165,177,255", { W, H } = v, t = s.time;
  const K = (P: P3) => pr(v, P[0], P[1], P[2]);
  ctx.clearRect(0, 0, W, H);

  // The pointer lights the table where it touches it.
  if (m.inside && m.y > v.horizon + 16) {
    if (!s.glow) {
      s.tx = m.x;
      s.ty = m.y;
    }
    s.tx += (m.x - s.tx) * 0.16;
    s.ty += (m.y - s.ty) * 0.16;
    s.glow = Math.min(1, s.glow + 0.08);
  } else s.glow = Math.max(0, s.glow - 0.05);
  const fz = s.glow > 0 ? (v.camH * v.f) / Math.max(8, s.ty - v.horizon) : 0, fx = ((s.tx - v.cx) * fz) / v.f;

  // A pool of light on the table under the arm.
  const c0 = K([v.bx, 0, v.bz]), lg = ctx.createRadialGradient(0, 0, 0, 0, 0, 1.5 * c0[2]);
  lg.addColorStop(0, `rgba(${ivory},0.075)`);
  lg.addColorStop(1, `rgba(${ivory},0)`);
  ctx.save();
  ctx.translate(c0[0], c0[1]);
  ctx.scale(1, v.camH / v.bz);
  ctx.fillStyle = lg;
  ctx.beginPath();
  ctx.arc(0, 0, 1.5 * c0[2], 0, 6.2832);
  ctx.fill();
  ctx.restore();

  // Table as a point cloud. It swells far away and lies flat where the arm works.
  const cols = 96, rows = 44;
  for (let j = 0; j < rows; j++) {
    const z = 1.7 + Math.pow(j / (rows - 1), 1.9) * 12;
    for (let i = 0; i < cols; i++) {
      const x = (i / (cols - 1) - 0.5) * 2.2 * z + (j % 2 ? 0.02 * z : 0);
      const far = Math.min(1, Math.max(0, (Math.hypot(x - v.bx, z - v.bz) - 1.1) / 1.6));
      let y = 0.07 * far * Math.sin(x * 1.3 + t * 0.6) * Math.cos(z * 0.9 - t * 0.4), near = 0;
      if (s.glow > 0) {
        const ddx = x - fx, ddz = z - fz, d2 = ddx * ddx + ddz * ddz;
        near = s.glow * Math.exp(-d2 / (0.22 * fz));
        y += 0.2 * far * near * (0.8 + 0.2 * Math.sin(t * 3 - Math.sqrt(d2) * 5));
      }
      const q = pr(v, x, y, z);
      if (q[0] < -4 || q[0] > W + 4 || q[1] > H + 4) continue;
      const fade = Math.max(0, 1 - (z - 1.7) / 12.5);
      ctx.fillStyle = near > 0.06
        ? `rgba(${iris},${Math.min(1, 0.3 + near * 0.7) * (0.45 + fade * 0.55)})`
        : `rgba(${ivory},${0.07 + fade * fade * 0.42})`;
      ctx.beginPath();
      ctx.arc(q[0], q[1], Math.max(0.75, 3.4 / z + near * 1.4), 0, 6.2832);
      ctx.fill();
    }
  }

  // Marks on the table: the status light in front of the base, the feeder outline, the place ring,
  // and a ring when a stack is finished.
  const ring = (x: number, z: number, r: number, style: string, lw: number, from = 0, to = 6.2832) => {
    const q = K([x, 0, z]);
    ctx.strokeStyle = style;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.ellipse(q[0], q[1], r * q[2], (r * q[2] * v.camH) / z, 0, from, to);
    ctx.stroke();
  };
  ring(v.bx, v.bz, 0.17, `rgb(${iris})`, 2, 0.15, Math.PI - 0.15);
  const src: P3 = [v.bx + SRC.r * Math.cos(SRC.th), 0, v.bz - SRC.r * Math.sin(SRC.th)], e = CAN.r + 0.035;
  ctx.strokeStyle = `rgba(${ivory},0.38)`;
  ctx.lineWidth = 1.25;
  ctx.lineJoin = "round";
  ctx.beginPath();
  [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach((c, i) => {
    const q = K([src[0] + c[0] * e, 0, src[2] + c[1] * e]);
    if (i) ctx.lineTo(q[0], q[1]);
    else ctx.moveTo(q[0], q[1]);
  });
  ctx.closePath();
  ctx.stroke();
  ring(v.bx + s.goal.dx, v.bz - s.goal.dz, e, `rgba(${iris},${0.55 + 0.25 * Math.sin(t * 4)})`, 1.5);
  for (const k of s.stacks) {
    const age = k.done == null ? 1 : t - k.done;
    if (age < 0.9) ring(v.bx + k.dx, v.bz - k.dz, e + age * 0.3, `rgba(${iris},${0.8 * (1 - age / 0.9)})`, 1.5);
  }
}
