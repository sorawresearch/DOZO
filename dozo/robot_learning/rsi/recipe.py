"""The ``rsi-generation`` study recipe: one generation of an RSI line, run by Studies.

The RSI driver admits a run of the managed study ``rsi-generation`` through ``study_runs.launch_managed``
with the files :func:`inputs` returns, so they are in the run folder, read-only and pinned, before the run
starts. Studies then runs ``python -m dozo.robot_learning.rsi.recipe --phase generation --out RUN --request
RUN/request.json``, whose parameters are ``line``, ``generation`` and ``input_sha256``.

``input.json`` (``dozo.rsi.input.v1``) holds ``schema``, ``replay`` (``records.REPLAY``), ``line``,
``workspace``, ``generation``, ``seed``, ``stream_key``, ``plugin`` (the profile entry), ``plugin_digest``
(``records.digest`` of the entry), ``settings`` (exactly the fields of :class:`loop.Settings`),
``incumbent`` (``{"revision", "sha256"}`` or null), ``carried`` (``{"sha256"}`` or null) and ``previous``
(``{"decision_sha256", "verdict"}`` or null; the digest is null for a ``manual`` verdict without a record).
The pinned files are ``incumbent.json`` (the canonical artifact, so its digest is the revision's
``sha256``), ``carried.json`` (``loop.Carried.to_json()``) and ``previous-decision.json``.

The recipe checks that ``input.json`` hashes to ``input_sha256``, that it names this run's line and
generation, that its plug-in entry matches ``plugin_digest`` and that every pinned file matches its digest,
and exits nonzero with a message naming what does not match. It imports the pinned plug-in, runs
:func:`loop.run_generation` and writes, each once and read-only:

- ``decision.json``: canonical ``Output.decision``. It depends only on the inputs, so a rerun of the same
  files writes the same bytes;
- ``next-carried.json``: canonical ``Output.carried.to_json()``, the next generation's ``carried.json``;
- ``cases.jsonl``: one canonical case per line;
- ``initial.json``, ``candidate.json``, ``adjusted.json`` and ``rollback.json`` (``Output.rolled_back_to``),
  each canonical, when present;
- ``report.json`` last: the Studies report (headline, verified rates, credit and gate tables, limitations).

``progress.json`` (``{"stage", "done", "total"}``) is replaced as the generation runs. A plug-in exception
ends the process with its traceback and a nonzero status, which Studies records as ``exit_code``.
"""

import argparse
from dataclasses import fields
import hashlib
import heapq
import json
from pathlib import Path

from dozo.core.records import write_json
from dozo.data.integrity import IntegrityError

from . import loop, plugins, records

INPUT = "dozo.rsi.input.v1"
SETTINGS = tuple(f.name for f in fields(loop.Settings))
KEYS = frozenset({"schema", "replay", "line", "workspace", "generation", "seed", "stream_key", "plugin",
                  "plugin_digest", "settings", "incumbent", "carried", "previous"})
ARTIFACTS = (("initial", "initial.json"), ("candidate", "candidate.json"), ("adjusted", "adjusted.json"),
             ("rolled_back_to", "rollback.json"))
STAGES = {"collect": "Collecting cases", "gate": "Checking the candidate"}
HEADLINES = {"promote": "the gate promoted the candidate", "reject": "the gate rejected the candidate",
             "skip": "the candidate's predicted gain was too small to test",
             "rollback": "the provisional promotion failed its rollback check", "none": "no candidate was proposed"}
LIMITATIONS = [
    "Development checks only. The gate compares the candidate and the incumbent on development keys drawn for "
    "this generation; this run is not a sealed evaluation of either artifact.",
    "Rates describe the plug-in's target under the line's parameters, on this generation's keys only.",
]
MAX_CREDIT_ROWS = 2_000
# Escaped Unicode labels alone can exceed the default 4 MiB Studies report limit.
MAX_CREDIT_BYTES = 2 * 1024 * 1024
UNSUPPORTED_CONTROLS = {i: "\ufffd" for i in range(32) if chr(i) not in "\n\t"}


def inputs(*, line, workspace, generation, seed, stream_key, plugin, settings, incumbent=None, carried=None,
           previous=None):
    """The files of one generation run, as canonical bytes: ``input.json`` and the files it pins.

    ``plugin`` is the profile entry. ``settings`` holds at least the :class:`loop.Settings` fields; a line's
    settings may hold more, and only those fields are kept. ``incumbent`` is None or ``(revision ID,
    artifact)``, ``carried`` None or a :class:`loop.Carried`, ``previous`` None or a :class:`loop.Previous`.
    The run's ``input_sha256`` is the SHA-256 of ``files["input.json"]``.
    """
    chosen = {name: settings[name] for name in SETTINGS}
    loop.Settings(**chosen)  # refuse here what the recipe would refuse
    files = {}

    def pin(name, value):
        files[name] = records.canonical(value)
        return hashlib.sha256(files[name]).hexdigest()

    document = {
        "schema": INPUT, "replay": records.REPLAY, "line": line, "workspace": workspace, "generation": generation,
        "seed": seed, "stream_key": stream_key, "plugin": plugin, "plugin_digest": records.digest(plugin),
        "settings": chosen,
        "incumbent": None if incumbent is None else {"revision": incumbent[0],
                                                     "sha256": pin("incumbent.json", incumbent[1])},
        "carried": None if carried is None else {"sha256": pin("carried.json", carried.to_json())},
        "previous": None if previous is None else {
            "decision_sha256": None if previous.decision is None else pin("previous-decision.json", previous.decision),
            "verdict": previous.verdict},
    }
    if settings.get("generations") == generation + 1 and chosen["gate"] == "paired_sequential":
        document["terminal"] = True
    files["input.json"] = records.canonical(document)
    return files


def _input(folder, params):
    """``input.json`` of the run, checked against the run's parameters."""
    try:
        data = (folder / "input.json").read_bytes()
    except FileNotFoundError:
        raise SystemExit("input.json is missing from the run folder.") from None
    actual, expected = hashlib.sha256(data).hexdigest(), params.get("input_sha256")
    if actual != expected:
        raise SystemExit(f"input.json: the input does not match input_sha256 {expected!r} (its SHA-256 is {actual}).")
    document = json.loads(data)
    if (not isinstance(document, dict) or set(document) - {"terminal"} != KEYS
            or type(document.get("terminal", False)) is not bool):
        raise SystemExit("input.json needs exactly the fields " + ", ".join(sorted(KEYS)) + ".")
    if document["schema"] != INPUT or document["replay"] != records.REPLAY:
        raise SystemExit(f"input.json is not {INPUT} under {records.REPLAY}.")
    if (document["line"], document["generation"]) != (params.get("line"), params.get("generation")):
        raise SystemExit("input.json names another line or generation than this run.")
    if type(document["seed"]) is not int or type(document["stream_key"]) is not int:
        raise SystemExit("input.json: seed and stream_key are integers.")
    if not isinstance(document["plugin"], dict) or records.digest(document["plugin"]) != document["plugin_digest"]:
        raise SystemExit("input.json: the plug-in entry does not match plugin_digest.")
    if not isinstance(document["settings"], dict) or set(document["settings"]) != set(SETTINGS):
        raise SystemExit("input.json: settings need exactly the fields " + ", ".join(SETTINGS) + ".")
    return document


def _pinned(folder, name, sha256):
    try:
        return records.read_verified(folder / name, sha256)
    except FileNotFoundError:
        raise SystemExit(f"{name} is pinned by input.json but missing from the run folder.") from None
    except IntegrityError:
        raise SystemExit(f"{name} does not match its SHA-256 in input.json.") from None


def _credit_table(scores, limitations):
    """Keep the highest scores that fit in the Studies display. The decision holds every rule."""
    rows = []
    remaining = MAX_CREDIT_BYTES - 2  # Array brackets.
    abbreviated = False
    for rule, score in heapq.nsmallest(MAX_CREDIT_ROWS, scores.items(), key=lambda item: (-item[1], item[0])):
        label = rule[:400].translate(UNSUPPORTED_CONTROLS)
        if label != rule:
            label = f"{label[:380]}... ({records.digest(rule)[:12]})"
        row = [label, score]
        remaining -= len(records.canonical(row)) + bool(rows)
        if remaining < 0:
            break
        rows.append(row)
        abbreviated = abbreviated or label != rule
    if len(rows) < len(scores) or abbreviated:
        note = f"The credit table shows {len(rows)} of {len(scores)} rules."
        if abbreviated:
            note += " A digest suffix marks shortened rule IDs."
        limitations.append(note + " See decision.json for all rule IDs and scores.")
    return {"title": "Credit", "columns": ["Rule", "Score"], "rows": rows}


def report(study, phase, document, input_sha256, output, decision_sha256):
    """The Studies report of one generation."""
    decision = output.decision
    outcome, gate, cases, proposal = decision["outcome"], decision["gate"], decision["cases"], decision["proposal"]
    headline = f"Generation {decision['generation']}: {outcome}, {HEADLINES[outcome]}"
    if proposal:
        headline += f" ({proposal['rule']})"
    if decision["approval"] == "editor" and outcome in ("promote", "rollback"):
        headline += "; it awaits an editor's verdict"
    assigned = gate["assigned"] if gate else 0
    submitted = cases["succeeded"] + cases["failed"]
    paired = "Paired development checks on the same keys as the other artifact."
    summary = [
        {"label": "Incumbent verified rate", "value": gate["incumbent"] / assigned if assigned else None,
         "n": assigned, "note": paired},
        {"label": "Candidate verified rate", "value": gate["candidate"] / assigned if assigned else None,
         "n": assigned, "note": paired},
        {"label": "Deployment success rate", "value": cases["succeeded"] / submitted if submitted else None,
         "n": submitted, "note": "Corrections the incumbent submitted on this generation's ledger keys."},
        {"label": "Cases handled", "value": cases["handled"], "n": cases["keys"]},
        {"label": "Target executions", "value": decision["executions"]},
    ]
    if proposal and proposal["predicted_gain"] is not None:
        summary.append({"label": "Predicted gain", "value": proposal["predicted_gain"],
                        "note": "The proposer's paired prediction on the library, before the gate."})
    limitations = list(LIMITATIONS)
    tables = [_credit_table(decision["credit"], limitations)]
    if gate:
        rows = [["Gate", gate["gate"]], ["Decision", gate["decision"]], ["Paired keys assigned", assigned],
                ["Incumbent verified", gate["incumbent"]], ["Candidate verified", gate["candidate"]],
                ["Healthy pass-to-fail fraction", gate["healthy_flipped"]], ["Probability", gate["probability"]],
                ["Executions", gate["executions"]], ["Provisional", gate["provisional"]],
                ["Stopped early", gate["stopped_early"]]]
        rows += [[label, gate[name]] for label, name in (("Prior mean", "prior_mean"), ("Prior variance", "prior_variance"))
                 if name in gate]
        tables.append({"title": "Gate", "columns": ["Measure", "Value"], "rows": rows})
    pins = {"line": document["line"], "workspace": document["workspace"], "generation": document["generation"],
            "seed": document["seed"], "stream_key": document["stream_key"], "plugin": document["plugin"].get("id"),
            "plugin_digest": document["plugin_digest"], "input_sha256": input_sha256, "replay": records.REPLAY,
            "incumbent_sha256": decision["incumbent_sha256"], "decision_sha256": decision_sha256, "outcome": outcome}
    return {"schema_version": 1, "study": study, "phase": phase,
            "headline": (headline + ".")[:400].translate(UNSUPPORTED_CONTROLS),
            "summary": summary, "tables": tables, "series": [], "pins": pins, "limitations": limitations}


def run(phase, folder, request):
    """Run the generation pinned in ``folder`` and write its records there."""
    if phase != "generation":
        raise SystemExit("rsi-generation has one phase, generation.")
    params = request["params"]
    document = _input(folder, params)
    # Every digest is checked before any plug-in code is imported.
    pinned = document["incumbent"]
    incumbent = None if pinned is None else _pinned(folder, "incumbent.json", pinned["sha256"])
    pinned = document["carried"]
    carried = loop.Carried() if pinned is None else loop.Carried.from_json(_pinned(folder, "carried.json", pinned["sha256"]))
    pinned, previous = document["previous"], None
    if pinned is not None:
        sha256 = pinned["decision_sha256"]
        decision = None if sha256 is None else _pinned(folder, "previous-decision.json", sha256)
        previous = loop.Previous(decision, pinned["verdict"])
    settings = loop.Settings(**document["settings"])
    plugin = plugins.load(document["plugin"])
    evaluator = plugins.load_evaluator(plugin)

    def progress(stage, done, total):
        write_json(folder / "progress.json", {"stage": STAGES.get(stage, stage), "done": done, "total": total})

    output = loop.run_generation(plugin=plugin, evaluator=evaluator, settings=settings, seed=document["seed"],
                                 stream_key=document["stream_key"], generation=document["generation"],
                                 incumbent=incumbent, carried=carried, previous=previous, progress=progress,
                                 terminal=document.get("terminal", False))
    decision_sha256 = records.write_once(folder / "decision.json", output.decision)
    records.write_once(folder / "next-carried.json", output.carried.to_json())
    records.write_once(folder / "cases.jsonl", b"".join(records.canonical(case) + b"\n" for case in output.cases))
    for attribute, name in ARTIFACTS:
        value = getattr(output, attribute)
        if value is not None:
            records.write_once(folder / name, value)
    records.write_once(folder / "report.json", report(request["study_id"], phase, document, params["input_sha256"],
                                                      output, decision_sha256))


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run one generation of an RSI line (the rsi-generation study).")
    parser.add_argument("--phase", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--request", type=Path, required=True)
    args = parser.parse_args(argv)
    run(args.phase, args.out, json.loads(args.request.read_bytes()))


if __name__ == "__main__":
    main()
