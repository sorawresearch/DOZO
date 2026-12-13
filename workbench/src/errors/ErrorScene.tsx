// The live scene beside a full-page error. Text and actions never wait for it: the still image shows
// until the arm has loaded, and stays when motion is reduced or WebGL is unavailable.
import { useEffect, useRef, useState } from "react";
import * as T from "three";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import URDFLoader, { type URDFRobot } from "urdf-loader";
import { SCENES, stage, type SceneKind } from "./errorScenes";

const LOOP_S: Record<SceneKind, number> = { notFound: 7, serverError: 5, forbidden: 5, offline: 3, signedOut: 8, updating: 4 };
/** The frame used as the still: the design's middle key frame. */
const KEY_T: Record<SceneKind, number> = { notFound: 0.45, serverError: 0.5, forbidden: 0.45, offline: 0.2, signedOut: 0.5, updating: 0.4 };
const FRAME_MS = 1000 / 30;

function loadArm(signal: AbortSignal) {
  return new Promise<URDFRobot>((resolve, reject) => {
    let robot: URDFRobot | undefined, failed = false;
    const manager = new T.LoadingManager(() => { if (!failed && robot && !signal.aborted) resolve(robot); });
    manager.onError = url => { failed = true; reject(new Error("Could not load " + url)); };
    const loader = new URDFLoader(manager);
    const stl = new STLLoader(manager);
    loader.loadMeshCb = (path, _m, material, done) => stl.load(path, geo => done(new T.Mesh(geo, material)), undefined, () => done(new T.Object3D()));
    loader.load("/workbench/model/roarm.urdf", r => { robot = r; }, undefined, () => reject(new Error("Could not load the arm model.")));
  });
}

/** The live scene for `kind`. `progress` is the updating scene's `[step, steps]`; other scenes ignore it. */
export function ErrorScene({ kind, progress }: { kind: SceneKind; progress?: [number, number] }) {
  const host = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState(false);
  useEffect(() => {
    const el = host.current!;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let renderer: T.WebGLRenderer;
    try { renderer = new T.WebGLRenderer({ antialias: true, powerPreference: "low-power" }); }
    catch { return; } // No WebGL: the still image stays.
    const controller = new AbortController();
    let frame = 0, last = 0, visible = true, closed = false;
    const started = performance.now();
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.85;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = T.PCFSoftShadowMap;
    const canvas = renderer.domElement;
    canvas.setAttribute("aria-hidden", "true");
    let draw = () => {};
    let io: IntersectionObserver | undefined, world: T.Scene | undefined;
    loadArm(controller.signal).then(arm => {
      if (closed) return;
      const ctx = { ...stage(arm), arm, progress };
      world = ctx.scene;
      const rect = el.getBoundingClientRect();
      renderer.setSize(Math.max(1, rect.width), Math.max(1, rect.height), false);
      ctx.camera.aspect = 4 / 3; ctx.camera.updateProjectionMatrix();
      const update = SCENES[kind](ctx);
      draw = () => renderer.render(ctx.scene, ctx.camera);
      update(KEY_T[kind]); draw();
      el.appendChild(canvas); setLive(true);
      if (still) return;
      const tick = (now: number) => {
        frame = 0;
        if (closed || !visible || document.hidden) return;
        frame = requestAnimationFrame(tick);
        if (now - last < FRAME_MS) return;
        last = now;
        update(((now - started) / 1000 / LOOP_S[kind] + KEY_T[kind]) % 1);
        draw();
      };
      const resume = () => { if (!frame && visible && !document.hidden && !closed) frame = requestAnimationFrame(tick); };
      io = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; resume(); });
      io.observe(el);
      document.addEventListener("visibilitychange", resume);
      controller.signal.addEventListener("abort", () => document.removeEventListener("visibilitychange", resume));
      resume();
    }).catch(() => { /* The still image stays. */ });
    const resize = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect();
      if (rect.width && rect.height) { renderer.setSize(rect.width, rect.height, false); draw(); }
    });
    resize.observe(el);
    return () => {
      closed = true;
      controller.abort();
      cancelAnimationFrame(frame);
      resize.disconnect();
      io?.disconnect();
      world?.traverse(o => {
        const mesh = o as T.Mesh;
        mesh.geometry?.dispose();
        for (const m of [mesh.material ?? []].flat()) (m as T.Material).dispose();
      });
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, [kind, progress?.[0], progress?.[1]]);
  return (
    <div ref={host} className={"err-scene" + (live ? " live" : "")} data-scene={kind}>
      <img src={`/workbench/errors/${kind}.webp`} alt="" aria-hidden="true" />
    </div>
  );
}
