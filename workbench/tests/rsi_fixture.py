"""Run the RSI pages against two loopback gateways: one with the rsi research component installed, one without.

Each installation has its own disposable root, a copy of the workbench bundle, the study dispatcher and the
RSI driver (which does nothing while the component is off). Both read a temporary study registry: the
managed study ``rsi-generation`` from the release registry, the coin-flip fixture study and a small study
whose one parameter is an RSI revision. The RSI profile is a temporary copy with small line defaults, so a
generation of the example plug-in runs in seconds. Nothing is written under the checkout.
"""
import fcntl
from contextlib import ExitStack
from functools import partial
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(PROJECT / "web"), str(PROJECT / "tests"), str(PROJECT / "web/tests"), str(PROJECT)]
import fixture_study_coin_flip as coin
from dozo.core.research_components import RECEIPT
from dozo.robot_learning.evaluation import study_registry, study_runs
from dozo.robot_learning.rsi import profile
from preview_server import Handler
from rsi_api import start_driver, stop_driver
from study_api import start_dispatcher, stop_dispatcher
from simulation_profile import configured_catalog
from workbench_http import WorkbenchHTTPServer
from workbench.bundle import assets

# Small loops: a generation of the example plug-in collects 8 ledger cases and checks 8 promotion pairs.
LINE_DEFAULTS = {"ledger_cases": 8, "promotion_cases": 8, "library_cases": 16, "shortlist_cases": 4, "shortlist": 4}
INPUT_MODULE = "fixture_rsi_input"
INPUT_STUDY = {
    "id": "rsi-input",
    "title": "RSI revision input",
    "description": "A fixture study. It reads one pinned RSI revision and counts its rules.",
    "module": INPUT_MODULE,
    "needs_gpu": False,
    "phases": [{"id": "read", "title": "Read", "description": "Read the pinned revision.", "requires": []}],
    "parameters": [{"name": "revision", "type": "rsi_revision", "default": "", "doc": "The RSI revision to read."}],
}
INPUT_RECIPE = '''"""Read the RSI revision Studies pinned as rsi-revision-revision.json and report its rules."""
import argparse
import hashlib
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--phase", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--request", type=Path, required=True)
    args = parser.parse_args()
    request = json.loads(args.request.read_text())
    content = (args.out / "rsi-revision-revision.json").read_bytes()
    rules = json.loads(content).get("rules", [])
    report = {
        "schema_version": 1, "study": "rsi-input", "phase": args.phase,
        "headline": f"The pinned revision holds {len(rules)} rules.",
        "summary": [{"label": "Rules", "value": len(rules)}], "tables": [], "series": [],
        "pins": {"revision": request["params"]["revision"], "sha256": hashlib.sha256(content).hexdigest()},
        "limitations": ["A fixture. It reads the pinned file and measures nothing."],
    }
    (args.out / "report.json").write_text(json.dumps(report))


if __name__ == "__main__":
    main()
'''


class QuietHandler(Handler):
    def log_message(self, format, *args):
        pass


def settle(server, root):
    """Stop the driver and the dispatcher, cancel every live run and wait for its supervisor to let go."""
    stop_driver(server)
    stop_dispatcher(server)
    for row in study_runs.runs(root, "local"):
        if row["state"] in study_runs.ACTIVE or row["state"] == study_runs.WAITING:
            study_runs.cancel(root, "local", row["id"])
        worker = study_runs.run_folder(root, row["id"]) / "worker.lock"
        if worker.is_file():
            with worker.open() as lock:
                fcntl.flock(lock, fcntl.LOCK_SH)


def installation(stack, base, build, name, rsi):
    """Start one gateway on a fresh root; ``stack`` stops it, its driver and its dispatcher."""
    root = base / name
    root.mkdir()
    snapshot = root / "workbench"
    shutil.copytree(build, snapshot)
    manifest = json.loads((snapshot / "bundle.json").read_bytes())
    if manifest.get("schema_version") != 1 or assets(snapshot) != manifest.get("files"):
        raise RuntimeError("The fixture bundle changed during capture. Finish the build and retry.")
    (root / "logs").mkdir()
    if rsi:
        receipt = root / RECEIPT
        receipt.parent.mkdir(parents=True, exist_ok=True)
        receipt.write_text(json.dumps({"schema_version": 1, "enabled": ["rsi"]}))
    server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=str(root)))
    server.allow_unauthenticated_fixture = True
    from telemetry_archive import TelemetryArchive
    server.telemetry = TelemetryArchive(root, "research")
    server.launch_root = root
    server.operators = {"127.0.0.1"}
    server.gpu_mutex = threading.Lock()
    server.gpu_expires = 0
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def close():
        server.shutdown()
        server.server_close()
        thread.join()

    stack.callback(close)
    start_dispatcher(server)
    start_driver(server)
    stack.callback(settle, server, root)
    return server


def main():
    build = Path(os.environ.get("DOZO_FIXTURE_BUNDLE", PROJECT / "workbench/dist"))
    if not (build / "index.html").is_file():
        sys.exit("Build the workbench with npm run build before testing the RSI pages.")
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="dozo-rsi-") as temp, configured_catalog(), ExitStack() as stack:
        base = Path(temp).resolve()
        release = json.loads(study_registry.SOURCE.read_bytes())
        registry = base / "studies.json"
        managed = next(row for row in release["studies"] if row["id"] == "rsi-generation")
        registry.write_text(json.dumps({**release, "studies": [managed, *coin.registry()["studies"], INPUT_STUDY]}))
        rsi_profile = base / "rsi.json"
        document = json.loads(profile.SOURCE.read_bytes())
        document["line_defaults"].update(LINE_DEFAULTS)
        rsi_profile.write_text(json.dumps(document))
        recipes = base / "recipes"
        recipes.mkdir()
        (recipes / (INPUT_MODULE + ".py")).write_text(INPUT_RECIPE)
        # Recipes run in this interpreter: the coin flip from tests/, the revision reader from the temporary root.
        # The gateway resolves the same sources for the code revision it pins at launch.
        path = os.pathsep.join(filter(None, (str(recipes), str(PROJECT / "tests"), os.environ.get("PYTHONPATH"))))
        stack.enter_context(patch.object(sys, "path", [str(recipes), *sys.path]))
        stack.enter_context(patch.object(study_registry, "SOURCE", registry))
        stack.enter_context(patch.object(profile, "SOURCE", rsi_profile))
        stack.enter_context(patch.dict(os.environ, {study_runs.INTERPRETER_ENV: sys.executable, "PYTHONPATH": path}))
        on = installation(stack, base, build, "on", rsi=True)
        off = installation(stack, base, build, "off", rsi=False)
        # With the component off, no driver thread runs.
        assert on.rsi_driver.is_alive() and getattr(off, "rsi_driver", None) is None
        # The script removes the `on` receipt at the end, so RSI is off in an installation that holds generation runs.
        hosts = {"on": f"http://127.0.0.1:{on.server_port}", "off": f"http://127.0.0.1:{off.server_port}",
                 "on_receipt": str(on.launch_root / RECEIPT)}
        subprocess.run(["node", str(Path(__file__).with_name("panel-loading.mjs")), hosts["on"], "rsi"], check=True)
        if "--panels-only" in sys.argv:
            return
        subprocess.run(["node", str(Path(__file__).with_name("rsi.mjs")), json.dumps(hosts)], check=True)
    assert not any(thread.name == "rsi-driver" for thread in threading.enumerate())
    print(f"RSI fixture finished in {time.monotonic() - started:.1f} s.")


if __name__ == "__main__":
    main()
