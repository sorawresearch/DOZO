// The sign-in Franka reaches every tool position the scene asks for, hand down, inside the FR3 joint limits.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { createServer } from "vite";

// The loader uses the stored bounds for culling before it inspects any vertices.
const arm = await readFile(new URL("../src/login/franka.glb", import.meta.url));
const { scene } = await new GLTFLoader().parseAsync(arm.buffer.slice(arm.byteOffset, arm.byteOffset + arm.length), "");
scene.traverse(mesh => {
  if (!mesh.isMesh) return;
  const { geometry } = mesh;
  const bounds = geometry.boundingBox.clone();
  geometry.computeBoundingBox();
  for (const end of ["min", "max"])
    assert.ok(bounds[end].distanceTo(geometry.boundingBox[end]) < 1e-6, `${mesh.name} has incorrect ${end} bounds`);
});

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false, appType: "custom", server: {middlewareMode: true, hmr: false},
  // A separate cache keeps a running dev server's optimized dependencies valid.
  cacheDir: fileURLToPath(new URL("../node_modules/.vite-login-reach", import.meta.url)),
});
try {
  const {CAN, FR3, GRASP, TCP, newScene, pose, step, view} = await server.ssrLoadModule("/src/loginScene.ts");
  // franka_description fr3 joint limits, radians.
  const limits = [[-2.7437, 2.7437], [-1.7837, 1.7837], [-2.9007, 2.9007], [-3.0421, -0.1518], [-2.8065, 2.8065], [0.5445, 4.5169], [-3.0159, 3.0159]];
  const mul = (a, b) => a.map(row => b[0].map((_, j) => row.reduce((sum, x, k) => sum + x * b[k][j], 0)));
  const link = (x, y, z, roll, q) => {
    const c = Math.cos(roll), s = Math.sin(roll), cq = Math.cos(q), sq = Math.sin(q);
    return mul([[1, 0, 0, x], [0, c, -s, y], [0, s, c, z], [0, 0, 0, 1]], [[cq, -sq, 0, 0], [sq, cq, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]);
  };
  // The tool frame: the seven joints, the flange, the hand turned -45 degrees, then the fingertip centre.
  const fk = q => mul(FR3.reduce((m, origin, i) => mul(m, link(...origin, q[i])), link(0, 0, 0, 0, 0)), link(0, 0, TCP, 0, -Math.PI / 4));
  let checked = 0;
  const check = (p, label) => {
    const q = pose(p), m = fk(q);
    q.forEach((angle, i) => assert.ok(angle >= limits[i][0] && angle <= limits[i][1], `${label}: joint ${i + 1} ${angle.toFixed(3)} outside the limit`));
    // The base faces the camera: its +x points at th = pi/2 and its +y at th = 0.
    const want = [p.r * Math.sin(p.th), p.r * Math.cos(p.th), p.y];
    const miss = Math.hypot(m[0][3] - want[0], m[1][3] - want[1], m[2][3] - want[2]);
    assert.ok(miss < 1e-6, `${label}: tool misses by ${miss} m`);
    assert.ok(m[2][2] < -0.999999, `${label}: hand not pointing down`);
    assert.ok(Math.abs(m[1][1]) > 0.999999, `${label}: fingers not along the table x axis`);
    checked++;
  };
  // Corners of the region the pointer can choose, at the grasp, the third can and the hover height.
  for (const th of [1, Math.PI / 2, 2.4, 3.4, 0.3])
    for (const r of [0.42, 0.55, 0.7])
      for (const y of [GRASP, GRASP + 2 * CAN.h, 0.4, GRASP + 2 * CAN.h + 0.15]) check({th, r, y}, `th ${th} r ${r} y ${y}`);
  // Two minutes of stacking with the pointer wandering over the table and leaving it.
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const [W, H] of [[1440, 900], [390, 844]]) {
    const v = view(W, H, 520), s = newScene();
    let pointer = {x: 0, y: 0, inside: false};
    for (let i = 0; i < 7200; i++) {
      if (i % 240 === 0) pointer = {x: rand() * W, y: v.horizon + rand() * (H - v.horizon), inside: rand() > 0.3};
      step(s, 1 / 60, pointer, v);
      check(s.p, `${W}px frame ${i} phase ${s.phase}`);
    }
    assert.ok(s.count > 20, `only ${s.count} cans placed at ${W}px`);
  }
  console.log(`The FR3 reached ${checked} tool positions, hand down, inside its joint limits.`);
} finally {
  await server.close();
}
