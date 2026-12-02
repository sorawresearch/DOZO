"""Precommit paired native evaluations and count every scheduled cell."""
from itertools import product
import random
import re

from dozo.core.paths import CONFIG_DIR
from dozo.data.integrity import digest_json, file_hash
from pathlib import Path
from .worlds import WorldConflict, selected_scene


def evaluator_revision():
    return digest_json([file_hash(Path(__file__).with_name(name)) for name in ("tasks.py", "grasp_evidence.py", "policy_rollout.py", "policy_artifacts.py")])


def commit(family, worlds, models, engines, seeds, station_budget, required_success_fraction=1.0):
    """Models are resolved and authorized by the HTTP entry point before sealing them."""
    if (not all(isinstance(axis, list) and 0 < len(axis) <= 32 for axis in (worlds, models, engines, seeds))
            or len(worlds) * len(models) * len(engines) * len(seeds) > 256
            or type(required_success_fraction) not in (float,int) or not 0 < required_success_fraction <= 1
            or type(station_budget) is not bool
            or not all(isinstance(w, str) for w in worlds)
            or not all(isinstance(e, str) and e in ("isaac", "mujoco") for e in engines)
            or not all(type(s) is int and 0 <= s < 2**32 for s in seeds)
            or not all(isinstance(m, dict) and set(m) == {"checkpoint_id", "checkpoint_digest"}
                       and re.fullmatch(r"vla-[0-9a-f]{32}", str(m["checkpoint_id"]))
                       and re.fullmatch(r"[0-9a-f]{64}", str(m["checkpoint_digest"])) for m in models)
            or any(len(set(axis)) != len(axis) for axis in (worlds, engines, seeds, [m["checkpoint_digest"] for m in models]))):
        raise ValueError("Select unique materialized worlds, frozen checkpoints, native engines and reset seeds (maximum 256 cells).")
    layout = {w: selected_scene(family, w) for w in worlds}
    from dozo.hardware.deployment.transfer import profile
    base = CONFIG_DIR / "simulation"
    config = {k: file_hash(base / k) for k in ("grasp.json", "scene-runtime.json")}
    budget = {"station": profile() if station_budget else None, "configs": config}
    cells = []
    for w, m, e, seed in product(worlds, models, engines, seeds):
        cells.append(dict(world_id=w, scene_id=layout[w], engine=e, reset_seed=seed, **m))
    receipt = dict(world_id="reference", scene_id=family["scene_id"], task_id=family["task_id"], evaluator=evaluator_revision(),
                   budget_sha256=digest_json(budget), station_budget=station_budget, cells=cells, required_success_fraction=required_success_fraction)
    receipt["matrix_id"] = digest_json(receipt)
    return receipt


def reject_archived_attempts(root, family, matrix):
    """Include runs written by earlier installations before development admissions were journaled."""
    from dozo.data.native import open_native
    import json
    pairs = {(c["world_id"],c["checkpoint_digest"]) for c in matrix["cells"]}
    for path in (root / "var/dozo/scenes/runs").glob("scene-run-*/job.json"):
        with open_native(path) as stream:
            job = json.load(stream)
        binding = job.get("world_binding") or {}
        if (binding.get("family_id") == family["id"] and job.get("mode") == "policy"
                and (binding.get("world_id"),job.get("checkpoint_digest")) in pairs):
            raise WorldConflict("An archived native run already used this world and checkpoint.")


def blocked_pairs(family):
    return {(c["world_id"], c["checkpoint_digest"]) for event in family["events"] if event["event"] == "matrix"
            for c in event["receipt"]["cells"]}


def bind_cell(family, plan, choice):
    if (not isinstance(choice, dict) or set(choice) != {"matrix_id", "index"} or type(choice["index"]) is not int):
        raise ValueError("Select one cell from a preregistered evaluation matrix.")
    matrix = next((e["receipt"] for e in family["events"] if e["event"] == "matrix" and e["receipt"]["matrix_id"] == choice["matrix_id"]), None)
    if not matrix or not 0 <= choice["index"] < len(matrix["cells"]):
        raise ValueError("Unknown matrix cell.")
    cell = matrix["cells"][choice["index"]]
    settings = plan["settings"]
    budget = {"station": settings.get("station_budget"),
              "configs": {k:file_hash(CONFIG_DIR / "simulation" / k) for k in ("grasp.json","scene-runtime.json")}}
    if (matrix["evaluator"] != evaluator_revision() or matrix["budget_sha256"] != digest_json(budget)
            or cell["world_id"] != plan["world_binding"]["world_id"] or cell["scene_id"] != plan["scene"]["id"]
            or cell["engine"] != plan["engine"] or cell["checkpoint_id"] != plan["checkpoint"]["id"]
            or cell["checkpoint_digest"] != plan["checkpoint"]["digest"]):
        raise ValueError("Requested world, weights, engine, evaluator or budget differs from the frozen matrix cell.")
    if any(e["event"] == "evaluation_reserved" and e["receipt"].get("matrix_cell") == choice for e in family["events"]):
        raise WorldConflict("This matrix cell already has a reserved run.")
    # Both backends use this same reset vector; never equate a seed with an independent layout.
    offset = random.Random(cell["reset_seed"]).uniform(*settings["base_start_offset_rad"])
    plan["grasp"]["scene"]["home_arm_rad"] = list(plan["grasp"]["scene"]["home_arm_rad"])
    plan["grasp"]["scene"]["home_arm_rad"][0] += offset
    plan["matrix_cell"] = choice


def report(family, matrix_id, read_state):
    matrix = next((e["receipt"] for e in family["events"] if e["event"] == "matrix" and e["receipt"]["matrix_id"] == matrix_id), None)
    if not matrix:
        raise KeyError("Unknown matrix.")
    by_index = {r["matrix_cell"]["index"]: r for e in family["events"] if e["event"] == "evaluation_reserved"
                and (r := e["receipt"]).get("matrix_cell", {}).get("matrix_id") == matrix_id}
    scores = {e["receipt"]["run_id"]: e["receipt"] for e in family["events"] if e["event"] == "evaluation"}
    rows = []
    for index, cell in enumerate(matrix["cells"]):
        reservation = by_index.get(index)
        run = reservation["run_id"] if reservation else None
        result = scores.get(run, {})
        state = read_state(run) if run else "planned"
        rows.append({**cell, "index": index, "run_id":run, "run_state":state, "success":result.get("task_success")})
    return {"matrix":matrix, "rows":rows, "planned": len(rows), "attempted": len(by_index),
            "interrupted":sum(r["run_state"] in ("failed","cancelled","interrupted","unavailable") for r in rows),
            "scored":sum(type(r["success"]) is bool for r in rows), "successes":sum(r["success"] is True for r in rows)}


def promotion(family, reference, verify_native):
    """Use the earliest declared independent test of these weights, including its full denominator."""
    events = [(e["event"],e["receipt"]) for e in family["events"]]
    scores = {r["run_id"]:r for event,r in events if event == "evaluation"}
    for event, r in events:
        if event == "matrix":
            cells = [i for i,c in enumerate(r["cells"]) if c["checkpoint_digest"] == reference["checkpoint_digest"]
                     and c["checkpoint_id"] == reference["checkpoint_id"] and c["world_id"] != "reference"]
            if not cells:
                continue
            reservations = {reserve["matrix_cell"]["index"]:reserve for kind,reserve in events if kind == "evaluation_reserved"
                            and reserve.get("matrix_cell",{}).get("matrix_id") == r["matrix_id"]}
            results = [scores.get(reservations.get(i,{}).get("run_id")) for i in cells]
            if any(not row or type(row["task_success"]) is not bool for row in results):
                return None
            for idx, row in zip(cells,results):
                c = r["cells"][idx]
                if any(row[k] != c[k] for k in ("world_id","scene_id","engine","checkpoint_id","checkpoint_digest")):
                    raise ValueError("Native evaluation differs from its frozen matrix cell.")
                verify_native(row)
            passed = [row for row in results if row["task_success"]]
            fraction = r.get("required_success_fraction", 1)
            if len(passed) / len(cells) < fraction:
                return None
            return dict(passed[0], qualification={"matrix_id":r["matrix_id"],"planned":len(cells),"scored":len(results),
                       "successes":len(passed), "required_success_fraction":fraction,
                       "report_digests":[s["report_sha256"] for s in results]})
        if (event == "evaluation_reserved" and r["world_id"] != "reference" and not r.get("matrix_cell")
                and all(r.get(k) == reference[k] for k in ("checkpoint_id","checkpoint_digest","task_id"))):
            held = scores.get(r["run_id"])
            if not held or held.get("task_success") is not True:
                return None
            verify_native(held)
            return held
    return None
