"""Run Home, Monitoring and Getting started on a research gateway that has no Onboard Computer."""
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
sys.path[:0] = [str(PROJECT / "web"), str(PROJECT / "web/tests"), str(PROJECT)]
import site_config
from preview_server import Handler
from workbench_http import WorkbenchHTTPServer
from workbench.bundle import assets


class QuietHandler(Handler):
    def log_message(self, format, *args):
        pass


def main():
    build = Path(os.environ.get("DOZO_FIXTURE_BUNDLE", PROJECT / "workbench/dist"))
    if not (build / "index.html").is_file():
        sys.exit("Build the workbench with npm run build before testing Getting started.")
    profile = site_config.validate_site(json.loads(site_config.FILE.read_text(encoding="utf-8")))
    profile["network"]["workcell"]["enabled"] = False
    with tempfile.TemporaryDirectory(prefix="dozo-start-") as temp, patch.object(site_config, "site", lambda: profile):
        root = Path(temp).resolve()
        snapshot = root / "workbench"
        shutil.copytree(build, snapshot)
        manifest = json.loads((snapshot / "bundle.json").read_bytes())
        if manifest.get("schema_version") != 1 or assets(snapshot) != manifest.get("files"):
            raise RuntimeError("The fixture bundle changed during capture. Finish the build and retry.")
        (root / "logs").mkdir()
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
            fixture = {"origin": f"http://127.0.0.1:{server.server_port}"}
            for suite in sys.argv[1:] or ("start.mjs", "workflow.mjs"):
                subprocess.run(["node", str(Path(__file__).with_name(suite)), json.dumps(fixture)], check=True)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    main()
