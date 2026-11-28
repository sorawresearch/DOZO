import { PerspectiveCamera, Vector3 } from "three";

// The virtual camera uses a Z-up table frame. Navigation only changes browser state.
export function navigation(
  el: HTMLCanvasElement,
  camera: PerspectiveCamera,
  changed: () => void,
  wake: () => void,
) {
  const target = new Vector3(),
    up = new Vector3(0, 0, 1),
    keys = new Set<string>();
  const events = new AbortController(),
    opt = { signal: events.signal };
  const forward = () => camera.getWorldDirection(new Vector3());
  const right = () => new Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  let pointer: number | null = null,
    lastX = 0,
    lastY = 0,
    action = "look",
    previous = performance.now();
  el.tabIndex = 0;
  function pose(eye: Vector3, aim: Vector3, vertical = up, fov = 44) {
    camera.position.copy(eye);
    target.copy(aim);
    camera.up.copy(vertical);
    camera.fov = fov;
    camera.lookAt(target);
    camera.updateProjectionMatrix();
    changed();
  }
  function walk(front: number, side: number, height: number) {
    const v = forward()
      .multiplyScalar(front)
      .addScaledVector(right(), side)
      .addScaledVector(up, height);
    camera.position.add(v);
    target.add(v);
    changed();
  }
  function turn(yaw: number, pitch: number, orbit = false) {
    const d = forward().applyAxisAngle(up, yaw);
    const latitude = Math.max(
      -1.55,
      Math.min(1.55, Math.asin(Math.max(-1, Math.min(1, d.z))) + pitch),
    );
    const az = Math.atan2(d.y, d.x);
    d.set(
      Math.cos(az) * Math.cos(latitude),
      Math.sin(az) * Math.cos(latitude),
      Math.sin(latitude),
    );
    const distance = Math.max(0.1, camera.position.distanceTo(target));
    if (orbit) camera.position.copy(target).addScaledVector(d, -distance);
    else target.copy(camera.position).addScaledVector(d, distance);
    camera.up.copy(up);
    camera.lookAt(target);
    changed();
  }
  el.addEventListener(
    "pointerdown",
    (e) => {
      if (pointer !== null || document.pointerLockElement === el) return;
      el.focus({ preventScroll: true });
      pointer = e.pointerId;
      el.setPointerCapture(pointer);
      lastX = e.clientX;
      lastY = e.clientY;
      action =
        e.button === 2 || e.shiftKey ? "pan" : e.altKey ? "orbit" : "look";
    },
    opt,
  );
  el.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerId !== pointer) return;
      const dx = e.clientX - lastX,
        dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      if (action === "pan") {
        const k =
          (2 *
            camera.position.distanceTo(target) *
            Math.tan((camera.fov * Math.PI) / 360)) /
          Math.max(1, el.clientHeight);
        const delta = right()
          .multiplyScalar(-dx * k)
          .addScaledVector(
            new Vector3(0, 1, 0).applyQuaternion(camera.quaternion),
            dy * k,
          );
        camera.position.add(delta);
        target.add(delta);
        changed();
      } else turn(-dx * 0.004, -dy * 0.004, action === "orbit");
    },
    opt,
  );
  el.addEventListener(
    "lostpointercapture",
    () => {
      pointer = null;
    },
    opt,
  );
  document.addEventListener(
    "mousemove",
    (e) => {
      if (document.pointerLockElement === el)
        turn(-e.movementX * 0.003, -e.movementY * 0.003);
    },
    opt,
  );
  document.addEventListener("pointerlockchange", () => keys.clear(), opt);
  el.addEventListener("contextmenu", (e) => e.preventDefault(), opt);
  el.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      walk(-Math.max(-120, Math.min(120, e.deltaY)) * 0.0008, 0, 0);
    },
    { ...opt, passive: false },
  );
  const bindings = [
    "KeyW",
    "KeyS",
    "KeyA",
    "KeyD",
    "KeyQ",
    "KeyE",
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
  ];
  el.addEventListener(
    "keydown",
    (e) => {
      if (bindings.includes(e.code)) {
        e.preventDefault();
        if (!keys.size) previous = performance.now();
        keys.add(e.code);
        wake();
      }
    },
    opt,
  );
  el.addEventListener(
    "keyup",
    (e) => {
      if (bindings.includes(e.code)) {
        e.preventDefault();
        keys.delete(e.code);
      }
    },
    opt,
  );
  el.addEventListener("blur", () => keys.clear(), opt);
  window.addEventListener("blur", () => keys.clear(), opt);
  const axis = (a: string, b: string) =>
    Number(keys.has(a)) - Number(keys.has(b));
  function tick() {
    const now = performance.now(),
      dt = Math.min(0.05, (now - previous) / 1000);
    previous = now;
    if (!keys.size) return;
    const front = axis("KeyW", "KeyS"), side = axis("KeyD", "KeyA"), height = axis("KeyE", "KeyQ");
    if (front || side || height) walk(front * 0.45 * dt, side * 0.45 * dt, height * 0.45 * dt);
    const yaw = axis("ArrowLeft", "ArrowRight"),
      pitch = axis("ArrowUp", "ArrowDown");
    if (yaw || pitch) turn(yaw * 1.5 * dt, pitch * 1.5 * dt);
  }
  function snapshot() {
    return {eye:camera.position.toArray(), aim:target.toArray(), up:camera.up.toArray(), fov:camera.fov};
  }
  function restore(value: ReturnType<typeof snapshot> | null) {
    if (!value || !Number.isFinite(value.fov) || value.fov <= 0 || value.fov >= 180) return false;
    const vectors = [value.eye,value.aim,value.up];
    if (!vectors.every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite))) return false;
    const [eye,aim,vertical] = vectors.map(v => new Vector3().fromArray(v));
    const normal = new Vector3().subVectors(aim,eye).cross(vertical).lengthSq();
    if (!Number.isFinite(normal) || normal < 1e-12) return false;
    pose(eye,aim,vertical,value.fov);
    return true;
  }
  return { pose, walk, tick, moving: () => keys.size > 0, snapshot, restore, dispose: () => events.abort() };
}
