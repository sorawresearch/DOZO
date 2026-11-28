"""Verify a deployed Scene Studio recording, its OpenVLA adapter and its paired benchmark through the workbench gateway."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image

project = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(project if (project / "evaluation").is_dir() else project / "runtime"))
from dozo.robot_learning.evaluation.heldout_actions import frame_metrics
from dozo.scenes.tasks import recorded_task
from dozo.scenes.verification_client import evidence_reader, options


def verify(origin, run_id, fit_id, benchmark_id, session_state=None, ca_file=None):
    fetch = evidence_reader(origin, session_state, ca_file)

    def read(path, expected_digest=None):
        data = fetch(path, timeout=60)
        if expected_digest and hashlib.sha256(data).hexdigest() != expected_digest:
            raise ValueError(f"Digest mismatch for {path}")
        return data

    def same(actual, expected, label):
        if actual != expected:
            raise ValueError(f"{label}: expected {expected}, got {actual}")

    run = json.loads(read(f"/api/scenes/runs/{run_id}"))
    fit = json.loads(read(f"/api/training/vla/runs/{fit_id}"))
    bench = json.loads(read(f"/api/training/vla/runs/{benchmark_id}"))
    same([j["state"] for j in (run, fit, bench)], ["completed"] * 3, "Run state")
    demo = json.loads(read(run["demonstrations"], run["demonstrations_sha256"]))
    report = json.loads(read(run["report"], run["report_sha256"]))
    source = {"scene_id": run["scene_id"], "scene_revision": run["scene_revision"],
              "run_id": run_id, "manifest_sha256": run["demonstrations_sha256"]}
    if "task_id" in fit["scene_input"] or demo["schema_version"] == 2:
        source["task_id"] = recorded_task(demo).id
    same(fit["scene_input"], source, "Training source")
    same(bench["parent_id"], fit_id, "Benchmark checkpoint")
    same(bench["parent_artifact_digest"], fit["artifact_digest"], "Parent artifact digest")
    selection = json.loads(read(fit["artifact_links"]["dataset"], fit["report"]["dataset_sha256"]))
    same([s["episode"] for s in selection], [e["id"] for e in demo["episodes"]], "Dataset episodes")
    visibility = json.loads(read(run["visibility"])) if run.get("visibility") else None
    if visibility:
        mask = np.asarray(Image.open(io.BytesIO(read(run["instance_mask"]))))
        rgb_witness = np.asarray(Image.open(io.BytesIO(read(run["inspection_rgb"]))).convert("RGB"))
        for item in visibility["objects"]:
            y, x = np.where(mask == item["mask_value"])
            same(len(x), item["visible_pixels"], item["id"] + " pixel count")
            if len(x):
                same([int(x.min()), int(y.min()), int(x.max()), int(y.max())],
                     item["bbox_xyxy_px"], item["id"] + " image bounds")

    episode_links = {e["id"]: e for e in run["episodes"]}
    samples, targets = [], {}
    for spec, selected in zip(demo["episodes"], selection):
        episode = spec["id"]
        same(selected["sha256"], spec["sha256"], episode + " pinned input")
        same(selected["split"], spec["split"], episode + " split")
        with np.load(io.BytesIO(read(episode_links[episode]["url"], spec["sha256"])), allow_pickle=False) as arrays:
            rgb, action = arrays["rgb"], arrays["action"]
            width, height = report["image_size_px"]
            same((rgb.shape, str(rgb.dtype)), ((spec["frames"], height, width, 3), "uint8"), episode + " RGB")
            same(action.shape, (spec["frames"], 7), episode + " action shape")
            same(bool(np.isfinite(action).all()), True, episode + " finite actions")
            if visibility and visibility["episode"] == episode:
                np.testing.assert_array_equal(rgb[visibility["frame"]], rgb_witness)
            if spec["split"] == "validation":
                for frame in selected["frames"]:
                    targets[episode, frame] = action[frame]
            samples.append({**spec, "rgb_shape": list(rgb.shape), "action_shape": list(action.shape),
                            "selected_frames": selected["frames"]})

    adapter_hash = fit["report"]["checkpoint_sha256"]["adapter_model.safetensors"]
    read(fit["artifact_links"]["checkpoint/adapter_model.safetensors"], adapter_hash)
    scores = bench["benchmark"]
    rows = [json.loads(line) for line in read(bench["artifact_links"]["actions"]).splitlines()]
    for stage, key in (("base", "base_metrics"), ("adapted", "metrics")):
        paired = [row for row in rows if row["stage"] == stage]
        same(sorted((r["episode"], r["frame"]) for r in paired), sorted(targets), stage + " held-out frames")
        for row in paired:
            np.testing.assert_array_equal(row["target"], targets[row["episode"], row["frame"]])
        for metric, value in frame_metrics(paired).items():
            expected = scores[key][metric]
            if value is None or expected is None:
                same(value, expected, metric)
            else:
                # Python versions can sum floats with different rounding in the final bit.
                np.testing.assert_allclose(value, expected, rtol=1e-12, atol=1e-14, err_msg=metric)

    return {"source": source, "engine": report["engine_version"], "instruction": demo["instruction"],
            "visibility": visibility, "episodes": samples, "training_id": fit_id,
            "model": fit["report"]["model"], "base_revision": fit["report"]["base_revision"],
            "hardware": fit["report"]["hardware"], "steps": fit["report"]["steps"],
            "adapter_sha256": adapter_hash, "training_pool_frames": fit["report"]["training_samples"],
            "trainable_parameters": fit["report"]["trainable_parameters"],
            "benchmark_id": benchmark_id, "suite": scores["suite"], "heldout_episodes": scores["episodes"],
            "heldout_frames": scores["samples"], "base": scores["base_metrics"], "adapted": scores["metrics"],
            "normalized_action_mae": {key: value["action_mae"] for key, value in fit["report"]["evaluation"].items()}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin", help="RTX workbench origin")
    for argument in ["run_id", "fit_id", "benchmark_id"]:
        parser.add_argument(argument)
    options(parser)
    args = parser.parse_args()
    print(json.dumps(verify(args.origin, args.run_id, args.fit_id, args.benchmark_id, args.session_state, args.ca_file), indent=2))
