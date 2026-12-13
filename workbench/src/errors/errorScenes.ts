// Error-page scenes: the lab's RoArm-M3 on a dark table with iris cubes. Each scene is a pure function of
// time t in [0, 1) over its loop, so the same code renders the design stills and runs live here.
// Design: design/prototype/Errors.dc.html (scene source copy: design/prototype/err/scenes/errorScenes.js).
import * as T from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import type { URDFRobot } from "urdf-loader";

type Pose = number[];
export type Stage = { scene: T.Scene; camera: T.PerspectiveCamera; key: T.DirectionalLight; rim: T.DirectionalLight };
/** `shift` moves the subject across wide frames; `progress` is the updating scene's `[step, steps]`. */
export type SceneContext = Stage & { arm: URDFRobot; shift?: number; progress?: [number, number] };
export type SceneKind = "notFound" | "serverError" | "forbidden" | "offline" | "signedOut" | "updating";

export const COLORS = { bg: 0x141312, table: 0x1b1a18, ivory: 0xede9e0, arm: 0xc9c3b7, iris: 0xa5b1ff, irisDeep: 0x5661b0, amber: 0xe0b865, red: 0xec8079, faint: 0x8e8980 };
const JOINTS = ["base_link_to_link1", "link1_to_link2", "link2_to_link3", "link3_to_link4", "link4_to_link5", "link5_to_gripper_link"];
export const POSE: Record<string, Pose> = {
  rest: [0, -0.35, 1.9, 0.9, 0, 0.25],
  park: [0.55, -0.35, 1.9, 0.9, 0, 0.1],
  hover: [0, 0.6, 1.2, 1.0, 0, 0.5],
  low: [0, 0.9, 0.9, 1.2, 0, 0.5],
  reach: [0, 0.45, 1.25, 0.8, 0, 0.6],
  slump: [0, 1.25, 1.5, 1.55, 0, 0.9],
};
const CUBE = 0.026;
/** The most cube slots on the updating arc; more release steps share the slots in proportion. */
const MAX_SLOTS = 12;
const ease = (x: number) => x < 0 ? 0 : x > 1 ? 1 : x * x * (3 - 2 * x);
const seg = (t: number, a: number, b: number) => ease((t - a) / (b - a));
const mix = (a: Pose, b: Pose, k: number) => a.map((v, i) => v + (b[i] - v) * k);
const yawed = (p: Pose, yaw: number, grip?: number) => [yaw, p[1], p[2], p[3], p[4], grip ?? p[5]];
function rng(seed: number) { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; }

function material(color: number, o: T.MeshStandardMaterialParameters = {}) { return new T.MeshStandardMaterial({ color, roughness: 0.5, metalness: 0.08, ...o }); }
function cube(color: number, o?: T.MeshStandardMaterialParameters) {
  const m = new T.Mesh(new RoundedBoxGeometry(CUBE, CUBE, CUBE, 3, 0.004), material(color, { roughness: 0.38, ...o }));
  m.castShadow = true; m.receiveShadow = true; return m;
}
function outline(size: number, color: number, opacity = 0.9) {
  const h = size / 2, pts = [[-h, -h], [h, -h], [h, h], [-h, h], [-h, -h]].map(([x, y]) => new T.Vector3(x, y, 0));
  const line = new T.Line(new T.BufferGeometry().setFromPoints(pts), new T.LineDashedMaterial({ color, dashSize: 0.004, gapSize: 0.003, transparent: true, opacity }));
  line.computeLineDistances(); return line;
}
function ring(radius: number, width: number, color: number, opacity: number) {
  const m = new T.Mesh(new T.RingGeometry(radius - width / 2, radius + width / 2, 96), new T.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
  m.position.z = 0.0008; m.userData.fit = false; return m;
}

/** The shared stage: table with a grid that fades into the page, key light with soft shadow, iris rim light. */
export function stage(arm: URDFRobot): Stage {
  const scene = new T.Scene();
  scene.background = new T.Color(COLORS.bg);
  scene.fog = new T.Fog(COLORS.bg, 1.1, 2.1);
  const table = new T.Mesh(new T.CircleGeometry(1.6, 96), material(COLORS.table, { roughness: 0.92, metalness: 0 }));
  table.receiveShadow = true; table.userData.fit = false; scene.add(table);
  const pts: number[] = [], colors: number[] = [], c0 = new T.Color(0x3d3b37), c1 = new T.Color(COLORS.bg);
  for (let v = -0.9; v <= 0.9001; v += 0.05) for (const [a, b] of [[[v, -0.9], [v, 0.9]], [[-0.9, v], [0.9, v]]] as [number, number][][]) {
    for (let s = 0; s < 18; s++) {
      const p = [0, 1].map(k => { const f = (s + k) / 18; return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; });
      p.forEach(([x, y]) => { pts.push(x + 0.25, y, 0.0005); const c = c0.clone().lerp(c1, Math.min(1, Math.hypot(x, y) / 0.85)); colors.push(c.r, c.g, c.b); });
    }
  }
  const geo = new T.BufferGeometry(); geo.setAttribute("position", new T.Float32BufferAttribute(pts, 3)); geo.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
  scene.add(new T.LineSegments(geo, new T.LineBasicMaterial({ vertexColors: true })));
  const key = new T.DirectionalLight(0xffffff, 2.4); key.position.set(0.9, -0.7, 1.5); key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048); Object.assign(key.shadow.camera, { left: -0.6, right: 0.8, top: 0.7, bottom: -0.7, near: 0.2, far: 4 });
  key.shadow.bias = -0.0004; key.shadow.radius = 4;
  const rim = new T.DirectionalLight(COLORS.iris, 1.6); rim.position.set(-0.8, 0.9, 0.7);
  scene.add(key, rim, new T.HemisphereLight(0xdde3ff, 0x2a2622, 0.55));
  arm.traverse(o => { if ((o as T.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  scene.add(arm);
  const camera = new T.PerspectiveCamera(30, 16 / 10, 0.01, 10); camera.up.set(0, 0, 1);
  return { scene, camera, key, rim };
}

export function setPose(arm: URDFRobot, p: Pose) { JOINTS.forEach((n, i) => arm.joints[n]?.setJointValue(p[i])); }
function grip(arm: URDFRobot) { return arm.links.gripper_link; }
/** Frame every prop and the arm in the given pose, viewed along dir, filling `fill` of the shorter side. */
function fit(ctx: SceneContext, dir: [number, number, number], pose: Pose, fill = 0.82, lift = 0, pan = [0, 0]) {
  const { scene, camera, arm } = ctx;
  setPose(arm, pose); scene.updateMatrixWorld(true);
  const box = new T.Box3();
  scene.traverse(o => { if (((o as T.Mesh).isMesh || (o as T.Line).isLine) && o.userData.fit !== false && !(o as T.LineSegments).isLineSegments) box.expandByObject(o); });
  const sphere = box.getBoundingSphere(new T.Sphere()), d = new T.Vector3(...dir).normalize();
  const half = T.MathUtils.degToRad(camera.fov / 2), aspect = Math.min(1, camera.aspect);
  const dist = sphere.radius / Math.sin(half * aspect) / fill;
  const at = sphere.center.clone(); at.z += lift;
  camera.position.copy(at).addScaledVector(d, dist); camera.lookAt(at); camera.updateMatrixWorld(true);
  // Move the subject toward the right of wide frames, leaving the left for the page's text.
  const right = new T.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
  const up = new T.Vector3().setFromMatrixColumn(camera.matrixWorld, 1), hw = dist * Math.tan(half);
  const shift = (ctx.shift ?? 0) + pan[0], offset = right.multiplyScalar(-shift * hw * camera.aspect).addScaledVector(up, -pan[1] * hw);
  at.add(offset); camera.position.add(offset); camera.lookAt(at);
  return { at, dist, dir: d };
}
function tint(arm: URDFRobot, color: number) {
  arm.traverse(o => { if ((o as T.Mesh).isMesh) (o as T.Mesh).material = material(color, { roughness: 0.55 }); });
}

// Each scene builds its props once and returns update(t).
export const SCENES: Record<SceneKind, (ctx: SceneContext) => (t: number) => void> = {
  /** 404: the arm scans "404" laid out in cubes. One cube of the 0 is missing; the arm stops there and closes on nothing. */
  notFound(ctx) {
    const { scene, arm } = ctx; tint(arm, COLORS.arm);
    const digits: Record<string, string[]> = { 4: ["101", "101", "111", "001", "001"], 0: ["111", "101", "101", "101", "111"] };
    const pitch = 0.031, cols = ["4", "0", "4"];
    let slot: [number, number] = [0, 0];
    cols.forEach((d, di) => digits[d].forEach((row, r) => [...row].forEach((on, c) => {
      const x = 0.255 + r * pitch, y = (di * 4 + c - 5) * pitch;
      if (on !== "1") return;
      if (di === 1 && r === 2 && c === 2) { slot = [x, y]; return; }
      const m = cube(di === 1 ? COLORS.iris : COLORS.ivory); m.position.set(x, y, CUBE / 2); scene.add(m);
    })));
    const mark = outline(CUBE * 1.1, COLORS.iris); mark.position.set(slot[0], slot[1], 0.001); scene.add(mark);
    const spot = new T.SpotLight(COLORS.iris, 6, 0.6, 0.32, 0.6, 1.2); spot.castShadow = false; scene.add(spot, spot.target);
    const glow = ring(0.03, 0.05, COLORS.iris, 0.0); scene.add(glow);
    const slotYaw = Math.atan2(slot[1], slot[0]);
    fit(ctx, [1, -0.18, 0.78], POSE.hover, 1.12, -0.03);
    return t => {
      // Sweep left to right, pause over the slot and close on nothing, then sweep back.
      const sweep = t < 0.35 ? mix([-0.5], [slotYaw], seg(t, 0, 0.35))[0] : t < 0.6 ? slotYaw : mix([slotYaw], [0.5], seg(t, 0.6, 0.8))[0] - (t > 0.8 ? 1 * seg(t, 0.8, 1) : 0);
      const dip = seg(t, 0.38, 0.46) - seg(t, 0.52, 0.6);
      const closed = seg(t, 0.46, 0.5) - seg(t, 0.54, 0.58);
      const yaw = t > 0.8 ? 0.5 - seg(t, 0.8, 1) : sweep;
      setPose(arm, mix(yawed(POSE.hover, yaw), yawed(POSE.low, yaw), dip * 0.7).map((v, i) => i === 5 ? 0.5 - 0.48 * closed : v));
      arm.updateMatrixWorld(true);
      const g = grip(arm).getWorldPosition(new T.Vector3());
      spot.position.copy(g); spot.target.position.set(g.x + 0.01, g.y, 0);
      glow.position.set(g.x, g.y, 0.0008);
      (glow.material as T.MeshBasicMaterial).opacity = 0.05 + 0.05 * Math.sin(t * Math.PI * 6) ** 2;
      (mark.material as T.LineDashedMaterial).opacity = 0.45 + 0.5 * Math.abs(Math.sin(t * Math.PI * 4));
    };
  },

  /** 500: the arm nudges a tower, the tower falls, an amber fault ring pulses at the base, the cubes reset. */
  serverError(ctx) {
    const { scene, arm } = ctx; tint(arm, COLORS.arm);
    const random = rng(7), cubes: { m: T.Mesh; start: T.Vector3; v: T.Vector3; spin: T.Vector3; delay: number }[] = [];
    const layout = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 0], [1, 1], [-1, 0]];
    for (const [dy, level] of layout) {
      const m = cube(level === 5 ? COLORS.iris : COLORS.ivory); scene.add(m);
      const start = new T.Vector3(0.31, 0.06 + dy * 0.028, CUBE / 2 + level * CUBE * 1.001);
      const v = new T.Vector3(0.03 + random() * 0.09, (random() - 0.5) * 0.42, 0.08 + random() * 0.1).multiplyScalar(0.6 + level * 0.12);
      const spin = new T.Vector3(random() * 6 - 3, random() * 6 - 3, random() * 4 - 2);
      cubes.push({ m, start, v, spin, delay: (5 - level) * 0.012 });
    }
    const fault = ring(0.07, 0.008, COLORS.amber, 0); scene.add(fault);
    const fault2 = ring(0.07, 0.004, COLORS.amber, 0); scene.add(fault2);
    fit(ctx, [1, -0.55, 0.6], yawed(POSE.rest, 0.35), 0.8, -0.02, [0.02, 0.16]);
    return t => {
      const nudge = seg(t, 0.05, 0.22);
      setPose(arm, mix(yawed(POSE.rest, 0.35), yawed(POSE.reach, 0.18), nudge * (t < 0.62 ? 1 : 1 - seg(t, 0.85, 1))));
      const fallT = Math.max(0, t - 0.22) * 2.6, fade = 1 - seg(t, 0.82, 0.9) + seg(t, 0.92, 1);
      for (const c of cubes) {
        const tt = Math.max(0, fallT - c.delay) * 1.1;
        const p = c.start.clone().addScaledVector(c.v, tt); p.z += -4.9 * tt * tt * 0.5;
        if (p.z < CUBE / 2) { p.z = CUBE / 2; }
        const settle = Math.min(1, tt * 1.6);
        c.m.position.copy(t < 0.9 ? p : c.start);
        c.m.rotation.set(c.spin.x * settle * 0.6, c.spin.y * settle * 0.6, c.spin.z * settle * 0.6);
        if (t >= 0.9) c.m.rotation.set(0, 0, 0);
        const mat = c.m.material as T.MeshStandardMaterial; mat.transparent = true; mat.opacity = fade;
      }
      const pulse = (t * 3) % 1, on = t > 0.3 && t < 0.86 ? 1 : 0;
      fault.scale.setScalar(1 + pulse * 1.4); (fault.material as T.MeshBasicMaterial).opacity = on * (1 - pulse) * 0.8;
      (fault2.material as T.MeshBasicMaterial).opacity = on * 0.55;
    };
  },

  /** 403: the cube sits inside a light curtain. The arm reaches, the beams flash amber at the boundary, the arm withdraws. */
  forbidden(ctx) {
    const { scene, arm } = ctx; tint(arm, COLORS.arm);
    const target = cube(COLORS.iris); target.position.set(0.34, 0, CUBE / 2); scene.add(target);
    const half = 0.06, cx = 0.34, posts = [[-half, -half], [half, -half], [half, half], [-half, half]];
    const postMat = material(0x3a3936, { roughness: 0.4 });
    posts.forEach(([x, y]) => { const p = new T.Mesh(new T.BoxGeometry(0.008, 0.008, 0.12), postMat); p.position.set(cx + x, y, 0.06); p.castShadow = true; scene.add(p); });
    const beams: T.Line<T.BufferGeometry, T.LineBasicMaterial>[] = [];
    for (let k = 0; k < 6; k++) posts.forEach(([x, y], i) => {
      const [x2, y2] = posts[(i + 1) % 4], z = 0.015 + k * 0.019;
      const l = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(cx + x, y, z), new T.Vector3(cx + x2, y2, z)]), new T.LineBasicMaterial({ color: COLORS.amber, transparent: true, opacity: 0.5 }));
      scene.add(l); beams.push(l);
    });
    const wall = new T.Mesh(new T.BoxGeometry(half * 2, half * 2, 0.12), new T.MeshBasicMaterial({ color: COLORS.amber, transparent: true, opacity: 0.04, depthWrite: false, side: T.DoubleSide }));
    wall.position.set(cx, 0, 0.06); scene.add(wall);
    const lock = ring(0.085, 0.004, COLORS.amber, 0.35); lock.position.set(cx, 0, 0.0008); scene.add(lock);
    fit(ctx, [1, -0.6, 0.62], POSE.rest, 0.98, -0.02, [0.14, -0.04]);
    return t => {
      const reach = seg(t, 0.08, 0.4) - seg(t, 0.55, 0.85);
      setPose(arm, mix(POSE.rest, [0, 0.35, 1.45, 0.85, 0, 0.6], reach));
      const hit = seg(t, 0.38, 0.42) - seg(t, 0.5, 0.62);
      beams.forEach((b, i) => { b.material.opacity = 0.45 + 0.55 * hit * (0.6 + 0.4 * Math.sin(i * 1.7 + t * 40)); b.material.color.set(hit > 0.5 ? COLORS.red : COLORS.amber); });
      (wall.material as T.MeshBasicMaterial).opacity = 0.035 + 0.1 * hit;
      lock.scale.setScalar(1 + 0.25 * hit);
    };
  },

  /** Offline: the arm is slumped and unpowered. A search pulse leaves the base every loop; the status light blinks amber. */
  offline(ctx) {
    const { scene, arm, key, rim } = ctx; tint(arm, 0x8e8a83);
    key.intensity = 1.6; rim.intensity = 0.7;
    const c = cube(0x4a4d6a, { roughness: 0.6 }); c.position.set(0.33, -0.05, CUBE / 2); scene.add(c);
    const led = new T.Mesh(new T.SphereGeometry(0.006, 16, 16), new T.MeshBasicMaterial({ color: COLORS.amber })); led.position.set(0.045, -0.035, 0.03); scene.add(led);
    const waves = [0, 1, 2].map(() => { const r = ring(0.06, 0.004, COLORS.iris, 0); scene.add(r); return r; });
    fit(ctx, [1, -0.7, 0.55], POSE.slump, 1.08);
    return t => {
      waves.forEach((w, i) => { const p = (t + i / 3) % 1; w.scale.setScalar(1 + p * 6); (w.material as T.MeshBasicMaterial).opacity = (1 - p) * 0.35; });
      led.material.color.set((t * 2) % 1 < 0.2 ? COLORS.amber : 0x3a3530);
      setPose(arm, POSE.slump.map((v, i) => i === 1 ? v + 0.015 * Math.sin(t * Math.PI * 2) : v));
    };
  },

  /** Session ended: the arm returns the cube to its dock and parks. The dock light breathes slowly. */
  signedOut(ctx) {
    const { scene, camera, arm } = ctx; tint(arm, COLORS.arm);
    const dock = new T.Mesh(new T.CylinderGeometry(0.03, 0.034, 0.006, 48), material(0x2a2926, { roughness: 0.4 }));
    dock.rotation.x = Math.PI / 2; dock.position.set(0.22, 0.15, 0.003); dock.receiveShadow = true; scene.add(dock);
    const c = cube(COLORS.iris); c.position.set(0.22, 0.15, 0.006 + CUBE / 2); scene.add(c);
    const halo = ring(0.04, 0.006, COLORS.iris, 0.4); halo.position.set(0.22, 0.15, 0.0068); scene.add(halo);
    const view = fit(ctx, [1, -0.75, 0.6], POSE.park, 0.86, 0, [0, 0]);
    return t => {
      const breath = 0.5 - 0.5 * Math.cos(t * Math.PI * 2);
      (halo.material as T.MeshBasicMaterial).opacity = 0.15 + 0.45 * breath; halo.scale.setScalar(1 + 0.15 * breath);
      (c.material as T.MeshStandardMaterial).emissive.setHex(COLORS.irisDeep).multiplyScalar(0.25 * breath);
      const a = -0.08 + 0.16 * (0.5 - 0.5 * Math.cos(t * Math.PI * 2)), d = view.dir.clone().applyAxisAngle(new T.Vector3(0, 0, 1), a);
      camera.position.copy(view.at).addScaledVector(d, view.dist); camera.lookAt(view.at);
    };
  },

  /** Updating: the arm lays the next cube along an arc of slots, one slot per release step. The filled slots follow
   *  UpdatingPage's `step` of `steps` (`ctx.progress`; five of eight, as in the design frames, without it). When
   *  every step is done, the arm rests above the arc with nothing to carry. */
  updating(ctx) {
    const { scene, arm } = ctx; tint(arm, COLORS.arm);
    const [step, steps] = ctx.progress ?? [5, 8];
    const n = Math.min(MAX_SLOTS, Math.max(1, Math.round(steps)));
    const done = Math.min(n, Math.max(0, Math.round(step * n / Math.max(1, steps))));
    const radius = 0.32, yaws = Array.from({ length: n }, (_, i) => n > 1 ? -0.62 + i * (1.24 / (n - 1)) : 0);
    const placed = yaws.map(y => { const m = cube(COLORS.ivory); m.position.set(radius * Math.cos(y), radius * Math.sin(y), CUBE / 2); m.rotation.z = y; scene.add(m); return m; });
    yaws.forEach(y => { const o = outline(CUBE * 1.12, COLORS.faint, 0.6); o.position.set(radius * Math.cos(y), radius * Math.sin(y), 0.0009); o.rotation.z = y; scene.add(o); });
    const carried = cube(COLORS.iris); scene.add(carried);
    fit(ctx, [1, -0.3, 0.8], yawed(POSE.hover, 0.9), 1.1, 0, [0.16, -0.1]);
    return t => {
      placed.forEach((m, i) => { m.visible = i < done; (m.material as T.MeshStandardMaterial).color.set(i === done - 1 ? COLORS.iris : COLORS.ivory); });
      const from = 0.9;
      if (done === n) {
        carried.visible = false;
        setPose(arm, yawed(POSE.hover, from, 0.12));
        return;
      }
      const y = yaws[done];
      const go = seg(t, 0.05, 0.45), drop = seg(t, 0.45, 0.6), back = seg(t, 0.68, 0.95);
      const yaw = from + (y - from) * go - (y - from) * back;
      const p = mix(yawed(POSE.hover, yaw, 0.12), yawed(POSE.low, yaw, 0.12), drop * (1 - back));
      setPose(arm, p.map((v, i) => i === 5 ? (t > 0.6 && t < 0.7 ? 0.5 : 0.12) : v));
      arm.updateMatrixWorld(true);
      const g = grip(arm).getWorldPosition(new T.Vector3());
      const carrying = t < 0.62;
      carried.visible = carrying || t > 0.62 && t < 0.97;
      if (carrying) { carried.position.set(g.x + 0.008, g.y, Math.max(CUBE / 2, g.z - 0.055)); carried.rotation.z = yaw; }
      else { carried.position.set(radius * Math.cos(y), radius * Math.sin(y), CUBE / 2); carried.rotation.z = y; }
    };
  },
};
