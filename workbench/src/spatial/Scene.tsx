// The Spatial page's 3D workcell scene (three.js): the table grid, the color camera's optical frame and frustum, the
// depth point cloud, the two RoArm models posed from joint feedback, registered device instances and HTML markers.
// main.tsx lazy-loads it inside WorkcellScene, which supplies the shared monitor packet (/api/monitor on the Onboard
// Computer, through the gateway) and the last authorized observation. The scene itself reads GET /api/calibration
// (camera intrinsics), GET or HEAD /api/cloud.ply (the depth cloud), the stock arm URDF and STL files under
// /workbench/model/, and sends POST /api/table/refit.
//
// Frames: the world frame is the fitted table frame, Z up, in meters. T_world_color_optical places the color
// camera's optical frame (+Z forward, +X right, +Y down) in it; T_color_optical_urdf_root places an arm's URDF root
// in the optical frame. Transforms arrive as row-major 4x4 arrays.
import { matchingReading, useDeviceParticipation, useInstanceReadings, type InstanceReading } from "../hardware/DeviceParticipation";
import { armPowerState, currentMonitor, packetVoltage } from "./monitorPresence";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as T from "three";
import { useAuth } from "../auth";
import { statusHref } from "../hardware/libraryApi";
import { SceneReadouts, SceneTools, type SceneLayout, type View } from "./SceneTools";
import { SpatialInstances, type InstanceFeed, type LegacyPlacement } from "./spatialInstances";
import { navigation } from "../navigation";
import { deviceMarker } from "./spatialMarkers";
import { baseCount, calibratedBases, calibrationLabel, type SpatialCloudMemory } from "./sceneObservation";
import { cloudDecoder, updateCloudBuffers } from "./spatialCloud";
import { readStockGeometry } from "./stockGeometry";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { site, siteLabels } from "../site";
import URDFLoader, { URDFRobot } from "urdf-loader";
import { Icon, Time } from "../ui";
import { arms, joints, type Monitor, type ArmId } from "../data";

// One empty list for every render, so memoized selections keep their identity while no readings exist.
const noReadings:InstanceReading[] = [];
// The RoArm URDF joints in the order of `joints` (b, s, e, t, r, g). The gripper joint is driven as pi - g.
const names = [
  "base_link_to_link1",
  "link1_to_link2",
  "link2_to_link3",
  "link3_to_link4",
  "link4_to_link5",
  "link5_to_gripper_link",
];
// A row-major 4x4 transform from the monitor packet as a three.js matrix, which stores columns.
function matrix(rows: number[][]) {
  return new T.Matrix4().fromArray(rows.flat()).transpose();
}

// Only these observations affect map poses and device labels. The monitor also
// carries advancing frame numbers, timestamps and host metrics on every poll.
function sameTransform(a?: number[][] | null, b?: number[][] | null) {
  return a === b || (!!a && !!b && a.length === b.length &&
    a.every((row, i) => row.length === b[i].length && row.every((n, j) => n === b[i][j])));
}
// Whether the previous and next live packets (a, b) and authorized observations draw the same map: camera presence,
// the camera and base placements, arm power state and joint samples. A redraw is skipped when nothing here changed.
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

// Where an arm's URDF root sits in the world frame. A calibrated base composes T_world_color_optical with the arm's
// T_color_optical_urdf_root. Otherwise, when estimates are allowed, the site's reference layout puts the two bases
// base_spacing_m apart (Arm A on +X) at y = base_center_y_m on the table, both turned to the camera's horizontal view
// direction. Returns null when the base is neither calibrated nor estimated.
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

// Release the GPU geometry, materials and sprite textures under root.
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
 * Retry that file alone and wait for its mesh before cloning the two arms.
 *
 * Each file gets three attempts, each bounded by the site request timeout; 401, 403 and 404 fail at once.
 * `scope` is the signed-in identity that keys the tab's saved copy of the stock files (null reads without saving),
 * and `report` receives retry progress for the arm readout. Resolves to the parsed robot with every mesh attached;
 * rejects with "Arm geometry unavailable · <file>" or the abort reason. */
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

/**
 * The workcell scene, with its tools and readouts placed according to the layout props (see SceneLayout).
 *
 * @param props.monitor The current monitor packet, or null when no fresh packet is available.
 * @param props.lastObservation The last authorized observation, which keeps geometry (table fit, camera pose, base
 *   extrinsics) and last arm samples that a heartbeat omits. Defaults to monitor.
 * @param props.cloudMemory The monitor provider's bounded CPU copy of the last depth cloud, so a remounted scene
 *   redraws it at once. A scene-local ref when absent.
 * @param props.monitorPending Whether the first monitor read is still pending; markers then read "Connecting…".
 */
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
  // A refit needs current participation with the camera included and a live cloud on an online camera.
  return <SceneSurface {...layout} feed={feed} evidence={evidence} cloudMemory={cloudMemory ?? localCloud} observed={observed} monitorPending={monitorPending}
    available={!!monitor} hasWorld={!!frame?.T_world_color_optical} registered={calibratedBases(frame)}
    canFit={admission.current && admission.included("camera") && !!monitor?.camera.online && monitor?.scene?.cloud_status === "Live"} fittedAt={frame?.fitted_at}
    fitError={frame?.table_plane?.rmse_m} cameraHeight={frame?.table_plane?.camera_height_m} />;
}

// The renderer and its React chrome. Memoized on displayed values only: packets reach the renderer through the
// feed and evidence refs and the `observed` callback, never through a re-render.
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
  // Readings from an older participation revision are delayed; readings from a newer one can already exclude a device.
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
  // The rails change the viewport offset, so the renderer reframes whenever they change.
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
  // `options` is the layers menu; outside pointer or focus closes it, and Escape returns focus to its button.
  const [options, setOptions] = useState(false),
    [showRig, setRig] = useState(true),
    [showArms, setArms] = useState(true),
    [estimateBases, setEstimateBases] = useState(true);
  const layerMenu = useRef<HTMLDivElement>(null);
  const layerToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!options) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !layerMenu.current?.contains(event.target)) setOptions(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOptions(false);
      layerToggle.current?.focus({preventScroll:true});
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [options]);
  const layers = useRef({ showRig, showArms, estimateBases });
  layers.current = { showRig, showArms, estimateBases };
  useLayoutEffect(() => observed.current(), [points, showRig, showArms, estimateBases, monitorPending, observed]);
  const { status: authStatus, user, workspace, expires, admin, workspaces } = useAuth();
  // The identity scope of the saved viewpoint and the stock model copies. A change rebuilds the renderer.
  const viewScope = authStatus === "signed-in" ? JSON.stringify([user,workspace,expires]) : null;
  // Mirrors the gateway rule for POST /api/table/refit: a platform administrator or an editor of the workcell workspace
  // (or an installation without sign-in).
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
  // fitted_at (seconds since the epoch) at the moment of the request. A different value afterwards means the
  // Onboard Computer refitted the table.
  const previousFit = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      refitNote === "Requested" &&
      fittedAt !== undefined &&
      previousFit.current !== fittedAt
    )
      setRefitNote("Table refitted");
  }, [fittedAt, refitNote]);
  // POST /api/table/refit with X-Workcell-Action: refit and no body. The Onboard Computer queues the request (202) and
  // fits the table plane from the next live cloud; the new fitted_at then arrives with the monitor packet.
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
  // One renderer per identity scope. Mutable scene state lives in this closure rather than React state; frames are drawn
  // on demand (the dirty flag plus one requestAnimationFrame) and not at all while the document is hidden.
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
    // Cap the pixel ratio to bound fill cost on high-density screens.
    renderer.setPixelRatio(Math.min(devicePixelRatio, 1.65));
    renderer.domElement.setAttribute(
      "aria-label",
      "Interactive workcell scene",
    );
    host.appendChild(renderer.domElement);
    // 44 degree vertical field of view, near plane 8 mm, far plane 8 m, Z up.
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
    // Navigation by the operator (not a preset being restored) makes the view manual. The canvas data attributes expose
    // the pose to the browser fixtures.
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
    // opticalFov: the camera view's vertical field of view in degrees until intrinsics arrive. fitted: the framing box
    // has been fitted to an observed tabletop. initialView: the first-person preset shows and the operator has not
    // navigated since, so a resize or a new fit reframes it.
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

    // The framing target and box in the world frame (meters), until a depth cloud refines them.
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
    // Move to a viewpoint preset. The camera view stands at the optical origin looking along optical +Z with optical
    // -Y up; the top view looks down from 1.35 m; the others are fitted from a viewing direction.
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
    // Registered device instances with their own models; the built-in markers below cover devices without one.
    const registeredInstances = new SpatialInstances(scene,overlay,invalidate);
    const cameraMarker = deviceMarker(overlay, "camera", siteLabels.camera);
    const armMarkers = {
      arm_A: deviceMarker(overlay, "arm_A", siteLabels.arm_A),
      arm_B: deviceMarker(overlay, "arm_B", siteLabels.arm_B),
    };
    // Scene overlays use the same tokens as the page; measured points keep their sensor colors.
    const repaint = () => {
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
    repaint();
    // GET /api/calibration once per scene: the color intrinsics give the camera view's field of view and a frustum drawn
    // 9.5 cm deep; the depth-to-color extrinsic adds the depth sensor's axes. A failed read waits calibration_poll_ms,
    // and nextCalibrationRead = Infinity keeps a second read from starting meanwhile.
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
    // The cloud lives in the optical frame, so its world placement follows T_world_color_optical.
    const cloud = new T.Points(
      new T.BufferGeometry(),
      new T.PointsMaterial({ vertexColors: true, size: 0.0044 }),
    );
    cloud.visible = false;
    cloud.frustumCulled = false;
    optical.add(cloud);
    // lastStamp: the capture stamp (cloud_stamp) of the shown cloud. cloudFetched: performance.now() of the last good read.
    // cameraGeneration: bumped when the camera goes offline, so a read started before cannot apply its result.
    // appliedCloud: the decoder's ID for the shown capture, so an identical republished file is not decoded again.
    // appliedWorld: the transform the shown cloud was captured under.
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
    // Read the depth cloud when a new capture is live, at most once per monitor_poll_ms and one read at a time. While
    // the demand-driven publisher is Idle, a HEAD request renews its lease to wake it. After each await the result
    // must still match the current camera, scene and transform (usable) before it is shown.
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
          // Access loss discards the private measurement, including the provider's copy.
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
        // No positions: the same capture was republished, which confirms it is still fresh.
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
        // Keep a CPU copy for the next mount only when it fits the response cache budget.
        cloudMemory.current = bytes <= site.ui.response_cache_bytes
          ? {position:sample.position, color:sample.color, world, stamp, receivedMs:cloudFetched} : null;
        if (!fitted) {
          // Include the arm layout when framing the observed tabletop.
          const transform = matrix(world),
            pos = new T.BufferAttribute(sample.position, 3),
            x: number[] = [],
            y: number[] = [];
          const point = new T.Vector3();
          // Sample every twelfth point near the table plane (within 7 cm) and within 1.4 m, then frame the 5th to 95th
          // percentile so stray points do not widen the view.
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
    // The last pose drawn for each arm. A pose kept from an earlier sample is drawn with the translucent ghost material.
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
    // Load the stock arm model once and clone it for both arms. A failure waits catalog_poll_ms before another try.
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
    // Resize the canvas and shift the projection so the fitted views stay clear of the rails: w / 6 to the left for a
    // side rail, 12% of the height upward for a bottom rail.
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
    // Bring every object in line with the latest packet, observation, participation and layer choices. Cheap when
    // nothing that affects the drawing changed; otherwise it updates only the objects whose inputs changed.
    function syncScene() {
      const packet = feed.current;
      const state = currentMonitor(packet);
      const observation = evidence.current, lastScene = observation?.scene;
      const wt = lastScene?.T_world_color_optical;
      // Losing the authorized observation (as on access loss) drops the remembered poses and cloud.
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
      // Redraw the provider's cached cloud after a remount, if it was captured under the current transform.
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
      // Live needs a fresh capture on an online camera; otherwise a shown cloud is the last one, drawn dimmed.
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
        // A live sample that disagrees with the observation's retained sample (for example an older reply) shows as
        // delayed feedback; the arm keeps the observation's pose.
        const complete = participating[id] && arm?.online && sample && joints.every(key => Number.isFinite(sample[key]));
        const superseded = complete && historical?.sample && joints.some(k => historical.sample![k] !== sample[k]);
        const measured = complete && !superseded ? sample : null;
        if (measured) {
          lastPoses[id] = measured;
          hasFeedback = true;
        } else {
          const at = historical?.received_at;
          // An offline arm's retained sample counts only when its receive time is no later than its observation.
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
        // A registered instance bound to this arm's slot receives the pose, calibrated placement and label; with a model
        // package it replaces the stock model.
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
      // The arm pill: which arms show, whether their bases are calibrated or estimated, and any power warning.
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
    // Called on every new packet, participation or layer change and on visibility changes: sync, load the arm model if
    // an arm needs it, request a frame when dirty and read the cloud.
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
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [viewScope, cloudMemory]);
  // A detached panel window (?panel=...) does not offer to open another spatial window.
  const solo = new URLSearchParams(location.search).has("panel");
  const missingBases = (registered ?? 0) < baseCount;
  // Estimated bases are offered only while a configured base lacks calibration or the table frame is unknown.
  const canEstimate = baseCount > 0 && (missingBases || !hasWorld);
  const live = cloudState === "live" && points && available;
  return (
    <div className={"stage scene-stage" + (bottomRail ? " scene-with-footer" : "")}>
      <div className="canvas" ref={el} />
      <SceneTools toolbar={toolbar} controls={{
        view, cameraIncluded, hasWorld, reset: id => reset.current(id),
        layerMenu, layerToggle, options, toggleLayers: () => setOptions(!options),
      }}>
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
            {canEstimate && (
              <label className="layer-row">
                <input type="checkbox" checked={estimateBases} disabled={!showArms}
                  onChange={(event) => setEstimateBases(event.target.checked)} />
                Show estimated bases
              </label>
            )}
            <a className="btn sm" href={statusHref()} onClick={() => setOptions(false)}>
              <Icon name="chip" size={13} />Device participation
            </a>
            <dl className="scene-facts">
              <div>
                <dt>Base calibration</dt>
                <dd className="mono">{calibrationLabel(registered)}</dd>
              </div>
              {estimateBases && canEstimate && (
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
                  ? <>{refitNote ? " · " : ""}Fit <Time at={fittedAt} style="time-seconds" /></>
                  : ""}
              </small>
            </div>
          </div>
        )}
      </SceneTools>
      <SceneReadouts statusbar={statusbar} controls={{
        fitError, locked, lookError, captureMouse, step: distance => step.current(distance),
      }}>
        <span className={"scene-pill" + (live ? " cloud-live" : "")}>
          <Icon name="points" size={13} />
          {error ||
            (!points
              ? "Cloud hidden"
              : live
                ? count.toLocaleString("en-US") + " points"
                : cloudState !== "hidden" && count ? "Last point cloud · " + count.toLocaleString("en-US") + " points" : "Cloud unavailable")}
        </span>
        <span className={"scene-pill arm-pill" + (available && missingBases ? " tone-warn" : "")} title={String(modelNotice || armReadout)}>
          <Icon name="crosshair" size={13} />
          <span>{modelNotice || armReadout}</span>
        </span>
      </SceneReadouts>
    </div>
  );
});
