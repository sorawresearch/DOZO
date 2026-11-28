"""Two-turn RGB grounding example using a generated image and a CPU."""

import argparse
from io import BytesIO
import json
from PIL import Image

from .agentic_policy_loop import Frame, Observation, run_agentic_policy_episode
from .agentic_policy_providers import ToolAPI

TASK = "Point to a pixel inside the yellow block. Use the point tool and current observation_id."
TOOL = {
    "name": "point",
    "description": "Check a pixel in the current RGB image.",
    "parameters": {
        "type": "object",
        "additionalProperties": False,
        "required": ["observation_id", "u", "v"],
        "properties": {
            "observation_id": {"type": "string"},
            "u": {"type": "integer", "minimum": 0, "maximum": 63},
            "v": {"type": "integer", "minimum": 0, "maximum": 47},
        },
    },
}


class PixelTask:
    def __init__(self):
        self.rgb = Image.new("RGB", (64, 48), "navy")
        self.rgb.paste((255, 220, 0), (22, 12, 35, 24))
        encoded = BytesIO()
        self.rgb.save(encoded, format="PNG")
        self.frame = Frame("overhead", encoded.getvalue(), "image/png", (48, 64, 3))
        self.step, self.found = 0, False

    def observe(self):
        return Observation(
            {"instruction": TASK, "observation_id": str(self.step)},
            (self.frame,),
            "target_verified" if self.found else None,
        )

    def check(self):
        pass

    def execute(self, name, args):
        # Pixel order is (u,v) in Pillow; for an ndarray use rgb[v,u,:].
        # Ground truth is read only in this environment-side evaluator.
        self.found = self.rgb.getpixel((args["u"], args["v"])) == (255, 220, 0)
        self.step += 1
        return {"hit": self.found}


def scripted(obs, feedback, turn):
    # Deliberately miss once to expose feedback in a deterministic CPU example.
    u, v = (27, 18) if feedback == {"hit": False} else (0, 0)
    return {
        "name": "point",
        "arguments": {"observation_id": obs.state["observation_id"], "u": u, "v": v},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--provider", choices=["scripted", "openai", "anthropic"], default="scripted"
    )
    parser.add_argument(
        "--model", help="Vision and function-calling model enabled for your API account"
    )
    args = parser.parse_args()
    if args.provider != "scripted" and not args.model:
        parser.error("--model is required for API providers")
    decide = (
        scripted
        if args.provider == "scripted"
        else ToolAPI(args.provider, args.model, TASK, [TOOL])
    )

    def report(event, turn, data):
        print(json.dumps(dict(event=event, turn=turn, data=data)))

    print(run_agentic_policy_episode(PixelTask(), decide, {"point": TOOL["parameters"]}, 3, report))
