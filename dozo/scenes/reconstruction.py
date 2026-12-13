"""Carve editable metric objects from independent, rectified camera observations.

Each voxel center is expressed in the capture's registered Z-up frame, in meters.
Fit photos constrain volume. Held-out photos only score the finished geometry.
The editor and native engines render the measured surface and use a registered
editable cuboid for contacts. Both have independent held-out silhouette measurements.

Each view carries ``world_from_color``, the rigid transform from the camera's color optical
frame (x right, y down, z forward) into that registered frame, and rectified pinhole intrinsics
in color pixels. Limits come from ``configs/simulation/reconstruction.json``.

Callers: ``web/scene_reconstruction_api.py`` (``POST /api/scenes/reconstructions``) and the
``fit`` action of ``python -m dozo.scenes.reconstruct_cli``.
"""

import base64
import binascii
from hashlib import sha256
from io import BytesIO
import json
import math
import re

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import ConvexHull

from dozo.core.paths import CONFIG_DIR
from .assets import digest
from .base_registration import rigid_transform
from .store import OBJECT, text_value


def profile():
    """Return the reconstruction limits from ``configs/simulation/reconstruction.json``."""
    return json.loads((CONFIG_DIR / 'simulation/reconstruction.json').read_text())


def _matrix(value, shape, label):
    try:
        matrix = np.asarray(value, dtype=float)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid {label}.") from exc
    if matrix.shape != shape or not np.isfinite(matrix).all():
        raise ValueError(f"Invalid {label} dimensions or non-finite values.")
    return matrix


def _image(encoded, mode, cfg):
    """Decode one base64 PNG and return ``(array, sha256 of the PNG bytes)``.

    ``mode`` is "RGB" for color, "L" for a binary mask, or "depth" for 16-bit raw depth counts.
    Raises ValueError for another format, an animated image or a pixel count over the limit.
    """
    if not isinstance(encoded, str) or len(encoded) > cfg['max_request_bytes']:
        raise ValueError("Supply a base64-encoded PNG.")
    try:
        raw = base64.b64decode(encoded, validate=True)
        with Image.open(BytesIO(raw)) as img:
            if img.format != 'PNG' or img.width * img.height > cfg['max_view_pixels'] or img.n_frames != 1:
                raise ValueError("Image must be one PNG within the configured pixel limit.")
            if mode == 'RGB' and img.mode != 'RGB' or mode == 'L' and img.mode not in ('L', '1'):
                raise ValueError("Use an RGB color image and grayscale binary masks.")
            if mode == 'depth' and img.mode not in ('I;16', 'I;16B', 'I'):
                raise ValueError("Use aligned 16-bit grayscale depth.")
            return np.asarray(img).copy(), sha256(raw).hexdigest()
    except (OSError, binascii.Error, Image.DecompressionBombError) as exc:
        raise ValueError("Invalid encoded PNG.") from exc


def _views(rows, cfg):
    """Validate the bundle's views and return decoded records with depth converted to meters.

    Requires at least two fit views and one held-out view, unique view IDs and images, distinct
    optical centers, and a total pixel count within the profile budget.
    """
    if not isinstance(rows, list) or not 3 <= len(rows) <= cfg['max_views']:
        raise ValueError("Use at least two fitting photos and one independent validation photo.")
    views = []
    ids, hashes, poses = set(), set(), []
    pixels = 0
    for row in rows:
        if not isinstance(row,dict) or not isinstance(row.get('masks',{}),dict):
            raise ValueError("Each camera view needs its own record and optional object mask map.")
        identifier = text_value(row['id'], 96, 'view ID')
        if row['split'] not in ('fit', 'holdout') or identifier in ids:
            raise ValueError("Every view needs a unique ID and a fit or holdout split.")
        rgb, rgb_digest = _image(row['rgb_png'], 'RGB', cfg)
        if rgb_digest in hashes:
            raise ValueError("An image cannot be counted twice.")
        k = _matrix(row['intrinsics'], (3, 3), 'camera intrinsics')
        if min(k[0, 0], k[1, 1]) <= 0 or not np.allclose(k[2], [0, 0, 1]) or k[1, 0] != 0:
            raise ValueError("Rectified pinhole intrinsics in color pixel coordinates are required.")
        pose = np.array(rigid_transform(row['world_from_color']))
        if any(np.linalg.norm(pose[:3, 3] - old) < cfg['min_camera_separation_m'] for old in poses):
            raise ValueError("Each view must have a distinct optical center, including holdouts.")
        pixels += rgb.shape[0] * rgb.shape[1]
        if pixels > cfg['max_total_pixels']:
            raise ValueError("Photo bundle exceeds the total pixel budget.")
        depth = None
        if 'depth_png' in row:
            depth, _ = _image(row['depth_png'], 'depth', cfg)
            unit = row.get('depth_unit_m')
            if depth.shape != rgb.shape[:2] or type(unit) not in (float, int) or not 0 < unit <= 1:
                raise ValueError("Depth needs matching dimensions and a positive meter scale.")
            depth = depth.astype(float) * unit
        ids.add(identifier)
        hashes.add(rgb_digest)
        poses.append(pose[:3, 3])
        views.append(dict(id=identifier, split=row['split'], rgb=rgb, sha256=rgb_digest, k=k,
                          pose=pose, masks=row.get('masks', {}), depth=depth))
    if sum(v['split'] == 'fit' for v in views) < 2 or not any(v['split'] == 'holdout' for v in views):
        raise ValueError("Reserve separate fit and holdout views.")
    return views


def _mask(view, obj, cfg):
    """Return the object's boolean foreground mask in a view.

    An explicit mask from the view wins; otherwise the object's calibrated inclusive RGB range
    segments the color image. An empty or full mask is rejected.
    """
    rgb = view['rgb']
    if obj['id'] in view['masks']:
        mask = _image(view['masks'][obj['id']], 'L', cfg)[0] > 0
    else:
        seg = obj.get('segmentation', {})
        if not isinstance(seg,dict) or not {'rgb_min','rgb_max'} <= seg.keys():
            raise ValueError("Supply a foreground mask in each view or a calibrated RGB range for this object.")
        low = _matrix(seg['rgb_min'], (3,), 'RGB minimum')
        high = _matrix(seg['rgb_max'], (3,), 'RGB maximum')
        if np.any(low < 0) or np.any(high > 255) or np.any(low > high):
            raise ValueError("Segmentation ranges must satisfy 0 <= minimum <= maximum <= 255.")
        mask = np.all((rgb >= low) & (rgb <= high), axis=2)
    if mask.shape != rgb.shape[:2] or not mask.any() or mask.all():
        raise ValueError(f"Missing or invalid foreground mask for {obj['id']} in {view['id']}.")
    return mask


def _project(points, view):
    """Project world points (meters) into a view.

    Returns pixel columns and rows (clipped so they can index the image), the depth along the
    optical axis in meters, and a mask of points in front of the camera and inside the image.
    """
    pose = view['pose']
    camera = (points - pose[:3, 3]) @ pose[:3, :3]
    xyz = camera @ view['k'].T
    valid_z = camera[:, 2] > 1e-6
    pixels = np.rint(xyz[:, :2] / np.where(valid_z, xyz[:, 2], 1)[:, None]).astype(np.int64)
    x, y = pixels.T
    h, w = view['rgb'].shape[:2]
    valid = valid_z & (x >= 0) & (x < w) & (y >= 0) & (y < h)
    return np.clip(x, 0, w - 1), np.clip(y, 0, h - 1), camera[:, 2], valid


def _grid(obj, cfg):
    """Lay voxel centers over the object's search volume ``bounds_m`` at spacing ``voxel_m``.

    Returns integer cell indices, world voxel centers in meters, grid dimensions, the lower
    corner and the spacing. Raises ValueError when the volume or voxel budget is exceeded.
    """
    bounds = _matrix(obj['bounds_m'], (2, 3), 'metric search volume')
    voxel = obj['voxel_m']
    if type(voxel) not in (float, int) or not cfg['min_voxel_m'] <= voxel <= cfg['max_extent_m']:
        raise ValueError("Invalid voxel spacing in meters.")
    extent = bounds[1] - bounds[0]
    if np.any(extent <= voxel) or np.any(extent > cfg['max_extent_m']) or np.any(abs(bounds) > cfg['max_extent_m']):
        raise ValueError("The metric search volume must contain multiple voxel centers on each axis.")
    dims = np.ceil(extent / voxel).astype(int)
    if math.prod(map(int, dims)) > cfg['max_voxels']:
        raise ValueError("Search volume exceeds the configured voxel budget; use coarser spacing.")
    indexes = np.indices(dims, dtype=int).reshape(3, -1).T
    return indexes, bounds[0] + (indexes + 0.5) * voxel, dims, bounds[0], voxel


def _iou(observed, predicted):
    return float(np.count_nonzero(observed & predicted) / max(1, np.count_nonzero(observed | predicted)))


def _heldout(view, mask, occupied, corners, voxel):
    """Score finished geometry against one held-out view.

    ``silhouette_iou`` compares the observed mask with the projected occupied voxels;
    ``editor_proxy_iou`` compares it with the projected cuboid proxy given by ``corners``. With
    aligned depth, ``depth_mae_m`` is the mean absolute difference between the measured depth and
    the nearest projected carved voxel, over observed foreground pixels.
    """
    from PIL import ImageDraw
    x, y, depth, inside = _project(occupied, view)
    predicted = np.zeros(mask.shape, dtype=bool)
    predicted[y[inside], x[inside]] = True
    # Project half a voxel at this image scale. Conservatively rasterize a filled cell around each center.
    radius = min(12, max(1, int(np.ceil(view['k'][0, 0] * voxel / max(0.001, np.median(depth)) / 2))))
    predicted = ndimage.maximum_filter(predicted, size=radius * 2 + 1)
    horizon = ((corners - view['pose'][:3, 3]) @ view['pose'][:3, :3]) @ view['k'].T
    proxy = Image.new('1', (mask.shape[1], mask.shape[0]))
    if (horizon[:, 2] > 1e-6).all():
        uv = np.unique(np.rint(horizon[:, :2] / horizon[:, 2, None]).astype(int), axis=0)
        if len(uv) >= 3 and np.linalg.matrix_rank(uv - uv[0]) == 2:
            polygon = uv[ConvexHull(uv).vertices]
            ImageDraw.Draw(proxy).polygon([tuple(point) for point in polygon.tolist()], fill=1)
    result = dict(view_id=view['id'], rgb_sha256=view['sha256'], silhouette_iou=_iou(mask, predicted),
                  editor_proxy_iou=_iou(mask, np.asarray(proxy)), observed_pixels=int(mask.sum()))
    if view['depth'] is not None:
        surface = np.full(mask.shape, np.inf)
        np.minimum.at(surface, (y[inside], x[inside]), depth[inside])
        surface = ndimage.minimum_filter(surface, size=2 * radius + 1)
        scored = mask & (view['depth'] > 0) & np.isfinite(surface)
        result['depth_samples'] = int(scored.sum())
        result['depth_mae_m'] = float(np.mean(abs(surface[scored] - view['depth'][scored]))) if scored.any() else None
    return result


def _carve(obj, views, cfg):
    """Carve one object from the fit views and score it on the held-out views.

    A voxel survives when it projects inside every fit view and its mask, and, where depth is
    available, lies no more than the depth tolerance plus one voxel in front of the measured
    surface. Components smaller than ``min_component_fraction`` of the largest are dropped.
    The cuboid proxy uses the carved bounds, or robust depth quantiles when at least two fit views
    carry depth, with an optional support plane fixing its bottom. Returns the evidence record and
    ``(occupancy, lower corner, voxel, color)`` for meshing.
    """
    idx, xyz, dims, origin, voxel = _grid(obj, cfg)
    fit = [v for v in views if v['split'] == 'fit']
    center = xyz.mean(axis=0)
    rays = [center - v['pose'][:3, 3] for v in fit]
    if any(np.linalg.norm(ray) < voxel for ray in rays):
        raise ValueError("The optical center cannot coincide with the search volume center.")
    rays = [r / np.linalg.norm(r) for r in rays]
    if max(np.linalg.norm(np.cross(a, b)) for i, a in enumerate(rays) for b in rays[i+1:]) < cfg['min_axis_sine']:
        raise ValueError("Choose fitting views with angular parallax around the object.")
    keep = np.ones(len(idx), dtype=bool)
    for v in fit:
        mask = _mask(v, obj, cfg)
        x, y, z, inside = _project(xyz, v)
        keep &= inside & mask[y, x]
        if v['depth'] is not None:
            measured = v['depth'][y, x]
            keep &= (measured <= 0) | (z >= measured - cfg['depth_tolerance_m'] - voxel)
    if not keep.any():
        raise ValueError(f"No common occupied volume for {obj['id']}; check camera poses, masks and bounds.")
    occupancy = keep.reshape(tuple(dims))
    labels, count = ndimage.label(occupancy)
    sizes = np.bincount(labels.ravel(), minlength=count+1)
    keep &= (sizes[labels.ravel()] >= sizes[1:].max() * cfg['min_component_fraction'])
    cells, points = idx[keep], xyz[keep]
    lower, upper = points.min(axis=0) - voxel / 2, points.max(axis=0) + voxel / 2
    hull_bounds = [lower.tolist(), upper.tolist()]
    observed_surfaces = []
    for v in fit:
        if v['depth'] is None:
            continue
        mask = _mask(v, obj, cfg) & (v['depth'] > 0)
        y, x = np.nonzero(mask)
        depth = v['depth'][y, x]
        optical = (np.column_stack((x, y, np.ones_like(x))) @ np.linalg.inv(v['k']).T) * depth[:,None]
        world = optical @ v['pose'][:3,:3].T + v['pose'][:3,3]
        valid = np.all((world >= lower - voxel) & (world <= upper + voxel), axis=1)
        if valid.any():
            observed_surfaces.append(world[valid])
    # Fit the proxy to *observed* surfaces. Silhouette carving alone produces a conservative outer envelope.
    # Robust quantiles discard mixed foreground/background samples at anti-aliased edges.
    if len(observed_surfaces) >= 2:
        measured = np.concatenate(observed_surfaces)
        quantile = cfg['depth_proxy_tail_fraction']
        depth_lower, depth_upper = np.quantile(measured, [quantile, 1-quantile], axis=0)
        if np.all(depth_upper - depth_lower > voxel):
            lower, upper = depth_lower, depth_upper
    if 'support_z_m' in obj:
        support = obj['support_z_m']
        if type(support) not in (int, float) or not math.isfinite(support) or abs(support - lower[2]) > 2 * voxel:
            raise ValueError("Measured lower surface is inconsistent with the supplied support plane.")
        lower[2] = support
    corners = np.array(np.meshgrid(*zip(lower, upper), indexing='ij')).reshape(3, -1).T
    scores = [_heldout(v, _mask(v, obj, cfg), points, corners, voxel) for v in views if v['split'] == 'holdout']
    # Preserve the conservative shape, including disconnected components; color comes only from fitting images.
    color_views = []
    for v in fit:
        x, y, _, _ = _project(points, v)
        color_views.append(np.median(v['rgb'][y, x], axis=0))
    color = np.median(color_views, axis=0).round().astype(int).tolist()
    touches = [bool(np.any(cells[:, a] == 0) or np.any(cells[:, a] == dims[a]-1)) for a in range(3)]
    if 'support_z_m' in obj and not np.any(cells[:, 2] == dims[2]-1):
        touches[2] = False
    verified = not any(touches) and all(s['silhouette_iou'] >= cfg['min_heldout_iou'] and
                  ('depth_mae_m' not in s or s['depth_mae_m'] is not None and s['depth_mae_m'] <= cfg['max_holdout_depth_mae_m'])
                  for s in scores)
    size = upper-lower
    result = dict(id=obj['id'], asset_id=obj['asset_id'], bounds_m=[lower.tolist(), upper.tolist()],
                  size_m=size.tolist(), hull_bounds_m=hull_bounds, fit_depth_views=len(observed_surfaces), color_rgb=color, occupied_voxels=len(cells), voxel_m=voxel,
                  touches_search_boundary=touches, heldout=scores, heldout_pass=bool(verified),
                  proxy_heldout_pass=bool(verified and all(s['editor_proxy_iou'] >= cfg['min_heldout_iou'] for s in scores)))
    occup = np.zeros(dims, dtype=bool)
    occup[tuple(cells.T)] = True
    return result, (occup, origin, voxel, color)


def _mesh(occ, origin, voxel, cfg):
    """Return world vertices in meters and outward, counterclockwise quad faces of the occupied voxels."""
    # Exposed faces only. Integer lattice indices share each vertex between neighbors.
    vertices, faces = {}, []
    pad = np.pad(occ, 1)
    for axis in range(3):
        for sign in (-1, 1):
            sl = [slice(1, -1)] * 3
            sl[axis] = slice(None, -2) if sign < 0 else slice(2, None)
            exterior = np.argwhere(occ & ~pad[tuple(sl)])
            if len(faces) + len(exterior) > cfg['max_surface_faces']:
                raise ValueError("Surface exceeds face budget; increase voxel spacing.")
            a, b = (axis + 1) % 3, (axis + 2) % 3
            for cell in exterior.tolist():
                cell[axis] += int(sign > 0)
                face = []
                for i, j in ((0,0), (1,0), (1,1), (0,1)):
                    corner = cell.copy()
                    corner[a] += i
                    corner[b] += j
                    key = tuple(corner)
                    face.append(vertices.setdefault(key, len(vertices)))
                faces.append(face if sign > 0 else face[::-1])
    points = (origin + np.asarray(list(vertices)) * voxel).tolist()
    return points, faces


def reconstruct(bundle, assets, cfg=None, *, meshes=None):
    """Return scene draft, immutable evidence manifest, and a metric USDA visual hull.

    ``bundle`` is a ``dozo.reconstruction.photos.v1`` document with a name, a provenance
    ``source``, an ``origin`` ("measured" or "simulated"), the ``objects`` to carve (each with an
    ID, a box or table asset, a search volume and voxel spacing in meters, and masks or an RGB
    range), the ``views``, and optional already registered ``anchors`` copied into the draft.
    ``assets`` maps asset IDs to Scene editor catalog rows. ``cfg`` defaults to ``profile()``.

    Each carved object becomes an axis-aligned cuboid placement whose ``position_m`` is the center
    of its bottom face and whose ``scale`` stretches the asset's ``size_m`` to the measured size.
    When ``meshes`` is a dict, it receives each object's surface mesh in unscaled local asset
    coordinates. The receipt's ``input_sha256`` digests the bundle; ``physical_validation`` stays
    "pending". Raises ValueError for invalid input or when carving finds no common volume, and
    KeyError for a missing required field.
    """
    cfg = cfg or profile()
    if not isinstance(bundle, dict) or bundle.get('schema') != 'dozo.reconstruction.photos.v1':
        raise ValueError("Expected dozo.reconstruction.photos.v1.")
    name = text_value(bundle['name'], 74, 'reconstruction name')
    source = text_value(bundle['source'], 1024, 'capture provenance')
    if bundle['origin'] not in ('measured', 'simulated'):
        raise ValueError("Declare the source as measured or simulated.")
    objects = bundle['objects']
    if not isinstance(objects, list) or not 1 <= len(objects) <= cfg['max_objects']:
        raise ValueError("Invalid number of reconstructed objects.")
    views = _views(bundle['views'], cfg)
    known = bundle.get('anchors', [])
    if not isinstance(known, list) or len(known) > cfg['max_objects']:
        raise ValueError("Invalid registered anchor list.")
    if not all(isinstance(o,dict) and isinstance(o.get('id'),str) for o in [*objects,*known]):
        raise ValueError("Each reconstructed object and registered anchor needs its own object ID.")
    draft = list(known)
    ids = {o['id'] for o in known}
    evidence = []
    layers = ['#usda 1.0', '( defaultPrim = "Reconstruction"\n  metersPerUnit = 1\n  upAxis = "Z" )',
              'def Xform "Reconstruction" {']
    for index, obj in enumerate(objects):
        oid, aid = obj['id'], obj['asset_id']
        if not isinstance(oid, str) or not re.fullmatch(OBJECT, oid) or oid in ids:
            raise ValueError("Use unique scene object identifiers.")
        ids.add(oid)
        if aid not in assets or assets[aid].get('kind') not in ('box', 'table'):
            raise ValueError("Choose a native rigid box or table for the editable physics proxy.")
        data, shape = _carve(obj, views, cfg)
        lo, hi = np.asarray(data['bounds_m'])
        position = (lo+hi)/2
        position[2] = lo[2]
        scales = (hi - lo)/np.asarray(assets[aid]['size_m'])
        objdraft = dict(id=oid, asset_id=aid, position_m=position.tolist(),
                        rotation_deg=[0., 0., 0.], scale=scales.tolist())
        draft.append(objdraft)
        occupied, start, voxel, color = shape
        points, faces = _mesh(occupied, start, voxel, cfg)
        if meshes is not None:
            # Store vertices in unscaled local asset coordinates. Editing, rotating or scaling
            # the object therefore moves the measured surface and its collision proxy together.
            local = (np.asarray(points) - position) / scales
            meshes[oid] = dict(vertices=local.round(8).tolist(), faces=faces, asset_id=aid,
                               color='#%02x%02x%02x'%tuple(color))
        layers.extend([f'    def Mesh "Object_{index}" {{', f'        string displayName = "{oid}"',
            '        uniform token subdivisionScheme = "none"',
            '        point3f[] points = ['+', '.join('('+', '.join(f'{x:.6f}' for x in p)+')' for p in points)+']',
            '        int[] faceVertexCounts = ['+', '.join(['4']*len(faces))+']',
            '        int[] faceVertexIndices = ['+', '.join(str(i) for f in faces for i in f)+']',
            '        color3f[] primvars:displayColor = [('+', '.join(f'{v/255:.6f}' for v in color)+')]','    }'])
        data.update(mesh_vertices=len(points), mesh_faces=len(faces))
        evidence.append(data)
    layers.append('}')
    model = ('\n'.join(layers)+'\n').encode()
    identity = digest(bundle)
    record = dict(schema='dozo.reconstruction.receipt.v1', input_sha256=identity, origin=bundle['origin'], source=source,
                  method='calibrated_silhouette_volume_with_optional_aligned_depth',
                  proxy_type='editable axis-aligned cuboid per object', anchor_ids=[o['id'] for o in known],
                  configuration=cfg, objects=evidence, mesh_sha256=sha256(model).hexdigest(),
                  heldout_pass=all(o['heldout_pass'] for o in evidence), physical_validation='pending',
                  views=[{k:v[k] for k in ('id','split','sha256')} for v in views])
    return {'name':name+' · '+identity[:10], 'objects':draft}, record, model
