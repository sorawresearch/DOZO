import { matchingReading, useDeviceParticipation, useInstanceReadings, type InstanceReading } from "../hardware/DeviceParticipation";
import { armPowerState, currentMonitor, packetVoltage } from "./monitorPresence";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import * as T from "three";
import { useAuth } from "../auth";
import { openSettings } from "../settings/SettingsHost";
import { WorkcellControls } from "./WorkcellControls";
import { SpatialInstances, type InstanceFeed, type LegacyPlacement } from "./spatialInstances";
import { navigation } from "../navigation";
import { deviceMarker } from "./spatialMarkers";
import type { SpatialCloudMemory } from "./sceneObservation";
import { cloudDecoder, updateCloudBuffers } from "./spatialCloud";
import { readStockGeometry } from "./stockGeometry";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { site, siteLabels } from "../site";
import URDFLoader, { URDFRobot } from "urdf-loader";
import { Icon, type IconName } from "../ui";
import { useThemeKey } from "../ui/useThemeKey";
import { arms, joints, type Monitor, type ArmId } from "../data";

const noReadings:InstanceReading[] = [];
const names = [
  "base_link_to_link1",
  "link1_to_link2",
  "link2_to_link3",
  "link3_to_link4",
  "link4_to_link5",
  "link5_to_gripper_link",
];
function matrix(rows: number[][]) {
  return new T.Matrix4().fromArray(rows.flat()).transpose();
}

// Only these observations affect map poses and device labels. The monitor also
// carries advancing frame numbers, timestamps and host metrics on every poll.
function sameTransform(a?: number[][] | null, b?: number[][] | null) {
  return a === b || (!!a && !!b && a.length === b.length &&
    a.every((row, i) => row.length === b[i].length && row.every((n, j) => n === b[i][j])));
}
function sameMapDevices(a: Monitor | null | undefined, b: Monitor | null,
                        oldObservation: Monitor | null | undefined, observation: Monitor | null) {
  if (a === b && oldObservation === observation) return true;
  if (!!a !== !!b || a?.camera.online !== b?.camera.online ||
      !sameTransform(oldObservation?.scene?.T_world_color_optical, observation?.scene?.T_world_color_optical)) return false;
  return arms.every(id => {
    const prev = a?.arms[id], next = b?.arms[id];
    const oldBase = oldObservation?.scene?.robot_extrinsics?.arms?.[id], base = observation?.scene?.robot_extrinsics?.arms?.[id];
    return prev?.online === next?.online && oldBase?.status === base?.status &&
      sameTransform(oldBase?.T_color_optical_urdf_root, base?.T_color_optical_urdf_root) &&
      (!next?.online || (armPowerState(packetVoltage(prev)) === armPowerState(packetVoltage(next)) &&
        joints.every(key => prev?.sample?.[key] === next.sample?.[key]))) &&
      joints.every(key => oldObservation?.arms[id]?.sample?.[key] === observation?.arms[id]?.sample?.[key]);
  });
}

function basePlacement(id: ArmId, scene: Monitor["scene"], allowEstimate: boolean) {
  const world = scene?.T_world_color_optical;
  const base = scene?.robot_extrinsics?.arms?.[id];
  if (world && base?.status === "calibrated" && base.T_color_optical_urdf_root) {
    return { transform: matrix(world).multiply(matrix(base.T_color_optical_urdf_root)), estimated: false };
  }
  if (!allowEstimate) return null;
  const { base_spacing_m, base_center_y_m } = site.spatial_reference;
  // World +X points to image right. Without a table fit the layout uses +Y forward.
  const yaw = world && Math.hypot(world[0][2], world[1][2]) > 1e-6
    ? Math.atan2(world[1][2], world[0][2]) : Math.PI / 2;
  return {
    transform: new T.Matrix4().makeRotationZ(yaw)
      .setPosition((id === "arm_A" ? 1 : -1) * base_spacing_m / 2, base_center_y_m, 0),
    estimated: true,
  };
}

function dispose(root: T.Object3D) {
  root.traverse((node) => {
    const mesh = node as T.Mesh;
    mesh.geometry?.dispose();
    if (mesh.material)
      (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach(
        (m) => {
          (m as T.SpriteMaterial).map?.dispose();
          m.dispose();
        },
      );
  });
}

/** The browser can lose one STL transfer while the camera feed remains healthy.
 * Retry that file alone and wait for its mesh before cloning the two arms. */
async function loadArmGeometry(signal: AbortSignal, scope: string | null, report: (message: string) => void) {
  async function read(path: string): Promise<ArrayBuffer> {
    signal.throwIfAborted();
    const file = path.split("/").pop();
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await readStockGeometry(path,scope,AbortSignal.any([signal, AbortSignal.timeout(site.ui.request_timeout_ms)]));
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 2 || (error instanceof Error && "httpStatus" in error && [401,403,404].includes(Number(error.httpStatus)))) throw Error("Arm geometry unavailable · " + file, { cause: error });
        report("Retrying arm geometry · " + file);
        // A short wait frees the connection for camera traffic. Pending retries issue no
        // new request after the scene has been closed.
        await new Promise((resolve) => setTimeout(resolve, site.ui.monitor_poll_ms * (attempt + 1)));
      }
    }
  }
  const directory = "/workbench/model/";
  const loader = new URDFLoader();
  const stl = new STLLoader();
  const meshes: Promise<void>[] = [];
  loader.workingPath = directory;
  loader.loadMeshCb = (path, _manager, material, attach) => {
    meshes.push(read(path).then((bytes) => attach(new T.Mesh(stl.parse(bytes), material))));
  };
  const source = new TextDecoder().decode(await read(directory + "roarm.urdf"));
  const template = loader.parse(source);
  // URDF parsing enqueues a mesh for each visual. A model with missing links
  // must never be marked ready, even when the other six meshes succeeded.
  const results = await Promise.allSettled(meshes);
  const failure = results.find((result) => result.status === "rejected");
  if (failure || signal.aborted) {
    dispose(template);
    throw failure?.reason ?? signal.reason;
  }
  return template;
}

// A metric XY grid with derivative-based antialiasing. The measured surfaces keep
// their sensor colors; only this reference plane fades out beyond the workcell.
function tableGrid() {
  const material = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: T.DoubleSide,
    uniforms: { ink: { value: new T.Color() } },
    vertexShader: `
      varying vec2 xy;
      void main() {
        xy = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec2 xy;
      uniform vec3 ink;
      float gridLine(vec2 coord) {
        vec2 width = max(fwidth(coord), vec2(0.0001));
        vec2 distance = abs(fract(coord + 0.5) - 0.5) / width;
        // Suppress fine lines at grazing angles rather than producing moiré.
        vec2 strength = (1.0 - smoothstep(vec2(0.0), vec2(0.9), distance))
                      * (1.0 - smoothstep(vec2(0.25), vec2(0.9), width));
        return max(strength.x, strength.y);
      }
      void main() {
        float fine = gridLine(xy / 0.05);
        float major = gridLine(xy / 0.25);
        float fade = 1.0 - smoothstep(0.55, 2.65, length(xy));
        gl_FragColor = vec4(ink, max(fine * 0.24, major * 0.50) * fade);
        #include <colorspace_fragment>
      }`,
  });
  const grid = new T.Mesh(new T.PlaneGeometry(5.4, 5.4), material);
  grid.position.z = -0.013;
  return grid;
}

type View = "first" | "overview" | "camera" | "top";
const views: [View, string, string, IconName | null][] = [
  ["first", "Reset first-person view", "First person", "eye"],
  ["overview", "Center view", "Overview", null],
  ["camera", siteLabels.camera + " optical view", siteLabels.camera, null],
  ["top", "Top down", "Top", null],
];
type SceneLayout = {
  sideRail?: boolean;
  bottomRail?: boolean;
  toolbar?: HTMLElement | null;
  statusbar?: HTMLElement | null;
};

export function Scene({monitor, lastObservation = monitor, cloudMemory, monitorPending, ...layout}: SceneLayout & {
  monitor: Monitor | null; lastObservation?: Monitor | null; cloudMemory?: SpatialCloudMemory; monitorPending: boolean;
}) {
  // WebGL consumes the latest committed packet directly. React controls subscribe only
  // to their displayed values, so new CPU measurements or a heartbeat leave them alone.
  const feed = useRef(monitor);
  const evidence = useRef(lastObservation);
  const localCloud = useRef<SpatialCloudMemory["current"]>(null);
  const observed = useRef(() => {});
  useLayoutEffect(() => {
    feed.current = monitor;
    evidence.current = lastObservation;
    observed.current();
  }, [monitor, lastObservation]);
  const admission = useDeviceParticipation();
  const frame = lastObservation?.scene;
  return <SceneSurface {...layout} feed={feed} evidence={evidence} cloudMemory={cloudMemory ?? localCloud} observed={observed} monitorPending={monitorPending}
    available={!!monitor} hasWorld={!!frame?.T_world_color_optical} registered={frame?.registered_arms?.length}
    canFit={admission.current && admission.included("camera") && !!monitor?.camera.online && monitor?.scene?.cloud_status === "Live"} fittedAt={frame?.fitted_at}
    fitError={frame?.table_plane?.rmse_m} cameraHeight={frame?.table_plane?.camera_height_m} />;
}

const SceneSurface = memo(function SceneSurface({
  feed, evidence, cloudMemory, observed, monitorPending, available, hasWorld, registered, canFit, fittedAt, fitError, cameraHeight,
  sideRail = false, bottomRail = false, toolbar = null, statusbar = null,
}: SceneLayout & {
  feed: RefObject<Monitor | null>; evidence: RefObject<Monitor | null>; cloudMemory: SpatialCloudMemory; observed: RefObject<() => void>; monitorPending: boolean; available: boolean; hasWorld: boolean;
  registered?: number; canFit: boolean; fittedAt?: number; fitError?: number; cameraHeight?: number;
}) {
  const {included, ready, revision, instances} = useDeviceParticipation();
  const reads = useInstanceReadings(instances.length > 0);
  const readings = reads.data?.instances ?? noReadings;
  const delayed = reads.delayed || (!!reads.data && revision !== null && reads.data.revision < revision);
  const newerReadings = reads.data != null && revision != null && reads.data.revision > revision;
  const denied = reads.accessDenied;
  // A newer instance feed can revoke a binding before the admission request finishes.
  // Apply the same effective selection to native overlays, model packages and viewpoint controls.
  const mapIncludes = useMemo(() => {
    if (!denied && !newerReadings) return included;
    const observedById = new Map(readings.map(row => [row.id, row]));
    const excluded = new Set<string>();
    for (const instance of instances) {
      const reading = matchingReading(instance, observedById.get(instance.id));
      if (denied || !reading?.enabled) excluded.add(instance.key);
    }
    return (key:string) => included(key) && !excluded.has(key);
  }, [denied, newerReadings, included, readings, instances]);
  const instanceFeed = useRef<InstanceFeed>({instances, enabled:mapIncludes, readings, delayed});
  useLayoutEffect(() => {
    instanceFeed.current = {instances, enabled:mapIncludes, readings, delayed};
    observed.current();
  }, [instances, mapIncludes, readings, delayed, observed]);
  const selection = useRef({camera:false, arm_A:false, arm_B:false, ready:false, revision:null as number | null});
  const cameraIncluded = mapIncludes("camera"), aIncluded = mapIncludes("arm_A"), bIncluded = mapIncludes("arm_B");
  useLayoutEffect(() => {
    selection.current = {camera:cameraIncluded, arm_A:aIncluded, arm_B:bIncluded, ready, revision};
    observed.current();
  }, [cameraIncluded, aIncluded, bIncluded, ready, revision, observed]);
  const theme = useThemeKey(),
    repaint = useRef(() => {});
  useEffect(() => repaint.current(), [theme]);
  const frameView = useRef<() => void>(() => {}),
    rail = useRef(sideRail),
    footer = useRef(bottomRail);
  rail.current = sideRail;
  footer.current = bottomRail;
  useEffect(() => {
    frameView.current();
  }, [sideRail, bottomRail]);
  const el = useRef<HTMLDivElement>(null),
    pending = useRef(monitorPending),
    reset = useRef<(preset?: View) => void>(() => {}),
    step = useRef<(d: number) => void>(() => {});
  pending.current = monitorPending;
  const [points, setPoints] = useState(true),
    enabled = useRef(true);
  enabled.current = points;
  const [options, setOptions] = useState(false),
    [showRig, setRig] = useState(true),
    [showArms, setArms] = useState(true),
    [estimateBases, setEstimateBases] = useState(true);
  const layers = useRef({ showRig, showArms, estimateBases });
  layers.current = { showRig, showArms, estimateBases };
  useLayoutEffect(() => observed.current(), [points, showRig, showArms, estimateBases, monitorPending, observed]);
  const { status: authStatus, user, workspace, expires, admin, workspaces } = useAuth();
  const viewScope = authStatus === "signed-in" ? JSON.stringify([user,workspace,expires]) : null;
  const canRefit = authStatus === "open" || (authStatus === "signed-in" && (admin ||
    (workspace === "workcell" && workspaces.some(w => w.id === workspace && w.role === "editor"))));
  const [refitNote, setRefitNote] = useState("");
  const [view, setView] = useState<View>("first");
  const [cloudState, setCloudState] = useState<"live" | "last" | "hidden">("hidden");
  const [locked, setLocked] = useState(false);
  const [lookError, setLookError] = useState(false);
  const captureMouse = async () => {
    const canvas = el.current?.querySelector("canvas");
    if (!canvas) return;
    try {
      canvas.focus({ preventScroll: true });
      await canvas.requestPointerLock();
    } catch {
      setLookError(true);
    }
  };
  const previousFit = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      refitNote === "Requested" &&
      fittedAt !== undefined &&
      previousFit.current !== fittedAt
    )
      setRefitNote("Table refitted");
  }, [fittedAt, refitNote]);
  async function refit() {
    const current = currentMonitor(feed.current);
    if (!canFit || !canRefit || !current?.camera.online || current.scene?.cloud_status !== "Live") return;
    previousFit.current = fittedAt;
    try {
      const r = await fetch("/api/table/refit", {
        method: "POST",
        headers: { "X-Workcell-Action": "refit" },
      });
      if (!r.ok) throw Error();
      setRefitNote("Requested");
    } catch {
      setRefitNote("Refit unavailable");
    }
  }
  const [error, setError] = useState(""),
    [count, setCount] = useState(0),
    [modelNotice, setModelNotice] = useState(""),
    [armReadout, setArmReadout] = useState("Waiting for joint feedback");
  useEffect(() => {
    const host = el.current!;
    let renderer: T.WebGLRenderer;
    try {
      renderer = new T.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "low-power",
      });
    } catch {
      setError("WebGL unavailable on this browser");
      return;
    }
    let dirty = true;
    let lastState: Monitor | null | undefined;
    let lastPending: boolean | undefined;
    let lastSelection: typeof selection.current | undefined;
    let lastInstances:InstanceFeed|undefined;
    let lastCloudState = cloudState;
    let lastReadout = "";
    let previousObservation: Monitor | null | undefined;
    let active = true,
      timer: ReturnType<typeof setTimeout> | undefined,
      expiry: ReturnType<typeof setTimeout> | undefined,
      sequence: number | null = null;
    function requestFrame() {
      if (active && !document.hidden && sequence === null) sequence = requestAnimationFrame(draw);
    }
    function invalidate() {
      dirty = true;
      requestFrame();
    }
    const cancel = new AbortController(),
      scene = new T.Scene();
    renderer.setClearColor(0x101719, 0);
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.65));
    renderer.domElement.setAttribute(
      "aria-label",
      "Interactive workcell scene",
    );
    host.appendChild(renderer.domElement);
    const camera = new T.PerspectiveCamera(44, 1, 0.008, 8);
    camera.up.set(0, 0, 1);
    const elCanvas = renderer.domElement;
    let manualView = false, restoring = false,
      selectedView: View = "first";
    const selectView = (next: View) => {
      if (next !== selectedView) {
        selectedView = next;
        setView(next);
      }
    };
    const controls = navigation(elCanvas, camera, () => {
      if (!restoring) {
        manualView = true;
        initialView = false;
        selectView("first");
      }
      invalidate();
      elCanvas.dataset.eye = camera.position
        .toArray()
        .map((n) => n.toFixed(4))
        .join(",");
      elCanvas.dataset.look = camera
        .getWorldDirection(new T.Vector3())
        .toArray()
        .map((n) => n.toFixed(4))
        .join(",");
    }, requestFrame);
    document.addEventListener(
      "pointerlockchange",
      () => {
        setLocked(document.pointerLockElement === elCanvas);
        setLookError(false);
      },
      { signal: cancel.signal },
    );
    document.addEventListener("pointerlockerror", () => setLookError(true), {
      signal: cancel.signal,
    });
    if (document.activeElement === document.body)
      elCanvas.focus({ preventScroll: true });
    let opticalFov = 58,
      fitted = false,
      initialView = true;
    const markNavigation = () => {
      initialView = false;
    };
    for (const event of ["pointerdown", "keydown", "wheel"])
      elCanvas.addEventListener(event, markNavigation, {
        signal: cancel.signal,
      });

    const center = new T.Vector3(0, -0.035, 0.2);
    const bounds = new T.Box3(
      new T.Vector3(-0.3, -0.55, -0.05),
      new T.Vector3(0.3, 0.48, 0.45),
    );
    // Fit all eight corners into the part of the viewport clear of the instrument rail.
    function fittedEye(back: T.Vector3) {
      back.normalize();
      const right = new T.Vector3(0, 0, 1).cross(back).normalize();
      const vertical = back.clone().cross(right);
      const verticalSlope = Math.tan(T.MathUtils.degToRad(44 / 2));
      const horizontalSlope =
        verticalSlope * camera.aspect * (rail.current ? 2 / 3 : 1);
      let distance = 1.25;
      for (const x of [bounds.min.x, bounds.max.x]) {
        for (const y of [bounds.min.y, bounds.max.y]) {
          for (const z of [bounds.min.z, bounds.max.z]) {
            const offset = new T.Vector3(x, y, z).sub(center);
            const clearance = Math.max(
              Math.abs(offset.dot(right)) / horizontalSlope,
              Math.abs(offset.dot(vertical)) /
                (verticalSlope * (footer.current ? 0.68 : 1)),
            );
            distance = Math.max(distance, offset.dot(back) + 1.15 * clearance);
          }
        }
      }
      return center.clone().addScaledVector(back, distance);
    }
    reset.current = (preset = "first") => {
      initialView = preset === "first";
      manualView = false;
      restoring = true;
      selectView(preset);
      const wt = evidence.current?.scene?.T_world_color_optical;
      if (preset === "camera" && wt) {
        const transform = matrix(wt),
          eye = new T.Vector3().setFromMatrixPosition(transform);
        controls.pose(
          eye,
          eye.clone().add(new T.Vector3(0, 0, 1).transformDirection(transform)),
          new T.Vector3(0, -1, 0).transformDirection(transform),
          opticalFov,
        );
      } else if (preset === "top")
        controls.pose(
          new T.Vector3(center.x, center.y, 1.35),
          center,
          new T.Vector3(0, 1, 0),
        );
      else
        controls.pose(
          fittedEye(
            preset === "overview"
              ? new T.Vector3(0.65, -1.085, 0.51)
              : new T.Vector3(0, -1, 0.4),
          ),
          center,
        );
      restoring = false;
    };
    // A camera bookmark holds only the operator's virtual viewpoint. Save on exit
    // so mouse movement never writes to storage at frame rate. Absolute session
    // expiry distinguishes a later sign-in by the same person on the same tab.
    const bookmarkKey = "dozo.spatial.view";
    let validScope = !!viewScope;
    function saveView() {
      if (!validScope) return;
      try {
        if (manualView) sessionStorage.setItem(bookmarkKey, JSON.stringify({scope:viewScope, camera:controls.snapshot()}));
        else sessionStorage.removeItem(bookmarkKey);
      } catch { /* Navigation remains available with browser storage disabled. */ }
    }
    window.addEventListener("pagehide", saveView, {signal:cancel.signal});
    window.addEventListener("dozo:session-changed", () => {
      validScope = false;
      try { sessionStorage.removeItem(bookmarkKey); } catch { /* Storage unavailable. */ }
    }, {signal:cancel.signal});
    if (validScope) {
      try {
        const saved = JSON.parse(sessionStorage.getItem(bookmarkKey) ?? "null");
        if (saved?.scope === viewScope) controls.restore(saved.camera);
      } catch { /* Use the fitted default when the saved view is unreadable. */ }
    }
    step.current = (d) => {
      initialView = false;
      controls.walk(d, 0, 0);
    };
    if (!manualView) reset.current();
    const grid = tableGrid();
    scene.add(grid);
    const frustum = new T.LineBasicMaterial();
    const overlay = document.createElement("div");
    overlay.className = "scene-markers";
    overlay.setAttribute("role", "group");
    overlay.setAttribute("aria-label", "Devices on the spatial map");
    host.append(overlay);
    const registeredInstances = new SpatialInstances(scene,overlay,invalidate);
    const cameraMarker = deviceMarker(overlay, "camera", siteLabels.camera);
    const armMarkers = {
      arm_A: deviceMarker(overlay, "arm_A", siteLabels.arm_A),
      arm_B: deviceMarker(overlay, "arm_B", siteLabels.arm_B),
    };
    // Scene overlays use the same tokens as the page; measured points keep their sensor colors.
    repaint.current = () => {
      const css = getComputedStyle(host),
        tone = (name: string) => css.getPropertyValue(name).trim();
      (grid.material as T.ShaderMaterial).uniforms.ink.value.set(tone("--faint"));
      frustum.color.set(tone("--accent"));
      invalidate();
    };
    scene.add(new T.HemisphereLight(0xe5f2f1, 0x69797d, 1.55));
    const light = new T.DirectionalLight(0xf0f7f4, 2.05);
    light.position.set(1, -1.3, 1.75);
    scene.add(light);
    const optical = new T.Group(),
      rig = new T.Group();
    optical.matrixAutoUpdate = false;
    scene.add(optical);
    optical.add(rig);
    // D455 optical frame uses +Z forward, +X right and +Y down.
    rig.add(new T.AxesHelper(0.06));
    const housing = new T.Mesh(
      new T.BoxGeometry(0.11, 0.023, 0.024),
      new T.MeshStandardMaterial({
        color: 0x88a5aa,
        roughness: 0.58,
        metalness: 0.2,
      }),
    );
    rig.add(housing);
    repaint.current();
    let hasIntrinsics = false, nextCalibrationRead = 0;
    async function readCalibration() {
      if (!selection.current.camera || hasIntrinsics || performance.now() < nextCalibrationRead) return;
      nextCalibrationRead = Infinity;
      try {
        const response = await fetch("/api/calibration", {
          signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(site.ui.request_timeout_ms)]),
        });
        if (!response.ok) return;
        const { color_intrinsics: k, depth_to_color_translation_m: xyz,
          depth_to_color_rotation_column_major: rot } = await response.json();
        if (!active || !selection.current.camera || !k || !(k.fx > 0 && k.fy > 0 && k.width > 0 && k.height > 0)) return;
        const d = 0.095, cx = k.ppx ?? k.cx, cy = k.ppy ?? k.cy;
        const corners = [[0, 0], [k.width, 0], [k.width, k.height], [0, k.height]].map(
          ([u, v]) => new T.Vector3(((u - cx) * d) / k.fx, ((v - cy) * d) / k.fy, d),
        );
        if (corners.some(v => !Number.isFinite(v.x + v.y))) return;
        opticalFov = (2 * Math.atan(k.height / (2 * k.fy)) * 180) / Math.PI;
        if (xyz?.length === 3 && rot?.length === 9) {
          const depth = new T.AxesHelper(0.035);
          depth.matrixAutoUpdate = false;
          depth.matrix.makeBasis(
            new T.Vector3(...rot.slice(0, 3)), new T.Vector3(...rot.slice(3, 6)), new T.Vector3(...rot.slice(6, 9)),
          ).setPosition(...(xyz as [number, number, number]));
          rig.add(depth);
        }
        const points = corners.flatMap((p, i) => [new T.Vector3(), p, p, corners[(i + 1) % 4]]);
        rig.add(new T.LineSegments(new T.BufferGeometry().setFromPoints(points), frustum));
        hasIntrinsics = true;
        invalidate();
      } catch {
        // The next camera poll retries after calibration or connectivity returns.
      } finally {
        nextCalibrationRead = performance.now() + site.ui.calibration_poll_ms;
      }
    }
    const cloud = new T.Points(
      new T.BufferGeometry(),
      new T.PointsMaterial({ vertexColors: true, size: 0.0044 }),
    );
    cloud.visible = false;
    cloud.frustumCulled = false;
    optical.add(cloud);
    let lastStamp: number | null = null;
    let cloudFetched = 0, cameraGeneration = 0, pointCount = 0;
    const decoder = cloudDecoder();
    let appliedCloud: number | null = null, nextCloudRead = 0;
    let cloudReadFailed = false, readingCloud = false;
    let appliedWorld: number[][] | null = null;
    function applyPoints(position: Float32Array<ArrayBuffer>, color?: Float32Array<ArrayBuffer>) {
      const geometry = new T.BufferGeometry();
      geometry.setAttribute("position", new T.BufferAttribute(position, 3));
      if (color) geometry.setAttribute("color", new T.BufferAttribute(color, 3));
      updateCloudBuffers(cloud, geometry);
      geometry.dispose();
      pointCount = position.length / 3;
      setCount(pointCount);
      dirty = true;
    }
    function clearPoints() {
      pointCount = 0;
      appliedCloud = null;
      appliedWorld = null;
      lastStamp = null;
      decoder.close();
      cloud.geometry.dispose();
      cloud.geometry = new T.BufferGeometry();
      setCount(0);
      dirty = true;
    }
    async function fetchCloud() {
      if (!selection.current.camera) return;
      const current = currentMonitor(feed.current);
      if (!document.hidden && layers.current.showRig && current?.camera.online) void readCalibration();
      const generation = cameraGeneration;
      const state = current?.scene, geometryAtCapture = evidence.current?.scene,
        world = geometryAtCapture?.T_world_color_optical,
        stamp = state?.cloud_stamp ?? current?.camera.published_frames ?? 0;
      const waking = state?.cloud_status === "Idle";
      if (!active || document.hidden || readingCloud || !enabled.current || !current?.camera.online ||
          (!waking && (!world || state?.cloud_status !== "Live" || stamp === lastStamp))) return;
      const delay = nextCloudRead - performance.now();
      if (delay > 0) {
        timer ??= setTimeout(() => { timer = undefined; void fetchCloud(); }, Math.ceil(delay));
        return;
      }
      readingCloud = true;
      try {
        const r = await fetch("/api/cloud.ply", {
          method: waking ? "HEAD" : "GET",
          signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(site.ui.request_timeout_ms)]),
          cache: "no-store",
        });
        if (!r.ok) {
          if (r.status === 401 || r.status === 403) {
            cloudMemory.current = null;
            if (active) clearPoints();
          }
          throw new Error("Depth cloud unavailable");
        }
        if (waking || !world) return;
        const buffer = await r.arrayBuffer();
        const usable = () => {
          const latest = currentMonitor(feed.current);
          return active && !document.hidden && enabled.current && selection.current.camera && generation === cameraGeneration &&
            latest?.camera.online && latest.scene?.cloud_status === "Live" &&
            sameTransform(evidence.current?.scene?.T_world_color_optical, world);
        };
        if (!usable()) return;
        const sample = await decoder.read(buffer, appliedCloud);
        if (!usable()) return;
        lastStamp = stamp;
        cloudFetched = performance.now();
        cloudReadFailed = false;
        appliedCloud = sample.id;
        if (!sample.position) {
          if (cloudMemory.current) {
            cloudMemory.current.stamp = stamp;
            cloudMemory.current.receivedMs = cloudFetched;
          }
          return;
        }
        applyPoints(sample.position, sample.color);
        appliedWorld = world;
        const bytes = sample.position.byteLength + (sample.color?.byteLength ?? 0);
        cloudMemory.current = bytes <= site.ui.response_cache_bytes
          ? {position:sample.position, color:sample.color, world, stamp, receivedMs:cloudFetched} : null;
        if (!fitted) {
          // Include the arm layout when framing the observed tabletop.
          const transform = matrix(world),
            pos = new T.BufferAttribute(sample.position, 3),
            x: number[] = [],
            y: number[] = [];
          const point = new T.Vector3();
          for (let i = 0; i < pos.count; i += 12) {
            point.fromBufferAttribute(pos, i).applyMatrix4(transform);
            if (
              Math.abs(point.z) < 0.07 &&
              Math.abs(point.x) < 1.4 &&
              Math.abs(point.y) < 1.4
            ) {
              x.push(point.x);
              y.push(point.y);
            }
          }
          if (x.length > 10) {
            x.sort((a, b) => a - b);
            y.sort((a, b) => a - b);
            const lo = Math.floor(x.length * 0.05),
              hi = Math.floor(x.length * 0.95);
            const bases = arms.flatMap((id) => {
              const base = selection.current[id] && basePlacement(id, geometryAtCapture, layers.current.estimateBases);
              return base ? [new T.Vector3().setFromMatrixPosition(base.transform)] : [];
            });
            bounds.min.x = Math.min(x[lo], ...bases.map((b) => b.x - 0.09));
            bounds.max.x = Math.max(x[hi], ...bases.map((b) => b.x + 0.09));
            bounds.min.y = Math.min(y[lo], ...bases.map((b) => b.y - 0.09));
            bounds.max.y = Math.max(y[hi], ...bases.map((b) => b.y + 0.09));
            bounds.min.z = Math.min(-0.05, ...bases.map((b) => b.z - 0.05));
            bounds.max.z = Math.max(0.45, ...bases.map((b) => b.z + 0.45));
            bounds.getCenter(center);
            fitted = true;
            if (initialView) reset.current();
          }
        }
      } catch {
        cloudReadFailed = true;
      } finally {
        readingCloud = false;
        nextCloudRead = performance.now() + site.ui.monitor_poll_ms;
        if (active) observe();
      }
    }
    const lastPoses: Partial<Record<ArmId, Record<string, number>>> = {};
    const ghost = new T.MeshStandardMaterial({ color: 0x88969a, transparent: true, opacity: 0.38, depthWrite: false });
    const robots: Partial<Record<ArmId, URDFRobot>> = {};
    function showLastPose(robot: URDFRobot, historical: boolean) {
      if (robot.userData.historical === historical) return;
      dirty = true;
      robot.userData.historical = historical;
      robot.traverse(node => {
        if (node instanceof T.Mesh) {
          node.userData.originalMaterial ??= node.material;
          node.material = historical ? ghost : node.userData.originalMaterial;
        }
      });
    }
    let loadingArms = false, nextModelRead = 0;
    async function attachArms() {
      if (loadingArms || performance.now() < nextModelRead) return;
      loadingArms = true;
      setModelNotice("Loading arm geometry…");
      let model: URDFRobot;
      try {
        model = await loadArmGeometry(cancel.signal, viewScope, (message) => { if (active) setModelNotice(message); });
      } catch (error) {
        if (active) {
          setModelNotice(error instanceof Error ? error.message : "Arm geometry unavailable");
          nextModelRead = performance.now() + site.ui.catalog_poll_ms;
        }
        return;
      } finally {
        loadingArms = false;
      }
      if (!active) { dispose(model); return; }
      for (const id of arms) {
        const robot = model.clone();
        Object.values(robot.joints).forEach((j) => (j.ignoreLimits = true));
        scene.add(robot);
        robot.matrixAutoUpdate = false;
        robots[id] = robot;
        dirty = true;
      }
      setModelNotice("");
      if (active) invalidate();
    }
    let viewportWidth = 0, viewportHeight = 0, viewportRail = false, viewportFooter = false;
    frameView.current = () => {
      const w = host.clientWidth,
        h = host.clientHeight;
      if (!w || !h) return;
      const resized = w !== viewportWidth || h !== viewportHeight;
      if (!resized && viewportRail === rail.current && viewportFooter === footer.current) return;
      if (resized) renderer.setSize(w, h);
      viewportWidth = w;
      viewportHeight = h;
      viewportRail = rail.current;
      viewportFooter = footer.current;
      invalidate();
      camera.aspect = w / h;
      if (rail.current || footer.current)
        camera.setViewOffset(
          w,
          h,
          rail.current ? w / 6 : 0,
          footer.current ? h * 0.12 : 0,
          w,
          h,
        );
      else camera.clearViewOffset();
      camera.updateProjectionMatrix();
      if (initialView) reset.current();
    };
    const resize = new ResizeObserver(frameView.current);
    resize.observe(host);
    function visibility(object: T.Object3D, value: boolean) {
      if (object.visible === value) return;
      object.visible = value;
      dirty = true;
    }
    function placement(object: T.Object3D, value: T.Matrix4) {
      if (object.matrix.equals(value)) return;
      object.matrix.copy(value);
      object.matrixWorldNeedsUpdate = true;
      dirty = true;
    }
    function canvasValue(key: string, value: string) {
      if (elCanvas.dataset[key] !== value) elCanvas.dataset[key] = value;
    }
    function syncScene() {
      const packet = feed.current;
      const state = currentMonitor(packet);
      const observation = evidence.current, lastScene = observation?.scene;
      const wt = lastScene?.T_world_color_optical;
      if (previousObservation && !observation) {
        for (const id of arms) delete lastPoses[id];
        cloudMemory.current = null;
      }
      const participating = selection.current;
      const bindings = instanceFeed.current;
      const registeredSlots = new Map(bindings.instances.map(row => [row.key,row]));
      const showCameraMarker = participating.camera && layers.current.showRig && !registeredSlots.has("camera");
      const cameraOnline = participating.camera && !!state?.camera.online;
      if (!cameraOnline && (lastSelection?.camera && lastState?.camera.online)) {
        cameraGeneration++;
        lastStamp = null;
      }
      // A changed calibration invalidates the coordinates of an earlier capture.
      // Omitted fields keep the last placement in the authorized observation.
      if (appliedWorld && !sameTransform(appliedWorld, wt)) {
        clearPoints();
        fitted = false;
      }
      const cached = cloudMemory.current;
      if (cached && lastScene && !sameTransform(cached.world, wt)) cloudMemory.current = null;
      else if (participating.camera && cached && wt && enabled.current && !appliedWorld) {
        applyPoints(cached.position, cached.color);
        appliedWorld = cached.world;
        lastStamp = cameraOnline ? cached.stamp : null;
        cloudFetched = cached.receivedMs;
      }
      const visible = participating.camera && enabled.current && !!wt && pointCount > 0;
      const liveCloud = visible && cameraOnline && lastStamp !== null && !cloudReadFailed && state?.scene?.cloud_status === "Live" &&
        performance.now() - cloudFetched < site.ui.monitor_stale_s * 1000;
      const cloudMode = liveCloud ? "live" : visible ? "last" : "hidden";
      if (
        !dirty && participating === lastSelection && bindings === lastInstances &&
        sameMapDevices(lastState, state, previousObservation, observation) && pending.current === lastPending &&
        lastCloudState === cloudMode &&
        cameraMarker.element.hidden === !showCameraMarker &&
        elCanvas.dataset.armLayer === String(layers.current.showArms) &&
        elCanvas.dataset.estimateBases === String(layers.current.estimateBases)
      ) {
        lastState = state;
        previousObservation = observation;
        return;
      }
      // The camera body is a physical fixture. Connectivity changes its badge;
      // the last authorized extrinsic continues to locate the body in the room.
      visibility(rig, participating.camera && layers.current.showRig && !!wt);
      visibility(housing,!registeredSlots.get("camera")?.package);
      lastInstances = bindings;
      canvasValue("cameraRigVisible", String(rig.visible && !!wt));
      if (cameraMarker.element.hidden === showCameraMarker) cameraMarker.element.hidden = !showCameraMarker;
      canvasValue("armLayer", String(layers.current.showArms));
      canvasValue("estimateBases", String(layers.current.estimateBases));
      lastState = state;
      previousObservation = observation;
      lastPending = pending.current;
      lastSelection = participating;
      visibility(optical, !!wt);
      if (wt) placement(optical, matrix(wt));
      if (lastCloudState !== cloudMode) {
        setCloudState(cloudMode);
        lastCloudState = cloudMode;
        cloud.material.color.setScalar(liveCloud ? 1 : 0.35);
        dirty = true;
      }
      visibility(cloud, visible);
      camera.updateMatrixWorld();
      const unavailable = pending.current && !observation ? "Connecting…" : "Monitor unavailable";
      cameraMarker.update(camera, wt ? new T.Vector3().setFromMatrixPosition(optical.matrix) : null,
        state ? (cameraOnline ? "Online" : "Offline") : unavailable, wt ? (cameraOnline ? "" : "Last known placement") : "Position unknown");
      const visibleIds: ArmId[] = [], estimatedIds: ArmId[] = [], historicalIds: ArmId[] = [];
      let hasFeedback = false;
      const legacy: Partial<Record<string,LegacyPlacement>> = {camera:{transform:wt ? matrix(wt) : null,
        label: state ? (cameraOnline ? "Online" : "Offline") : unavailable, historical:!cameraOnline}};
      for (const id of arms) {
        const robot = robots[id];
        const arm = state?.arms[id];
        const sample = arm?.sample;
        const historical = observation?.arms[id];
        const complete = participating[id] && arm?.online && sample && joints.every(key => Number.isFinite(sample[key]));
        const superseded = complete && historical?.sample && joints.some(k => historical.sample![k] !== sample[k]);
        const measured = complete && !superseded ? sample : null;
        if (measured) {
          lastPoses[id] = measured;
          hasFeedback = true;
        } else {
          const at = historical?.received_at;
          const hasTimestamp = observation && typeof at === "number" && at > 0 && at <= observation.updated_unix_s + 0.001;
          if ((historical?.online || hasTimestamp) && historical?.sample && joints.every(k => Number.isFinite(historical.sample![k]))) {
            lastPoses[id] = historical.sample;
          }
        }
        const pose = lastPoses[id];
        const base = basePlacement(id, lastScene, layers.current.estimateBases);
        const marker = armMarkers[id];
        const registered = registeredSlots.get(id);
        const showMarker = participating[id] && layers.current.showArms && !registered;
        if (marker.element.hidden === showMarker) marker.element.hidden = !showMarker;
        const status = !state ? unavailable : !arm?.online ? "Offline"
          : measured ? armPowerState(packetVoltage(arm)) : superseded ? "Delayed feedback" : "Feedback incomplete";
        const detail = [
          pose && !measured ? "Last pose" : "",
          !base ? "Position unknown" : base.estimated ? "Estimated base" : "",
        ].filter(Boolean).join(" · ");
        marker.update(camera, base ? new T.Vector3().setFromMatrixPosition(base.transform) : null,
          status, detail);
        if (registered) {
          const angles = pose ? Object.fromEntries(names.map((name,i) => [name, i === 5 ? Math.PI-pose.g : pose[joints[i]]])) : null;
          legacy[id] = {transform:basePlacement(id,lastScene,false)?.transform ?? null,label:status,joints:angles,historical:!!pose && !measured};
        }
        if (!robot) continue;
        visibility(robot, !!(participating[id] && layers.current.showArms && pose && base && !registered?.package));
        if (!robot.visible || !pose || !base) continue;
        placement(robot, base.transform);
        showLastPose(robot, !measured);
        if (measured) {
          visibleIds.push(id);
          if (base.estimated) estimatedIds.push(id);
        } else historicalIds.push(id);
        names.forEach((name, i) => {
          const angle = i === 5 ? Math.PI - pose.g : pose[joints[i]];
          if (robot.joints[name].angle !== angle && robot.setJointValue(name, angle)) dirty = true;
        });
      }
      if (registeredInstances.sync(bindings,camera,key => legacy[key] ?? {transform:null}, key =>
        key === "camera" ? layers.current.showRig : key === "arm_A" || key === "arm_B" ? layers.current.showArms : true)) dirty = true;
      for (const id of arms) {
        const bound = registeredSlots.get(id);
        if (bound?.package && registeredInstances.rendered(bound.id)) {
          if (legacy[id]?.historical) historicalIds.push(id);
          else if (legacy[id]?.joints) visibleIds.push(id);
        }
      }
      canvasValue("visibleArms", visibleIds.join(","));
      canvasValue("lastPoseArms", historicalIds.join(","));
      canvasValue("estimatedArms", estimatedIds.join(","));
      let readout = state ? "No live joint feedback" : unavailable;
      if (historicalIds.length) readout = historicalIds.length === 2 ? "Arms A + B · Last poses" : "Arm " + historicalIds[0].slice(-1) + " · Last pose";
      if (!participating.arm_A && !participating.arm_B && participating.ready) readout = "Arms not monitored";
      if (!layers.current.showArms) readout = "Arm models hidden";
      else if (visibleIds.length) {
        const group = visibleIds.length === 2 ? "Arms A + B" : "Arm " + visibleIds[0].slice(-1);
        let placement = visibleIds.length === 2 ? "Calibrated bases" : "Calibrated base";
        if (!wt) placement = "Reference layout";
        else if (estimatedIds.length === visibleIds.length)
          placement = visibleIds.length === 2 ? "Estimated bases" : "Estimated base";
        else if (estimatedIds.length) placement = "Arm " + estimatedIds[0].slice(-1) + " base estimated";
        const power = visibleIds.flatMap(id => {
          const stateLabel = armPowerState(packetVoltage(state?.arms[id]));
          return stateLabel === "Online" ? [] : [id.slice(-1) + ": " + stateLabel];
        });
        readout = [group + (power.length ? " joint feedback" : " live"), placement, ...power].join(" · ");
      } else if (hasFeedback) readout = wt ? "Live joints · Base calibration required" : "Live joints · Table frame unavailable";
      if (lastReadout !== readout) {
        lastReadout = readout;
        setArmReadout(readout);
      }
    }
    function draw() {
      controls.tick();
      syncScene();
      if (dirty) {
        renderer.render(scene, camera);
        dirty = false;
      }
      sequence = null;
      if (controls.moving()) requestFrame();
    }
    function observe() {
      clearTimeout(expiry);
      if (document.hidden) return;
      syncScene();
      if (!robots.arm_A && layers.current.showArms && arms.some(id => selection.current[id] && lastPoses[id] &&
        !instanceFeed.current.instances.some(row => row.key === id && row.package))) void attachArms();
      if (dirty) requestFrame();
      void fetchCloud();
      // The shared monitor publishes device expiry. A depth capture also has its
      // own deadline when the monitor is healthy but no newer geometry arrives.
      const cloudExpiry = cloudFetched + site.ui.monitor_stale_s * 1000 - performance.now();
      if (lastCloudState === "live" && cloudExpiry > 0) expiry = setTimeout(observe, Math.ceil(cloudExpiry));
    }
    observed.current = observe;
    document.addEventListener("visibilitychange", observe, {signal: cancel.signal});
    observe();
    return () => {
      saveView();
      active = false;
      observed.current = () => {};
      clearTimeout(timer);
      clearTimeout(expiry);
      cancel.abort();
      decoder.close();
      if (sequence !== null) cancelAnimationFrame(sequence);
      resize.disconnect();
      controls.dispose();
      for (const robot of Object.values(robots)) showLastPose(robot, false);
      registeredInstances.dispose();
      ghost.dispose();
      overlay.remove();
      dispose(scene);
      frustum.dispose();
      repaint.current = () => {};
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [viewScope, cloudMemory]);
  const solo = new URLSearchParams(location.search).has("panel");
  const missingBases = (registered ?? 0) < arms.length;
  const tools = (
    <div className={"scene-tools" + (toolbar ? "" : " floating")}>
      <div role="group" aria-label="Viewpoint" className="seg view-switch">
        {views.filter(([id]) => id !== "camera" || cameraIncluded).map(([id, title, label, icon]) => (
          <button
            key={id}
            type="button"
            title={title}
            aria-pressed={view === id}
            disabled={id === "camera" && !hasWorld}
            onClick={() => reset.current(id)}
          >
            {icon && <Icon name={icon} size={13} />}
            {label}
          </button>
        ))}
      </div>
      <WorkcellControls />
      <div className="layers-anchor">
        <button
          className="btn scene-layers"
          title="Scene layers and table fit"
          aria-label="Layers"
          aria-expanded={options}
          aria-controls="scene-layers"
          onClick={() => setOptions(!options)}
        >
          <Icon name="layers" size={14} />
          <span className="btn-text">Layers</span>
        </button>
        {options && (
          <div className="scene-options" id="scene-layers" role="group" aria-label="Scene layers">
            <div className="scene-options-head">
              <strong>Scene layers</strong>
              {!solo && (
                <a className="world-popout" href="?panel=scene" target="_blank" rel="noreferrer">
                  <Icon name="external" size={13} />
                  Open spatial window
                </a>
              )}
            </div>
            {(
              [
                [points, setPoints, "Measured surfaces"],
                [showRig, setRig, "Optical frames"],
                [showArms, setArms, "Arm models"],
              ] as const
            ).map(([v, set, label]) => (
              <label key={label} className="layer-row">
                <input type="checkbox" checked={v} onChange={(e) => set(e.target.checked)} />
                {label}
              </label>
            ))}
            {(missingBases || !hasWorld) && (
              <label className="layer-row">
                <input type="checkbox" checked={estimateBases} disabled={!showArms}
                  onChange={(event) => setEstimateBases(event.target.checked)} />
                Show estimated bases
              </label>
            )}
            <button type="button" className="btn sm" onClick={() => { setOptions(false); openSettings("devices"); }}>
              <Icon name="chip" size={13} />Device participation
            </button>
            <dl className="scene-facts">
              <div>
                <dt>Base calibration</dt>
                <dd className="mono">{registered !== undefined ? registered + " / 2 calibrated" : "—"}</dd>
              </div>
              {estimateBases && (missingBases || !hasWorld) && (
                <div>
                  <dt>Estimated spacing</dt>
                  <dd className="mono">{Math.round(site.spatial_reference.base_spacing_m * 1000)} mm</dd>
                </div>
              )}
              <div>
                <dt>Table fit</dt>
                <dd className="mono">{fitError !== undefined ? (fitError * 1000).toFixed(1) + " mm RMSE" : "—"}</dd>
              </div>
              <div>
                <dt>Camera height</dt>
                <dd className="mono">{cameraHeight !== undefined ? cameraHeight.toFixed(3) + " m" : "—"}</dd>
              </div>
            </dl>
            <div className="scene-refit">
              <button
                className="btn sm"
                disabled={!canRefit || !canFit}
                title={!canRefit ? "A workcell editor or platform administrator can refit the table." : undefined}
                onClick={refit}
              >
                <Icon name="retry" size={13} />
                Refit table
              </button>
              <small role="status">
                {refitNote}
                {fittedAt
                  ? (refitNote ? " · " : "") +
                    "Fit " +
                    new Date(fittedAt * 1000).toLocaleTimeString("en-GB")
                  : ""}
              </small>
            </div>
          </div>
        )}
      </div>
    </div>
  );
  const live = cloudState === "live" && points && available;
  const readouts = (
    <div className="scene-readouts">
      <div className="scene-foot">
        <span className={"scene-pill" + (live ? " cloud-live" : "")}>
          <Icon name="points" size={13} />
          {error ||
            (!points
              ? "Cloud hidden"
              : live
                ? count.toLocaleString("en-US") + " points"
                : cloudState !== "hidden" && count ? "Last point cloud · " + count.toLocaleString("en-US") + " points" : "Cloud unavailable")}
        </span>
        <span className={"scene-pill" + (available && missingBases ? " tone-warn" : "")}>
          <Icon name="crosshair" size={13} />
          {modelNotice || armReadout}
        </span>
        <span className="scene-pill grid-scale">
          5 cm grid{fitError !== undefined ? " · table fit " + (fitError * 1000).toFixed(1) + " mm RMSE" : ""}
        </span>
      </div>
      <div className="walk-hint">
        {locked ? (
          <span>
            Move the mouse to look · <kbd className="kbd">Esc</kbd> Release
          </span>
        ) : (
          <>
            <span className="key-hint">
              <kbd className="kbd">WASD</kbd> Move
            </span>
            <span className="key-hint">
              <kbd className="kbd">Q/E</kbd> Height
            </span>
            <span className="drag-hint">Drag to look</span>
            <button className="btn sm mouse-look" onClick={captureMouse}>
              <Icon name="eye" size={14} />
              Mouse look
            </button>
          </>
        )}
        {lookError && (
          <small role="status">Drag to look in this browser.</small>
        )}
        <div className="step-pair">
          <button
            className="btn sm icon-only"
            onClick={() => step.current(0.07)}
            aria-label="Step forward"
            title="Step forward"
          >
            <Icon name="arrow-up" size={14} />
          </button>
          <button
            className="btn sm icon-only"
            onClick={() => step.current(-0.07)}
            aria-label="Step back"
            title="Step back"
          >
            <Icon name="arrow-down" size={14} />
          </button>
        </div>
      </div>
    </div>
  );
  return (
    <div
      className={"stage scene-stage" + (bottomRail ? " scene-with-footer" : "")}
    >
      <div className="canvas" ref={el} />
      {toolbar ? createPortal(tools, toolbar) : tools}
      {statusbar ? createPortal(readouts, statusbar) : readouts}
    </div>
  );
});
