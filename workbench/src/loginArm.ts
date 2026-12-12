// The sign-in scene's Franka FR3 and soup cans, drawn with WebGL over the point-cloud table.
// The camera repeats loginScene's projection, so the arm stands on the table drawn underneath.
// Models: workbench/prepare_login_models.py. Sources and licences: THIRD_PARTY.md.
import * as T from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import canUrl from "./login/can.glb?url";
import frankaUrl from "./login/franka.glb?url";
import { CAN, FR3, GRASP, SRC, pose, type Scene, type View } from "./loginScene";

export type Arm = { render(v: View, s: Scene, dpr: number): void; dispose(): void };

/** Throws when WebGL or a model is unavailable; the page then keeps the table alone. */
export async function createArm(canvas: HTMLCanvasElement): Promise<Arm> {
  const renderer = new T.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  const loader = new GLTFLoader();
  const [franka, can] = await Promise.all([loader.loadAsync(frankaUrl), loader.loadAsync(canUrl)]).catch((error) => {
    renderer.dispose();
    throw error;
  });
  renderer.setClearColor(0, 0);
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  const scene = new T.Scene();
  const pmrem = new T.PMREMGenerator(renderer), room = new RoomEnvironment();
  const reflections = pmrem.fromScene(room, 0.04);
  room.dispose();
  pmrem.dispose();
  scene.environment = reflections.texture;
  scene.environmentIntensity = 0.5;
  // Light from the upper left and in front, so shadows fall to the right and back, as the table's pool suggests.
  const sun = new T.DirectionalLight("#fff3e4", 2.4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -1.2, right: 1.2, top: 1.2, bottom: -1.2, near: 0.5, far: 8 });
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.004;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);
  const floor = new T.Mesh(new T.PlaneGeometry(4, 4), new T.ShadowMaterial({ opacity: 0.55 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  // The base frame is Z up with +x toward the camera, so loginScene.pose's angles apply unchanged.
  const base = new T.Group();
  base.quaternion.setFromRotationMatrix(new T.Matrix4().makeBasis(new T.Vector3(0, 0, 1), new T.Vector3(1, 0, 0), new T.Vector3(0, 1, 0)));
  scene.add(base);
  const finish: Record<string, T.Material> = {
    shell: new T.MeshStandardMaterial({ color: "#ebe7de", roughness: 0.42, metalness: 0.04 }),
    joint: new T.MeshStandardMaterial({ color: "#2b2927", roughness: 0.5, metalness: 0.2 }),
    metal: new T.MeshStandardMaterial({ color: "#8f8a82", roughness: 0.35, metalness: 0.6 }),
  };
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
  const place = (spot: T.Vector3, size: number, alpha: number) => {
    let c = cans[used++];
    if (!c) {
      c = can.scene.clone();
      c.rotation.y = 2.2; // Turn the label toward the camera.
      c.traverse((o) => {
        if (!(o instanceof T.Mesh)) return;
        o.material = (o.material as T.Material).clone();
        o.castShadow = o.receiveShadow = true;
      });
      scene.add(c);
      cans.push(c);
    }
    c.visible = true;
    c.position.copy(spot);
    c.scale.setScalar(size);
    c.traverse((o) => {
      if (!(o instanceof T.Mesh)) return;
      const material = o.material as T.Material;
      material.opacity = alpha;
      material.transparent = alpha < 1;
    });
  };

  const camera = new T.PerspectiveCamera();
  let size = "";
  return {
    render(v, s, dpr) {
      if (size !== `${v.W}x${v.H}x${dpr}`) {
        size = `${v.W}x${v.H}x${dpr}`;
        renderer.setPixelRatio(dpr);
        renderer.setSize(v.W, v.H, false);
      }
      // loginScene's pinhole: focal length f pixels, principal point at (cx, horizon), eye camH up, looking along -z.
      const near = 0.05;
      camera.position.set(0, v.camH, 0);
      camera.projectionMatrix.makePerspective((-v.cx / v.f) * near, ((v.W - v.cx) / v.f) * near,
        (v.horizon / v.f) * near, (-(v.H - v.horizon) / v.f) * near, near, 40);
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      // A point dx right of the base, dz toward the camera and y up. loginScene's depth runs along -z here.
      const at = (dx: number, dz: number, y: number) => new T.Vector3(v.bx + dx, y, dz - v.bz);
      base.position.copy(at(0, 0, 0));
      floor.position.copy(base.position);
      sun.target.position.copy(base.position);
      sun.position.copy(at(-1.3, 0.7, 3));
      pose(s.p).forEach((q, i) => (joints[i + 1].rotation.z = q));
      // Each finger opens 40 mm and closes on the can.
      for (const finger of fingers) finger.position.y = 0.04 - (0.04 - CAN.r) * s.grip;

      used = 0;
      const p = s.p;
      if (s.held) place(at(p.r * Math.cos(p.th), p.r * Math.sin(p.th), p.y - GRASP), 1, 1);
      if (s.src > 0) place(at(SRC.r * Math.cos(SRC.th), SRC.r * Math.sin(SRC.th), 0), s.src, s.src);
      for (const k of s.stacks) for (let i = 0; i < k.n; i++) place(at(k.dx, k.dz, i * CAN.h), 1, k.a);
      for (const c of cans.slice(used)) c.visible = false;
      renderer.render(scene, camera);
    },
    dispose() {
      const owned = new Set<{ dispose(): void }>([reflections]);
      scene.traverse((o) => {
        if (!(o instanceof T.Mesh)) return;
        owned.add(o.geometry);
        for (const m of [o.material].flat() as T.MeshStandardMaterial[]) {
          owned.add(m);
          for (const map of [m.map, m.metalnessMap, m.roughnessMap, m.aoMap, m.normalMap]) if (map) owned.add(map);
        }
      });
      for (const item of owned) item.dispose();
      sun.shadow.dispose();
      renderer.dispose();
    },
  };
}
