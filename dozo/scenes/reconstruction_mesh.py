"""Resolve snapshot-pinned shapes before native execution, with no client-provided paths."""

import json
import re

from .assets import digest


def geometry(store, scene, object_id):
    pin = scene.get('reconstructed', {}).get(object_id, {})
    identity = pin.get('sha256')
    if not isinstance(identity,str) or not re.fullmatch(r'[a-f0-9]{64}',identity):
        raise FileNotFoundError("This scene object has no reconstructed surface.")
    path = store.base/'reconstruction-meshes'/(identity+'.json')
    mesh = json.loads(path.read_text())
    if digest(mesh) != identity:
        raise ValueError("Reconstructed surface differs from its scene revision.")
    return mesh


def obj_bytes(meshes):
    lines = ['# DOZO calibrated visual hull; Z up, metres.']
    offset = 1
    for identifier, points, faces in meshes:
        lines.append('o '+identifier)
        lines.extend('v '+' '.join(f'{v:.8f}' for v in p) for p in points)
        lines.extend('f '+' '.join(str(i+offset) for i in face) for face in faces)
        offset += len(points)
    return ('\n'.join(lines)+'\n').encode()


def usd_surface(stage, path, shape, scaling, center, color):
    """Create the optical-only USD surface in its parent body's centre-of-mass frame."""
    import numpy as np
    from pxr import UsdGeom, Vt

    surface = UsdGeom.Mesh.Define(stage, path)
    vertices = np.asarray(shape['vertices']) * scaling - center
    quads = np.asarray(shape['faces'], dtype=np.int32)
    surface.CreatePointsAttr(Vt.Vec3fArray.FromNumpy(vertices.astype(np.float32)))
    surface.CreateFaceVertexCountsAttr(Vt.IntArray.FromNumpy(np.full(len(quads), 4, np.int32)))
    surface.CreateFaceVertexIndicesAttr(Vt.IntArray.FromNumpy(quads.ravel()))
    surface.CreateSubdivisionSchemeAttr(UsdGeom.Tokens.none)
    surface.CreateDisplayColorAttr([tuple(color)])
    return surface
