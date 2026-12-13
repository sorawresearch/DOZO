"""Validate a measured registration from firmware coordinates to the mounted RoArm asset frame.

A physical RoArm-M3 reports positions in its firmware base frame (``firmware_base``). A scene places
the robot asset at its URDF world link (``urdf_world``, the asset root). An operator supplies the rigid
transform ``root_from_firmware`` with measured point correspondences split into fit and held-out
groups, and this module checks the transform and its residuals.

Transforms are row-major 4x4 homogeneous matrices stored as nested lists, with translations in
meters. A name ``a_from_b`` maps coordinates expressed in frame b into frame a.

Callers: ``world_capture.validated_capture`` checks a capture's registration; ``world_geometry``,
``world_camera`` and ``world_reference`` place a measured camera with ``registered_camera``;
``reconstruction`` and ``reconstruct_cli`` validate camera poses with ``rigid_transform``.
"""

from itertools import combinations
import math

from dozo.data.integrity import digest_json


# The fixed world_to_base_link joint in the pinned RoArm-M3 URDF. The world
# link is placed at the authored asset origin; MoveIt plans in base_link,
# 0.0701 m above it along +Z.
ROOT_FROM_DRIVER_BASE = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, .0701], [0, 0, 0, 1]]


def compose(left, right):
    """Return the matrix product ``left @ right`` of two nested-list matrices.

    For transforms, ``compose(a_from_b, b_from_c)`` is ``a_from_c``.
    """
    return [[sum(a*b for a, b in zip(row, col)) for col in zip(*right)] for row in left]


def inverse_rigid(matrix):
    """Return ``b_from_a`` for a 4x4 rigid transform ``a_from_b``.

    The input must already be rigid (see ``rigid_transform``); no general matrix inverse is taken.
    """
    # Rotation transposes under inversion. Translation is expressed in the destination axes.
    rt = [list(row) for row in zip(*(row[:3] for row in matrix[:3]))]
    return [[*row, -sum(a*b[3] for a,b in zip(row, matrix[:3]))] for row in rt] + [[0,0,0,1]]


def registered_camera(capture):
    """Return URDF-world-from-color only when the calibration's source frame is known.

    ``capture`` is a record from ``world_capture.validated_capture``. Its ``base_from_color`` maps
    the camera's color optical frame into the robot base. A simulated capture already uses the URDF
    world as its base, so the matrix is returned unchanged. A measured capture uses the firmware base
    and is composed with its ``base_registration``. Returns None when the capture has no extrinsics,
    or when a measured capture has no registration, so callers can report the frame as unknown.
    """
    color = capture.get("base_from_color")
    if color is None:
        return None
    if capture["origin"] == "simulated":
        return color
    registration = capture.get("base_registration")
    if registration is None:
        return None
    return compose(registration["root_from_firmware"], color)


def _vector(value, size):
    # Bool is rejected by the exact type check; NaN and infinity fail the range comparison.
    return isinstance(value, list) and len(value) == size and all(
        type(x) in (float, int) and -1e12 <= x <= 1e12 for x in value)


def rigid_transform(value):
    """Return ``value`` unchanged when it is a proper rigid 4x4 transform.

    Requires finite entries, a last row of ``[0, 0, 0, 1]``, and an orthonormal rotation block with
    determinant +1, each within 1e-5. The translation column is in meters and is only bounded to be
    finite. Raises ValueError otherwise, including for reflections.
    """
    if not isinstance(value, list) or len(value) != 4 or not all(_vector(row, 4) for row in value):
        raise ValueError("Expected a finite 4x4 rigid transform.")
    rotation = [row[:3] for row in value[:3]]
    det = sum(rotation[0][i] * (rotation[1][(i+1)%3]*rotation[2][(i+2)%3] -
                                rotation[1][(i+2)%3]*rotation[2][(i+1)%3]) for i in range(3))
    if (value[-1] != [0,0,0,1] or abs(det-1) > 1e-5 or any(
            abs(sum(a*b for a,b in zip(v,w)) - float(i == j)) > 1e-5
            for i,v in enumerate(rotation) for j,w in enumerate(rotation))):
        raise ValueError("A registration must be a right-handed rigid transform in meters.")
    return value


def _minus(a, b):
    return [x-y for x,y in zip(a,b)]


def _cross(a, b):
    return [a[(i+1)%3]*b[(i+2)%3] - a[(i+2)%3]*b[(i+1)%3] for i in range(3)]


def _check_landmarks(fit, holdout, cfg):
    """Reject landmark sets that cannot pin down a 3D frame.

    Every fit and held-out point must be at least ``min_separation_m`` from every other, and the
    widest fit pair at least ``min_span_m`` apart. Some fit point must lie ``min_depth_m`` or more
    off the line through that pair, and some fit point that far off the plane through the line and
    the point farthest from it. Distances in meters. Raises ValueError when a check fails.
    """
    if any(math.dist(a,b) < cfg["min_separation_m"] for a,b in combinations(fit + holdout, 2)):
        raise ValueError("Use distinct points for registration fit and held-out checks.")
    a, b = max(combinations(fit, 2), key=lambda pair: math.dist(*pair))
    if math.dist(a,b) < cfg["min_span_m"]:
        raise ValueError("The measured registration requires a larger 3D span.")
    axis = _minus(b,a)
    # |axis x (p - a)| is |axis| times the distance from p to the line through a and b.
    normal = max((_cross(axis,_minus(p,a)) for p in fit), key=lambda v: math.hypot(*v))
    length = math.hypot(*normal)
    # Fit points must span three independent directions; even an exact planar
    # fit cannot verify a frame convention away from the calibration plane.
    if (length < math.hypot(*axis)*cfg["min_depth_m"] or
            max(abs(sum(x*y for x,y in zip(_minus(p,a),normal))) / length for p in fit) < cfg["min_depth_m"]):
        raise ValueError("Registration fit landmarks need more three-dimensional coverage.")


def registration_checks(reg, device_id, cfg):
    """Validate one robot instance's firmware-to-asset registration and summarize its evidence.

    ``reg`` must be a ``dozo.roarm.base_registration.v1`` record for ``device_id`` and asset
    ``roarm-m3`` that maps ``firmware_base`` to ``urdf_world``. It holds ``root_from_firmware``
    (a rigid 4x4 transform, meters) and ``fit`` and ``holdout`` lists of
    ``{"firmware_m": [x, y, z], "root_m": [x, y, z]}`` correspondences in meters.

    ``cfg`` is the ``limits.base_registration`` section of ``configs/simulation/worlds.json``: point
    counts per group, the maximum fit and held-out residuals, and the landmark spread distances. The
    largest residual ``|root_from_firmware * firmware_m - root_m|`` of each group must be within its
    limit, and both the firmware and root point sets must pass the spread checks.

    Returns the evidence digest of ``reg``, its source, the maximum residual per group in meters, and
    a copy of ``cfg``. Raises ValueError for any schema, identity, residual or spread failure.
    """
    expected = {"schema","robot_device_id","asset_id","from_frame","to_frame","root_from_firmware","fit","holdout"}
    if (not isinstance(reg, dict) or set(reg) != expected or reg["schema"] != "dozo.roarm.base_registration.v1"
            or reg["robot_device_id"] != device_id or reg["asset_id"] != "roarm-m3"
            or reg["from_frame"] != "firmware_base" or reg["to_frame"] != "urdf_world"):
        raise ValueError("Register the captured RoArm instance from firmware_base to its URDF world in meters.")
    t = rigid_transform(reg["root_from_firmware"])
    maximum = {}
    for group in ("fit","holdout"):
        rows = reg[group]
        if (not isinstance(rows, list) or not cfg["min_"+group+"_points"] <= len(rows) <= cfg["max_points_per_group"]
                or not all(isinstance(r,dict) and set(r)=={"firmware_m","root_m"} and
                           _vector(r["firmware_m"],3) and _vector(r["root_m"],3) for r in rows)):
            raise ValueError("Provide measured firmware and asset-root XYZ correspondences for both registration splits.")
        def residual(row):
            point = [*row["firmware_m"],1]
            predicted = [sum(a*b for a,b in zip(axis, point)) for axis in t[:3]]
            return math.dist(predicted, row["root_m"])
        maximum[group] = max(residual(row) for row in rows)
        if maximum[group] > cfg["max_"+group+"_error_m"]:
            raise ValueError("Measured registration exceeds the " + group + " residual limit.")
    for field in ("firmware_m","root_m"):
        _check_landmarks([r[field] for r in reg["fit"]], [r[field] for r in reg["holdout"]], cfg)
    return {"evidence_sha256":digest_json(reg), "source":"operator_supplied_measured_correspondences",
            "max_error_m":maximum, "limits":dict(cfg)}
