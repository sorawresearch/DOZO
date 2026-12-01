"""Launch and read study runs from a shell on the research host.

    python -m dozo.robot_learning.evaluation.study_cli --root ROOT catalog
    python -m dozo.robot_learning.evaluation.study_cli --root ROOT launch STUDY PHASE \
        [--param name=value ...] [--parent phase=study-run-... ...]
    python -m dozo.robot_learning.evaluation.study_cli --root ROOT list [--study STUDY]
    python -m dozo.robot_learning.evaluation.study_cli --root ROOT show RUN [--log]
    python -m dozo.robot_learning.evaluation.study_cli --root ROOT wait RUN
    python -m dozo.robot_learning.evaluation.study_cli --root ROOT cancel RUN

``ROOT`` is the installation root that holds ``var/dozo/studies``. The
commands use the same admission, supervision and sealing as the gateway,
so a run started here appears on the Studies page and the reverse. The
caller is whoever can write ``ROOT``; the gateway's account and
capability checks do not apply to a local shell. ``--workspace`` selects
the workspace the run belongs to and ``--actor`` the name recorded on it.

Parameter values are parsed by the registry: ``--param seed=7`` becomes
an integer when the study declares ``seed`` as one. ``wait`` exits 0 for
a completed run and 1 for any other final state.
"""

import argparse
import getpass
import json
import sys
import time
from pathlib import Path

from dozo.robot_learning.evaluation import study_registry, study_runs


def _pairs(items, what):
    out = {}
    for item in items or ():
        name, separator, value = item.partition("=")
        if not separator or not name:
            raise SystemExit(f"Write each {what} as name=value, not {item!r}.")
        out[name] = value
    return out


def _typed(entry, phase, raw):
    """Turn shell strings into the JSON types the registry declares."""
    declared = {row["name"]: row for row in study_registry.applicable(entry, phase)}
    params = {}
    for name, text in raw.items():
        kind = declared.get(name, {}).get("type")
        try:
            params[name] = int(text) if kind == "int" else float(text) if kind == "float" else text
        except ValueError:
            raise SystemExit(f"Parameter {name} is declared as {kind}; {text!r} is not one.") from None
    return params


def _brief(job, progress=None):
    row = {key: job.get(key) for key in ("id", "study_id", "phase", "state", "reason", "message")}
    if progress:
        row["progress"] = progress
    return row


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--workspace", default="local")
    parser.add_argument("--actor", default=getpass.getuser())
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("catalog")
    listing = commands.add_parser("list")
    listing.add_argument("--study")
    launch = commands.add_parser("launch")
    launch.add_argument("study")
    launch.add_argument("phase")
    launch.add_argument("--param", action="append")
    launch.add_argument("--parent", action="append")
    for name in ("show", "wait", "cancel"):
        sub = commands.add_parser(name)
        sub.add_argument("run")
        if name == "show":
            sub.add_argument("--log", action="store_true", help="print the log tail instead of the summary")
        if name == "wait":
            sub.add_argument("--interval", type=float, default=10.0, help="seconds between checks")
    args = parser.parse_args(argv)
    root = args.root.resolve()
    try:
        if args.command == "catalog":
            studies, _, revision = study_registry.catalog(root, args.workspace)
            print(json.dumps({"revision": revision, "studies": [
                {"id": entry["id"], "title": entry["title"], "needs_gpu": entry["needs_gpu"], "source": entry["source"],
                 "phases": [{"id": phase["id"], "requires": phase["requires"]} for phase in entry["phases"]],
                 "parameters": [{key: row.get(key) for key in ("name", "type", "default", "phases")}
                                for row in entry["parameters"]]} for entry in studies.values()]}, indent=2))
        elif args.command == "list":
            for job in study_runs.runs(root, args.workspace, args.study):
                print(json.dumps(_brief(job, study_runs.read_progress(study_runs.run_folder(root, job["id"])))))
        elif args.command == "launch":
            studies, _, _ = study_registry.catalog(root, args.workspace)
            entry = studies.get(args.study)
            if entry is None:
                raise SystemExit(f"Unknown study {args.study!r}. Run catalog to list the registered studies.")
            body = {"study_id": args.study, "phase": args.phase,
                    "params": _typed(entry, args.phase, _pairs(args.param, "parameter")),
                    "parents": _pairs(args.parent, "parent")}
            print(json.dumps(_brief(study_runs.launch(root, args.workspace, args.actor, body))))
        elif args.command == "show":
            detail = study_runs.detail(root, args.workspace, args.run)
            if args.log:
                sys.stdout.write(detail["log_tail"])
            else:
                report = detail["report"] or {}
                print(json.dumps({**_brief(detail, detail["progress"]), "headline": report.get("headline"),
                                  "summary": report.get("summary"), "report_error": detail["report_error"],
                                  "files": [row["name"] for row in detail["files"]]}, indent=2))
        elif args.command == "wait":
            while True:
                folder, job = study_runs.get(root, args.workspace, args.run)
                if job["state"] not in study_runs.ACTIVE:
                    print(json.dumps(_brief(job)))
                    return 0 if job["state"] == "completed" else 1
                time.sleep(args.interval)
        else:
            print(json.dumps(_brief(study_runs.cancel(root, args.workspace, args.run))))
    except KeyError as exc:
        raise SystemExit(str(exc.args[0]) if exc.args else "Unknown study or run.") from None
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    return 0


if __name__ == "__main__":
    sys.exit(main())
