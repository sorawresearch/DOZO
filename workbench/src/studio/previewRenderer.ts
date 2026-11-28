import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { setupModelLighting } from "./modelAppearance";
export { loadAppearance, appearanceNotice } from "./modelAppearance";
import { disposeModel } from "./modelGeometry";

export { disposeModel };

/** A single scene and context for the library. An idle preview schedules no frames. */
export function createPreviewRenderer(canvas: HTMLCanvasElement) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(36, 1, .01, 100);
  const controls = new OrbitControls(camera, canvas);
  const lighting = setupModelLighting(renderer, scene);
  const bounds = new T.Sphere();
  let model: T.Object3D | null = null, frame = 0;

  function draw() {
    if (frame || !model) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderer.render(scene, camera);
    });
  }
  function fit() {
    if (!model) return;
    const halfFov = T.MathUtils.degToRad(camera.fov / 2);
    const limitingFov = Math.min(halfFov, Math.atan(Math.tan(halfFov) * camera.aspect));
    const distance = 1.07 * bounds.radius / Math.sin(limitingFov);
    camera.near = bounds.radius / 1000;
    camera.far = bounds.radius * 100;
    camera.position.set(1, .68, 1.15).normalize().multiplyScalar(distance).add(bounds.center);
    camera.updateProjectionMatrix();
    controls.target.copy(bounds.center);
    controls.minDistance = bounds.radius * .1;
    controls.maxDistance = bounds.radius * 25;
    controls.update();
    draw();
  }
  function size() {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  }
  function clear() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (!model) return;
    scene.remove(model);
    disposeModel(model);
    model = null;
    renderer.renderLists.dispose();
  }
  function keyboard(e: KeyboardEvent) {
    if (!model || e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case "ArrowLeft": e.shiftKey ? controls.pan(25, 0) : controls.rotateLeft(.15); break;
      case "ArrowRight": e.shiftKey ? controls.pan(-25, 0) : controls.rotateLeft(-.15); break;
      case "ArrowUp": e.shiftKey ? controls.pan(0, 25) : controls.rotateUp(.15); break;
      case "ArrowDown": e.shiftKey ? controls.pan(0, -25) : controls.rotateUp(-.15); break;
      case "=": case "+": controls.dollyIn(.85); break;
      case "-": controls.dollyOut(.85); break;
      case "Home": fit(); break;
      default: return;
    }
    e.preventDefault();
  }
  controls.addEventListener("change", draw);
  canvas.addEventListener("keydown", keyboard);
  const resize = new ResizeObserver(size);
  resize.observe(canvas);
  size();
  return {
    clear, fit,
    show(next: T.Object3D, keepView = false) {
      new T.Box3().setFromObject(next).getBoundingSphere(bounds);
      if (!Number.isFinite(bounds.radius) || bounds.radius <= 0) {
        disposeModel(next);
        throw new Error("The preview contains no visible geometry.");
      }
      clear();
      model = next;
      lighting.enableReflections();
      scene.add(model);
      size();
      if (keepView) draw(); else fit();
    },
    dispose() {
      clear();
      resize.disconnect();
      canvas.removeEventListener("keydown", keyboard);
      controls.removeEventListener("change", draw);
      controls.dispose();
      lighting.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
