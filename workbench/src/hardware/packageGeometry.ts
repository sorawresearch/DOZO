// One package-local loader for the hardware library and the live workcell.
import * as T from "three";
import { ColladaLoader } from "three/addons/loaders/ColladaLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import URDFLoader from "urdf-loader";
import { disposeModel } from "../studio/modelGeometry";
import { fileUrl, type Manifest } from "./libraryApi";

async function mesh(url: string, manager: T.LoadingManager, material: T.Material): Promise<T.Object3D> {
  const ext = url.split(".").pop()?.toLowerCase();
  if (ext === "stl") return new T.Mesh(await new STLLoader(manager).loadAsync(url), material);
  if (ext === "dae") return (await new ColladaLoader(manager).loadAsync(url))!.scene;
  if (ext === "obj") {
    const object = await new OBJLoader(manager).loadAsync(url);
    object.traverse(node => { if (node instanceof T.Mesh) node.material = material; });
    return object;
  }
  if (ext === "glb" || ext === "gltf") return (await new GLTFLoader(manager).loadAsync(url)).scene;
  throw Error("Unsupported mesh format: " + ext);
}

export async function loadHardwareModel(manifest: Manifest, signal?: AbortSignal): Promise<T.Object3D> {
  const preview = manifest.preview;
  if (!preview) throw Error("No complete URDF or glTF preview is available for this package.");
  signal?.throwIfAborted();
  const manager = new T.LoadingManager();
  const allowed = new Set(manifest.files.map(f => new URL(fileUrl(manifest.id, f.path), location.origin).href));
  manager.setURLModifier(url => {
    // Embedded glTF buffers and images may use data URLs and loader-created object URLs.
    if (url.startsWith("data:") || url.startsWith("blob:" + location.origin + "/")) return url;
    const resolved = new URL(url, location.origin).href;
    if (!allowed.has(resolved)) throw Error("A preview dependency is outside this model package.");
    return resolved;
  });
  const abort = () => manager.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const url = fileUrl(manifest.id, preview.entry);
  let model: T.Object3D | undefined;
  try {
    if (preview.format === "glTF") {
      const gltf = await new GLTFLoader(manager).loadAsync(url);
      // Rotate the Y-up scene inside a Z-up root; placements may rotate the root freely.
      const up = new T.Group();
      up.rotation.x = Math.PI / 2;
      up.add(gltf.scene);
      model = new T.Group().add(up);
    } else {
      const response = await fetch(url, { credentials: "same-origin", signal });
      if (!response.ok) throw Error("The robot description could not be read.");
      const xml = new DOMParser().parseFromString(await response.text(), "application/xml");
      for (const node of xml.querySelectorAll("mesh[filename],texture[filename]")) {
        const name = node.getAttribute("filename")!;
        if (!name && node.tagName === "texture") continue;
        const paths = node.tagName === "mesh" ? manifest.robot?.meshes : manifest.robot?.textures;
        if (!paths?.[name]) throw Error("Missing model resource: " + name);
        node.setAttribute("filename", fileUrl(manifest.id, paths[name]));
      }
      const loader = new URDFLoader(manager);
      const pending: Promise<void>[] = [];
      const failures: string[] = [];
      // The sentinel keeps LoadingManager open until URDFLoader has queued meshes and textures.
      const complete = new Promise<void>(resolve => { manager.onLoad = resolve; });
      manager.onError = name => { failures.push(name); };
      manager.itemStart(url);
      loader.loadMeshCb = (path, m, material, attach) => {
        pending.push(mesh(path, m, material).then(obj => attach(obj)).catch(() => { failures.push(path); }));
      };
      model = loader.parse(xml);
      manager.itemEnd(url);
      await Promise.all([complete, ...pending]);
      if (failures.length) throw Error("A model dependency failed to load: " + failures[0]);
    }
    signal?.throwIfAborted();
    return model;
  } catch (error) {
    if (model) disposeModel(model);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
