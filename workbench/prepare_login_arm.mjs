// Prepare the sign-in scene's Franka FR3 and Franka Hand: node workbench/prepare_login_arm.mjs FRANKA_GLB OUT_GLB
// FRANKA_GLB is the pinned glTF source for the sign-in arm. It contains the visual meshes of
// frankarobotics/franka_description 7aeeddc449edf8d62b594f9e36a81da53e7796f9 in their link frames, Y up.
// Each part keeps its name, material names and original normals. The simplifier comes with three.js.
// Positions are stored as normalized 16-bit integers and normals as 8-bit (KHR_mesh_quantization).
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { MeshoptSimplifier } from "three/examples/jsm/libs/meshopt_simplifier.module.js";

const SOURCE_SHA256 = "daf8f6aa5fc87b6e0bf9110668f97621942ce42b094ba2545a0a7c6f46ff630c";
// The arm is about 400 px tall on a desktop sign-in page, so 40% of the source triangles suffice.
const KEEP = 0.4;
const [input, output] = process.argv.slice(2);
const file = await readFile(input);
if (createHash("sha256").update(file).digest("hex") !== SOURCE_SHA256) throw Error("Unexpected Franka asset: " + input);
await MeshoptSimplifier.ready;

const jsonLength = file.readUInt32LE(12), source = JSON.parse(file.subarray(20, 20 + jsonLength));
const bin = file.subarray(28 + jsonLength);
const read = (index, Type, width) => {
  const a = source.accessors[index], view = source.bufferViews[a.bufferView];
  return new Type(bin.buffer.slice(bin.byteOffset + (view.byteOffset ?? 0) + (a.byteOffset ?? 0)), 0, a.count * width);
};
const gltf = {
  asset: { version: "2.0", generator: "DOZO sign-in scene preparation", copyright: "FR3 and Franka Hand meshes copyright 2024 Franka Robotics GmbH; franka_description copyright 2023 Franka Robotics GmbH. Apache License 2.0, https://www.apache.org/licenses/LICENSE-2.0. Source: https://github.com/frankarobotics/franka_description/tree/7aeeddc449edf8d62b594f9e36a81da53e7796f9. Simplified and quantized by DOZO." },
  extensionsUsed: ["KHR_mesh_quantization"], extensionsRequired: ["KHR_mesh_quantization"],
  scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: source.materials.map(({ name }) => ({ name })),
  accessors: [], bufferViews: [], buffers: [],
};
const chunks = [];
let length = 0, triangles = 0;
function accessor(array, type, componentType, extra) {
  chunks.push(Buffer.alloc(-length % 4 & 3));
  length += -length % 4 & 3;
  const bufferView = gltf.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: array.byteLength, ...(type === "VEC3" && { byteStride: array.BYTES_PER_ELEMENT * 4 }) }) - 1;
  chunks.push(Buffer.from(array.buffer, array.byteOffset, array.byteLength));
  length += array.byteLength;
  return gltf.accessors.push({ bufferView, componentType, type, count: type === "VEC3" ? array.length / 4 : array.length, ...extra }) - 1;
}
for (const node of source.nodes) {
  const mesh = source.meshes[node.mesh], parts = [];
  for (const prim of mesh.primitives) {
    const position = read(prim.attributes.POSITION, Float32Array, 3), normal = read(prim.attributes.NORMAL, Float32Array, 3);
    const indices = Uint32Array.from(read(prim.indices, Uint16Array, 1));
    const target = Math.min(indices.length, Math.max(48, Math.ceil((indices.length * KEEP) / 3) * 3));
    const [kept] = MeshoptSimplifier.simplify(indices, position, 3, target, 0.012, ["Permissive", "Prune"]);
    if (kept.length) parts.push({ prim, position, normal, kept });
  }
  // One scale per part maps its normalized positions back to metres.
  const scale = Math.max(...parts.flatMap(({ position }) => Array.from(position, Math.abs)));
  const primitives = parts.map(({ prim, position, normal, kept }) => {
    const remap = new Map();
    for (const i of kept) if (!remap.has(i)) remap.set(i, remap.size);
    const p = new Int16Array(remap.size * 4), n = new Int8Array(remap.size * 4), min = [32767, 32767, 32767], max = [-32767, -32767, -32767];
    for (const [from, to] of remap)
      for (let c = 0; c < 3; c++) {
        p[to * 4 + c] = Math.round((position[from * 3 + c] / scale) * 32767);
        n[to * 4 + c] = Math.round(normal[from * 3 + c] * 127);
        min[c] = Math.min(min[c], p[to * 4 + c]);
        max[c] = Math.max(max[c], p[to * 4 + c]);
      }
    triangles += kept.length / 3;
    return {
      attributes: {
        POSITION: accessor(p, "VEC3", 5122, { normalized: true, min: min.map((v) => v / 32767), max: max.map((v) => v / 32767) }),
        NORMAL: accessor(n, "VEC3", 5120, { normalized: true }),
      },
      indices: accessor(Uint16Array.from(kept, (i) => remap.get(i)), "SCALAR", 5123),
      material: prim.material,
    };
  });
  const meshIndex = gltf.meshes.push({ name: mesh.name, primitives }) - 1;
  gltf.scenes[0].nodes.push(gltf.nodes.push({ name: node.name, mesh: meshIndex, scale: [scale, scale, scale] }) - 1);
}
gltf.buffers = [{ byteLength: length }];
const json = Buffer.from(JSON.stringify(gltf));
const jsonChunk = Buffer.concat([json, Buffer.alloc(-json.length % 4 & 3, 32)]);
const binChunk = Buffer.concat([...chunks, Buffer.alloc(-length % 4 & 3)]);
const header = Buffer.alloc(12);
header.write("glTF");
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
const chunkHeader = (size, type) => Buffer.concat([Buffer.from(new Uint32Array([size]).buffer), Buffer.from(type)]);
await writeFile(output, Buffer.concat([header, chunkHeader(jsonChunk.length, "JSON"), jsonChunk, chunkHeader(binChunk.length, "BIN\0"), binChunk]));
console.log(`Wrote ${triangles} triangles in ${length} geometry bytes.`);
