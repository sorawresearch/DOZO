"""Compare recorded outcomes and profile measurement coverage in the visible run library."""

import re

from workbench_project import load_project

load_project()
from dozo.robot_learning.evaluation.archive import experiment_record, summarize_records
from workbench_native import cli_folder, directory, read, regular
from workbench_runs import RUN


def _result(archives, row):
    run_id = row["id"]
    if re.fullmatch(RUN, run_id):
        folder = archives / run_id
    else:
        folder = cli_folder(archives, run_id)
    if folder is None or not directory(folder):
        return {}
    path = folder / "result.json"
    return read(path) if regular(path) else {}


def _method(row):
    if row.get("method"):
        return row["method"]
    return "Method unrecorded"


def run_insights(root, rows):
    """Summarize operator-visible records, stratifying scores by simulator/task/method/model.

    Reads final native JSON only. The directory index supplies record identity and
    launcher state. A completed camera hold and a budget-limited policy episode
    therefore stay in the coverage counts without becoming failed task trials.
    """
    archives = root / "var/runs"
    records = [experiment_record(row, _result(archives, row), _method(row))
               for row in rows if not row["trashed"]]
    return summarize_records(records)
