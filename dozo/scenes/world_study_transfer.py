"""Bind measured scene geometry and contact evidence to an independent evaluation partition."""
import json
from pathlib import Path
import re

from dozo.data.native import open_native
from dozo.scenes.assets import digest
from dozo.scenes.reconstruction_mesh import geometry
from dozo.scenes.store import SCENE, SceneStore
from dozo.scenes.worlds import WorldStore


def read(path):
    with open_native(path) as stream:
        return json.load(stream)


def options(root, scope):
    scenes = SceneStore(root)
    index = scenes.base / "reconstructions" / digest(scope.workspace) / "scenes"
    candidates = []
    for path in sorted(index.glob("scene-*.json")):
        if not re.fullmatch(SCENE, path.stem) or not scope.visible("scene", path.stem):
            continue
        scene = scenes.get(path.stem)
        if _grasp_scene(scene):
            candidates.append({"id": path.stem, "name": scene["name"]})
    fits = WorldStore(root, scope.workspace).list_fits()
    return {"scenes": candidates, "calibrations": [f for f in fits if f["accepted"] and
            f["schema"] in {"dozo.physics.level_slide.v1", "dozo.physics.surface_contact.v1"}]}


def _grasp_scene(scene):
    assets = [o["asset_id"] for o in scene["objects"]]
    return assets.count("roarm-m3") == 1 and assets.count("cube") == 1


def prepare(root, scope, reconstruction_id, calibration_id):
    if not isinstance(reconstruction_id, str) or not re.fullmatch(SCENE, reconstruction_id):
        raise ValueError("Select a reconstructed grasp scene.")
    scope.require("scene", reconstruction_id)
    scenes = SceneStore(root)
    scene = scenes.get(reconstruction_id)
    if not _grasp_scene(scene):
        raise ValueError("Choose a reconstruction with one registered RoArm and one target cube.")
    folder = scenes.base / "reconstructions" / digest(scope.workspace)
    key = read(folder / "scenes" / (reconstruction_id+".json"))["key"]
    if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}",key):
        raise ValueError("Invalid reconstruction receipt.")
    receipt = read(folder/key/"receipt.json")
    if digest(receipt) != key or receipt.get("heldout_pass") is not True:
        raise ValueError("The reconstruction must pass the independent camera-view checks.")
    worlds = WorldStore(root, scope.workspace)
    contact = worlds.get_fit(calibration_id)
    if not contact["fit"]["accepted"] or "sliding_friction" not in contact["fit"]:
        raise ValueError("Select an accepted sliding or surface-contact calibration.")
    shapes = {key: geometry(scenes, scene, key) for key in scene.get("reconstructed", {})}
    return {"scene":scene,"reconstruction":receipt,"reconstructed_meshes":shapes,
            "contact":contact,"world_profile":worlds.profile}


def write_plans(folder, config=None):
    from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_integration import sealed_cousins
    from dozo.robot_learning.policies.agentic_robotics.world_learning.world_learning_protocol import write_once
    folder = Path(folder)
    source = read(folder/"transfer-input.json")
    commit = read(folder/"commitment.json")
    reference = read(folder/"reference-plan.json")
    if digest(source) != commit.get("transfer_input_sha256") or digest(reference) != commit["reference_plan_sha256"]:
        raise ValueError("The reconstruction, contact fit or reference changed after split commitment.")
    external = sealed_cousins(reference, commit, source,
                              source["contact"]["observations"], source["world_profile"],
                              calibration=source["contact"]["fit"])
    target = folder / "sealed-cousins.json"
    write_once(target, external)
    return target
