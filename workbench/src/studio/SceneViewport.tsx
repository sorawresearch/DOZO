import { useEffect, useRef, useState } from "react";
import * as T from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import URDFLoader from "urdf-loader";
import { Icon } from "../ui";
import { SceneStage } from "./SceneStage";
import { disposeModel } from "./modelGeometry";
import { appearanceNotice, loadAppearance, setupModelLighting } from "./modelAppearance";
import type { Asset, SceneObject, Vec3 } from "./sceneApi";

type Mode = "translate" | "rotate" | "scale";
type Props = {
  reconstructed?: import("./sceneApi").ReconstructedMeshes;
  objects: SceneObject[];
  assets: Asset[];
  selected: string;
  mode: Mode;
  disabled: boolean;
  cacheBudget: number;
  onSelect: (id: string) => void;
  onAdd: (assetId: string, point: Vec3) => void;
  onTransform: (
    id: string,
    pose: Pick<SceneObject, "position_m" | "rotation_deg" | "scale">,
  ) => void;
};
const floor = new T.Plane(new T.Vector3(0, 0, 1), 0);

/** Draw 10 cm lines in floor coordinates. Long line segments crossing the near plane
 * can disappear on software WebGL, so filter the grid in screen pixels on one plane. */
function floorGrid() {
  const grid = new T.Mesh(new T.PlaneGeometry(12, 12), new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: { lineColor: { value: new T.Color(0x8da1c3) } },
    vertexShader: `
      varying vec2 cell;
      void main() {
        cell = position.xy * 10.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      varying vec2 cell;
      uniform vec3 lineColor;
      void main() {
        vec2 width = max(fwidth(cell), vec2(0.00001));
        vec2 distancePx = abs(fract(cell + 0.5) - 0.5) / width;
        vec2 lines = (1.0 - smoothstep(0.0, 0.85, distancePx))
          * (1.0 - smoothstep(0.1, 0.5, width));
        float fade = 1.0 - smoothstep(43.0, 60.0, max(abs(cell.x), abs(cell.y)));
        gl_FragColor = vec4(lineColor, 0.15 * fade * max(lines.x, lines.y));
        #include <colorspace_fragment>
      }`,
  }));
  grid.position.z = -0.001;
  grid.renderOrder = -1;
  return grid;
}

function loadGeometry(
  asset: Asset,
  done: (model: T.Object3D) => void,
  failed: () => void,
) {
  if (asset.kind === "robot") {
    let model: T.Object3D | undefined,
      bad = false;
    // The URDF callback precedes its nested STL reads. Publish only complete meshes.
    const manager = new T.LoadingManager(() => {
      if (!model) return;
      if (bad) {
        disposeModel(model);
        failed();
      } else done(model);
    });
    manager.onError = () => {
      bad = true;
      failed();
    };
    new URDFLoader(manager).load(
      "/workbench/model/roarm.urdf",
      (robot) => {
        const joints = [
          "base_link_to_link1",
          "link1_to_link2",
          "link2_to_link3",
          "link3_to_link4",
          "link4_to_link5",
          "link5_to_gripper_link",
        ];
        asset.home_joints_rad?.forEach((angle, i) => {
          if (joints[i]) robot.setJointValue(joints[i], angle);
        });
        model = robot;
      },
      undefined,
      failed,
    );
    return;
  }
  const material = () =>
    new T.MeshStandardMaterial({
      color: asset.color,
      metalness: 0.08,
      roughness: 0.68,
    });
  if (asset.preview_url) {
    new OBJLoader().load(
      asset.preview_url,
      (model) => {
        model.traverse((node) => {
          if (node instanceof T.Mesh) {
            for (const m of Array.isArray(node.material)
              ? node.material
              : [node.material])
              m.dispose();
            node.material = material();
          }
        });
        done(model);
      },
      undefined,
      failed,
    );
    return;
  }
  const geo = new T.BoxGeometry(...asset.size_m);
  let model: T.Object3D;
  if (asset.kind === "usd") {
    model = new T.LineSegments(
      new T.EdgesGeometry(geo),
      new T.LineBasicMaterial({ color: asset.color }),
    );
    geo.dispose();
  } else model = new T.Mesh(geo, material());
  model.position.z = asset.size_m[2] / 2;
  done(model);
}

export function SceneViewport(props: Props) {
  const host = useRef<HTMLDivElement>(null),
    latest = useRef(props);
  latest.current = props;
  const sync = useRef<() => void>(() => {}),
    fit = useRef<() => void>(() => {}),
    top = useRef<() => void>(() => {}),
    zoom = useRef<(inward: boolean) => void>(() => {}),
    toggleGrid = useRef<() => void>(() => {});
  const [showGrid, setShowGrid] = useState(true);
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<Record<string, string>>({});
  useEffect(() => {
    const el = host.current!;
    let renderer: T.WebGLRenderer;
    try {
      renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setError(
        "3D rendering is unavailable. You can still add assets and edit their coordinates.",
      );
      return;
    }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));

    const canvas = renderer.domElement;
    canvas.setAttribute("aria-label", "3D scene viewport");
    canvas.setAttribute("role", "img");
    canvas.tabIndex = 0;
    canvas.title = "Arrow keys to orbit · Shift and arrows to pan · +/− to zoom · Home to fit";
    el.appendChild(canvas);
    const world = new T.Scene(),
      camera = new T.PerspectiveCamera(37, 1, 0.005, 1000);
    camera.up.set(0, 0, 1);
    const orbit = new OrbitControls(camera, canvas);
    orbit.minDistance = 0.07;
    orbit.maxDistance = 125;
    orbit.maxPolarAngle = Math.PI * 0.49;
    const controls = new TransformControls(camera, canvas);
    controls.setSize(0.75);
    const palette = getComputedStyle(el);
    const axisColors = [1, 2, 3].map(n => palette.getPropertyValue("--series-" + n).trim());
    const [xColor, yColor, zColor] = axisColors;
    controls.setColors(xColor, yColor, zColor, palette.getPropertyValue("--text").trim());
    const helper = controls.getHelper();
    world.add(helper);
    const grid = floorGrid();
    world.add(grid);
    const lighting = setupModelLighting(renderer, world, true);
    // This receiver is only part of the editor rendering. Picking and placement use the original meshes.
    const ground = new T.Mesh(new T.PlaneGeometry(24, 24),
      new T.ShadowMaterial({ color: 0x080f1d, opacity: 0.58, depthWrite: false }));
    ground.receiveShadow = true;
    ground.renderOrder = 1;
    world.add(ground);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = false;
    const light = lighting.key;
    light.castShadow = true;
    light.shadow.mapSize.set(1024, 1024);
    light.shadow.bias = -0.0004;
    light.shadow.normalBias = 0.0008;
    light.shadow.radius = 3;
    world.add(light.target);
    const lightDirection = light.position.clone().normalize();
    const axes = new T.AxesHelper(0.16);
    axes.setColors(xColor, yColor, zColor);
    axes.position.z = 0.002;
    world.add(axes);
    type Instance = { root: T.Group; key: string; release?: () => void };
    const instances = new Map<string, Instance>();
    function sceneBounds() {
      const bounds = new T.Box3();
      instances.forEach(({ root }) => bounds.expandByObject(root));
      return bounds;
    }
    function updateShadows() {
      // Frame the shadow map in world units. Reuse it when only the viewing camera moves.
      const bounds = sceneBounds();
      ground.visible = !bounds.isEmpty();
      if (!ground.visible) return;
      const center = bounds.getCenter(light.target.position);
      const radius = Math.max(0.3, bounds.getSize(new T.Vector3()).length() * 0.75);
      light.parent!.worldToLocal(light.position.copy(center)).addScaledVector(lightDirection, radius * 3);
      const shadow = light.shadow.camera;
      Object.assign(shadow, { left: -radius, right: radius, top: radius, bottom: -radius, far: radius * 6 });
      shadow.updateProjectionMatrix();
      renderer.shadowMap.needsUpdate = true;
    }
    // Multiple placements share material textures and GPU buffers. Each keeps its own transform.
    const materialModels = new Map<string, {
      controller: AbortController; readers: number; load: Promise<T.Object3D>; model?: T.Object3D;
    }>();
    function acquireMaterial(url: string) {
      let entry = materialModels.get(url);
      if (!entry) {
        const controller = new AbortController();
        const created = { controller, readers: 0, load: loadAppearance(url, controller.signal, latest.current.cacheBudget), model: undefined as T.Object3D | undefined };
        created.load = created.load.then(model => {
          if (!created.readers) disposeModel(model);
          else created.model = model;
          return model;
        });
        entry = created;
        materialModels.set(url, entry);
      }
      const held = entry;
      held.readers++;
      return { load: held.load, release() {
        if (--held.readers) return;
        materialModels.delete(url);
        held.controller.abort();
        if (held.model) disposeModel(held.model);
      } };
    }
    function removeInstance(inst: Instance) {
      world.remove(inst.root);
      if (inst.release) inst.release();
      else disposeModel(inst.root);
    }
    function issue(id: string, message: string) {
      setIssues(previous => {
        if ((previous[id] || "") === message) return previous;
        const next = { ...previous };
        if (message) next[id] = message; else delete next[id];
        return next;
      });
    }
    let autoFrame = true, frameModel = false, shadowsDirty = true;
    let lastObjects: SceneObject[] | undefined;
    orbit.addEventListener("start", () => { autoFrame = false; });
    let closed = false,
      frame = 0;
    // The editor has no physics loop. Orbiting, model loads and edits request individual frames.
    const render = () => {
      if (!closed && !frame)
        frame = requestAnimationFrame(() => {
          // Synchronous box geometry and asynchronous meshes both use their final placed transforms.
          if (frameModel && autoFrame) cameraView();
          if (shadowsDirty) updateShadows();
          frameModel = shadowsDirty = false;
          frame = 0;
          renderer.render(world, camera);
        });
    };
    function cameraView(overhead = false) {
      const bounds = sceneBounds();
      const center = bounds.isEmpty()
        ? new T.Vector3(0, 0, 0.07)
        : bounds.getCenter(new T.Vector3());
      const size = bounds.isEmpty()
        ? 0.85
        : Math.max(0.32, bounds.getSize(new T.Vector3()).length());
      const direction = overhead
        ? new T.Vector3(0.0001, 0, 1)
        : new T.Vector3(-0.47, -1.19, 0.7).normalize();
      camera.position.copy(center).addScaledVector(direction, size * 1.7 / Math.min(camera.aspect, 1));
      orbit.target.copy(center);
      orbit.update();
      render();
    }
    function setCameraView(overhead = false) {
      // Keep an operator's chosen view while a heavy material model finishes decoding.
      autoFrame = false;
      cameraView(overhead);
    }
    fit.current = () => setCameraView();
    top.current = () => setCameraView(true);
    zoom.current = (inward) => {
      autoFrame = false;
      if (inward) orbit.dollyIn(0.82); else orbit.dollyOut(0.82);
    };
    toggleGrid.current = () => {
      grid.visible = !grid.visible;
      setShowGrid(grid.visible);
      render();
    };
    function navigate(e: KeyboardEvent) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      switch (e.key) {
        case "ArrowLeft": e.shiftKey ? orbit.pan(25, 0) : orbit.rotateLeft(.15); break;
        case "ArrowRight": e.shiftKey ? orbit.pan(-25, 0) : orbit.rotateLeft(-.15); break;
        case "ArrowUp": e.shiftKey ? orbit.pan(0, 25) : orbit.rotateUp(.15); break;
        case "ArrowDown": e.shiftKey ? orbit.pan(0, -25) : orbit.rotateUp(-.15); break;
        case "=": case "+": zoom.current(true); break;
        case "-": zoom.current(false); break;
        case "Home": fit.current(); break;
        default: return;
      }
      autoFrame = false;
      e.preventDefault();
    }
    canvas.addEventListener("keydown", navigate);
    orbit.addEventListener("change", render);
    controls.addEventListener("change", render);
    controls.addEventListener("objectChange", () => { shadowsDirty = true; });
    controls.addEventListener("dragging-changed", (e) => {
      orbit.enabled = !e.value;
    });
    controls.addEventListener("mouseUp", () => {
      const root = controls.object;
      if (!root || latest.current.disabled) return;
      const round = (x: number) => Math.round(x * 1e6) / 1e6;
      latest.current.onTransform(root.name, {
        position_m: root.position.toArray().map(round) as Vec3,
        rotation_deg: [root.rotation.x, root.rotation.y, root.rotation.z].map(
          (x) => round(T.MathUtils.radToDeg(x)),
        ) as Vec3,
        scale: root.scale.toArray().map(round) as Vec3,
      });
    });
    const resize = new ResizeObserver(() => {
      const w = el.clientWidth,
        h = el.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      render();
    });
    resize.observe(el);
    const ray = new T.Raycaster();
    function cast(x: number, y: number) {
      const rect = canvas.getBoundingClientRect();
      ray.setFromCamera(
        new T.Vector2(
          ((x - rect.left) / rect.width) * 2 - 1,
          1 - ((y - rect.top) / rect.height) * 2,
        ),
        camera,
      );
    }
    let start: { x: number; y: number; gizmo: boolean } | undefined;
    function down(e: PointerEvent) {
      start = { x: e.clientX, y: e.clientY, gizmo: controls.axis !== null };
    }
    function up(e: PointerEvent) {
      if (
        !start ||
        e.button !== 0 ||
        start.gizmo ||
        Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4
      )
        return;
      cast(e.clientX, e.clientY);
      const roots = [...instances.values()].map((v) => v.root);
      let obj = ray.intersectObjects(roots, true)[0]?.object as
        T.Object3D | undefined;
      while (obj && !obj.userData.placed) obj = obj.parent ?? undefined;
      latest.current.onSelect(obj?.name || "");
    }
    const dragOver = (e: DragEvent) => {
      if (
        e.dataTransfer?.types.includes("application/x-dozo-asset") &&
        !latest.current.disabled
      ) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }
    };
    const drop = (e: DragEvent) => {
      const id = e.dataTransfer?.getData("application/x-dozo-asset");
      if (!id || latest.current.disabled) return;
      e.preventDefault();
      cast(e.clientX, e.clientY);
      // Prefer a hit surface (e.g. a tabletop) to the floor so stacking works by dropping.
      const hit = ray.intersectObjects(
        [...instances.values()].map((v) => v.root),
        true,
      )[0]?.point;
      const point = hit ?? ray.ray.intersectPlane(floor, new T.Vector3());
      if (point)
        latest.current.onAdd(
          id,
          point.toArray().map((n) => Math.round(n * 1000) / 1000) as Vec3,
        );
    };
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointerup", up);
    el.addEventListener("dragover", dragOver);
    el.addEventListener("drop", drop);
    sync.current = () => {
      const { objects, assets, selected, mode, disabled } = latest.current;
      const remaining = new Set(objects.map((o) => o.id));
      for (const [id, inst] of instances)
        if (!remaining.has(id)) {
          if (controls.object === inst.root) controls.detach();
          removeInstance(inst);
          instances.delete(id);
          issue(id, "");
        }
      if (!instances.size) autoFrame = true;
      for (const object of objects) {
        const definition = assets.find((a) => a.id === object.asset_id);
        if (!definition) continue;
        const binding = latest.current.reconstructed?.[object.id];
        const surface = binding?.asset_id === object.asset_id ? binding : undefined;
        const asset = surface ? { ...definition, color: object.color || surface.color, preview_url: surface.url }
          : object.color ? { ...definition, color: object.color } : definition;
        let inst = instances.get(object.id);
        const key = [
          asset.id,
          asset.color,
          asset.preview_url,
          asset.material_url,
          asset.installed,
          asset.home_joints_rad?.join(","),
        ].join("|");
        if (!inst || inst.key !== key) {
          if (inst) {
            if (controls.object === inst.root) controls.detach();
            removeInstance(inst);
          }
          const root = new T.Group();
          root.name = object.id;
          root.userData.placed = true;
          inst = { root, key };
          instances.set(object.id, inst);
          world.add(root);
          const isCurrent = () => !closed && instances.get(object.id)?.root === root;
          const failed = () => { if (isCurrent()) issue(root.name, "Preview unavailable"); };
          function place(model: T.Object3D) {
            model.traverse(node => {
              if (node instanceof T.Mesh) node.castShadow = true;
            });
            root.add(model);
            frameModel = shadowsDirty = true;
            render();
          }
          function addLegacy(fallbackMessage = "") {
            loadGeometry(asset!, model => {
              if (!isCurrent()) { disposeModel(model); return; }
              place(model);
              issue(root.name, fallbackMessage);
            }, failed);
          }
          if (asset.kind === "usd" && asset.material_url) {
            const held = acquireMaterial(asset.material_url);
            const current = inst;
            current.release = held.release;
            held.load.then(model => {
              if (!isCurrent()) return;
              const placed = model.clone(true);
              // glTF is Y-up, in meters, bottom-centered by the USD exporter. The editor is Z-up.
              placed.rotation.x = Math.PI / 2;
              lighting.enableReflections();
              place(placed);
              const notice = appearanceNotice(model);
              issue(root.name, notice ? notice.label + " · " + notice.detail : "");
            }).catch(() => {
              if (!isCurrent()) return;
              held.release();
              current.release = undefined;
              addLegacy("Geometry only · materials unavailable");
            });
          } else addLegacy();
        }
        if (controls.dragging && controls.object === inst.root) continue;
        inst.root.position.fromArray(object.position_m);
        inst.root.rotation.set(
          ...(object.rotation_deg.map(T.MathUtils.degToRad) as Vec3),
          "ZYX",
        );
        inst.root.scale.fromArray(object.scale);
      }
      const target = instances.get(selected)?.root;
      if (target && !disabled) {
        controls.setMode(mode);
        if (controls.object !== target) controls.attach(target);
      } else if (controls.object) controls.detach();
      canvas.dataset.objects = String(instances.size);
      if (lastObjects !== objects) shadowsDirty = true;
      lastObjects = objects;
      render();
    };
    cameraView();
    sync.current();
    return () => {
      closed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      canvas.removeEventListener("keydown", navigate);
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointerup", up);
      el.removeEventListener("dragover", dragOver);
      el.removeEventListener("drop", drop);
      controls.detach();
      world.remove(helper);
      controls.dispose();
      orbit.dispose();
      for (const inst of instances.values()) removeInstance(inst);
      instances.clear();
      lighting.dispose();
      disposeModel(world);
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      sync.current = () => {};
    };
  }, []);
  useEffect(() => {
    sync.current();
  }, [props.objects, props.assets, props.selected, props.mode, props.disabled, props.reconstructed]);
  const warnings = props.objects.filter(o => issues[o.id]).map(o => o.id + ": " + issues[o.id]);
  return (
    <SceneStage error={error} view={{
      showGrid,
      toggleGrid: () => toggleGrid.current(),
      top: () => top.current(),
      zoom: inward => zoom.current(inward),
      fit: () => fit.current(),
    }}>
      <div ref={host} className="studio-canvas" />
      {!props.objects.length && !error && (
        <p className="studio-dropnote">
          <Icon name="plus" size={17} />
          {showGrid ? "Drop an asset onto the grid" : "Drop an asset into the scene"}
        </p>
      )}
      {(error || warnings.length > 0) && (
        <span className="studio-viewerror" role="status">
          {error || warnings.join(" · ")}
        </span>
      )}
    </SceneStage>
  );
}
