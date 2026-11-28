"""Prepare a DOZO photo bundle from the official, extracted TempleSparseRing archive.

Download https://vision.middlebury.edu/mview/data/data/templeSparseRing.zip
and extract it first. This adapter uses only SparseRing images and camera parameters.
It does not read the tight object bounds or laser scan published with the benchmark.
"""

import argparse
import base64
from io import BytesIO
import json
from pathlib import Path

import numpy as np
from PIL import Image


def prepare(directory):
    views = []
    centers, rays, used_centers = [], [], []
    for index, line in enumerate((directory / 'templeSR_par.txt').read_text().splitlines()[1:]):
        if not line.strip():
            continue
        file, *values = line.split()
        numbers = np.asarray(values, dtype=float)
        k = numbers[:9].reshape(3, 3)
        rotation = numbers[9:18].reshape(3, 3)
        translation = numbers[18:]
        transform = np.eye(4)
        transform[:3,:3] = rotation.T
        transform[:3,3] = -rotation.T @ translation
        # Give the optical rig a fixed display pedestal. This translation of all cameras and the
        # estimated volume keeps the native Z=0 floor clear; it is not a measured support plane.
        transform[2,3] += .15
        # Opposite gantry latitudes can produce upside-down repeats of a camera center.
        if any(np.linalg.norm(transform[:3, 3] - old) < .005 for old in used_centers):
            continue
        used_centers.append(transform[:3, 3].copy())
        with Image.open(directory / file) as img:
            size = (img.width // 2, img.height // 2)
            pixels = img.convert('RGB').resize(size, Image.Resampling.LANCZOS)
        stream = BytesIO()
        pixels.save(stream, 'PNG')
        # Pixel centers remain aligned after a half-resolution area resize.
        k[:2] *= .5
        k[:2,2] -= .25
        split = 'holdout' if len(views) % 4 == 3 else 'fit'
        views.append(dict(id=file, split=split, world_from_color=transform.tolist(), intrinsics=k.tolist(),
                          rgb_png=base64.b64encode(stream.getvalue()).decode()))
        if split == 'fit':
            centers.append(transform[:3,3])
            rays.append(transform[:3,2])
    # Broad search volume centered by least-squares intersection of *fit camera axes*.
    # Its size is instrument workspace coverage, independent of the scanned bounding box.
    projections = np.eye(3)[None, :, :] - np.einsum('bi,bj->bij', rays, rays)
    center = np.linalg.solve(projections.sum(0), np.einsum('bij,bj->i', projections, centers))
    obj = dict(id='temple', asset_id='cube', voxel_m=.004, bounds_m=[(center-.12).tolist(), (center+.12).tolist()],
               segmentation=dict(rgb_min=[16,16,16], rgb_max=[255,255,255]))
    return dict(schema='dozo.reconstruction.photos.v1', name='TempleSparseRing photographic reconstruction',
                origin='measured', source='Middlebury Multi-View Stereo benchmark, TempleSparseRing; real gantry photographs and published calibrated optical poses; fixed +0.15 m display translation along Z. https://vision.middlebury.edu/mview/data/',
                objects=[obj], views=views)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    args.output.write_text(json.dumps(prepare(args.directory)))
