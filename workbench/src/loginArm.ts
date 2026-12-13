// Animated Franka FR3 on the public sign-in screen. Models and licenses are listed in THIRD_PARTY.md.
import * as T from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import canUrl from "./login/can.glb?url";
import frankaUrl from "./login/franka.glb?url";
import { BASE_HEIGHT, CAN, FR3, GRASP, SRC, TRAY, dropPoint, newScene, pose, step, type Spot } from "./loginScene";

/** The pad, mount and receiving tray share their contact heights with the pick-and-place animation. */
function addTable(scene: T.Scene, dark: T.Material, metal: T.Material) {
  const floor = new T.Mesh(new T.PlaneGeometry(4, 4), new T.ShadowMaterial({ opacity: 0.52, color: 0x020710 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  // A soft contact shadow anchors the fixed pieces underneath the moving arm's cast shadow.
  const image = document.createElement("canvas");
  image.width = image.height = 128;
  const ctx = image.getContext("2d")!;
  const falloff = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  falloff.addColorStop(0, "#02040b");
  falloff.addColorStop(0.5, "#02040b9a");
  falloff.addColorStop(1, "#02040b00");
  ctx.fillStyle = falloff;
  ctx.fillRect(0, 0, 128, 128);
  const shade = new T.MeshBasicMaterial({
    map: new T.CanvasTexture(image), transparent: true, opacity: 0.75, depthWrite: false,
  });
  for (const [x, z, width] of [[0, 0, 0.52], [TRAY.dx, TRAY.dz, 0.52], [SRC.dx, SRC.dz, 0.36]]) {
    const shadow = new T.Mesh(new T.PlaneGeometry(width, width), shade);
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.set(x, 0.001, z);
    scene.add(shadow);
  }
  const box = (x: number, y: number, z: number, w: number, h: number, d: number, material: T.Material) => {
    const mesh = new T.Mesh(new RoundedBoxGeometry(w, h, d, 2, Math.min(h / 2, 0.006)), material);
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
  };
  const black = new T.MeshStandardMaterial({ color: 0x1a1e25 });
  box(0, 0.009, 0, 0.228, 0.018, 0.215, black);
  box(0, BASE_HEIGHT - 0.005, 0, 0.222, 0.01, 0.208, dark);
  for (const x of [-0.092, 0.092]) for (const z of [-0.087, 0.087]) {
    const bolt = new T.Mesh(new T.CylinderGeometry(0.008, 0.008, 0.003, 16), metal);
    bolt.position.set(x, BASE_HEIGHT, z);
    scene.add(bolt);
  }

  const pad = new T.MeshStandardMaterial({ color: 0x657285, roughness: 0.48, metalness: 0.34 });
  box(SRC.dx, SRC.height / 2, SRC.dz, 0.186, SRC.height, 0.186, pad);
  const outline = new T.Line(
    new T.BufferGeometry().setFromPoints([[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(
      ([x, z]) => new T.Vector3(SRC.dx + x * 0.072, SRC.height + 0.001, SRC.dz + z * 0.072))),
    new T.LineDashedMaterial({ color: 0xdce4f1, dashSize: 0.012, gapSize: 0.008 })
  );
  outline.computeLineDistances();
  scene.add(outline);

  const { dx: x, dz: z, height } = TRAY;
  box(x, height / 2, z, 0.227, height, 0.227, dark);
  box(x, height - 0.002, z, 0.206, 0.005, 0.206, new T.MeshStandardMaterial({ color: 0x444f62 }));
  for (const side of [-1, 1]) {
    box(x, 0.032, z + 0.107 * side, 0.227, 0.022, 0.012, dark);
    box(x + 0.107 * side, 0.032, z, 0.012, 0.022, 0.216, dark);
    for (const corner of [-1, 1]) {
      box(x + 0.067 * side, 0.028, z + 0.079 * corner, 0.024, 0.001, 0.003, metal);
      box(x + 0.079 * side, 0.028, z + 0.067 * corner, 0.003, 0.001, 0.024, metal);
    }
  }
  const light = new T.MeshBasicMaterial({ color: 0xff793e, toneMapped: false });
  box(x, 0.028, z + 0.113, 0.048, 0.007, 0.002, light);
  const cursor = new T.Mesh(new T.RingGeometry(0.06, 0.063, 48), light);
  cursor.rotation.x = -Math.PI / 2;
  scene.add(cursor);
  return cursor;
}

export async function mountArm(canvas: HTMLCanvasElement, signal: AbortSignal) {
  if (signal.aborted) return;
  const context = canvas.getContext("webgl2", { alpha: true, antialias: true, powerPreference: "low-power" });
  if (!context) return;
  const renderer = new T.WebGLRenderer({ canvas, context, alpha: true });
  const loader = new GLTFLoader();
  const [franka, can] = await Promise.all([loader.loadAsync(frankaUrl), loader.loadAsync(canUrl)]).catch((error) => {
    renderer.dispose();
    throw error;
  });
  if (signal.aborted) return renderer.dispose();
  renderer.setClearColor(0, 0);
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.94;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  const scene = new T.Scene();
  const pmrem = new T.PMREMGenerator(renderer), room = new RoomEnvironment();
  const reflections = pmrem.fromScene(room, 0.05);
  room.dispose();
  pmrem.dispose();
  scene.environment = reflections.texture;
  scene.environmentIntensity = 0.32;
  const sun = new T.DirectionalLight(0xfff6ed, 2.18);
  sun.position.set(-1.15, 3, 1.65);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1536, 1536);
  Object.assign(sun.shadow.camera, { left: -1.05, right: 1.05, top: 1.05, bottom: -1.05, near: 0.1, far: 7 });
  sun.shadow.bias = -0.00025;
  sun.shadow.normalBias = 0.002;
  sun.shadow.radius = 7;
  const rim = new T.DirectionalLight(0xb5d6ff, 2.64);
  rim.position.set(1.4, 0.72, -2);
  scene.add(sun, sun.target, rim);

  // The base frame is Z up with +x toward the camera, so loginScene.pose's angles apply unchanged.
  const base = new T.Group();
  base.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(new T.Vector3(0, 0, 1), new T.Vector3(1, 0, 0), new T.Vector3(0, 1, 0)));
  base.position.y = BASE_HEIGHT;
  scene.add(base);
  const finish: Record<string, T.Material> = {
    shell: new T.MeshStandardMaterial({ color: "#e1e6ed", roughness: 0.35, metalness: 0.07 }),
    joint: new T.MeshStandardMaterial({ color: "#292f3a", roughness: 0.43, metalness: 0.3 }),
    metal: new T.MeshStandardMaterial({ color: "#9ca8b9", roughness: 0.27, metalness: 0.58 }),
  };
  const cursor = addTable(scene, finish.joint, finish.metal);
  const shipped = new Set<T.Material>();
  const part = (name: string, frame: T.Object3D) => {
    const mesh = franka.scene.getObjectByName(name)!.clone();
    mesh.rotation.x = Math.PI / 2; // glTF is Y up; the link frames are Z up.
    mesh.traverse((o) => {
      if (!(o instanceof T.Mesh)) return;
      const material = o.material as T.Material;
      shipped.add(material);
      o.material = finish[material.name] ?? finish.metal;
      o.castShadow = o.receiveShadow = true;
    });
    frame.add(mesh);
  };
  const joints: T.Object3D[] = [];
  let parent: T.Object3D = base;
  for (let i = 0; i < 8; i++) {
    const mount = new T.Group();
    if (i) {
      const [x, y, z, roll] = FR3[i - 1];
      mount.position.set(x, y, z);
      mount.rotation.x = roll;
    }
    const turn = new T.Group();
    parent.add(mount.add(turn));
    part("link" + i, turn);
    joints.push(turn);
    parent = turn;
  }
  const hand = new T.Group();
  hand.position.z = 0.107;
  hand.rotation.z = -Math.PI / 4;
  parent.add(hand);
  part("hand", hand);
  const fingers = [0, 1].map((i) => {
    const frame = new T.Group(), slide = new T.Group();
    frame.position.z = 0.0584;
    frame.rotation.z = i * Math.PI;
    hand.add(frame.add(slide));
    part("finger", slide);
    return slide;
  });
  for (const material of shipped) material.dispose();

  // Cans are clones with their own materials, so finished stacks can fade out one by one.
  const cans: T.Object3D[] = [];
  let used = 0;
  const place = (x: number, y: number, z: number, size: number, alpha: number) => {
    let c = cans[used++];
    if (!c) {
      c = can.scene.clone();
      c.rotation.y = 2.65; // Turn the label toward the camera.
      c.traverse((o) => {
        if (!(o instanceof T.Mesh)) return;
        o.material = (o.material as T.Material).clone();
        o.castShadow = o.receiveShadow = true;
      });
      scene.add(c);
      cans.push(c);
    }
    c.visible = true;
    c.position.set(x, y, z);
    c.scale.setScalar(size);
    c.traverse((o) => {
      if (!(o instanceof T.Mesh)) return;
      const material = o.material as T.Material;
      material.opacity = alpha;
      material.transparent = alpha < 1;
    });
  };

  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.05, 15);
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let s = newScene(), target: Spot | undefined;
  function draw() {
    pose(s.p).forEach((q, i) => (joints[i + 1].rotation.z = q));
    for (const finger of fingers) finger.position.y = 0.04 - (0.04 - CAN.r) * s.grip;
    cursor.visible = !!target && s.phase < 5;
    cursor.position.set(s.goal.dx, s.goal.height + 0.002, s.goal.dz);
    used = 0;
    const p = s.p;
    if (s.held) place(p.r * Math.cos(p.th), BASE_HEIGHT + p.y - GRASP, p.r * Math.sin(p.th), 1, 1);
    if (s.src > 0) place(SRC.dx, SRC.height, SRC.dz, s.src, s.src);
    for (const k of s.stacks) for (let i = 0; i < k.n; i++) place(k.dx, k.height + i * CAN.h, k.dz, 1, k.a);
    for (const c of cans.slice(used)) c.visible = false;
    renderer.render(scene, camera);
  }
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(devicePixelRatio * 1.35, 2));
    renderer.setSize(w, h, false);
    const aspect = w / h, half = Math.max(0.565, 0.775 / aspect);
    Object.assign(camera, { left: -half * aspect, right: half * aspect, top: half, bottom: -half });
    const yaw = 0.61, pitch = 0.375;
    const centre = new T.Vector3(aspect < 1.36 ? 0.3 : 0.27, 0.352 * Math.cos(pitch), 0.066);
    camera.position.setFromSphericalCoords(3, Math.PI / 2 - pitch, yaw).add(centre);
    camera.lookAt(centre);
    camera.updateProjectionMatrix();
    draw();
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);

  // Raycast onto the table only. No listeners on the form or window take pointer events.
  const raycaster = new T.Raycaster();
  const plane = new T.Plane(new T.Vector3(0, 1, 0));
  canvas.addEventListener("pointermove", (event) => {
    if (motion.matches) return;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const screen = new T.Vector2(2 * (event.clientX - left) / width - 1, 1 - 2 * (event.clientY - top) / height);
    raycaster.setFromCamera(screen, camera);
    const hit = raycaster.ray.intersectPlane(plane, new T.Vector3());
    target = hit && screen.y < -0.1 ? dropPoint(hit.x, hit.z) : undefined;
  }, { signal });
  canvas.addEventListener("pointerleave", () => { target = undefined; }, { signal });

  let frame = 0, last = 0, visible = false;
  function tick(now: number) {
    frame = requestAnimationFrame(tick);
    if (now - last < 1000 / 30) return;
    step(s, Math.min(0.05, (now - last) / 1000), target);
    last = now;
    draw();
  }
  function updateMotion() {
    cancelAnimationFrame(frame);
    if (visible && !document.hidden && !motion.matches) frame = requestAnimationFrame(tick);
  }
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    updateMotion();
  });
  visibility.observe(canvas);
  document.addEventListener("visibilitychange", updateMotion, { signal });
  motion.addEventListener("change", () => {
    target = undefined;
    s = newScene();
    updateMotion();
    draw();
  }, { signal });
  signal.addEventListener("abort", () => {
    cancelAnimationFrame(frame);
    visibility.disconnect();
    resizeObserver.disconnect();
    const owned = new Set<{ dispose(): void }>([reflections]);
    scene.traverse((o) => {
      if (!(o instanceof T.Mesh || o instanceof T.Line)) return;
      owned.add(o.geometry);
      for (const m of [o.material].flat() as T.MeshStandardMaterial[]) {
        owned.add(m);
        for (const map of [m.map, m.metalnessMap, m.roughnessMap, m.aoMap, m.normalMap]) if (map) owned.add(map);
      }
    });
    for (const item of owned) item.dispose();
    sun.shadow.dispose();
    renderer.dispose();
  });
}
