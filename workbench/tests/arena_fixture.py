"""Serve the built workbench with Model arena data on loopback, with disposable lab runs.

python3 tests/arena_fixture.py            # serve until interrupted; prints the URL
python3 tests/arena_fixture.py --test     # run tests/arena.mjs, arena-imports.mjs and assistant.mjs against it and exit
python3 tests/arena_fixture.py --assistant-only   # only the research assistant suite
DOZO_ARENA_BUILD=/path/to/dist serves another build folder.
"""
from functools import partial
import json
import hashlib
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading
import time

PROJECT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(PROJECT / "web"), str(PROJECT)]
from accounts import Accounts
from preview_server import Handler
from workbench_http import WorkbenchHTTPServer
from dozo.model_arena import leaderboards as arena, imports as arena_imports
from dozo.data.integrity import digest_json
from dozo.training import vla_runs
from unittest.mock import patch


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


def seed(root):
    runs = root / "var/dozo/vla/runs"
    now = time.time()
    def run(run_id, job, bench=None):
        folder = runs / run_id
        folder.mkdir(parents=True)
        record = {"id": run_id, "created_at": now - 86400, "updated_at": now - 3600, "has_checkpoint": False,
                  "recipe": None, "suite": None, "parent_id": None, "label": "Arena fixture", **job}
        (folder / "job.json").write_text(json.dumps(record))
        if record["has_checkpoint"]:
            (folder / "checkpoint").mkdir()
        if bench:
            (folder / "benchmark.json").write_text(json.dumps(bench))
    a, b, c = ("vla-" + ch * 32 for ch in "abc")
    run(a, {"kind": "finetune", "state": "completed", "has_checkpoint": True, "recipe": "openvla-lora", "label": "OpenVLA 7B · LoRA"})
    run(b, {"kind": "foundation", "state": "completed", "has_checkpoint": True, "model_id": "pi05", "label": "π0.5 · Fine-tuning"})
    run(c, {"kind": "finetune", "state": "completed", "has_checkpoint": True, "recipe": "openvla-lora", "label": "OpenVLA 7B · LoRA"})
    for i, (parent, suite, rate, episodes) in enumerate([
        (a, "libero-spatial-coverage", 0.8, 10), (b, "libero-spatial-coverage", 0.9, 10), (c, "libero-spatial-coverage", 0.6, 10),
        (a, "libero-spatial-smoke", 1.0, 2), (b, "libero-spatial-smoke", 0.5, 2),
    ]):
        run("vla-" + f"{i:x}" * 32 if i < 10 else "", {"kind": "benchmark", "state": "completed", "parent_id": parent, "suite": suite},
            {"metrics": {"success_rate": rate}, "episodes": episodes, "kind": "simulation"})

    run("vla-" + "d" * 32, {"kind":"benchmark", "parent_id":a, "suite":"libero-heldout-actions", "state":"failed",
                              "error":"No GPU device available during this fixture run."})
    run("vla-" + "e" * 32, {"kind":"benchmark", "parent_id":a, "suite":"libero-heldout-actions", "state":"completed"},
        {"metrics":{"token_accuracy":0.375}, "kind":"offline", "samples":16, "episodes":1})

    # Two native-style sealed fixture reports use the same feature split and normalization.
    # Older reports above remain readable with unverified protocols.
    def write(path, value):
        raw = json.dumps(value).encode()
        path.write_bytes(raw)
        return hashlib.sha256(raw).hexdigest()
    def actions(folder, rows):
        raw = b"".join(json.dumps(row).encode() + b"\n" for row in rows)
        (folder / "actions.jsonl").write_bytes(raw)
        return hashlib.sha256(raw).hexdigest()
    for i, (parent, rate) in enumerate(((a, 0.5), (c, 0.75))):
        folder = runs / parent
        parent_files = {name: write(folder/name, value) for name, value in
                        (("report.json", {}), ("normalization.json", {"quantiles":[0,1]}), ("dataset.json", [{"task":"task", "episode":0,"split":"validation","frames":list(range(16))}]))}
        write(folder/"artifacts.json", parent_files)
        write(folder/"job.json", {**json.loads((folder/"job.json").read_text()), "artifact_digest":digest_json(parent_files)})
        run_id = "vla-" + f"{80+i:032x}"
        source = {"run_id":parent, "report_sha256":parent_files["report.json"]}
        protocol = {"suite":"libero-heldout-actions", "kind":"offline"}
        report = {"suite":"libero-heldout-actions", "config_revision":digest_json(protocol), "status":"completed", "checkpoint":source,
                  "planned_episodes":1,"episodes":1,"samples":16, "kind":"offline", "metrics":{"token_accuracy":rate}}
        run(run_id, {"kind":"benchmark", "parent_id":parent, "suite":report["suite"], "state":"completed",
                     "config_digest":report["config_revision"], "parent_artifact_digest":digest_json(parent_files)})
        dest = runs/run_id
        rows = [dict(task="task", episode=0, frame=frame, stage=stage, target_tokens=[7]*7,
                     predicted_tokens=[7 if frame * 7 + token < rate * 16 * 7 else 0 for token in range(7)])
                for stage in ("base","adapted") for frame in range(16)]
        files = {"benchmark.json":write(dest/"benchmark.json", report), "actions.jsonl":actions(dest, rows),
                 "config.json":write(dest/"config.json",protocol)}
        write(dest/"artifacts.json", files)
        write(dest/"job.json", {**json.loads((dest/"job.json").read_text()),"artifact_digest":digest_json(files)})

    # Continuous-action scores retain their native scale. Both fixture checkpoints use
    # the training dataset pinned to the native evaluator and share the held-out frames.
    pi_suite = next(suite for suite in vla_runs.catalog()[0]["suites"] if suite.get("foundation_model") == "pi05")
    second = "vla-" + "f" * 32
    run(second, {"kind":"foundation", "state":"completed", "label":"Second π0.5 checkpoint", "has_checkpoint":True})
    for i, (parent, rmse) in enumerate(((b, 0.0625), (second, 0.125))):
        folder = runs / parent
        config = {"binding":{"digest":pi_suite["eligible_training_dataset_sha256"]}}
        write(folder/"config.json", config)
        parent_files = {"report.json":write(folder/"report.json", {"stage":"finetune"})}
        write(folder/"artifacts.json", parent_files)
        write(folder/"job.json", {**json.loads((folder/"job.json").read_text()), "kind":"foundation", "model_id":"pi05",
              "stage":"finetune", "dataset_sha256":config["binding"]["digest"], "config_digest":digest_json(config),
              "artifact_digest":digest_json(parent_files)})
        run_id = "vla-" + f"{90+i:032x}"
        protocol = {"suite":pi_suite["id"], "kind":"offline", "headline_metric":"translation_rmse",
                    "episode":{"id":1,"sha256":"f"*64}, "frames":[1,3]}
        report = {"suite":pi_suite["id"], "config_revision":digest_json(protocol), "status":"completed",
                  "planned_episodes":1, "episodes":1, "samples":2, "kind":"offline", "headline_metric":"translation_rmse",
                  "data_source":{"sha256":"f"*64, "frames":[1,3]}, "metrics":{"translation_rmse":rmse}, "errors":0,
                  "tasks":[{"id":"reach","label":"Reach target","samples":2,"episodes":1,"planned_episodes":1,
                            "errors":0,"metrics":{"translation_rmse":rmse}}],
                  "checkpoint":{"run_id":parent, "report_sha256":parent_files["report.json"]}}
        run(run_id, {"kind":"benchmark", "state":"completed", "updated_at":now - 10 + i, "parent_id":parent, "suite":pi_suite["id"],
                     "parent_artifact_digest":digest_json(parent_files), "config_digest":report["config_revision"]})
        dest = runs/run_id
        rows = [dict(episode=1, frame=frame, target=[0]*7, prediction=[rmse]*3 + [0]*4) for frame in protocol["frames"]]
        files = {"benchmark.json":write(dest/"benchmark.json",report), "config.json":write(dest/"config.json",protocol),
                 "actions.jsonl":actions(dest, rows)}
        write(dest/"artifacts.json",files)
        write(dest/"job.json",{**json.loads((dest/"job.json").read_text()), "artifact_digest":digest_json(files)})


    # The detailed run and training-comparison APIs open the archived catalog for each run.
    profile = {"metrics":[]}
    for folder in runs.iterdir():
        record = json.loads((folder / "job.json").read_bytes())
        config_file = folder / "config.json"
        config = json.loads(config_file.read_bytes()) if config_file.exists() else {}
        if record["kind"] == "foundation":
            record["recipe"] = record["model_id"] + ".finetune"
            record["binding_digest"] = digest_json(config["binding"])
            config.update(model={"stages":{"finetune":{"metrics":[]}}}, stage="finetune")
        write(config_file, config)
        key = record["recipe"] or record["suite"]
        choices = {key:{k:v for k,v in config.items() if k != "binding"}}
        record["config_digest"] = digest_json(config)
        record["config_revision"] = digest_json([profile, choices])
        vla_runs.pin_catalog(root, profile, choices, record["config_revision"])
        if record["state"] == "completed" and not record.get("artifact_digest"):
            files = vla_runs.inventory(folder)
            write(folder/"artifacts.json", files)
            record["artifact_digest"] = digest_json(files)
        write(folder/"job.json",record)


def main():
    import os
    build = Path(os.environ.get("DOZO_ARENA_BUILD", PROJECT / "workbench/dist"))
    if not (build / "index.html").is_file():
        sys.exit("Build the workbench with npm run build first.")
    with tempfile.TemporaryDirectory(prefix="dozo-arena-") as temp:
        root = Path(temp)
        (root / "workbench").symlink_to(build, target_is_directory=True)
        (root / "logs").mkdir()
        seed(root)
        server = WorkbenchHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=str(root)))
        password = secrets.token_urlsafe(24)
        server.accounts = Accounts(root)
        server.accounts.bootstrap("admin", password)
        server.accounts.manage("admin", {"action":"create_account","user":"reader","password":password})
        server.accounts.manage("admin", {"action":"create_workspace","id":"reading","name":"Research readers"})
        server.accounts.manage("admin", {"action":"grant_workspace","id":"reading","subject_type":"user","subject":"reader","role":"viewer"})
        server.gateway_role = "research"
        server.gateway_nodes = {"research":{"host":"127.0.0.1","port":server.server_port}}
        server.launch_root = root
        from dozo.model_arena.snapshot import ArenaSnapshot
        server.arena_snapshot = ArenaSnapshot(root)
        # The protected manual pull remains available. Keep this signed-in fixture entirely offline.
        server.arena_snapshot.settings["source_refresh_seconds"] = 10**10
        server.arena_snapshot.start()
        server.operators = {"127.0.0.1"}
        server.gpu_mutex = threading.Lock()
        server.gpu_expires = float("inf")
        server.gpu_state = {"ready": False, "message": "Arena fixture"}
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = f"http://127.0.0.1:{server.server_port}"
        try:
            if any(flag in sys.argv for flag in ("--test", "--arena-only", "--imports-only", "--assistant-only", "--sync-only", "--cache-only", "--shell-only", "--panels-only")):
                # A failed source read exercises persistence and the genuine protected refresh endpoint offline.
                def unavailable(url):
                    raise OSError("Publisher offline in browser fixture")
                # The import browser suite exercises live source changes without relying on a publisher's uptime.
                versions = iter([b"policy,score\nSource A,42\nSource B,35\n", b"policy,score\nSource A,42\nSource B,55\n",
                                 b"policy,changed\nSource A,42\n"])
                def fetch_import(url):
                    if url != "https://benchmark.example.org/published.csv":
                        raise ValueError("Unknown browser fixture publisher.")
                    return next(versions)

                start_pull = arena.start_pull
                with patch.object(arena, "start_pull", side_effect=lambda directory, user, **kw: start_pull(directory, user, fetch=unavailable, **kw)):
                    env = {**os.environ, "DOZO_TEST_ACCOUNT_PASSWORD":password}
                    if "--test" in sys.argv or "--shell-only" in sys.argv:
                        subprocess.run(["node", str(Path(__file__).with_name("loading-shell.mjs")), origin], check=True, env=env)
                    if "--shell-only" in sys.argv:
                        return
                    if "--test" in sys.argv or "--panels-only" in sys.argv:
                        subprocess.run(["node", str(Path(__file__).with_name("panel-loading.mjs")), origin, "arena"], check=True, env=env)
                    if "--panels-only" in sys.argv:
                        return
                    if "--test" in sys.argv or "--cache-only" in sys.argv:
                        subprocess.run(["node", str(Path(__file__).with_name("navigation-cache.mjs")), origin], check=True, env=env)
                    if "--cache-only" in sys.argv:
                        return
                    if "--sync-only" in sys.argv or "--test" in sys.argv:
                        subprocess.run(["node", str(Path(__file__).with_name("sync-navigation.mjs")), origin], check=True, env=env)
                    if "--sync-only" in sys.argv:
                        return
                    if "--test" in sys.argv or "--arena-only" in sys.argv:
                        subprocess.run(["node", str(Path(__file__).with_name("arena.mjs")), origin], check=True, env=env)
                    if "--assistant-only" not in sys.argv and "--arena-only" not in sys.argv:
                        with patch.object(arena_imports, "_fetch", side_effect=fetch_import):
                            subprocess.run(["node", str(Path(__file__).with_name("arena-imports.mjs")), origin], check=True, env=env)
                    if "--test" in sys.argv or "--assistant-only" in sys.argv:
                        # The research assistant runs the real pi agent worker against a scripted model.
                        subprocess.run(["node", str(Path(__file__).with_name("assistant-models.mjs"))], check=True, env=env)
                        os.environ["DOZO_RA_FAUX"] = str(Path(__file__).with_name("assistant-script.json"))
                        # No Claude Code or Codex is found, whatever this computer has installed.
                        os.environ["DOZO_RA_TOOL_PATH"] = ""
                        directories = {"anthropic": ["claude-haiku-4-5", "claude-sonnet-4-6"],
                                       "flock": ["lab-flash", "lab-pro", "lab-other"]}
                        # Every Local server answers, so Local can be verified and turned on.
                        servers = lambda endpoints, _key: [
                            {"endpoint": url, "kind": "openai", "running": True, "error": None, "checked_at": time.time(),
                             "models": [{"id": "lab-local", "window": None, "efforts": [], "effort_default": None}]}
                            for url in endpoints]
                        with patch("dozo.assistant.model_catalog.fetch", side_effect=lambda provider, *_: directories[provider]), \
                                patch("dozo.assistant.local_servers.scan", side_effect=servers):
                            subprocess.run(["node", str(Path(__file__).with_name("assistant.mjs")), origin], check=True, env=env)
            else:
                print(origin + "/workbench/#arena", flush=True)
                while True:
                    time.sleep(3600)
        except KeyboardInterrupt:
            pass
        finally:
            server.arena_snapshot.stop.set()
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    main()
