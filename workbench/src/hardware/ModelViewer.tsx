// A standalone 3D view of one library package. URDF and glTF draw in the browser; joints move with sliders.
// The model page in HardwarePage loads it lazily once the package manifest has answered; packageGeometry fetches the
// package's files.
import { useEffect, useRef, useState } from "react";
import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { URDFRobot } from "urdf-loader";
import { loadHardwareModel } from "./packageGeometry";
import { Icon, Segmented } from "../ui";
import { disposeModel } from "../studio/modelGeometry";
import { setupModelLighting } from "../studio/modelAppearance";
import { type Manifest } from "./libraryApi";

type Mode = "shaded" | "wire" | "frames";
// URDF joint types that get a slider.
const MOVABLE = new Set(["revolute", "prismatic", "continuous"]);

/**
 * Draw `manifest.preview` in a WebGL canvas with orbit controls, Z up and units in meters. Display modes are shaded,
 * wireframe, or translucent with each link's axes. For a URDF preview, every revolute, continuous or prismatic joint
 * gets a slider in radians (shown in degrees) or meters, bounded by its limits or ±π when it has none. A new manifest
 * rebuilds the scene; unmounting aborts the load and releases the GPU resources.
 */
export function ModelViewer({ manifest }: { manifest: Manifest }) {
  const host = useRef<HTMLDivElement>(null);
  // Imperative handles into the current scene, so the controls below need not rebuild it.
  const api = useRef<{ fit: () => void; mode: (m: Mode) => void; joint: (name: string, v: number) => void } | null>(null);
  const [status, setStatus] = useState("Loading model…");
  const [mode, setMode] = useState<Mode>("shaded");
  const [joints, setJoints] = useState<Record<string, number>>({});
  const movable = (manifest.preview?.format === "URDF" ? manifest.robot?.joints ?? [] : []).filter(j => MOVABLE.has(j.type));

  useEffect(() => {
    const el = host.current!;
    let renderer: T.WebGLRenderer;
    try { renderer = new T.WebGLRenderer({ antialias: true, alpha: true }); }
    catch { setStatus("3D rendering is unavailable in this browser."); return; }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    const canvas = renderer.domElement;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "3D model of " + (manifest.robot?.name || manifest.entry));
    el.appendChild(canvas);
    const world = new T.Scene(), camera = new T.PerspectiveCamera(35, 1, 0.002, 200);
    camera.up.set(0, 0, 1);
    const orbit = new OrbitControls(camera, canvas);
    const lighting = setupModelLighting(renderer, world, true);
    const grid = new T.GridHelper(2, 40, 0x747783, 0x3a3a44);
    grid.rotation.x = Math.PI / 2;
    (grid.material as T.Material).transparent = true;
    (grid.material as T.Material).opacity = 0.5;
    world.add(grid);
    const holder = new T.Group();
    world.add(holder);
    const frames: T.AxesHelper[] = [];
    let robot: URDFRobot | null = null, frame = 0, closed = false;
    // Render on demand, at most once per animation frame, and never after unmount.
    const render = () => {
      if (!closed && !frame) frame = requestAnimationFrame(() => { frame = 0; renderer.render(world, camera); });
    };
    // Frame the whole model from a fixed three-quarter view; near and far planes scale with its size (at least 5 cm).
    const fit = () => {
      const box = new T.Box3().setFromObject(holder);
      if (box.isEmpty()) return;
      const size = Math.max(box.getSize(new T.Vector3()).length(), 0.05);
      const center = box.getCenter(new T.Vector3());
      camera.position.copy(center).addScaledVector(new T.Vector3(1, -1.1, 0.75).normalize(), size * 1.5);
      camera.near = size / 200; camera.far = size * 50; camera.updateProjectionMatrix();
      orbit.target.copy(center); orbit.update(); render();
    };
    // Each material's own settings, recorded on first use, so switching modes always returns to the model's look.
    const originals = new Map<T.Material, { transparent: boolean; opacity: number; wireframe: boolean }>();
    const applyMode = (m: Mode) => {
      holder.traverse(n => {
        if (n instanceof T.Mesh) for (const mat of [n.material].flat() as T.MeshStandardMaterial[]) {
          if (!originals.has(mat)) originals.set(mat, { transparent: mat.transparent, opacity: mat.opacity, wireframe: mat.wireframe });
          const original = originals.get(mat)!;
          if ("wireframe" in mat) mat.wireframe = m === "wire" || original.wireframe;
          mat.transparent = m === "frames" || original.transparent;
          mat.opacity = m === "frames" ? Math.min(original.opacity, 0.35) : original.opacity;
        }
      });
      frames.forEach(f => { f.visible = m === "frames"; });
      render();
    };
    api.current = {
      fit, mode: applyMode,
      joint: (name, value) => { robot?.setJointValue(name, value); render(); },
    };
    orbit.addEventListener("change", render);
    const resize = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); render();
    });
    resize.observe(el);
    // A model that arrives after unmount is released at once. Link axes are 8% of the model's diagonal (at least 1 cm).
    const done = (model: T.Object3D) => {
      if (closed) { disposeModel(model); return; }
      holder.add(model);
      const box = new T.Box3().setFromObject(holder);
      const axis = Math.max(box.getSize(new T.Vector3()).length() * 0.08, 0.01);
      if (robot) for (const link of Object.values(robot.links)) {
        const f = new T.AxesHelper(axis); f.visible = false; link.add(f); frames.push(f);
      }
      setStatus("");
      fit();
    };
    const controller = new AbortController();
    loadHardwareModel(manifest, controller.signal).then(model => {
      if (manifest.preview?.format === "URDF") robot = model as URDFRobot;
      if (!closed && manifest.preview?.format === "glTF") lighting.enableReflections();
      done(model);
    }).catch(error => { if (!closed) setStatus(error instanceof Error ? error.message : "The model could not be drawn."); });
    return () => {
      closed = true;
      controller.abort();
      cancelAnimationFrame(frame);
      resize.disconnect();
      orbit.dispose();
      lighting.dispose();
      disposeModel(world);
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      api.current = null;
    };
  }, [manifest]);

  // Reapply the display mode when the model finishes loading (status clears), so its materials follow the choice.
  useEffect(() => { api.current?.mode(mode); }, [mode, status]);

  return (
    <div className="hwv">
      <div className="hwv-stage">
        <div ref={host} className="hwv-canvas" />
        {status && <p className="hwv-status" role="status">{status}</p>}
        <div className="hwv-tools">
          <Segmented label="Display" value={mode} onChange={setMode}
            options={[["shaded", "Shaded"], ["wire", "Wire"], ["frames", "Link frames"]] as const} />
          <span className="spacer" />
          {movable.length > 0 && <button type="button" className="btn sm" onClick={() => {
            movable.forEach(j => api.current?.joint(j.name, 0)); setJoints({});
          }}>Zero pose</button>}
          <button type="button" className="icon-btn bordered" aria-label="Fit model" title="Fit model" onClick={() => api.current?.fit()}>
            <Icon name="expand" />
          </button>
        </div>
        <span className="hwv-axis mono">Z up · meters</span>
      </div>
      {movable.length > 0 && (
        <div className="hwv-joints">
          {movable.map(j => {
            const lo = j.lower ?? -Math.PI, hi = j.upper ?? Math.PI, value = joints[j.name] ?? 0;
            const unit = j.type === "prismatic" ? " m" : "°";
            const shown = j.type === "prismatic" ? value.toFixed(3) : (value * 180 / Math.PI).toFixed(0);
            return (
              <label key={j.name} className="hwv-joint">
                <span className="mono">{j.name}</span>
                <input type="range" min={lo} max={hi} step={(hi - lo) / 200} value={value}
                  onChange={e => { const v = +e.target.value; api.current?.joint(j.name, v); setJoints(s => ({ ...s, [j.name]: v })); }} />
                <span className="mono num">{shown}{unit}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
