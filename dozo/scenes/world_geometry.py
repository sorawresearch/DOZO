"""Metric preflight of authored tabletop worlds; engine contact is checked by a native rollout."""

from copy import deepcopy
from itertools import product
import math
import random


def _rotation(item):
    # Both authored scene engines use extrinsic XYZ Euler angles in degrees.
    x, y, z = map(math.radians, item["rotation_deg"])
    a, b, c, d, e, f = math.cos(x), math.sin(x), math.cos(y), math.sin(y), math.cos(z), math.sin(z)
    return ((e*c, e*d*b-f*a, e*d*a+f*b), (f*c, f*d*b+e*a, f*d*a-e*b), (-d, c*b, c*a))


def _apply(matrix, point):
    return [sum(a*b for a, b in zip(row, point)) for row in matrix]


def _world(obj, local):
    rotated = _apply(_rotation(obj), local)
    return [a+b for a, b in zip(rotated, obj["position_m"])]


def _local(obj, point):
    delta = [a-b for a, b in zip(point, obj["position_m"])]
    return _apply(zip(*_rotation(obj)), delta)


def _size(scene, obj):
    return [a*b for a, b in zip(scene["assets"][obj["asset_id"]]["size_m"], obj["scale"])]


def _corners(scene, obj):
    x, y, z = _size(scene, obj)
    return [_world(obj, p) for p in product((-x/2, x/2), (-y/2, y/2), (0, z))]


def role_objects(scene, roles):
    items = {obj["id"]: obj for obj in scene["objects"]}
    required = {"target_id": "box", "robot_id": "robot", "support_id": "table"}
    objects = {}
    for role, kind in required.items():
        key = roles[role]
        if role == "support_id" and key == "@ground":
            objects[role] = None
            continue
        item = items.get(key) if isinstance(key, str) else None
        if item is None or scene["assets"][item["asset_id"]]["kind"] != kind:
            raise ValueError(f"Select an authored {kind} object for {role}.")
        objects[role] = item
    return objects


def surface_match(scene, roles, capture, tolerance):
    if "target_color_xyz_m" not in capture:
        return {"status": "linked_only", "source": "operator_registered_scene"}
    if capture["origin"] == "measured" and not capture.get("base_registration"):
        return {"status": "unregistered_base", "source": "firmware_base_to_asset_registration_required"}
    from .base_registration import registered_camera
    point = [*capture["target_color_xyz_m"], 1]
    base = _apply(capture["base_from_color"][:3], point)
    camera = registered_camera(capture)[:3]
    root = _apply(camera, point)
    world = _world(roles["robot_id"], root)
    target = roles["target_id"]
    half = [v/2 for v in _size(scene, target)]

    def centred(position):
        x, y, z = _local(target, position)
        return x, y, z - half[2]

    p, eye = centred(world), centred(_world(roles["robot_id"], [row[3] for row in camera]))
    # Depth observes only the faces turned to the camera. The nearest face of the whole box would
    # also pass a point that lies inside the object or behind it.
    faces = [math.hypot(half[i] - p[i]*math.copysign(1, eye[i]),
                        *(max(abs(p[j]) - half[j], 0) for j in range(3) if j != i))
             for i in range(3) if abs(eye[i]) > half[i]]
    if not faces:
        raise ValueError("The camera pose lies inside the target object.")
    error = min(faces)
    status = capture["origin"] + "_surface_match" if error <= tolerance else "surface_mismatch"
    result = {"status": status, "source": "operator_annotated_visible_surface",
              "base_xyz_m": base, "world_xyz_m": world, "surface_error_m": error,
              "tolerance_m": tolerance, "target_id": target["id"]}
    if capture.get("base_registration"):
        result["asset_root_xyz_m"] = root
    return result


def placements(scene, target_id, offset, cousin=None):
    objects = deepcopy(scene["objects"])
    target = next(o for o in objects if o["id"] == target_id)
    for i, delta in enumerate(offset):
        target["position_m"][i] += delta
    if cousin:
        target["scale"] = list(cousin["target_scale"])
        target["rotation_deg"][2] = cousin["target_yaw_deg"]
        target["color"] = cousin["target_color"]
    return objects


def cousin_environment(cousin, roles):
    return {"light_gain": cousin["light_gain"], "ground_color": cousin["ground_color"],
            "support_contact": {"target_id": roles["target_id"], "support_id": roles["support_id"],
                                "sliding_friction": cousin["support_friction"],
                                **{k:cousin[k] for k in ("restitution","mujoco_solref") if k in cousin}}}


def inspect_world(scene, roles, offset, geometry):
    target = deepcopy(roles["target_id"])
    for i, delta in enumerate(offset):
        target["position_m"][i] += delta
    robot, table = roles["robot_id"], roles["support_id"]
    corners = _corners(scene, target)
    lower, upper = [min(axis) for axis in zip(*corners)], [max(axis) for axis in zip(*corners)]
    tol, clearance = geometry["support_tolerance_m"], geometry["clearance_m"]
    flat = all(abs(v) < 1e-8 for v in target["rotation_deg"][:2])
    if table is not None:
        flat = flat and all(abs(v) < 1e-8 for v in table["rotation_deg"][:2])
        extent = _size(scene, table)
        top = table["position_m"][2] + extent[2]
        inside = all(all(abs(v) <= extent[i]/2 - clearance for i, v in enumerate(_local(table, p)[:2]))
                     for p in corners)
    else:
        inside, top = True, 0.0
    checks = {
        "level_grasp_surface": flat,
        "support_footprint": inside,
        "supported_height": abs(lower[2] - top) <= tol,
    }
    center = [(a+b)/2 for a,b in zip(lower, upper)]
    distance = math.dist(center, robot["position_m"])
    checks["coarse_reach"] = geometry["reach_min_m"] <= distance <= geometry["reach_max_m"]
    blocked = []
    for other in scene["objects"]:
        if other["id"] == target["id"] or (table is not None and other["id"] == table["id"]):
            continue
        if scene["assets"][other["asset_id"]]["kind"] == "robot":
            # The display model's whole-arm bounding box is not a collision envelope.
            # Exclude only its configured base footprint and delegate swept motion to the engine.
            point = _local(other, center)
            size = _size(scene, other)
            radius = math.hypot(upper[0] - lower[0], upper[1] - lower[1]) / 2
            if all(abs(point[i]) < size[i]/2 + radius + clearance for i in (0, 1)):
                blocked.append(other["id"])
            continue
        bounds = list(zip(*_corners(scene, other)))
        if all(lower[i] < max(axis) + clearance and upper[i] > min(axis) - clearance
               for i, axis in enumerate(bounds)):
            blocked.append(other["id"])
    checks["clear_of_obstacles"] = not blocked
    return {"accepted": all(checks.values()), "checks": checks, "reasons": [k for k, v in checks.items() if not v],
            "obstructing_objects": blocked, "native_physics": "pending", "coarse_distance_m": distance,
            "offset_xy_m": offset, "target_position_m": target["position_m"]}


def generate(scene, roles, seed, count, amplitude, geometry, *, variation=None, calibration=None):
    # One sub-seed per candidate keeps a prefix unchanged if the batch grows.
    worlds = [dict(id="reference", seed=None, **inspect_world(scene, roles, [0.0, 0.0], geometry))]
    generator = random.Random(seed)
    coordinates = {(0.0, 0.0)}
    for i in range(count):
        candidate_seed = generator.getrandbits(53)
        sample = random.Random(candidate_seed)
        delta = [round(sample.uniform(-amplitude, amplitude), 9) for _ in range(2)]
        proposed_scene, proposed_roles = scene, roles
        cousin = None
        if variation:
            target = roles["target_id"]
            scale = [round(v * sample.uniform(*variation["target_scale_multiplier"]), 6) for v in target["scale"]]
            yaw = target["rotation_deg"][2] + sample.uniform(-variation["max_yaw_delta_deg"], variation["max_yaw_delta_deg"])
            cousin = dict(target_scale=scale, target_yaw_deg=round((yaw+180)%360-180, 6),
                          target_color=sample.choice(variation["target_colors"]),
                          ground_color=sample.choice(variation["ground_colors"]),
                          light_gain=round(sample.uniform(*variation["light_gain"]), 6),
                          support_friction=calibration["sliding_friction"] if calibration else
                                           round(sample.uniform(*variation["support_friction"]), 6),
                          friction_source=calibration["input_sha256"] if calibration else "configured_prior")
            if calibration and "bounce" in calibration:
                cousin.update(restitution=calibration["restitution"], mujoco_solref=calibration["bounce"]["native"]["pair_solref"])
            proposed_scene = dict(scene, objects=placements(scene, target["id"], [0., 0.], cousin))
            proposed_roles = role_objects(proposed_scene, {k: o["id"] if o else "@ground" for k, o in roles.items()})
        world = inspect_world(proposed_scene, proposed_roles, delta, geometry)
        if cousin:
            world["cousin"] = cousin
            dimensions = _size(proposed_scene, proposed_roles["target_id"])
            width_ok = math.hypot(*dimensions[:2]) <= variation["max_opening_m"]
            world["checks"]["fits_open_jaw"] = width_ok
            if not width_ok:
                world["accepted"] = False
                world["reasons"].append("fits_open_jaw")
        key = tuple(delta)
        world["checks"]["distinct_layout"] = key not in coordinates
        if key in coordinates:
            world["accepted"] = False
            world["reasons"].append("distinct_layout")
        coordinates.add(key)
        worlds.append(dict(id=f"variant-{i+1:03}", seed=candidate_seed, **world))
    return worlds
