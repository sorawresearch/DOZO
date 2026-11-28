"""Materialize sealed scenes from an accepted camera reconstruction and a held-out physics fit."""
from copy import deepcopy

from dozo.scenes.physics_calibration import fit_contact
from dozo.scenes.world_geometry import cousin_environment, generate, placements, role_objects

from .world_learning_protocol import digest


def sealed_cousins(reference_plan, commitment, reconstructed, tracks, worlds_profile, *, calibration=None, root=None):
    evidence = reconstructed["reconstruction"]
    if evidence.get("heldout_pass") is not True:
        raise ValueError("A reconstruction must pass independent image-view checks before transfer.")
    if calibration is None:
        calibration = fit_contact(tracks, worlds_profile, root)
    if calibration.get("input_sha256") != digest(tracks) or not calibration["accepted"]:
        raise ValueError("Contact calibration must match its source tracks and pass independent validation.")
    scene = dict(reference_plan["scene"], **reconstructed["scene"])
    cubes = [o for o in scene["objects"] if o["asset_id"] == "cube"]
    arms = [o for o in scene["objects"] if o["asset_id"] == "roarm-m3"]
    if len(cubes) != 1 or len(arms) != 1:
        raise ValueError("The grasp transfer requires one reconstructed cuboid and one registered RoArm.")
    roles = {"robot_id":arms[0]["id"],"target_id":cubes[0]["id"],"support_id":"@ground"}
    objects = role_objects(scene,roles)
    profile = "tabletop-cousins-v1"
    plans, variants = {}, {}
    for spec in commitment["splits"]["integrated"]:
        world = generate(scene, objects, spec["seed"], 1, min(commitment["profile"]["radius_m"]), worlds_profile["geometry"],
                         variation=worlds_profile["variation_profiles"][profile],calibration=calibration)[1]
        if not world["accepted"]:
            raise ValueError(f"Precommitted layout {spec['id']} failed geometric admission: {world['reasons']}")
        plan = deepcopy(reference_plan)
        plan.update(robot_id=roles["robot_id"],target_id=roles["target_id"])
        plan.pop("world_binding",None)
        plan.pop("reconstructed_meshes",None)
        if reconstructed.get("reconstructed_meshes"):
            plan["reconstructed_meshes"] = reconstructed["reconstructed_meshes"]
        geom = dict(scene, objects=placements(scene,roles["target_id"],world["offset_xy_m"],world["cousin"]),
                    environment=cousin_environment(world["cousin"],roles))
        geom["id"] = "scene-"+digest([evidence["input_sha256"],spec,geom["objects"],geom["environment"]])
        plan["scene"] = geom
        plans[spec["id"]] = plan
        variants[spec["id"]] = dict(seed=spec["seed"],offset_xy_m=world["offset_xy_m"],cousin=world["cousin"],scene=geom["id"])
    return {"plans":plans,"reconstruction":evidence,"sliding_calibration":calibration,"variants":variants,
            "skill_transfer_task":"Grasp a reconstructed cousin and maintain the lift for the extended hold duration."}
