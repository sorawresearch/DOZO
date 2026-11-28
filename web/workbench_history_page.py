"""Search scoped archive metadata and project only the visible run history rows."""

from pathlib import Path

from dozo.data import DatasetStore
from simulation_catalog import get_catalog
from workbench_native import cli_folder


def history_page(root, rows, params, operator, default_limit):
    if set(params) - {"view", "location", "limit", "page", "simulator", "q"}:
        raise ValueError("Unknown history filter.")
    limit = int(params.get("limit", [default_limit])[0])
    page = int(params.get("page", ["0"])[0])
    location = params.get("location", ["runs"])[0]
    query = params.get("q", [""])[0]
    engine = params.get("simulator", [""])[0]
    if not 1 <= limit <= 500 or page < 0 or location not in ("runs", "trash") or len(query) > 256:
        raise ValueError("Invalid run history filters or page.")
    catalog = get_catalog()
    sims = {s["id"]: s for s in (*catalog["simulators"], *catalog["archive_simulators"])}
    if engine and engine not in sims:
        raise ValueError("Unknown simulator.")
    terms = query.casefold().split()
    counts = {"runs": 0, "trash": 0}
    filtered = []
    for row in rows:
        bucket = "trash" if row["trashed"] else "runs"
        counts[bucket] += 1
        if bucket != location or (engine and engine != row.get("simulator")):
            continue
        if terms:
            sim = sims.get(row.get("simulator"), {})
            task = next((t for t in sim.get("tasks", ()) if row.get("task") in (t["id"], t["label"])), {})
            values = [row.get(k) for k in ("name", "id", "task", "preset", "simulator", "method", "model", "source", "state", "outcome")]
            values.extend([sim.get("label"), task.get("label"), (row.get("outcome") or "").replace("_", " ")])
            if row.get("source") == "cli":
                values.append("command line command-line")
            haystack = " ".join(str(value) for value in values if value is not None).casefold()
            if not all(term in haystack for term in terms):
                continue
        filtered.append(row)
    total = len(filtered)
    page = min(page, max(0, (total - 1) // limit))
    visible = filtered[page * limit:(page + 1) * limit]
    if operator and location == "runs":
        archive = Path(root) / "var/runs"
        def source(row):
            identity = row["id"]
            folder = cli_folder(archive, identity) if identity.startswith("cli~") else archive / identity
            return {**row, "dataset_channel": DatasetStore.channel_for(row, folder)}
        visible = [source(row) for row in visible]
    return {"operator": operator, "records": visible, "page": page, "total": total, "counts": counts}
