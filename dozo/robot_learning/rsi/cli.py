"""Drive RSI lines from a shell on the research host.

    python -m dozo.robot_learning.rsi.cli --root ROOT step
    python -m dozo.robot_learning.rsi.cli --root ROOT drain
    python -m dozo.robot_learning.rsi.cli --root ROOT undrain
    python -m dozo.robot_learning.rsi.cli --root ROOT list [--workspace W]

``ROOT`` is the installation root that holds ``var/dozo/rsi``. ``step`` runs the same step as the gateway's
driver thread, then starts waiting RSI generation runs that have room, so a host without the gateway still
makes progress; other studies' waiting runs are left to the gateway's dispatcher. It prints one line per
event. ``drain`` stops new generations before a release: running lines finish their current generation and
admit no next one until ``undrain`` or the next gateway start. ``list`` prints one JSON object per line,
newest first; a line whose record cannot be read is listed last, with its ID and its ``error``. Every
command exits 2 when the rsi research component is not installed on ``ROOT``.
"""

import argparse
import json
from pathlib import Path
import sys

from dozo.core import research_components
from dozo.robot_learning.evaluation import study_runs
from dozo.robot_learning.rsi import driver, store

FIELDS = ("id", "workspace", "title", "state", "reason", "generation", "current", "active_run", "pending")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("step", help="settle finished generation runs and admit the next ones")
    commands.add_parser("drain", help="admit no new generation until undrain")
    commands.add_parser("undrain", help="admit generations again")
    listing = commands.add_parser("list", help="print the lines as JSON")
    listing.add_argument("--workspace")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    if not research_components.enabled(root, "rsi"):
        print(f"The rsi research component is not installed in {root}. "
              "Install the release with rsi in --research-components to drive RSI lines.", file=sys.stderr)
        return 2
    if args.command == "step":
        for event in driver.step(root):
            print(event)
        for run_id in study_runs.dispatch(root, owner_kind=driver.KIND):
            print(f"started {run_id}")
    elif args.command == "drain":
        driver.drain(root)
        print("RSI admits no new generation until undrain or the next gateway start.")
    elif args.command == "undrain":
        driver.undrain(root)
        print("RSI admits generations again.")
    else:
        try:
            for workspace in [args.workspace] if args.workspace else driver.workspaces(root):
                rows, unreadable = store.scan(root, workspace)
                for line in rows:
                    try:
                        row = {**{key: line.get(key) for key in FIELDS},
                               "generations": line["settings"]["generations"], "error": None}
                    except (KeyError, TypeError):
                        row = _unreadable(line.get("id"), workspace, f"The record of line {line.get('id')} is unreadable.")
                    print(json.dumps(row))
                for line_id, message in unreadable:
                    print(json.dumps(_unreadable(line_id, workspace, message)))
        except ValueError as error:
            raise SystemExit(str(error)) from None
    return 0


def _unreadable(line_id, workspace, message):
    """A row for a line whose record cannot be read: its ID, its workspace and the error."""
    return {**dict.fromkeys(FIELDS), "id": line_id, "workspace": workspace, "generations": None, "error": message}


if __name__ == "__main__":
    sys.exit(main())
