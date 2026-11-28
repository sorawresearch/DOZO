import { Mesh, Texture, type Object3D } from "three";

/** A glTF can reuse materials, geometry and bitmap sources across multiple primitives. */
export function disposeModel(root: Object3D) {
  const geometries = new Set<Mesh["geometry"]>(), materials = new Set<import("three").Material>();
  const textures = new Set<Texture>(), bitmaps = new Set<ImageBitmap>();
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.geometry) geometries.add(mesh.geometry);
    if (mesh.material)
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) materials.add(m);
  });
  for (const material of materials) {
    for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value);
    material.dispose();
  }
  for (const texture of textures) {
    const image = texture.source.data;
    if (typeof ImageBitmap !== "undefined" && image instanceof ImageBitmap) bitmaps.add(image);
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
  for (const geometry of geometries) geometry.dispose();
}
