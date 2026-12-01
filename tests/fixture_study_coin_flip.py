"""A seeded two-arm coin-flip study used by the study store, HTTP and browser fixtures.

``pilot`` flips two coins and reports their head rates. ``confirm`` requires a completed
pilot, reads its report and repeats the flips with a different stream. The ``behavior``
parameter makes the recipe fail in the ways the supervisor must report.
"""
import argparse
import copy
import json
import os
from pathlib import Path
import random
import sys
import time

STUDY = {
    "id": "coin-flip",
    "title": "Two-arm coin flip",
    "description": "A fixture study. Two seeded coins are flipped and their head rates compared.",
    "module": "fixture_study_coin_flip",
    "needs_gpu": False,
    "phases": [
        {"id": "pilot", "title": "Pilot", "description": "Flip both coins once per trial.", "requires": []},
        {"id": "confirm", "title": "Confirmation", "description": "Repeat the flips on a fresh stream.",
         "requires": ["pilot"]},
    ],
    "parameters": [
        {"name": "seed", "type": "int", "default": 7, "min": 0, "max": 1000000, "doc": "Seed of the flip stream."},
        {"name": "flips", "type": "int", "default": 40, "min": 1, "max": 100000, "unit": "flips",
         "doc": "Flips per arm."},
        {"name": "bias", "type": "float", "default": 0.7, "min": 0.0, "max": 1.0,
         "doc": "Head probability of the second coin.", "phases": ["pilot"]},
        {"name": "label", "type": "string", "default": "fixture", "doc": "Free-text note stored with the run."},
        {"name": "behavior", "type": "choice", "default": "normal",
         "choices": ["normal", "exit_nonzero", "malformed_report", "slow"],
         "doc": "Failure mode exercised by the platform tests."},
    ],
}


def registry(limits=None):
    """A registry document holding only this study."""
    base = {"max_active_runs_per_study": 1, "run_timeout_s": 60, "max_request_bytes": 65536,
            "max_report_bytes": 1048576, "max_artifact_files": 16, "max_string_chars": 64, "log_tail_bytes": 4096,
            "max_sweep_runs": 16, "max_workspace_studies": 4}
    return {"schema_version": 1, "limits": {**base, **(limits or {})}, "studies": [copy.deepcopy(STUDY)]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--phase", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--request", type=Path, required=True)
    args = parser.parse_args()
    request = json.loads(args.request.read_text())
    params = request["params"]
    behavior = params["behavior"]
    print("coin flip", args.phase, "seed", params["seed"], "cuda", repr(os.environ.get("CUDA_VISIBLE_DEVICES")), flush=True)
    if behavior == "slow":
        (args.out / "progress.json").write_text(json.dumps({"stage": "Waiting", "done": 0, "total": 1}))
        time.sleep(60)
    if behavior == "exit_nonzero":
        print("the recipe failed on purpose", file=sys.stderr, flush=True)
        raise SystemExit(3)
    bias = params.get("bias")
    if args.phase == "confirm":
        parent = json.loads((Path(request["parents"]["pilot"]) / "report.json").read_text())
        bias = parent["pins"]["bias"]
    rng = random.Random(f"{params['seed']}:{args.phase}")
    count = params["flips"]
    heads = {"fair": 0, "biased": 0}
    curve = {"fair": [], "biased": []}
    for index in range(count):
        heads["fair"] += rng.random() < 0.5
        heads["biased"] += rng.random() < bias
        if (index + 1) % max(1, count // 10) == 0 or index + 1 == count:
            for arm in heads:
                curve[arm].append([index + 1, heads[arm] / (index + 1)])
            (args.out / "progress.json").write_text(json.dumps({"stage": "Flipping", "done": index + 1, "total": count}))
    (args.out / "flips.json").write_text(json.dumps(heads))
    difference = (heads["biased"] - heads["fair"]) / count
    half = 1.96 * (0.5 / count) ** 0.5
    report = {
        "schema_version": 1, "study": "coin-flip", "phase": args.phase,
        "headline": f"The biased coin landed heads {heads['biased']} of {count} times.",
        "summary": [
            {"label": "Head-rate difference", "value": difference, "unit": "", "ci_low": difference - half,
             "ci_high": difference + half, "n": count, "note": "Biased minus fair."},
            {"label": "Fair heads", "value": heads["fair"], "unit": "flips", "n": count},
        ],
        "tables": [{"title": "Heads by arm", "columns": ["Arm", "Heads", "Flips"],
                    "rows": [["fair", heads["fair"], count], ["biased", heads["biased"], count]]}],
        "series": [{"title": "Running head rate", "x_label": "Flips", "y_label": "Head rate",
                    "lines": [{"name": arm, "points": points} for arm, points in curve.items()]}],
        "pins": {"seed": params["seed"], "bias": bias, "label": params["label"]},
        "limitations": ["A fixture. It measures nothing about a robot."],
    }
    if behavior == "malformed_report":
        del report["limitations"]
    (args.out / "report.json").write_text(json.dumps(report))


if __name__ == "__main__":
    main()
