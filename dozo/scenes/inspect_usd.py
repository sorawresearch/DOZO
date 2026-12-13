"""Inspect a complete local USD package; write an editor mesh in Z-up metres."""
import argparse
import json
from pathlib import Path
import struct

import numpy as np
from pxr import Sdf, Usd, UsdGeom, UsdPhysics, UsdUtils


def preview_layers(root):
    """Check composition edges before opening a stage composed from publisher layers.

    Texture and MDL files are intentionally absent. Only verified USD files in
    the temporary package may contribute geometry, including inactive variants.
    """
    files = {p.resolve() for p in root.rglob('*') if p.suffix.lower() in ('.usd', '.usdc', '.usda')}
    for path in files:
        layer = Sdf.Layer.FindOrOpen(str(path))
        if not layer:
            raise ValueError("Unparseable preview USD layer.")
        # Value clips and other asset-valued fields can also name layers. Inspect
        # their *declared* paths without recursively resolving them. Texture/MDL
        # paths may be absent, but they must still be relative to the package.
        for paths in UsdUtils.ExtractExternalReferences(str(path)):
            for asset in paths:
                target = (path.parent / asset).resolve()
                if (Path(asset).is_absolute() or ':' in asset or not target.is_relative_to(root)
                        or (target.suffix.lower() in ('.usd', '.usda', '.usdc') and target not in files)):
                    raise ValueError("An asset reference is outside the verified USD preview package.")
        for ref in layer.GetCompositionAssetDependencies():
            relative = Path(ref)
            if relative.is_absolute() or ':' in ref or (path.parent / relative).resolve() not in files:
                raise ValueError("A preview composition reference is outside the verified USD layer set.")
    return files


def write_glb(path, coords, polygons):
    """Emit one indexed GLB 2.0 mesh, metres, right-handed Y-up, no external resources."""
    positions = np.ascontiguousarray(coords[:, [0, 2, 1]] * [1, 1, -1], dtype='<f4')
    if not np.isfinite(positions).all():
        raise ValueError("Preview coordinates exceed float32 range.")
    groups = []
    for sizes, one_based, reverse in polygons:
        indices = one_based - 1
        # Vectorized fan triangulation matches USD's simple polygon fan. Repeat
        # each polygon's origin (n-2) times and connect each following edge.
        counts = sizes - 2
        starts = np.cumsum(sizes) - sizes
        origins = np.repeat(starts, counts)
        edge = origins + 1 + np.arange(counts.sum()) - np.repeat(np.cumsum(counts) - counts, counts)
        tris = np.column_stack((indices[origins], indices[edge], indices[edge+1]))
        groups.append(tris[:, ::-1] if reverse else tris)
    dtype, component = ('<u2', 5123) if len(coords) <= 65535 else ('<u4', 5125)
    triangles = np.ascontiguousarray(np.concatenate(groups), dtype=dtype)
    xyz, faces = positions.tobytes(), triangles.tobytes()
    data = xyz + faces
    doc = {
        'asset': {'version': '2.0', 'generator': 'DOZO'}, 'scene': 0,
        'scenes': [{'nodes': [0]}], 'nodes': [{'mesh': 0}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1, 'material': 0}]}],
        'materials': [{'doubleSided': True, 'pbrMetallicRoughness': {
            'baseColorFactor': [0.62, 0.66, 0.71, 1], 'metallicFactor': 0, 'roughnessFactor': 0.7}}],
        'buffers': [{'byteLength': len(data)}],
        'bufferViews': [{'buffer': 0, 'byteLength': len(xyz), 'target': 34962},
                        {'buffer': 0, 'byteOffset': len(xyz), 'byteLength': len(faces), 'target': 34963}],
        'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(positions), 'type': 'VEC3',
                       'min': positions.min(axis=0).tolist(), 'max': positions.max(axis=0).tolist()},
                      {'bufferView': 1, 'componentType': component, 'count': int(triangles.size), 'type': 'SCALAR'}],
    }
    header = json.dumps(doc, separators=(',', ':'), allow_nan=False).encode()
    header += b' ' * (-len(header) % 4)
    data += bytes(-len(data) % 4)
    with Path(path).open('wb') as out:
        out.write(struct.pack('<4sII', b'glTF', 2, 28 + len(header) + len(data)))
        out.write(struct.pack('<I4s', len(header), b'JSON'))
        out.write(header)
        out.write(struct.pack('<I4s', len(data), b'BIN\0'))
        out.write(data)


def inspect(root, entrypoint, preview, max_vertices, preview_triangles=None,
            material_plan=False, materials=False, max_texture_edge=1024, omitted_textures=()):
    if (material_plan or materials) and (not preview_triangles or max_texture_edge < 1):
        raise ValueError("Material preview requires a triangle budget and texture edge.")
    root = Path(root).resolve()
    entry = root / entrypoint
    if preview_triangles is not None:
        layers, textures = preview_layers(root), []
    else:
        # Full installation checks all composed references, including non-geometry assets.
        layers, textures, unresolved = UsdUtils.ComputeAllDependencies(str(entry))
        if unresolved:
            raise ValueError("Unresolved USD dependencies: " + ", ".join(map(str, unresolved[:5])))
        for dependency in [layer.realPath for layer in layers] + list(textures):
            if not Path(dependency).resolve().is_relative_to(root):
                raise ValueError("USD references a dependency outside its package: " + str(dependency))
    stage = Usd.Stage.Open(str(entry))
    prim = stage.GetDefaultPrim()
    if not prim:
        raise ValueError("The asset needs a default USD prim for referencing.")
    units = float(UsdGeom.GetStageMetersPerUnit(stage))
    up = str(UsdGeom.GetStageUpAxis(stage))
    if not np.isfinite(units) or units <= 0 or up not in ('Y', 'Z'):
        raise ValueError("The USD stage has unsupported units or up axis.")
    transform = UsdGeom.XformCache(Usd.TimeCode.Default())
    library = None
    material_meshes = []
    if material_plan or materials:
        if __package__:
            from .usd_materials import Materials
        else:
            from usd_materials import Materials
        library = Materials(root)
    vertices, polygons = [], []
    count = rigid_bodies = colliders = faces = triangles = 0
    # SimReady uses instancing. Traverse instance proxies so the preview contains
    # the geometry seen by the renderer, transformed through each instance once.
    for node in Usd.PrimRange(prim, Usd.TraverseInstanceProxies()):
        rigid_bodies += int(node.HasAPI(UsdPhysics.RigidBodyAPI))
        colliders += int(node.HasAPI(UsdPhysics.CollisionAPI))
        if not node.IsA(UsdGeom.Mesh):
            continue
        mesh = UsdGeom.Mesh(node)
        if mesh.ComputeVisibility() == 'invisible' or mesh.ComputePurpose() in ('guide', 'proxy'):
            continue
        points = np.asarray(mesh.GetPointsAttr().Get(), dtype=float)
        if len(points) == 0:
            continue
        if points.ndim != 2 or points.shape[1] != 3 or count + len(points) > max_vertices:
            raise ValueError("Invalid mesh or editor vertex budget exceeded.")
        # Gf matrices multiply row vectors, with translation in row 3.
        matrix = np.asarray(transform.GetLocalToWorldTransform(node))
        world = (points @ matrix[:3, :3] + matrix[3, :3]) * units
        if up == 'Y':
            world = world[:, [0, 2, 1]] * [1, -1, 1]
        if not np.all(np.isfinite(world)):
            raise ValueError("USD mesh contains non-finite coordinates.")
        sizes = np.asarray(mesh.GetFaceVertexCountsAttr().Get(), dtype=int)
        idx = np.asarray(mesh.GetFaceVertexIndicesAttr().Get(), dtype=int)
        if not len(idx) or sizes.min() < 3 or sizes.sum() != len(idx) or idx.min() < 0 or idx.max() >= len(points):
            raise ValueError("Invalid USD face topology.")
        triangles += int(len(idx) - 2 * len(sizes))
        if preview_triangles is not None and triangles > preview_triangles:
            raise ValueError("Preview triangle budget exceeded.")
        reverse = (mesh.GetOrientationAttr().Get() == 'leftHanded') != (np.linalg.det(matrix[:3, :3]) < 0)
        if library:
            bound = library.face_indices(node, len(sizes))
            if materials:
                material_meshes.append((mesh, world, sizes, idx, reverse, matrix, bound))
        vertices.append(world)
        polygons.append((sizes, idx + (count + 1), reverse))
        count += len(points)
        faces += len(sizes)
    if not vertices:
        raise ValueError("The default USD prim has no visible polygon mesh.")
    if material_plan:
        return library.plan()
    coords = np.concatenate(vertices)
    low, high = coords.min(axis=0), coords.max(axis=0)
    base = (low + high) / 2
    base[2] = low[2]
    appearance = {}
    if materials:
        if __package__:
            from .material_glb import MaterialGlb
        else:
            from material_glb import MaterialGlb
        if omitted_textures:
            library.omit_textures(omitted_textures)
        appearance['appearance'] = MaterialGlb(library, max_texture_edge).write(preview, material_meshes, base, up)
    elif preview_triangles is not None:
        write_glb(preview, coords - base, polygons)
    else:
        with Path(preview).open('w') as out:
            out.write('# DOZO editor surface, Z-up, metres, origin at bottom centre\n')
            np.savetxt(out, coords - base, fmt='v %.9g %.9g %.9g')
            for sizes, indices, reverse in polygons:
                offset = 0
                for n in sizes:
                    face = indices[offset:offset+n]
                    if reverse:
                        face = face[::-1]
                    out.write('f ' + ' '.join(map(str, face)) + '\n')
                    offset += n
    return {"up_axis": up, "meters_per_unit": units, "default_prim": str(prim.GetPath()),
            "bounds_zup_m": [low.tolist(), high.tolist()], "size_m": (high-low).tolist(),
            "vertices": count, "faces": faces, "rigid_bodies": rigid_bodies, "colliders": colliders,
            "dependency_layers": len(layers), "dependency_assets": len(textures), **appearance}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(__doc__)
    for name in ('package', 'entrypoint', 'preview', 'metadata'):
        parser.add_argument(name)
    parser.add_argument('max_vertices', type=int)
    parser.add_argument('--preview-triangles', type=int)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--material-plan', action='store_true')
    mode.add_argument('--materials', action='store_true')
    parser.add_argument('--max-texture-edge', type=int, default=1024)
    parser.add_argument('--omitted-textures', type=Path)
    args = parser.parse_args()
    geometry = inspect(args.package, args.entrypoint, args.preview, args.max_vertices, args.preview_triangles,
                       args.material_plan, args.materials, args.max_texture_edge,
                       json.loads(args.omitted_textures.read_text()) if args.omitted_textures else ())
    Path(args.metadata).write_text(json.dumps(geometry, allow_nan=False))
