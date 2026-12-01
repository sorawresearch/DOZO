import type { SceneObject, SceneRecord } from "./sceneApi";
import type { Transfer, World } from "./worldTransfer";

type Point = [number, number];
type Cousin = { target_scale?: number[]; target_yaw_deg?: number; target_color?: string };

// A schematic top view in the reference scene's world XY. Footprints use each object's yaw only;
// a tilted object is drawn by its unrotated size. Every card of one family shares one frame,
// so the cube offsets are comparable between worlds.
function footprint(center: number[], size: number[], scale: number[], yawDeg: number): Point[] {
  const [w, h] = [size[0] * scale[0], size[1] * scale[1]];
  const a = (yawDeg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return ([[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]] as Point[]).map(
    ([x, y]) => [center[0] + c * x - s * y, center[1] + s * x + c * y],
  );
}

function cube(scene: SceneRecord, target: SceneObject, world: World): { corners: Point[]; color: string } {
  const cousin = (world.cousin ?? {}) as Cousin;
  const center = world.target_position_m ?? target.position_m.map((v, i) => v + (world.offset_xy_m[i] ?? 0));
  const asset = scene.assets[target.asset_id];
  return {
    corners: footprint(center, asset?.size_m ?? [0.02, 0.02], cousin.target_scale ?? target.scale,
      cousin.target_yaw_deg ?? target.rotation_deg[2]),
    color: cousin.target_color ?? target.color ?? asset?.color ?? "#e9c46a",
  };
}

export function WorldMap({ scene, family, world, width = 168, height = 112 }: {
  scene: SceneRecord; family: Transfer; world: World; width?: number; height?: number;
}) {
  const robot = scene.objects.find((o) => o.id === family.robot_id);
  const target = scene.objects.find((o) => o.id === family.target_id);
  if (!robot || !target) return null;
  const fixtures = scene.objects
    .filter((o) => o.id !== robot.id && o.id !== target.id && scene.assets[o.asset_id])
    .map((o) => ({ id: o.id, corners: footprint(o.position_m, scene.assets[o.asset_id].size_m, o.scale, o.rotation_deg[2]) }));
  // base_from_color maps camera coordinates into the arm base frame; its translation is the camera origin.
  const m = family.capture.base_from_color;
  let camera: Point | null = null;
  if (m?.length === 4 && m.every((row) => row.length === 4 && row.every(Number.isFinite))) {
    const a = (robot.rotation_deg[2] * Math.PI) / 180;
    camera = [robot.position_m[0] + Math.cos(a) * m[0][3] - Math.sin(a) * m[1][3],
      robot.position_m[1] + Math.sin(a) * m[0][3] + Math.cos(a) * m[1][3]];
  }
  const cubes = family.worlds.map((w) => cube(scene, target, w).corners);
  const points: Point[] = [
    ...fixtures.flatMap((f) => f.corners), ...cubes.flat(), [robot.position_m[0], robot.position_m[1]],
    ...(camera ? [camera] : []),
  ];
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const pad = Math.round(height * 0.12);
  const k = Math.min((width - 2 * pad) / Math.max(x1 - x0, 1e-3), (height - 2 * pad) / Math.max(y1 - y0, 1e-3));
  const at = ([x, y]: Point): Point => [width / 2 + (x - (x0 + x1) / 2) * k, height / 2 - (y - (y0 + y1) / 2) * k];
  const poly = (corners: Point[]) => corners.map((p) => at(p).map((v) => v.toFixed(1)).join(",")).join(" ");
  const own = cube(scene, target, world);
  const base = at([robot.position_m[0], robot.position_m[1]]);
  const middle = at([own.corners.reduce((s, p) => s + p[0], 0) / 4, own.corners.reduce((s, p) => s + p[1], 0) / 4]);
  const r = Math.max(5, height * 0.08);
  const lens = camera && at(camera);
  const box = own.corners.map(at), [bx, by] = [box.map((p) => p[0]), box.map((p) => p[1])];
  return (
    <svg className="wt-map" viewBox={`0 0 ${width} ${height}`} role="img"
      aria-label={`Top view of ${world.id}: arm base, ${fixtures.length ? "fixtures, " : ""}${camera ? "camera, " : ""}cube`}>
      {fixtures.map((f) => (
        <polygon key={f.id} points={poly(f.corners)} className={f.id === family.support_id ? "wt-map-support" : "wt-map-fixture"} />
      ))}
      <path d={`M${base[0]} ${base[1]}L${middle[0]} ${middle[1]}`} className="wt-map-reach" />
      {lens && <rect x={lens[0] - 4.5} y={lens[1] - 3} width="9" height="6" rx="1.5" className="wt-map-camera" />}
      <circle cx={base[0]} cy={base[1]} r={r} className="wt-map-robot" />
      <polygon points={poly(own.corners)} fill={own.color} className="wt-map-cube" />
      {!world.accepted && (
        <rect x={Math.min(...bx) - 5} y={Math.min(...by) - 5} width={Math.max(...bx) - Math.min(...bx) + 10}
          height={Math.max(...by) - Math.min(...by) + 10} rx="4" className="wt-map-reject" />
      )}
    </svg>
  );
}
