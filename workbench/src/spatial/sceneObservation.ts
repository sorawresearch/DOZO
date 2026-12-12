// Geometry describes a calibrated workcell. A device heartbeat may omit any of
// it. Only the publication fields describe the depth capture in this packet.
import { arms, type Monitor } from "../data";
import { configuredDevices } from "../site";

const configuredArms = arms.filter(id => configuredDevices[id]);
export const baseCount = configuredArms.length;

export function calibratedBases(scene: Monitor["scene"]) {
  const ids = scene?.registered_arms;
  return Array.isArray(ids) ? configuredArms.filter(id => ids.includes(id)).length : undefined;
}

export function calibrationLabel(count: number | undefined) {
  if (!baseCount) return "No arms configured";
  return count === undefined ? "—" : count + " / " + baseCount + " calibrated";
}

export function mergeSceneObservation(previous: Monitor["scene"], next: Monitor["scene"]): Monitor["scene"] {
  const {cloud_status: _status, cloud_stamp: _stamp, points: _count, ...geometry} = previous ?? {};
  if (!next) return previous ? geometry : undefined;
  const merged = {...geometry, ...next};
  if (next.table_plane && geometry.table_plane) {
    merged.table_plane = {...geometry.table_plane, ...next.table_plane};
  }
  const oldBases = geometry.robot_extrinsics?.arms;
  const extrinsics = next.robot_extrinsics;
  if (("robot_extrinsics" in next && !extrinsics) || (extrinsics && "arms" in extrinsics && !extrinsics.arms)) return merged;
  const updates = extrinsics?.arms;
  if (!oldBases && !updates) return merged;
  if (!updates && !next.registered_arms) return {...merged, robot_extrinsics:geometry.robot_extrinsics};
  const bases = {...oldBases};
  for (const id of ["arm_A", "arm_B"] as const) {
    const update = updates?.[id];
    if (update !== undefined) bases[id] = update && {...oldBases?.[id], ...update};
    // A supplied registration list is authoritative, including an empty one.
    if (next.registered_arms && !next.registered_arms.includes(id)) delete bases[id];
  }
  return {...merged, robot_extrinsics:{arms:bases}};
}

// The signed-in monitor provider owns one bounded CPU copy. WebGL objects and
// the decoder are released with each scene. A new identity gets a fresh ref.
export type SpatialCloudMemory = {current: {
  position: Float32Array<ArrayBuffer>;
  color?: Float32Array<ArrayBuffer>;
  world: number[][];
  stamp: number;
  receivedMs: number;
} | null};
