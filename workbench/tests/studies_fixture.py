"""Exercise a fresh Studies catalog, then add a fixture recipe and enable RSI in a disposable root."""
import fcntl
from functools import partial
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
from unittest.mock import patch

PROJECT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(PROJECT / "web"), str(PROJECT / "tests"), str(PROJECT / "web/tests"), str(PROJECT)]
import fixture_study_coin_flip as coin
from dozo.core import research_components
from dozo.robot_learning.evaluation import study_registry, study_runs
from preview_server import Handler
from study_api import start_dispatcher, stop_dispatcher
from simulation_profile import configured_catalog
from workbench_http import WorkbenchHTTPServer
from workbench.bundle import assets


class QuietHandler(Handler):
    def log_message(self, format, *args):
        pass


def main():
    build = Path(os.environ.get("DOZO_FIXTURE_BUNDLE", PROJECT / "workbench/dist"))
    if not (build / "index.html").is_file():
        sys.exit("Build the workbench with npm run build before testing the Studies page.")
    with tempfile.TemporaryDirectory(prefix="dozo-studies-") as temp, configured_catalog():
        root = Path(temp).resolve()
        snapshot = root / "workbench"
        shutil.copytree(build, snapshot)
        manifest = json.loads((snapshot / "bundle.json").read_bytes())
        if manifest.get("schema_version") != 1 or assets(snapshot) != manifest.get("files"):
            raise RuntimeError("The fixture bundle changed during capture. Finish the build and retry.")
        (root / "logs").mkdir()
        registry = root / "studies.json"
        shutil.copyfile(study_registry.SOURCE, registry)
        with_coin = root / "with-coin.json"
        catalog = coin.registry()
        catalog["studies"][:0] = json.loads(registry.read_bytes())["studies"]
        with_coin.write_text(json.dumps(catalog))
        receipt = root / research_components.RECEIPT
        receipt.parent.mkdir(parents=True, exist_ok=True)
        # Recipes run in this interpreter and import the fixture module from tests/.
        environment = {study_runs.INTERPRETER_ENV: sys.executable,
                       "PYTHONPATH": os.pathsep.join(filter(None, (str(PROJECT / "tests"), os.environ.get("PYTHONPATH"))))}
        server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=temp))
        server.allow_unauthenticated_fixture = True
        from telemetry_archive import TelemetryArchive
        server.telemetry = TelemetryArchive(root, "research")
        server.launch_root = root
        server.operators = {"127.0.0.1"}
        server.gpu_mutex = threading.Lock()
        server.gpu_expires = 0
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with patch.object(study_registry, "SOURCE", registry), patch.dict(os.environ, environment):
                fixture = {"origin": f"http://127.0.0.1:{server.server_port}",
                           "registry": str(registry), "withCoin": str(with_coin), "receipt": str(receipt),
                           "components": [*research_components.DEFAULT, "rsi"]}
                start_dispatcher(server)
                try:
                    subprocess.run(["node", str(Path(__file__).with_name("studies.mjs")), json.dumps(fixture)], check=True)
                finally:
                    stop_dispatcher(server)
                    for row in study_runs.runs(root, "local"):
                        if row["state"] in study_runs.ACTIVE or row["state"] == study_runs.WAITING:
                            study_runs.cancel(root, "local", row["id"])
                        worker = study_runs.run_folder(root, row["id"]) / "worker.lock"
                        if worker.is_file():
                            with worker.open() as lock:
                                fcntl.flock(lock, fcntl.LOCK_SH)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    main()
