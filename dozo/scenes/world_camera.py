"""Project both native simulator renderers into the archived rectified RGB camera frame."""

import math

from .world_geometry import _apply, _rotation, _world


def camera_spec(family, scene):
    """Pin the camera pose in the authored world; color optical axes are right, down, forward."""
    capture = family["capture"]
    if "base_from_color" not in capture or (capture.get("origin") == "measured" and not capture.get("base_registration")):
        return None
    robot = next((obj for obj in scene["objects"] if obj["id"] == family["robot_id"]), None)
    if robot is None:
        raise ValueError("The capture camera requires its bound robot base in the world.")
    from .base_registration import registered_camera
    transform = registered_camera(capture)
    axes = [_apply(_rotation(robot), axis) for axis in zip(*(r[:3] for r in transform[:3]))]
    position = _world(robot, [row[3] for row in transform[:3]])
    world_from_color = [[*axis, p] for axis, p in zip(zip(*axes), position)] + [[0, 0, 0, 1]]
    h, w, _ = capture["rgb"]["shape"]
    return {
        "schema": "dozo.scene.capture_camera.v1", "capture_digest": family["capture_digest"],
        "camera_id": capture["device_id"], "calibration_id": capture["calibration_id"],
        "rgb_size_px": [w, h], "intrinsics": capture["intrinsics"], "world_from_color": world_from_color,
        "projection": "rectified_pinhole", "origin": capture["origin"],
    }


def resized_intrinsics(spec, size):
    """Map pixel centres under full-image resize. K accepts non-square focal lengths and skew."""
    k = spec["intrinsics"]
    sx, sy = [n / d for n, d in zip(size, spec["rgb_size_px"])]
    return [[k[0][0]*sx, k[0][1]*sx, (k[0][2]+0.5)*sx-0.5],
            [0.0, k[1][1]*sy, (k[1][2]+0.5)*sy-0.5], [0.0, 0.0, 1.0]]


class CameraProjection:
    """Render at the optical pose, then sample its rays onto the calibrated pixel grid.

    USD and MuJoCo use a right/up/back camera frame. A square-pixel centred native
    frustum covers the whole requested, potentially off-axis/skewed image. Compute
    the pixel map once, then apply it equally to policy RGB and semantic labels.
    """
    def __init__(self, spec, size):
        import numpy as np

        width, height = size
        k = resized_intrinsics(spec, size)
        matrix = np.asarray(spec["world_from_color"], dtype=np.float64)
        self.eye = matrix[:3, 3]
        self.target = self.eye + matrix[:3, 2]
        self.right = matrix[:3, 0]
        self.up = -matrix[:3, 1]
        cy, cx = (height-1)/2, (width-1)/2
        rows, cols = np.ogrid[:height, :width]
        ray_y = (rows-k[1][2]) / k[1][1]
        ray_x = (cols-k[0][2] - ray_y*k[0][1]) / k[0][0]
        f = min(cx / np.max(abs(ray_x)), cy / np.max(abs(ray_y)))
        self.fovy = math.degrees(2 * math.atan(height/(2*f)))
        if not 0 < self.fovy < 179:
            raise ValueError("The calibrated camera projection exceeds the renderer's valid field of view.")
        x = np.clip(cx+ray_x*f, 0, width-1)
        y = np.clip(cy+ray_y*f, 0, height-1)
        self.nearest = np.rint(y).astype(np.intp), np.rint(x).astype(np.intp)
        self.x0, self.y0 = np.floor(x).astype(np.intp), np.floor(y).astype(np.intp)
        self.x1, self.y1 = np.minimum(self.x0+1, width-1), np.minimum(self.y0+1, height-1)
        self.dx = (x-self.x0).astype(np.float32)[..., None]
        self.dy = (y-self.y0).astype(np.float32)[..., None]

    def rgb(self, pixels):
        import numpy as np
        a = pixels[self.y0, self.x0] * (1-self.dx) + pixels[self.y0, self.x1] * self.dx
        b = pixels[self.y1, self.x0] * (1-self.dx) + pixels[self.y1, self.x1] * self.dx
        return np.rint(a*(1-self.dy) + b*self.dy).astype(np.uint8)

    def labels(self, ids):
        return ids[self.nearest]
