"""Read-only inventory of active research grants with no published native record."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from web.resource_catalog import native_published


def inspect(root):
    root = Path(root)
    catalog = root / "var/dozo/access/resources.sqlite3"
    if not catalog.is_file():
        return {"checked": 0, "unresolved": []}
    with closing(sqlite3.connect(catalog.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        pending = {}
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pending_resources'").fetchone():
            pending = {(kind, key): state for kind, key, state in db.execute("SELECT kind,id,state FROM pending_resources")}
        rows = list(db.execute("SELECT kind,id,workspace FROM resources WHERE archived=0 "
                               "AND kind IN ('dataset','training','scene','scene-run','vla','run') ORDER BY kind,id"))
    unresolved = []
    for kind, key, workspace in rows:
        state = pending.get((kind, key))
        if not state and not native_published(root, kind, key):
            state = "missing_native_record"
        if state:
            unresolved.append({"kind": kind, "id": key, "workspace": workspace, "status": state})
    return {"checked": len(rows), "unresolved": unresolved}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    print(json.dumps(inspect(parser.parse_args().root), indent=2))
