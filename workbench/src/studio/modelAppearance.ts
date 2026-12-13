import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

import { discardPreviewBytes, previewBytes } from "./previewBytes";

export type AppearanceNotice = { label: string; detail: string; retry?: boolean };
export function appearanceNotice(model: T.Object3D): AppearanceNotice | undefined {
  const appearance = model.userData.appearance;
  if (!appearance || appearance.status === "authored") return;
  return {
    label: appearance.status === "partial" ? "Partial material preview" : "Geometry only",
    detail: appearance.warnings?.join(" · ") || "Source materials could not be reproduced.",
  };
}

export async function loadAppearance(url: string, signal: AbortSignal, cacheBudget: number) {
  // Both geometry and material releases embed all buffers and images in the GLB.
  const manager = new T.LoadingManager();
  manager.setURLModifier(path => {
    if (!path.startsWith("blob:") && !path.startsWith("data:"))
      throw new Error("The model preview contains an external resource.");
    return path;
  });
  let missingImage = false;
  manager.onError = () => { missingImage = true; };
  const bytes = await previewBytes(url, signal, cacheBudget);
  signal.throwIfAborted();
  const { scene } = await new GLTFLoader(manager).parseAsync(bytes, "").catch(error => {
    discardPreviewBytes(url, bytes);
    throw error;
  });
  // GLTFLoader can resolve with an untextured material after a bitmap decode error.
  if (missingImage) {
    const previous = scene.userData.appearance;
    scene.userData.appearance = { ...previous, status: "partial",
      warnings: [...(previous?.warnings || []), "A material texture could not be decoded."] };
  }
  return scene;
}

/** The gallery is Y-up and the editor is Z-up. Rotate both the lights and reflections with the model. */
export function setupModelLighting(renderer: T.WebGLRenderer, scene: T.Scene, zUp = false) {
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.NeutralToneMapping;
  const lights = new T.Group();
  const key = new T.DirectionalLight(0xffffff, 1.2);
  key.position.set(3, 5, 4);
  lights.add(new T.HemisphereLight(0xffffff, 0x444444, .6), key);
  if (zUp) {
    lights.rotation.x = Math.PI / 2;
    scene.environmentRotation.x = Math.PI / 2;
    key.position.set(-4, 6, 3);
    key.intensity = 2.1;
    const rim = new T.DirectionalLight(0xc7dcff, 1.15);
    rim.position.set(3, 2, -4);
    lights.add(rim);
  }
  scene.add(lights);
  let reflection: T.WebGLRenderTarget | undefined;
  return {
    key,
    enableReflections() {
      if (reflection) return;
      // A neutral room gives glossy and metallic surfaces reflected light without an HDR download.
      const room = new RoomEnvironment(), generator = new T.PMREMGenerator(renderer);
      try {
        reflection = generator.fromScene(room, .04, .1, 100, { size: 128 });
        scene.environment = reflection.texture;
      } finally {
        room.dispose();
        generator.dispose();
      }
    },
    dispose() {
      scene.environment = null;
      reflection?.dispose();
      key.dispose();
    },
  };
}
