"""Prospectively reserve one native policy trial on a layout outside checkpoint source data."""

from dozo.data.integrity import digest_json
from .store import SceneStore
from .world_geometry import _rotation
from .worlds import WorldConflict


def geometry(scene):
    """Compare physical layouts independently of editable scene, file and instance names."""
    objects = []
    for obj in scene["objects"]:
        asset = scene["assets"][obj["asset_id"]]
        source = asset.get("source") or {}
        # Equivalent Euler parameterizations describe one physical orientation.
        rotation = [round(x, 12) or 0.0 for row in _rotation(obj) for x in row]
        position = [float(x) or 0.0 for x in obj["position_m"]]
        objects.append((asset["kind"], obj["asset_id"] if not source else
                        (source.get("repository"), source.get("revision"), source.get("entrypoint")),
                        asset["size_m"], position, rotation, obj["scale"]))
    return digest_json(sorted(digest_json(row) for row in objects))


def validate(root, family, plan):
    world = plan["world_binding"]["world_id"]
    if plan["mode"] != "policy" or plan["world_binding"]["family_id"] != family["id"]:
        raise ValueError("Select a world-bound policy trial to reserve an evaluation.")
    model = plan["checkpoint"]
    from .evaluation_matrix import blocked_pairs
    if "matrix_cell" not in plan and (world, model["digest"]) in blocked_pairs(family):
        raise WorldConflict("Select the preregistered matrix cell for this world and checkpoint.")
    if "matrix_cell" not in plan and any(event["event"] in {"evaluation_reserved", "evaluation", "development_started"} and event["receipt"]["world_id"] == world
           and event["receipt"]["checkpoint_digest"] == model["digest"] for event in family["events"]):
        raise WorldConflict("This world already has an evaluation or reservation for this checkpoint.")
    sources = model["source"].get("sources", [model["source"]])
    if not sources or not all(row.get("scene_id") for row in sources):
        raise ValueError("A sealed evaluation requires verified checkpoint source scenes.")
    layout = geometry(plan["scene"])
    scenes = SceneStore(root)
    for scene_id in {row["scene_id"] for row in sources}:
        if scene_id == plan["scene"]["id"] or geometry(scenes.get(scene_id)) == layout:
            raise ValueError("This layout was used for training or validation of the selected checkpoint.")
    return layout


def reserve(store, family, plan, job):
    """Run after the traceable job is published, while GPU, checkpoint and run-owner locks are held."""
    receipt = {key: job[key] for key in ("scene_id", "checkpoint_id", "checkpoint_digest", "task_id",
                                         "engine", "plan_digest")}
    receipt.update(run_id=job["id"], world_id=plan["world_binding"]["world_id"],
                   layout_sha256=plan["sealed_evaluation"]["layout_sha256"])
    if "matrix_cell" in plan:
        receipt["matrix_cell"] = plan["matrix_cell"]
    store.bind(family["id"], "evaluation_reserved", receipt, family["revision"])
