// The login page background: a point-cloud table and a 7-axis arm stacking cubes.
// Source: design/prototype/Login.dc.html. Lengths are in metres. The camera is 1.15 m up and
// looks level, so everything on the table stays under the horizon, below the page copy.

type P3 = [number, number, number];
type P2 = [number, number, number]; // screen x, y and pixels per metre at that depth
type Rgb = [number, number, number];
type Material = [Rgb, Rgb, Rgb, string, string];
export type Pointer = { x: number; y: number; inside: boolean };
export type View = { W: number; H: number; horizon: number; f: number; camH: number; cx: number; bx: number; bz: number };
type Stack = { dx: number; dz: number; n: number; a: number; done?: number };
type Goal = { dx: number; dz: number; st: Stack | null; y?: number };
export type Scene = {
  p: { th: number; r: number; y: number };
  spd: number; phase: number; hold: number; grip: number;
  stacks: Stack[]; slot: number; src: number; count: number; time: number; held: boolean;
  goal: Goal; glow: number; tx: number; ty: number; tipNear: boolean | null; read: P3;
};

/** Phases of one pick and place, as the page names them. */
export const phases = ["Reaching for", "Lowering to", "Grasping", "Lifting", "Carrying", "Placing", "Released", "Released"];

export function newScene(): Scene {
  return {
    p: { th: 1.3, r: 0.52, y: 0.46 }, spd: 0, phase: 0, hold: 0, grip: 0, stacks: [], slot: 0, src: 1,
    count: 0, time: 0, held: false, goal: { dx: 0, dz: 0.5, st: null }, glow: 0, tx: 0, ty: 0, tipNear: null, read: [0, 0, 0],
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
 *  (th: 0 = right, pi/2 = toward the camera), so it swings around the column, never through it. */
export function step(s: Scene, dt: number, m: Pointer, v: View) {
  const C = 0.1, HOVER = 0.46, SRC = [0.3, 0.62], PI = Math.PI;
  s.time += dt;
  s.src = Math.min(1, s.src + dt * 2);

  // Where the next cube goes: under the pointer, or the next idle slot.
  const slots = [[-0.32, 0.4], [-0.56, 0.24], [-0.68, -0.02]];
  let [gdx, gdz] = slots[s.slot % 3];
  if (m.inside && m.y > v.horizon + 16) {
    const Z = (v.camH * v.f) / (m.y - v.horizon), dx = ((m.x - v.cx) * Z) / v.f - v.bx, dz = v.bz - Z;
    let th = Math.atan2(dz, dx), r = Math.min(0.8, Math.max(0.42, Math.hypot(dx, dz)));
    if (th < -PI / 2) th += 2 * PI;
    th = Math.min(3.4, Math.max(1, th));
    if (r * Math.sin(th) > 0.42) r = 0.42 / Math.sin(th);
    gdx = r * Math.cos(th);
    gdz = r * Math.sin(th);
  }
  // A cube aimed near an unfinished stack goes on top of it. Finished stacks fade; at most five stay.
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
    ? { th: SRC[0], r: SRC[1], y: s.phase === 0 || s.phase === 3 ? HOVER : C / 2 }
    : { th: gth, r: Math.hypot(gl.dx, gl.dz), y: s.phase === 4 ? Math.max(HOVER, top + 0.32) : s.phase === 7 ? Math.max(HOVER, (gl.y ?? 0) + 0.3) : gl.y ?? 0 };
  const p = s.p, dth = tg.th - p.th, dr = tg.r - p.r, dy = tg.y - p.y;
  const dist = Math.hypot((dth * (p.r + tg.r)) / 2, dr, dy);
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
    if (s.phase === 4) gl.y = top + C / 2;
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

const mix = (p: Rgb, q: Rgb, k: number) =>
  `rgb(${Math.round(p[0] + (q[0] - p[0]) * k)},${Math.round(p[1] + (q[1] - p[1]) * k)},${Math.round(p[2] + (q[2] - p[2]) * k)})`;

/** A shaded bar between two screen points. Light comes from the upper left. c is 1 when one edge
 *  faces the light and -1 when the other does; the highlight slides across the bar as it turns,
 *  so the shading has no angle at which it flips. */
function tube(ctx: CanvasRenderingContext2D, a: P2, b: P2, w: number, mat: Material, cap: CanvasLineCap) {
  let dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
  if (l < 0.05) {
    dx = 0;
    dy = 0.05;
    l = 0.05;
  }
  const nx = -dy / l, ny = dx / l, h = w / 2, mx = a[0] + dx / 2, my = a[1] + dy / 2, c = nx * -0.447 + ny * -0.894;
  const g = ctx.createLinearGradient(mx + nx * h, my + ny * h, mx - nx * h, my - ny * h);
  g.addColorStop(0, mix(mat[2], mat[1], 0.5 + 0.5 * c));
  g.addColorStop(0.5 - 0.27 * c, mix(mat[1], mat[0], 0.55 + 0.45 * Math.abs(c)));
  g.addColorStop(1, mix(mat[2], mat[1], 0.5 - 0.5 * c));
  ctx.lineCap = cap;
  ctx.beginPath();
  ctx.moveTo(a[0], a[1]);
  ctx.lineTo(a[0] + dx, a[1] + dy);
  ctx.strokeStyle = "#0B0A0A";
  ctx.lineWidth = w + 2.5;
  ctx.stroke();
  ctx.strokeStyle = g;
  ctx.lineWidth = w;
  ctx.stroke();
}

/** A flat-ended cylinder between two points in space: far end, body, then the cover plate that faces the camera. */
function cylinder(ctx: CanvasRenderingContext2D, v: View, A: P3, B: P3, r: number, mat: Material) {
  const dist = (P: P3) => Math.hypot(P[0], P[1] - v.camH, P[2]);
  if (dist(A) < dist(B)) [A, B] = [B, A];
  const a = pr(v, ...A), b = pr(v, ...B);
  const ax = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], al = Math.hypot(ax[0], ax[1], ax[2]) || 1;
  const facing = (P: P3) => {
    const e = [P[0], P[1] - v.camH, P[2]];
    return Math.abs(ax[0] * e[0] + ax[1] * e[1] + ax[2] * e[2]) / (al * Math.hypot(e[0], e[1], e[2]));
  };
  const sx = b[0] - a[0], sy = b[1] - a[1], rot = Math.hypot(sx, sy) > 0.5 ? Math.atan2(sy, sx) : 0;
  const ra = r * a[2], rb = r * b[2], fb = facing(B);
  ctx.fillStyle = mix(mat[2], mat[1], 0.15);
  ctx.strokeStyle = "#0B0A0A";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.ellipse(a[0], a[1], Math.max(0.5, ra * facing(A)), ra, rot, 0, 6.2832);
  ctx.fill();
  ctx.stroke();
  tube(ctx, a, b, ra + rb, mat, "butt");
  ctx.fillStyle = mat[3];
  ctx.strokeStyle = "#0B0A0A";
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.ellipse(b[0], b[1], Math.max(0.5, rb * fb), rb, rot, 0, 6.2832);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = mat[4];
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.ellipse(b[0], b[1], Math.max(0.3, rb * fb * 0.58), rb * 0.58, rot, 0, 6.2832);
  ctx.stroke();
}

/** A cube: the side that looks at the camera, the front, the top. */
function box(ctx: CanvasRenderingContext2D, v: View, x: number, y: number, z: number, h: number, alpha: number) {
  const sd = x > 0 ? -1 : 1;
  const faces: [number[][], string][] = [
    [[[sd, -1, -1], [sd, 1, -1], [sd, 1, 1], [sd, -1, 1]], "#7C87D2"],
    [[[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1]], "#A5B1FF"],
    [[[-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]], "#CBD2FF"],
  ];
  ctx.globalAlpha = alpha;
  ctx.lineJoin = "round";
  ctx.lineWidth = 1;
  ctx.strokeStyle = "#0B0A0A";
  for (const [corners, fill] of faces) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    corners.forEach((c, i) => {
      const q = pr(v, x + c[0] * h, y + c[1] * h, z + c[2] * h);
      if (i) ctx.lineTo(q[0], q[1]);
      else ctx.moveTo(q[0], q[1]);
    });
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

const add = (a: P3, b: P3): P3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: P3, k: number): P3 => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a: P3, b: P3): P3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: P3) => mul(a, 1 / (Math.hypot(a[0], a[1], a[2]) || 1));
const IV: Material = [[247, 244, 238], [212, 207, 196], [126, 121, 112], "#E4E0D6", "rgba(16,15,14,0.35)"];
const GR: Material = [[123, 119, 112], [68, 65, 61], [25, 24, 23], "#57534E", "rgba(237,233,224,0.3)"];

export function draw(ctx: CanvasRenderingContext2D, v: View, s: Scene, m: Pointer) {
  const ivory = "237,233,224", iris = "165,177,255", { W, H } = v, t = s.time, C = 0.1;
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

  // Pose. Shoulder, elbow and wrist of a 7-axis arm: the wrist sits above the tool and the elbow
  // straight above the shoulder-wrist line. The arm stays in one upright plane, so the joint axes
  // stay level and only turn with the base; they do not rock from side to side.
  const L1 = 0.52, L2 = 0.48, p = s.p;
  const T: P3 = [v.bx + p.r * Math.cos(p.th), p.y, v.bz - p.r * Math.sin(p.th)];
  const S: P3 = [v.bx, 0.5, v.bz], Wr: P3 = [T[0], T[1] + 0.36, T[2]];
  let u = sub(Wr, S);
  const d = Math.min(Math.hypot(u[0], u[1], u[2]), (L1 + L2) * 0.985);
  u = norm(u);
  const ea = (L1 * L1 - L2 * L2 + d * d) / (2 * d), er = Math.sqrt(Math.max(0, L1 * L1 - ea * ea));
  const vv = norm([-u[0] * u[1], 1 - u[1] * u[1], -u[2] * u[1]]);
  const E = add(S, add(mul(u, ea), mul(vv, er)));
  const n = norm(cross(sub(E, S), sub(Wr, E)));
  const src: P3 = [v.bx + 0.62 * Math.cos(0.3), 0, v.bz - 0.62 * Math.sin(0.3)];

  // Marks on the table: the feeder outline, the place ring, a ring when a stack is finished.
  const ring = (x: number, z: number, r: number, style: string, lw: number) => {
    const q = K([x, 0, z]);
    ctx.strokeStyle = style;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.ellipse(q[0], q[1], r * q[2], (r * q[2] * v.camH) / z, 0, 0, 6.2832);
    ctx.stroke();
  };
  ctx.strokeStyle = `rgba(${ivory},0.38)`;
  ctx.lineWidth = 1.25;
  ctx.lineJoin = "round";
  ctx.beginPath();
  [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach((c, i) => {
    const q = K([src[0] + c[0] * 0.12, 0, src[2] + c[1] * 0.12]);
    if (i) ctx.lineTo(q[0], q[1]);
    else ctx.moveTo(q[0], q[1]);
  });
  ctx.closePath();
  ctx.stroke();
  ring(v.bx + s.goal.dx, v.bz - s.goal.dz, 0.105, `rgba(${iris},${0.55 + 0.25 * Math.sin(t * 4)})`, 1.5);
  for (const k of s.stacks) {
    const age = k.done == null ? 1 : t - k.done;
    if (age < 0.9) ring(v.bx + k.dx, v.bz - k.dz, 0.105 + age * 0.3, `rgba(${iris},${0.8 * (1 - age / 0.9)})`, 1.5);
  }

  // Shadows fall to the right and back.
  const blob = (x: number, z: number, r: number, al: number) => {
    const q = K([x, 0, z]), R = r * q[2], g = ctx.createRadialGradient(0, 0, 0, 0, 0, R);
    g.addColorStop(0, `rgba(5,5,4,${al})`);
    g.addColorStop(0.6, `rgba(5,5,4,${al * 0.6})`);
    g.addColorStop(1, "rgba(5,5,4,0)");
    ctx.save();
    ctx.translate(q[0], q[1]);
    ctx.scale(1, v.camH / z);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, 6.2832);
    ctx.fill();
    ctx.restore();
  };
  const shadow = (P: P3) => K([P[0] + 0.42 * P[1], 0, P[2] + 0.22 * P[1]]);
  blob(v.bx + 0.05, v.bz + 0.02, 0.3, 0.75);
  for (const k of s.stacks) blob(v.bx + k.dx + 0.05, v.bz - k.dz + 0.02, 0.15, 0.7 * k.a);
  if (s.src > 0) blob(src[0] + 0.05, src[2] + 0.02, 0.15, 0.7 * s.src);
  ctx.strokeStyle = "rgba(5,5,4,0.42)";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = 0.12 * c0[2];
  ctx.beginPath();
  ([[v.bx, 0, v.bz], S, E, Wr, [T[0], T[1] - 0.04, T[2]]] as P3[]).forEach((P, i) => {
    const q = shadow(P);
    if (i) ctx.lineTo(q[0], q[1]);
    else ctx.moveTo(q[0], q[1]);
  });
  ctx.stroke();

  // Draw order. Sorting every part by depth made neighbours swap places from frame to frame.
  // Instead each joint housing always goes over the ends of the two links it joins, and the chain
  // is drawn base-first when the hand is nearer than the shoulder, hand-first when it is farther.
  // s.tipNear changes only once the gap is clear, and at that moment the two halves do not overlap.
  const link = (A: P3, B: P3, r: number, mat: Material, cap: CanvasLineCap, seam?: number) => {
    const a = K(A), b = K(B), w = r * (a[2] + b[2]);
    tube(ctx, a, b, w, mat, cap);
    if (seam) {
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, px = a[0] + dx * seam, py = a[1] + dy * seam;
      ctx.lineCap = "butt";
      ctx.strokeStyle = "rgba(16,15,14,0.6)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px - ((dy / l) * w) / 2, py + ((dx / l) * w) / 2);
      ctx.lineTo(px + ((dy / l) * w) / 2, py - ((dx / l) * w) / 2);
      ctx.stroke();
    }
  };
  const cyl = (A: P3, B: P3, r: number, mat: Material) => cylinder(ctx, v, A, B, r, mat);
  const far = (P: P3) => Math.hypot(P[0], P[1] - v.camH, P[2]);
  const lead = far(S) - far(Wr);
  if (s.tipNear == null || Math.abs(lead) > 0.04) s.tipNear = lead > 0;

  const column = () => {
    cyl([v.bx, 0, v.bz], [v.bx, 0.09, v.bz], 0.135, GR);
    // Status light around the pedestal, then the column with the first axis seam.
    let q = K([v.bx, 0.09, v.bz]);
    const fl = (v.camH - 0.09) / v.bz;
    ctx.strokeStyle = `rgb(${iris})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(q[0], q[1], 0.135 * q[2], 0.135 * q[2] * fl, 0, 0.15, Math.PI - 0.15);
    ctx.stroke();
    cyl([v.bx, 0.09, v.bz], [v.bx, 0.46, v.bz], 0.08, IV);
    q = K([v.bx, 0.33, v.bz]);
    ctx.strokeStyle = "rgba(16,15,14,0.6)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.ellipse(q[0], q[1], 0.08 * q[2], (0.08 * q[2] * (v.camH - 0.33)) / v.bz, 0, 0, Math.PI);
    ctx.stroke();
  };
  const shoulder = () => cyl(add(S, mul(n, -0.09)), add(S, mul(n, 0.13)), 0.09, GR);
  const upper = () => link(add(S, mul(n, 0.105)), add(E, mul(n, 0.105)), 0.062, IV, "round", 0.5);
  const elbow = () => cyl(add(E, mul(n, 0.135)), add(E, mul(n, -0.075)), 0.076, GR);
  const fore = () => link(E, Wr, 0.054, IV, "round", 0.55);
  const flange = () => cyl(Wr, [Wr[0], T[1] + 0.25, Wr[2]], 0.04, IV);
  const wrist = () => cyl(add(Wr, mul(n, -0.07)), add(Wr, mul(n, 0.07)), 0.058, GR);
  const body = s.tipNear ? [column, upper, shoulder, fore, elbow, flange, wrist] : [flange, fore, wrist, upper, elbow, column, shoulder];

  // The hand carries the cube it is working on, so the finger behind the cube and the one in front
  // stay in the right order through grasp and release: the feeder cube while it closes on it,
  // the cube it holds, and the cube it has just set down until it is clear.
  const goalStack = s.phase >= 6 ? s.goal.st : null, taking = (s.phase === 1 || s.phase === 2) && !s.held;
  const hand = () => {
    cyl([Wr[0], T[1] + 0.25, Wr[2]], [Wr[0], T[1] + 0.195, Wr[2]], 0.047, GR);
    const gap = 0.084 - 0.022 * s.grip, near = T[0] > 0 ? -1 : 1;
    const finger = (sg: number) => link([T[0] + sg * gap, T[1] + 0.14, T[2]], [T[0] + sg * gap, T[1] - 0.04, T[2]], 0.011, GR, "butt");
    finger(-near);
    if (s.held) box(ctx, v, T[0], T[1], T[2], C / 2, 1);
    else if (taking && s.src > 0) box(ctx, v, src[0], (C / 2) * s.src, src[2], (C / 2) * s.src, s.src);
    else if (goalStack) box(ctx, v, v.bx + goalStack.dx, s.goal.y ?? 0, v.bz - goalStack.dz, C / 2, goalStack.a);
    finger(near);
    link([T[0] - 0.1, T[1] + 0.165, T[2]], [T[0] + 0.1, T[1] + 0.165, T[2]], 0.03, GR, "butt");
  };

  // Far to near: cubes by depth, the arm at its base, the hand at the tool.
  const items: [number, () => void][] = [[v.bz, () => body.forEach((part) => part())], [T[2] - 1e-3, hand]];
  const cube = (P: P3, h: number, a: number, bias: number) => items.push([P[2] - bias, () => box(ctx, v, P[0], P[1], P[2], h, a)]);
  for (const k of s.stacks)
    for (let i = 0; i < k.n - (k === goalStack ? 1 : 0); i++) cube([v.bx + k.dx, C / 2 + i * C, v.bz - k.dz], C / 2, k.a, i * 1e-4);
  if (s.src > 0 && !taking) cube([src[0], (C / 2) * s.src, src[2]], (C / 2) * s.src, s.src, 0);
  items.sort((a, b) => b[0] - a[0]);
  for (const [, paint] of items) paint();

  s.read = [T[0] - v.bx, T[1], v.bz - T[2]];
}
