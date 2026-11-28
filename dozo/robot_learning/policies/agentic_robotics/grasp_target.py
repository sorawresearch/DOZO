"""Select a target pixel from a named observation using the configured vision model."""

import argparse
import json
from pathlib import Path
from time import monotonic

from jsonschema import Draft7Validator
from PIL import Image

from dozo.core import Frame, Observation
from .profile import load_policy
from .agentic_policy_base.agentic_policy_transport import make_decider


def object_schema(properties):
    return {"type": "object", "properties": properties, "required": list(properties),
            "additionalProperties": False}


def main(argv=None):
    """Print the proposed image coordinates and request latency for a simulated task."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path, help="Overhead RGB observation, encoded as PNG or JPEG.")
    parser.add_argument("camera", nargs="?", default="overhead", help="Camera name in the observation.")
    parser.add_argument("--config", type=Path, help="Optional frozen policy settings for this run.")
    parser.add_argument("--target", default="yellow cube", help="Visible object to select for the grasp task.")
    args = parser.parse_args(argv)
    config = load_policy(snapshot=args.config)
    with Image.open(args.image) as image:
        if image.format not in ("PNG", "JPEG") or image.mode != "RGB":
            raise ValueError("Expected an RGB PNG or JPEG.")
        width, height = image.size
        mime = Image.MIME[image.format]
        image.load()
    frame = Frame(args.camera, args.image.read_bytes(), mime, (height, width, 3))
    observation = Observation({"camera": args.camera, "image_size_px": [width, height]}, (frame,))
    params = object_schema({"found": {"type": "boolean"}, "u": {"type": "integer"}, "v": {"type": "integer"}})
    tools = {"select_grasp_target": params}
    wire = object_schema({"name": {"type": "string", "enum": list(tools)}, "arguments": params})
    prompt = ("Select a pixel inside the center of the target's visible top face. The pixel origin is the "
              f"top left. Target description: {args.target}. Set found to false if absent.")
    decide = make_decider(config, prompt, tools, wire)
    start = monotonic()
    result = decide(observation, None, 0)
    Draft7Validator(wire).validate(result)
    selection = result["arguments"]
    if selection["found"] and not (0 <= selection["u"] < width and 0 <= selection["v"] < height):
        raise ValueError("Selected pixel lies outside the supplied image.")
    print(json.dumps({"model": config["model"], "decision": result,
                      "timing": {"request_elapsed_s": monotonic() - start}}))


if __name__ == "__main__":
    main()
