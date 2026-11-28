"""Run a read-only visual decision against one recorded RGB-D workcell observation."""

import argparse
import json
import os
from pathlib import Path

import sys
import time

from jsonschema import Draft7Validator

installation = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
sys.path.insert(0, str(installation / "runtime"))
from dozo.core import Frame, Observation
from dozo.robot_learning.policies.agentic_robotics.profile import load_policy
from dozo.robot_learning.policies.agentic_robotics.agentic_policy_base.agentic_policy_transport import make_decider

parser = argparse.ArgumentParser()
parser.add_argument("--arm-a-preview", action="store_true")
parser.add_argument("--yellow", action="store_true")
parser.add_argument("--input", type=Path, default=Path(__file__).resolve().parent)
args = parser.parse_args()

root = args.input
meta = json.loads((root / "cloud-meta.json").read_text())
capture = json.loads((root / "capture.json").read_text())
status = {} if args.yellow else json.loads((root / "monitor-status.json").read_text())
camera = meta["aligned_depth_intrinsics"]
config = load_policy()
arms = {
    name: {"online": state["online"], "age_s": state["age_s"]}
    for name, state in status.get("arms", {}).items()
}
width, height = camera["width"], camera["height"]
frame = Frame("rgb", (root / "cloud-rgb.jpg").read_bytes(), "image/jpeg", (height, width, 3))


def obj(properties):
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties),
        "additionalProperties": False,
    }


schema = obj(
    {
        "name": {"type": "string", "enum": ["report_observation"]},
        "arguments": obj(
            {
                "found": {"type": "boolean"},
                "description": {"type": "string"},
                "u": {"type": "integer"},
                "v": {"type": "integer"},
                "uncertainty": {"type": "string"},
            }
        ),
    }
)
prompt = (
    f"This is one real {width} by {height} D455 workbench frame. "
    "Find a single clearly visible small, movable tabletop object, preferring a colored block if present. "
    "Give its color and shape, and the pixel coordinates of a point well inside its visible surface. "
    "Coordinate origin is top left, u increases right, v increases down. Do not report robot parts, "
    "cables, people, or the table. If none is clear, return found false and u=v=-1. "
    f"Arm telemetry availability at capture: {json.dumps(arms)}."
)
if args.yellow:
    prompt = (
        f"Locate the yellow tabletop block in this {width} by {height} image. "
        "Select a pixel near the center of its visible upper face. Origin is top left, u right and v down. "
        "If absent or ambiguous return found=false and u=v=-1."
    )
if args.arm_a_preview:
    from arm_a_probe import TOOL, preview

    schema["properties"]["name"]["enum"] = [TOOL, "hold"]
    prompt = (
        f"Real D455 image {width} by {height}. For an observation-only Arm A "
        "rehearsal select arm_a_wrist_probe to preview a fixed two-degree wrist roll "
        "if Arm A feedback is fresh and the yellow block is visible. Otherwise select hold. "
        "Select a pixel inside the yellow block top, origin top left. If absent set found false "
        "and u=v=-1. The preview does not authorize motion. "
        f"Arm A telemetry: {json.dumps(status['arms']['arm_A'])}"
    )
decide = make_decider(config, prompt, {name: schema["properties"]["arguments"]
                                      for name in schema["properties"]["name"]["enum"]}, schema)
observed_at = capture.get("snapshot_unix_s", capture.get("cloud_published_unix_s"))
observation = Observation({"observation_id": str(observed_at), "instruction": prompt}, (frame,))
started = time.monotonic()
result = decide(observation, None, 0)
timing = {"elapsed_s": time.monotonic() - started}
Draft7Validator(schema).validate(result)
if result["name"] not in schema["properties"]["name"]["enum"]:
    raise ValueError("Unexpected tool name")
a = result["arguments"]
if a["found"] and not (0 <= a["u"] < width and 0 <= a["v"] < height):
    raise ValueError("Reported pixel outside image")
metadata = {}
if args.arm_a_preview:
    metadata["selected_tool"] = result["name"]
    metadata["probe_preview"] = (
        preview(TOOL, status["arms"]["arm_A"])
        if result["name"] == TOOL and a["found"]
        else None
    )
print(
    json.dumps(
        {
            **metadata,
            "model": config["model"],
            "decision": a,
            "model_timing": timing,
            "frame": meta["depth_frame_number"],
            "arms": arms,
        },
        indent=2,
    )
)
