// Registered instances use immutable package geometry and independent observations in metres in the workcell frame.
import * as T from "three";
import { clone as cloneSkeleton } from "three/addons/utils/SkeletonUtils.js";
import type { URDFRobot } from "urdf-loader";
import { readJson } from "../access/api";
import { site } from "../site";
import { deviceMarker } from "./spatialMarkers";
import { disposeModel } from "../studio/modelGeometry";
import { matchingReading, monitoredState, type HardwareInstance, type InstanceReading } from "../hardware/DeviceParticipation";
import { manifestPath, type Manifest } from "../hardware/libraryApi";

export type InstanceFeed = {
  instances:HardwareInstance[];
  enabled: (key:string) => boolean;
  readings:InstanceReading[];
  delayed:boolean;
};
export type LegacyPlacement = {
  transform:T.Matrix4|null; label?:string; joints?:Record<string,number>|null; historical?:boolean;
};
type ModelAsset = {model?:T.Object3D; error?:string; abort:AbortController; retry?:ReturnType<typeof setTimeout>};
type InstanceMesh = {name:string; marker:ReturnType<typeof deviceMarker>; content?:T.Object3D; package?:string; root:T.Group};
const unitScale = new T.Vector3(1,1,1);

function finite(value:unknown, n:number): value is number[] {
  return Array.isArray(value) && value.length === n && value.every(Number.isFinite);
}

export function instanceTransform(instance:HardwareInstance, reading:InstanceReading|undefined) {
  const sample = reading?.sample;
  const pos = sample?.measurements.position_m, rot = sample?.measurements.quaternion_xyzw;
  const pose = sample?.frame === "workcell" && pos?.unit === "m" && rot?.unit === "1" &&
    finite(pos.value,3) && finite(rot.value,4) ? {position_m:pos.value, quaternion_xyzw:rot.value} : null;
  // The public observation endpoint also accepts non-pose sensors. An arbitrary vector is never a world pose.
  for (const p of [pose, instance.placement?.frame === "workcell" ? instance.placement : null]) {
    if (!p || !finite(p.position_m,3) || !finite(p.quaternion_xyzw,4)) continue;
    const q = new T.Quaternion().fromArray(p.quaternion_xyzw);
    if (Math.abs(q.lengthSq() - 1) <= 0.002) return new T.Matrix4().compose(new T.Vector3().fromArray(p.position_m), q.normalize(), unitScale);
  }
  return null;
}

function applyObservedJoints(robot:URDFRobot, reading:InstanceReading|undefined, fallback:LegacyPlacement) {
  let changed = false, complete = true;
  for (const [name,joint] of Object.entries(robot.joints)) {
    // URDFLoader propagates the measured parent position to its mimic joints.
    if (joint.jointType === "fixed" || "mimicJoint" in joint) continue;
    const unit = joint.jointType === "prismatic" ? "m" : ["revolute","continuous"].includes(joint.jointType) ? "rad" : null;
    const channel = reading?.sample?.measurements[name];
    const value = channel?.unit === unit ? channel.value : fallback.joints?.[name];
    if (!unit || typeof value !== "number" || !Number.isFinite(value)) { complete = false; continue; }
    if (joint.jointValue[0] !== value && robot.setJointValue(name,value)) changed = true;
  }
  return {changed, complete};
}

/** One manager belongs to one authorized WebGL scene. Clones share read-only resources but never transforms or joints. */
export class SpatialInstances {
  private nodes = new Map<string,InstanceMesh>();
  private assets = new Map<string,ModelAsset>();

  constructor(private scene:T.Scene, private overlay:HTMLElement, private invalidate:()=>void) {}

  private asset(id:string) {
    const existing = this.assets.get(id);
    if (existing) return existing;
    const asset:ModelAsset = {abort:new AbortController()};
    this.assets.set(id,asset);
    void (async () => {
      try {
        const manifest = await readJson<Manifest>(manifestPath(id), {signal:asset.abort.signal});
        const {loadHardwareModel} = await import("../hardware/packageGeometry");
        asset.abort.signal.throwIfAborted();
        const model = await loadHardwareModel(manifest,asset.abort.signal);
        if (this.assets.get(id) !== asset) { disposeModel(model); return; }
        asset.model = model;
      } catch (error) {
        if (this.assets.get(id) !== asset) return;
        asset.error = error instanceof Error ? error.message : "Model unavailable";
        asset.retry = setTimeout(() => { this.assets.delete(id); this.invalidate(); }, site.ui.catalog_poll_ms);
      }
      this.invalidate();
    })();
    return asset;
  }

  private detach(node:InstanceMesh) {
    // SkeletonUtils gives each animated clone a private skeleton (and potentially a GPU bone texture).
    node.content?.traverse(part => { if (part instanceof T.SkinnedMesh) part.skeleton.dispose(); });
    node.root.clear();
    node.content = undefined;
  }

  private release(asset:ModelAsset) {
    asset.abort.abort();
    clearTimeout(asset.retry);
    if (asset.model) disposeModel(asset.model);
  }

  sync(feed:InstanceFeed, camera:T.PerspectiveCamera, legacy:(key:string)=>LegacyPlacement,
       show:(key:string)=>boolean) {
    let changed = false;
    const admitted = feed.instances.filter(row => feed.enabled(row.key));
    const wanted = new Set<string>(), existing = new Set(admitted.map(row => row.id));
    for (const [id,node] of this.nodes) if (!existing.has(id)) {
      this.detach(node); node.marker.element.remove(); node.root.removeFromParent();
      this.nodes.delete(id); changed = true;
    }
    const readings = new Map(feed.readings.map(row => [row.id,row]));
    for (const instance of admitted) {
      let item = this.nodes.get(instance.id);
      if (!item || item.name !== instance.name) {
        if (item) { this.detach(item); item.marker.element.remove(); item.root.removeFromParent(); }
        const root = new T.Group(); root.matrixAutoUpdate = false; root.visible = false;
        this.scene.add(root);
        item = {name:instance.name, marker:deviceMarker(this.overlay,instance.id,instance.name), root};
        this.nodes.set(instance.id,item);
        changed = true;
      }
      const reading = matchingReading(instance,readings.get(instance.id));
      const fallback = legacy(instance.key);
      const transform = instanceTransform(instance,reading) ?? fallback.transform;
      const state = monitoredState(reading,true,feed.delayed);
      const marker = item.marker.element;
      const hidden = !show(instance.key);
      if (marker.hidden !== hidden) marker.hidden = hidden;
      const packageId = !marker.hidden && transform ? instance.package : null;
      const notes = [];
      if (fallback.label && fallback.label !== state && fallback.label !== "Online")
        notes.push("Workcell feedback: " + fallback.label);
      if (!transform) notes.push("Position unknown");
      else if (fallback.historical || state === "Stale" || (reading?.sample && reading.state !== "fresh")) notes.push("Last observation");
      if (item.package !== (packageId ?? undefined)) {
        this.detach(item); item.package = packageId ?? undefined;
        if (item.root.visible) changed = true;
        item.root.visible = false;
      }
      if (packageId && transform) {
        wanted.add(packageId);
        const asset = this.asset(packageId);
        if (asset.model && !item.content) {
          item.content = cloneSkeleton(asset.model);
          if ("joints" in item.content) {
            // The map projects measured joint positions, including feedback slightly outside the nominal URDF limits.
            for (const joint of Object.values((item.content as URDFRobot).joints)) joint.ignoreLimits = true;
          }
          item.root.add(item.content); changed = true;
        }
        if (asset.error) notes.push("Model unavailable");
        else if (!item.content) notes.push("Loading model");
        if (!item.root.matrix.equals(transform)) {
          item.root.matrix.copy(transform); item.root.matrixWorldNeedsUpdate = true; changed = true;
        }
        let validJoints = true;
        if (item.content && "joints" in item.content) {
          const joints = applyObservedJoints(item.content as URDFRobot,reading,fallback);
          if (joints.changed) changed = true;
          validJoints = joints.complete;
          if (!validJoints) notes.push("Joint feedback incomplete");
        }
        const visible = !!item.content && validJoints;
        if (item.root.visible !== visible) { item.root.visible = visible; changed = true; }
      }
      const position = transform ? new T.Vector3().setFromMatrixPosition(transform) : null;
      item.marker.update(camera,position,state,notes.join(" · "));
      const set = (key:string,value:string) => { if (marker.dataset[key] !== value) marker.dataset[key] = value; };
      set("package",instance.package ?? ""); set("located",String(!!transform));
      set("rendered",String(!!item.content && item.root.visible)); set("stream",instance.key);
    }
    for (const [id,asset] of this.assets) if (!wanted.has(id)) { this.assets.delete(id); this.release(asset); }
    return changed;
  }

  rendered(id:string) { return this.nodes.get(id)?.root.visible ?? false; }

  dispose() {
    // Model clones point into their templates. Remove them before the owner disposes the scene.
    for (const node of this.nodes.values()) { this.detach(node); node.marker.element.remove(); node.root.removeFromParent(); }
    this.nodes.clear();
    for (const asset of this.assets.values()) this.release(asset);
    this.assets.clear();
  }
}
