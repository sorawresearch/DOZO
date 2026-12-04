"""Place one registered cube from an operator-annotated center of its measured top face."""

import base64
from copy import deepcopy

from .assets import digest
from .base_registration import registered_camera
from .store import SceneStore
from .world_geometry import _world, inspect_world, role_objects, surface_match
from .worlds import WorldConflict


def measured_reference(store, family, annotation, revision, calibration, *, on_create=None, authorize_scene=None):
    """Publish a deterministic scene copy before atomically committing its family and complete lineage."""
    if annotation != "cube_top_face_center":
        raise ValueError("Confirm the annotated pixel is the center of the cube's top face.")
    if type(revision) is not int or revision < 1 or revision > family["revision"]:
        raise WorldConflict("Invalid source family revision. Reload the family.")
    if "measured_parent" in family:
        raise ValueError("This family already uses a derived measured reference.")
    capture = family["capture"]
    if (capture["origin"] != "measured" or capture.get("depth_frame") != "color_optical"
            or "target_pixel" not in capture or "base_from_color" not in capture or not capture.get("base_registration")
            or not calibration or calibration["id"] != capture.get("calibration_id")
            or not capture.get("camera_serial") or capture["camera_serial"] != calibration["camera_serial"]
            or calibration["base_from_color"] != capture["base_from_color"]):
        raise ValueError("The original capture needs aligned depth, a target pixel, registered base and accepted calibration.")
    if digest(store.profile) != family["profile_digest"]:
        raise WorldConflict("World geometry settings changed. Register the capture under the current profile.")
    scenes = SceneStore(store.root)
    scene = scenes.get(family["scene_id"])
    if scenes.library.for_revision(scene["id"])["trashed"]:
        raise WorldConflict("Restore the reference scene before deriving a new workspace scene.")
    roles = role_objects(scene, family)
    target, table, robot = roles["target_id"], roles["support_id"], roles["robot_id"]
    if (target["asset_id"] != "cube" or target["scale"] != [1, 1, 1]
            or any(abs(value) > 1e-8 for item in (target, table) if item for value in item["rotation_deg"][:2])):
        raise ValueError("Choose a level, native-scale yellow cube on a level registered support.")
    geometry = family["geometry_profile"]
    measured = surface_match(scene, roles, capture, geometry["surface_match_tolerance_m"])["world_xyz_m"]
    support_z = 0.0 if table is None else (
        table["position_m"][2] + scene["assets"][table["asset_id"]]["size_m"][2] * table["scale"][2])
    height = scene["assets"][target["asset_id"]]["size_m"][2]
    top_z = support_z + height
    residual = measured[2] - top_z
    if abs(residual) > geometry["surface_match_tolerance_m"]:
        raise ValueError("Measured top-face height differs from the registered support and cube height.")
    optical_center = _world(robot, [row[3] for row in registered_camera(capture)[:3]])
    if optical_center[2] <= measured[2]:
        raise ValueError("The annotated top surface must face the registered camera.")
    derived = deepcopy(scene)
    proposed_roles = role_objects(derived, family)
    proposed = [measured[0], measured[1], support_z]
    proposed_roles["target_id"]["position_m"] = proposed
    preflight = inspect_world(derived, proposed_roles, [0.0, 0.0], geometry)
    if not preflight["accepted"]:
        raise ValueError("Measured placement failed geometry checks: " + ", ".join(preflight["reasons"]))
    lineage = dict(
        schema="dozo.scene.measured_reference.v1", family_id=family["id"], scene_id=scene["id"],
        capture_digest=family["capture_digest"], annotation=annotation, annotation_source="operator_confirmed",
        target_id=target["id"], support_id=family["support_id"], robot_id=robot["id"],
        target_pixel=capture["target_pixel"], world_surface_xyz_m=measured, proposed_anchor_xyz_m=proposed,
        previous_anchor_xyz_m=target["position_m"], cube_height_m=height, height_residual_m=residual,
        height_tolerance_m=geometry["surface_match_tolerance_m"], support_top_z_m=support_z,
        registered_calibration=calibration, placement_checks=preflight["checks"],
    )
    # Recheck the original encoded observations before any write. A staged scene after loss of
    # power is safe to replay: both the scene and child family use deterministic content IDs.
    source = {k: capture[k] for k in ("device_id", "camera_serial", "captured_at", "origin", "intrinsics", "target_pixel",
              "depth_unit_m", "base_from_color", "base_registration", "robot_device_id", "calibration_id")}
    for channel in ("rgb", "depth"):
        raw, _ = store.capture_file(family["id"], channel)
        source[channel + "_png"] = base64.b64encode(raw).decode("ascii")
    suffix = " measured " + family["id"][-12:]
    name = family["name"][:scenes.limits["max_name_length"] - len(suffix)] + suffix
    payload = dict(name=name, objects=derived["objects"], copy_from=scene["id"])
    workspace = None if store.workspace == "legacy" else store.workspace
    if revision != family["revision"]:
        # A stale retry may retrieve an already committed identical child, but it may not
        # expose even a staged scene for a different or never-completed derivation.
        preview = scenes.snapshot_content(dict(name=name, objects=derived["objects"], base_scene=scene["id"]))
        preview["copied_from"] = scene["id"]
        if workspace:
            preview["workspace"] = workspace
        identity = "scene-" + digest(preview)
        try:
            scenes.library.file(identity, history=False)
        except FileNotFoundError as exc:
            raise WorldConflict("The source family changed. Reopen it before deriving a reference.") from exc
    saved, _ = scenes.library.save(payload, workspace=workspace, on_create=on_create)
    if authorize_scene:
        authorize_scene(saved["id"])
    body = {k: family[k] for k in ("task_id", "robot_id", "target_id", "support_id", "seed", "count", "offset_xy_m",
                                    "variation_profile", "physics_observations") if k in family}
    child = store.create(saved, dict(body, name=name, capture=source), measured_parent=lineage, parent_revision=revision)
    return child, saved


def check_position(store, family, observation):
    """Validate the held-out exposure against a fixed top-face centre in scene coordinates."""
    import math
    source, held = family["capture"], observation["capture"]
    scene = SceneStore(store.root).get(family["scene_id"])
    roles = role_objects(scene, family)
    target = roles["target_id"]
    if (source["origin"] != "measured" or held["origin"] != "measured" or not held.get("base_registration")
            or target["asset_id"] != "cube" or any(abs(v) > 1e-8 for v in target["rotation_deg"][:2])
            or any(family[k] != observation[k] for k in ("robot_id", "target_id", "task_id"))
            or observation["scene_id"] not in (scene["id"], family.get("measured_parent", {}).get("scene_id"))
            or any(not source.get(k) or held.get(k) != source[k] for k in
                   ("device_id", "camera_serial", "robot_device_id", "calibration_id", "base_from_color", "base_registration"))
            or source["captured_at"] == held["captured_at"] or source["rgb"]["sha256"] == held["rgb"]["sha256"]
            or "depth" not in held or "target_pixel" not in held):
        raise ValueError("Choose a separately captured, registered measurement of this cube and arm, with aligned depth.")
    from io import BytesIO
    from PIL import Image
    def pixels(identity):
        raw, _ = store.capture_file(identity, "rgb")
        with Image.open(BytesIO(raw)) as rgb:
            return rgb.convert("RGB").tobytes()
    if pixels(family["id"]) == pixels(observation["id"]):
        raise ValueError("The held-out exposure duplicates the reference RGB pixels.")
    store.capture_file(observation["id"], "depth")
    tolerance = family["geometry_profile"]["surface_match_tolerance_m"]
    measured = surface_match(scene, roles, held, tolerance)["world_xyz_m"]
    x, y, z = target["position_m"]
    z += scene["assets"][target["asset_id"]]["size_m"][2] * target["scale"][2]
    xy_error, z_error = math.dist(measured[:2], [x, y]), abs(measured[2] - z)
    return {"world_id": "reference", "scene_id": scene["id"], "capture_digest": family["capture_digest"],
            "observation_family_id": observation["id"], "observation_scene_id": observation["scene_id"], "observation_digest": observation["capture_digest"],
            "calibration_id": held["calibration_id"], "reference_xyz_m": [x, y, z], "measured_xyz_m": measured,
            "xy_error_m": xy_error, "z_error_m": z_error, "tolerance_m": tolerance,
            "passed": xy_error <= tolerance and z_error <= tolerance}
