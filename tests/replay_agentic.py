"""Drive the local policy with archived proposals/ACKs; no new physics or model calls."""

import argparse
import json
from pathlib import Path
from dozo.simulation.robodojo import CAMERAS, read_camera, read_state

from dozo.robot_learning.policies.agentic_robotics.agentic_policy_base import run_agentic_policy_episode
from dozo.robot_learning.policies.agentic_robotics.episode import RoboDojoEnvironment


def verify(folder):
    rows = [
        json.loads(line) for line in (folder / "turns.jsonl").read_text().splitlines()
    ]
    actions = [row["data"] for row in rows if row["event"] == "decision"]
    receipts = [row["data"] for row in rows if row["event"] == "feedback"]
    schemas = json.loads((folder / "tool_schemas.json").read_text())
    if (
        not actions
        or len(receipts) != len(actions)
        or not all(a["name"] == "move_eef_chunk" for a in actions)
    ):
        raise ValueError("This replay fixture requires complete move/ACK pairs")

    class Archive:
        def __init__(self):
            self.index = 0
            self.load(receipts[0]["start_step"])

        def load(self, step):
            directory = folder / "sim/observations" / f"{step:06d}"
            self.observation = read_state(directory)
            self.observation["images"] = {
                name: read_camera(directory, name, self.observation) for name in CAMERAS
            }
            # Wall-clock deadlines cannot be replayed across processes or days.
            self.observation["episode_deadline_monotonic"] = None

        def check_alive(self):
            pass

        def move(self, args):
            if args != actions[self.index]["arguments"]:
                raise ValueError("Selected proposal differs from archive")
            receipt = receipts[self.index]
            self.index += 1
            self.load(receipt["end_step"])
            return receipt

    actual = []
    ending, count = run_agentic_policy_episode(
        RoboDojoEnvironment(Archive()),
        lambda obs, feedback, i: actions[i],
        schemas,
        len(actions),
        lambda kind, i, d: actual.append(dict(event=kind, turn=i, data=d)),
    )
    if actual != rows:
        raise ValueError(
            "Reconstructed observations, actions or feedback differ from the recorded turns"
        )
    return dict(
        source=folder.name,
        matched_events=len(actual),
        decisions=count,
        reason=ending,
        recorded_controls=sum(r["acknowledged_controls"] for r in receipts),
        new_model_calls=0,
        new_controls=0,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    print(json.dumps(verify(parser.parse_args().run)))
