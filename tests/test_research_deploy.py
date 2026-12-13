"""Exercise the one-command maintenance lifecycle against an isolated real release tree."""
from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import http.client
import threading
import json
import os
from pathlib import Path
import shlex
import sqlite3
import fcntl
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import deploy_project
import research_backup
import provision_snapshot_key
import research_deploy as lifecycle


def fake_uv(folder):
    """A uv that accepts every request, so maintenance tests stay independent of PyPI and Python downloads."""
    uv = Path(folder) / "fake-uv"
    uv.write_text("#!/bin/sh\nexit 0\n")
    uv.chmod(0o755)
    return str(uv)


class ResearchMaintenanceTests(unittest.TestCase):
    def test_simulation_only_profile_prevents_station_access_before_ssh(self):
        with tempfile.TemporaryDirectory() as temp:
            profile = Path(temp) / "site.local.json"
            template = SCRIPTS.parent / "configs/project/site.json"
            profile.write_bytes(template.read_bytes())
            self.assertFalse(json.loads(profile.read_text())["network"]["workcell"]["enabled"])
            import io
            for program, arguments in ((deploy_project, ["jetson", "--verify-only"]),
                                       (provision_snapshot_key, ["--verify-only"])):
                diagnostics = io.StringIO()
                with self.subTest(program=program.__name__), patch.object(sys, "stderr", diagnostics), \
                        patch.object(sys, "argv", ["station", *arguments, "--site-profile", str(profile)]), \
                        patch.object(subprocess, "run") as ssh, self.assertRaises(SystemExit):
                    program.main()
                ssh.assert_not_called()
                self.assertIn("Configure an enabled workcell host", diagnostics.getvalue())

    def test_orphaned_run_store_blocks_backup_preflight_and_release_without_modifying_evidence(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            root, backup, stage = base / "live", base / "backup", base / "stage"
            db = root / "var/dozo/auth/accounts.sqlite3"
            db.parent.mkdir(parents=True)
            with closing(sqlite3.connect(db)) as conn:
                conn.execute("CREATE TABLE accounts(user TEXT)")
            retained = b"original replay"
            state = root / "archived-runtime/var/robodojo/trial/replay.mp4"
            state.parent.mkdir(parents=True)
            state.write_bytes(retained)
            with self.assertRaisesRegex(ValueError, "Previous run store"):
                research_backup.backup(root, backup)
            self.assertFalse(backup.exists())
            with patch("platform.system", return_value="Linux"), patch("platform.machine", return_value="x86_64"), \
                    patch.object(os, "getuid", return_value=1001), patch.object(Path, "is_dir", autospec=True,
                        side_effect=lambda folder: folder == Path("/run/systemd/system") or os.path.isdir(folder)):
                with self.assertRaisesRegex(ValueError, "Previous run store"):
                    lifecycle.inspect_host(root)
            stage.mkdir()
            with self.assertRaisesRegex(ValueError, "Previous run store"):
                deploy_project.activate("simulation", root, stage)
            self.assertEqual(state.read_bytes(), retained)
            self.assertFalse((root / "var/dozo/releases").exists())

            # Canonical experiments and fixtures may themselves contain historical directory names.
            state.rename(root / "retained-replay")
            state.parent.rmdir()
            state.parent.parent.rmdir()
            for name in ("var/runs", "datasets", "verification"):
                fixture = root / name / "var/robodojo/example"
                fixture.mkdir(parents=True)
                (fixture / "saved").write_bytes(retained)
            deploy_project.check_runtime_layout(root)
            report = research_backup.backup(root, backup)
            self.assertGreater(report["files_and_directories"], 3)
            self.assertEqual((backup / "data/var/runs/var/robodojo/example/saved").read_bytes(), retained)

    def test_linked_site_profiles_are_not_recoverable_backups(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve() / "install"
            for name in ("configs/robot_learning/rsi.local.json", "configs/assistant/plans.local.json",
                         "configs/simulation/scene-studio.local.json", "configs/research/workbench.overrides.json"):
                profile = root / name
                profile.parent.mkdir(parents=True)
                profile.symlink_to(root.parent / "external.json")
                with self.assertRaisesRegex(ValueError, "regular private profile"):
                    research_backup.inventory(root, [name])
            log = root / "logs/old"
            log.parent.mkdir()
            log.symlink_to("historic")
            self.assertEqual(research_backup.inventory(root, ["logs"])["logs/old"]["link"], "historic")

    def test_studio_policy_in_receipt_allows_upgrade_without_accepting_a_legacy_runtime(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            receipt = root / "var/dozo/releases/simulation.json"
            receipt.parent.mkdir(parents=True)
            files = {"runtime/dozo/__init__.py": {}, "mujoco/dozo/core/node_policy.py": {}}
            for module in ("node_policy", "records"):
                files[f"mujoco/dozo/core/{module}.py"] = {}
                receipt.write_text(json.dumps({"files": files}))
                deploy_project.check_runtime_layout(root)
            for extra in ("mujoco/dozo/__init__.py", "previous/dozo/core/records.py"):
                receipt.write_text(json.dumps({"files": {**files, extra: {}}}))
                with self.assertRaisesRegex(ValueError, "previous source"):
                    deploy_project.check_runtime_layout(root)

    def test_continuity_rejects_password_role_or_file_change(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            root, archive = base / "host", base / "backup"
            db = root / "var/dozo/auth/accounts.sqlite3"
            db.parent.mkdir(parents=True)
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("CREATE TABLE accounts(user TEXT PRIMARY KEY, hash BLOB, role TEXT)")
                conn.execute("INSERT INTO accounts VALUES('member',x'0001','editor')")
            private = root / "var/dozo/private/operator-key"
            private.parent.mkdir()
            private.write_bytes(b"private")
            retired = root / deploy_project.RETIRED_POLICY_PROFILE
            retired.parent.mkdir(parents=True)
            retired.write_bytes(b'{"model":"site-model"}')
            studio = Path("configs/simulation/scene-studio.local.json")
            (root / studio).parent.mkdir(parents=True)
            (root / studio).write_text('{"limits":{"max_preview_usd_bytes":67108864}}')
            research_backup.backup(root, archive)
            restored = base / "restored"
            research_backup.restore(archive, restored)
            self.assertEqual((restored / studio).read_bytes(), (root / studio).read_bytes())
            self.assertEqual((restored / deploy_project.RETIRED_POLICY_PROFILE).read_bytes(), retired.read_bytes())
            deploy_project.move_private_policy(root)
            self.assertEqual(research_backup.check_continuity(root, archive, {})["identity_tables"], 1)
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("UPDATE accounts SET role='viewer'")
            with self.assertRaisesRegex(ValueError, "identity table"):
                research_backup.check_continuity(root, archive, {})
            private.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "protected state"):
                research_backup.check_continuity(root, archive, {})

    def test_real_backup_exchange_retry_and_prepublication_failure(self):
        with tempfile.TemporaryDirectory() as temp, ExitStack() as mocks:
            base = Path(temp).resolve()
            root, stage = base / "research", base / "stage"
            db = root / "var/dozo/auth/accounts.sqlite3"
            db.parent.mkdir(parents=True)
            with closing(sqlite3.connect(db)) as conn, conn:
                conn.execute("CREATE TABLE accounts(user TEXT PRIMARY KEY, salt TEXT, hash TEXT, iterations INT)")
                conn.execute("INSERT INTO accounts VALUES('member', 's', 'h', 100)")
            runtime = root / 'runtime/.venv/bin/python'
            runtime.parent.mkdir(parents=True)
            runtime.write_text('#!/bin/sh\nexit 0\n')
            runtime.chmod(0o755)
            data = root / "datasets/keep"
            data.parent.mkdir()
            data.write_bytes(b"original")
            overlay = stage / "overlay"
            (overlay / "workbench").mkdir(parents=True)
            entry = overlay / "workbench/index.html"
            entry.write_text("first")
            def seal():
                (stage / "release.json").write_text(json.dumps({"role":"simulation", "files":deploy_project.inventory(overlay),
                                                               "bundle_input_sha256":"test"}))
            seal()
            unit = lifecycle.UNITS[0]
            states = [unit]
            inspected_projects = []
            def inspect(_, external_gpu_root):
                inspected_projects.append(external_gpu_root)
                return {"root":str(root), "new_install":False, "active_services":states[:], "pending_work":[],
                        "required_commands_missing":[], "runtime_paths_present":{"python":True},
                        "optional_components_present":{}}
            fail_components = False
            def external(*args, **kwargs):
                if args[:4] == ("sudo","-n","systemctl","stop"):
                    states.clear()
                if args[:4] == ("sudo","-n","systemctl","start"):
                    states[:] = args[4:]
                if args[0] == "bash" and fail_components:
                    raise RuntimeError("component failure")
                return subprocess.CompletedProcess(args, 0, stdout="30\tdatasets\n")
            mocks.enter_context(patch.object(lifecycle, "inspect_host", inspect))
            mocks.enter_context(patch.object(lifecycle, "check_units", return_value=[]))
            drain = mocks.enter_context(patch.object(lifecycle, "pending", return_value=[]))
            mocks.enter_context(patch.object(lifecycle, "units", lambda _: states[:]))
            ready = mocks.enter_context(patch.object(lifecycle, "components_ready", return_value=True))
            https = mocks.enter_context(patch.object(lifecycle, "https_entry", return_value="https://fixture"))
            mocks.enter_context(patch.object(lifecycle, "command", external))
            mocks.enter_context(patch.dict(os.environ, {"DOZO_UV": fake_uv(base)}))
            # Mixed owner operations are unnecessary inside this user-owned disposable root.
            mocks.enter_context(patch.object(deploy_project, "filesystem_command", lambda *args: subprocess.run(args, check=True)))
            external = str(base / "independent")
            backup_disk = base / "spare-volume"
            backup_disk.mkdir()
            backups = backup_disk / "release-journals"
            release = lifecycle.deploy(str(root), stage, external, backups)
            self.assertEqual(Path(release["journal"]).parent, backups)
            self.assertEqual(backups.stat().st_mode & 0o777, 0o700)
            self.assertFalse((base / "dozo-backups").exists())
            link = base / "backup-link"
            link.symlink_to(backups)
            for unsafe in (root / "backups", stage / "backups", base, link, Path("relative")):
                with self.subTest(unsafe=unsafe), self.assertRaises(ValueError):
                    lifecycle.backup_directory(root, stage, unsafe)
            self.assertEqual(inspected_projects, [external, external])
            self.assertEqual(drain.call_args.args[:2], (root, external))
            self.assertEqual((release["result"], release["continuity"]["identity_tables"], states), ("deployed",1,[unit]))
            self.assertTrue((Path(release["journal"]) / "restore/datasets/keep").is_file())
            self.assertEqual(lifecycle.deploy(str(root), stage)["result"], "already_installed")
            ready.return_value = False
            self.assertEqual(lifecycle.deploy(str(root), stage)["result"], "deployed")
            ready.return_value = True
            entry.write_text("second")
            seal()
            fail_components = True
            with self.assertRaisesRegex(RuntimeError, "component failure"):
                lifecycle.deploy(str(root), stage)
            self.assertEqual((root / "workbench/index.html").read_text(), "first")
            self.assertEqual(data.read_bytes(), b"original")
            self.assertEqual(states,[unit])
            self.assertTrue((base / ".dozo-research-maintenance.json").exists())
            fail_components = False
            def broken_tls(installed_root, files, release):
                self.assertEqual(json.loads((installed_root / "var/dozo/releases/.https-acceptance").read_bytes()), release)
                self.assertEqual((installed_root / "workbench/index.html").read_text(), "second")
                raise ValueError("live TLS mismatch")
            https.side_effect = broken_tls
            with self.assertRaisesRegex(ValueError, "live TLS mismatch"):
                lifecycle.deploy(str(root), stage)
            self.assertEqual((root / "workbench/index.html").read_text(), "first")
            self.assertEqual(data.read_bytes(), b"original")
            self.assertFalse((root / "var/dozo/releases/.https-acceptance").exists())
            self.assertEqual(states,[unit])
            https.side_effect = None
            result = lifecycle.deploy(str(root), stage)
            self.assertEqual(result["active_services"],[unit])
            self.assertFalse((base / ".dozo-research-maintenance.json").exists())
            self.assertEqual((root / "workbench/index.html").read_text(), "second")

            # Changing the capability set while retaining the same sealed source must republish.
            # Keep existing runtimes and protected data across an unsuccessful first enable.
            retained = root / ".mujoco-venv/retained"
            retained.parent.mkdir()
            retained.write_bytes(b"prior environment")
            studio = mocks.enter_context(patch.object(lifecycle, "verify_studio"))
            mocks.enter_context(patch.object(lifecycle, "unit_enabled", return_value=False))
            core = lifecycle.deploy(str(root), stage, requested="core")
            self.assertFalse(any(core["research_components"].values()))
            self.assertEqual(lifecycle.deploy(str(root), stage)["result"], "already_installed")
            self.assertEqual(retained.read_bytes(), b"prior environment")
            studio.side_effect = RuntimeError("Studio unavailable")
            with self.assertRaisesRegex(RuntimeError, "Studio unavailable"):
                lifecycle.deploy(str(root), stage, requested="studio")
            self.assertEqual(lifecycle.research_components.installed(root), ())
            self.assertEqual(states, [unit])
            self.assertEqual(data.read_bytes(), b"original")
            studio.side_effect = None
            retry = lifecycle.deploy(str(root), stage)  # Retry carries the operator's selection from the journal.
            self.assertEqual(lifecycle.research_components.installed(root), ("studio",))
            self.assertEqual(set(retry["active_services"]), {unit, lifecycle.UNITS[2]})

    def test_first_install_tls_failure_returns_empty_root_and_can_retry(self):
        with tempfile.TemporaryDirectory() as temp, ExitStack() as mocks:
            base = Path(temp).resolve()
            root, stage = base / "research", base / "stage"
            overlay = stage / "overlay"
            (overlay / "workbench").mkdir(parents=True)
            (overlay / "workbench/index.html").write_text("first")
            (stage / "release.json").write_text(json.dumps({"role": "simulation", "files": deploy_project.inventory(overlay),
                                                            "bundle_input_sha256": "test"}))
            states = []
            def inspect(_, external_gpu_root):
                return {"new_install": True, "root": str(root), "active_services": states[:], "pending_work": [],
                        "optional_components_present": {}, "required_commands_missing": [], "runtime_paths_present": {}}
            def external(*args, **kwargs):
                if args[0] == "bash":
                    python = args[2] / "runtime/.venv/bin/python"
                    python.parent.mkdir(parents=True)
                    python.write_text("#!/bin/sh\nexit 0\n")
                    python.chmod(0o755)
                if args[:4] == ("sudo", "-n", "systemctl", "start"):
                    states[:] = args[4:]
                if args[:4] == ("sudo", "-n", "systemctl", "stop"):
                    states.clear()
                return subprocess.CompletedProcess(args, 0, stdout="")
            mocks.enter_context(patch.object(lifecycle, "inspect_host", inspect))
            mocks.enter_context(patch.object(lifecycle, "check_units", return_value=[]))
            mocks.enter_context(patch.object(lifecycle, "pending", return_value=[]))
            mocks.enter_context(patch.object(lifecycle, "units", lambda _: states[:]))
            studio = mocks.enter_context(patch.object(lifecycle, "verify_studio"))
            https = mocks.enter_context(patch.object(lifecycle, "https_entry", side_effect=ValueError("certificate")))
            mocks.enter_context(patch.object(lifecycle, "command", external))
            mocks.enter_context(patch.dict(os.environ, {"DOZO_UV": fake_uv(base)}))
            mocks.enter_context(patch.object(deploy_project, "filesystem_command", lambda *args: subprocess.run(args, check=True)))
            with self.assertRaisesRegex(ValueError, "certificate"):
                lifecycle.deploy(str(root), stage)
            self.assertEqual(list(root.iterdir()), [])
            self.assertEqual(states, [])
            https.side_effect = None
            https.return_value = "https://fixture"
            release = lifecycle.deploy(str(root), stage)
            studio.assert_called_once_with(root)
            self.assertTrue(release["new_install"])
            self.assertEqual(release["selected_components"], list(lifecycle.research_components.DEFAULT))
            self.assertEqual(set(states), set(lifecycle.UNITS))
            self.assertFalse((root / "var/dozo/releases/.https-acceptance").exists())

            states.clear()
            studio.reset_mock()
            root = base / "core-only"
            lean = lifecycle.deploy(str(root), stage, requested="core")
            self.assertEqual(lean["selected_components"], [])
            self.assertEqual(set(states), set(lifecycle.UNITS[:2]))
            studio.assert_not_called()

    def test_world_tool_store_survives_candidate_exchange_and_custom_root(self):
        from dozo.scenes import astra
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            for release in ("current", ".current.dozo-candidate-test"):
                root = base / release
                config = root / "configs/simulation/world_transfer.json"
                config.parent.mkdir(parents=True)
                config.write_text('{"tool_directory":"tools/world"}')
                with patch.object(astra, "PACKAGE_ROOT", root / "runtime"), patch.object(astra, "CONFIG_DIR", root / "configs"):
                    self.assertEqual(astra.settings()["tool_directory"], str(base / "tools/world"))
                with patch.object(astra, "PACKAGE_ROOT", root), patch.object(astra, "CONFIG_DIR", root / "configs"), patch.dict(os.environ, {"XDG_DATA_HOME": str(base / "data")}):
                    self.assertEqual(astra.settings()["tool_directory"], str(base / "data/dozo/tools/world"))
            config = base / "current/configs/simulation/world_transfer.json"
            config.write_text('{"tool_directory":"tools/world_transfer"}')
            legacy = base / "tools/real2worlds2real"
            legacy.mkdir(parents=True)
            with patch.object(astra, "PACKAGE_ROOT", base / "current/runtime"), patch.object(astra, "CONFIG_DIR", base / "current/configs"):
                self.assertEqual(astra.settings()["tool_directory"], str(legacy))
            (base / "tools/world_transfer").mkdir()
            with patch.object(astra, "PACKAGE_ROOT", base / "current/runtime"), patch.object(astra, "CONFIG_DIR", base / "current/configs"):
                self.assertEqual(astra.settings()["tool_directory"], str(base / "tools/world_transfer"))

    def test_studio_acceptance_reads_configured_port_and_rejects_wrong_listener(self):
        sys.path.insert(0, str(SCRIPTS.parent / "web"))
        self.addCleanup(sys.path.pop, 0)
        class Page(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(self.server.page)
            def log_message(self, *args):
                pass
        with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
            root = Path(tmp)
            config = root / "configs/project/site.local.json"
            config.parent.mkdir(parents=True)
            site = json.loads((SCRIPTS.parent / "configs/project/site.json").read_text())
            site["network"]["studio_port"] = server.server_port
            config.write_text(json.dumps(site))
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                server.page = b"<!doctype html><html></html>"
                lifecycle.verify_studio(root)
                server.page = b"Wrong service"
                with self.assertRaisesRegex(ValueError, "Unexpected MuJoCo Studio response"):
                    lifecycle.verify_studio(root)
            finally:
                server.shutdown()
                thread.join()

    def test_real_acceptance_listener_blocks_writes_until_release(self):
        sys.path.insert(0, str(SCRIPTS.parent / "web"))
        self.addCleanup(sys.path.pop, 0)
        from preview_server import wait_for_release_acceptance
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "workbench").mkdir()
            (root / "workbench/index.html").write_text("sealed")
            assets = root / "workbench/assets"
            assets.mkdir()
            (assets / "current.js").write_text("current bundle")
            (assets / "older.js").write_text("unlisted")
            (root / "workbench/bundle.json").write_text(json.dumps({"files": {"assets/current.js": "hash"}}))
            gate = root / "var/dozo/releases/.https-acceptance"
            gate.parent.mkdir(parents=True)
            gate.write_text(json.dumps("receipt"))
            class Application(BaseHTTPRequestHandler):
                def do_POST(self):
                    self.send_response(204)
                    self.end_headers()
            with ThreadingHTTPServer(("127.0.0.1", 0), Application) as server:
                server.launch_root = root
                def serve():
                    wait_for_release_acceptance(server, root)
                    server.handle_request()
                worker = threading.Thread(target=serve, daemon=True)
                worker.start()
                def request(method, path, **headers):
                    connection = http.client.HTTPConnection(*server.server_address[:2], timeout=3)
                    try:
                        connection.request(method, path, headers=headers)
                        response = connection.getresponse()
                        return response.status, response.getheader("X-DOZO-Acceptance"), response.read()
                    finally:
                        connection.close()
                try:
                    self.assertEqual(request("GET", "/workbench/"), (200, "receipt", b"sealed"))
                    status, receipt, page = request("GET", "/workbench/", Accept="text/html")
                    self.assertEqual((status, receipt), (503, "receipt"))
                    self.assertIn(b'<meta name="dozo-updating" content="true">', page)
                    self.assertEqual(request("HEAD", "/workbench/", Accept="text/html"), (503, "receipt", b""))
                    self.assertEqual(request("GET", "/workbench/assets/current.js"), (200, "receipt", b"current bundle"))
                    self.assertEqual(request("GET", "/workbench/assets/older.js")[0], 503)
                    self.assertEqual(request("POST", "/api/resource")[0], 503)
                    status, _, error = request("GET", "/api/auth/session", Accept="text/html")
                    self.assertEqual(status, 503)
                    self.assertEqual(json.loads(error), {"error": "Release acceptance in progress."})
                    gate.unlink()
                    import time
                    for _ in range(30):
                        if server.RequestHandlerClass is Application:
                            break
                        time.sleep(0.02)
                    self.assertEqual(request("POST", "/api/resource")[0], 204)
                finally:
                    gate.unlink(missing_ok=True)
                    worker.join(timeout=4)

    def test_generated_python_launchers_use_the_published_venv(self):
        with tempfile.TemporaryDirectory() as temp:
            staged = Path(temp) / "candidate/runtime/.venv"
            final = staged.parents[2] / "installed/runtime/.venv"
            subprocess.run([sys.executable, "-m", "venv", "--without-pip", staged], check=True)
            launcher = staged / "bin/command"
            launcher.write_text(f"#!{staged}/bin/python\nprint('published')\n")
            launcher.chmod(0o755)
            deploy_project.rebase_venv(staged, staged, final)
            final.parent.mkdir(parents=True)
            staged.rename(final)
            self.assertEqual(subprocess.check_output([final / "bin/command"], text=True).strip(), "published")
            self.assertNotIn(str(staged), (final / "bin/activate").read_text())

    def test_read_only_preflight_rejects_inflight_archive(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            job = root / "var/dozo/scenes/runs/test/job.json"
            job.parent.mkdir(parents=True)
            job.write_text('{"state":"running"}')
            with patch.object(lifecycle.shutil, "which", return_value=None):
                self.assertEqual(lifecycle.pending(root), ["test"])
                vla = root / "var/dozo/vla/runs/vla-fixture/job.json"
                vla.parent.mkdir(parents=True)
                vla.write_text('{"state":"starting"}')
                lock = root / "logs/web-simulation.lock"
                lock.parent.mkdir()
                with lock.open("wb") as owner:
                    fcntl.flock(owner, fcntl.LOCK_EX)
                    self.assertCountEqual(lifecycle.pending(root), ["test", "vla-fixture", "simulation publisher"])
                self.assertCountEqual(lifecycle.pending(root), ["test", "vla-fixture"])
                # A study phase also runs outside the services, locally or on a registered machine.
                study = root / "var/dozo/studies/runs" / ("study-run-" + "a" * 32) / "job.json"
                study.parent.mkdir(parents=True)
                study.write_text('{"state":"queued"}')
                self.assertCountEqual(lifecycle.pending(root), ["test", "vla-fixture", "study-run-" + "a" * 32])

    def test_rsi_lines_that_can_still_admit_a_generation_ask_for_a_drain(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve() / "host with spaces"
            store = root / "var/dozo/rsi/lab"

            def line(identity, state):
                path = store / identity / "line.json"
                path.parent.mkdir(parents=True)
                path.write_text(json.dumps({"id": identity, "state": state}))

            def owned(identity, line_id, state):
                path = root / "var/dozo/studies/runs" / identity / "job.json"
                path.parent.mkdir(parents=True)
                path.write_text(json.dumps({"state": state, "owner": {"kind": "rsi", "line": line_id, "cap": 4}}))

            running, waiting, paused = ("rsi-line-" + c * 32 for c in "abc")
            line(running, "running")
            line(waiting, "awaiting_approval")
            line(paused, "paused")
            line("rsi-line-" + "d" * 32, "completed")
            line("rsi-line-" + "e" * 32, "failed")
            unreadable = store / ("rsi-line-" + "9" * 32) / "line.json"  # may still admit: counted, never a crash
            unreadable.parent.mkdir(parents=True)
            unreadable.write_bytes(b"{")
            queued = "study-run-" + "f" * 32
            owned(queued, paused, "waiting")  # A paused line's generation that waits for room.
            owned("study-run-" + "0" * 32, running, "running")
            owned("study-run-" + "1" * 32, "rsi-line-" + "e" * 32, "failed")
            receipt = root / "var/dozo/releases/research-components.json"
            receipt.parent.mkdir(parents=True)
            with patch.object(lifecycle.shutil, "which", return_value=None):
                # A release without rsi reports only the live runs.
                self.assertCountEqual(lifecycle.pending(root), [queued, "study-run-" + "0" * 32])
                receipt.write_text(json.dumps({"schema_version": 1, "enabled": ["rsi"]}))
                runtime = root / "runtime"
                python = runtime / ".venv/bin/python"
                python.parent.mkdir(parents=True)
                python.symlink_to(sys.executable)
                (runtime / "dozo").symlink_to(SCRIPTS.parent / "dozo", target_is_directory=True)
                pending = lifecycle.pending(root)
                drain, = [item for item in pending if item.startswith("rsi: 4 lines active; run ")]
                self.assertCountEqual(pending, [queued, "study-run-" + "0" * 32, drain])
                command = drain.split("; run ", 1)[1]
                self.assertIn(shlex.quote(str(python)), command)
                subprocess.run(["/bin/sh", "-c", command], cwd=temp, env={"PATH": "/usr/bin:/bin"},
                               capture_output=True, check=True)
                self.assertTrue((root / "var/dozo/rsi/drain.json").is_file())
                self.assertTrue(lifecycle.rsi_drain(root, set(), drained_before_scan=None))
                before = lifecycle._drain_marker(root)
                marker = root / "var/dozo/rsi/drain.json"
                replacement = marker.with_suffix(".new")
                replacement.write_text("{}")
                replacement.replace(marker)
                self.assertTrue(lifecycle.rsi_drain(root, set(), drained_before_scan=before))
                self.assertCountEqual(lifecycle.pending(root), [queued, "study-run-" + "0" * 32])


class ExternalGPUAdmissionTests(unittest.TestCase):
    def test_positive_ownership_and_fail_closed_proc_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            proc = base / "proc/123"
            project, root = base / "other", base / "dozo"
            for path in (proc / "fd", proc / "ns", proc.parent / "self/ns", project / "runs/one", root):
                path.mkdir(parents=True)
            exe, script = base / "python3.11", project / "train.py"
            exe.touch()
            script.touch()
            (proc.parent / "self/ns/mnt").touch()
            (proc / "ns/mnt").symlink_to(proc.parent / "self/ns/mnt")
            (proc / "exe").symlink_to(exe)
            (proc / "cwd").symlink_to(project / "runs/one")
            (proc / "root").symlink_to("/")
            (proc / "cgroup").write_text("0::/user.slice/session.scope\n")
            (proc / "stat").write_text("123 (train) R " + " ".join(["1"] * 20))
            (proc / "maps").write_text(f"1000-2000 r-xp 0 00:00 99 {exe}\n")
            args = [str(exe), "-u", str(script), "--output", "run"]
            def set_args(args):
                (proc / "cmdline").write_bytes(b"\0".join(os.fsencode(x) for x in args) + b"\0")
            def inspect():
                return lifecycle.external_gpu_process(proc, project, root)
            set_args(args)
            self.assertEqual(inspect(), {"pid":123, "entry":str(script), "cwd":str(project / "runs/one")})
            (project / "borrowed").symlink_to(root)
            for argv in ([exe, "-m", "a.b"], [exe, "-c", "pass"], [exe], [exe, exe],
                         [exe, script, "--data=" + str(project / "borrowed/input")]):
                with self.subTest(args=argv):
                    set_args(argv)
                    self.assertIn("reason", inspect())
            set_args(args)
            (proc / "fd/3").symlink_to(root / "DOZO-state")
            self.assertIn("reason", inspect())
            (proc / "fd/3").unlink()
            (proc / "cgroup").write_text("0::/system.slice/dozo-training.service/workers\n")
            self.assertIn("reason", inspect())
            (proc / "cgroup").unlink()
            self.assertIn("reason", inspect())

    def test_disjoint_physical_root_default_and_managed_lease(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, external = base / "research", base / "other"
            root.mkdir(); external.mkdir()
            (root / "nested").mkdir()
            (base / "alias").symlink_to(root)
            (base / "external-alias").symlink_to(external)
            for invalid in ("/", base, root, root / "nested", base / "alias", base / "external-alias", "other"):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    lifecycle.external_project(invalid, root)
            self.assertEqual(lifecycle.external_project(external, root), external)
            def attribute(proc, project, managed):
                self.assertEqual((project, managed), (external, root))
                return {"pid":int(proc.name), **({"entry":"train.py"} if proc.name == "2" else {"reason":"unreadable"})}
            with patch.object(lifecycle.shutil, "which", return_value="/bin/nvidia-smi"), \
                    patch.object(lifecycle, "command", return_value=subprocess.CompletedProcess([],0,stdout="2\n3\n")), \
                    patch.object(lifecycle, "external_gpu_process", side_effect=attribute) as attrib:
                report = {}
                self.assertEqual(lifecycle.pending(root, gpu_report=report), ["GPU compute PIDs: 2, 3"])
                attrib.assert_not_called()
                self.assertEqual([row["pid"] for row in report["blocking"]], [2,3])
                (root / "logs").mkdir()
                with (root / "logs/research-gpu.lock").open("w") as held:
                    fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.assertCountEqual(lifecycle.pending(root, external, report),
                                          ["DOZO GPU lease research-gpu.lock", "GPU compute PIDs: 3"])
                self.assertEqual([row["pid"] for row in report["exempt"]], [2])
                self.assertEqual([row["pid"] for row in report["blocking"]], [3])


    def test_stage_only_builds_with_locked_packages(self):
        profile = Path(deploy_project.__file__).resolve().parents[1] / "configs/project/site.json"
        argv = ["deploy", "simulation", "--stage-only", "--site-profile", str(profile),
                "--ssh-host", "research-vm", "--user", "operator"]
        with patch.object(sys, "argv", argv), patch.dict(os.environ, {"DOZO_RELEASE_LOCKED_NPM": "0"}), \
                patch.object(deploy_project.subprocess, "run", side_effect=RuntimeError("stop before transfer")) as run:
            with self.assertRaisesRegex(RuntimeError, "stop before transfer"):
                deploy_project.main()
        self.assertTrue(run.call_args.args[0][1].endswith("/install_overlay.sh"))
        self.assertEqual(run.call_args.kwargs["env"]["DOZO_RELEASE_LOCKED_NPM"], "1")

    def test_cli_forwards_opt_in_to_both_remote_actions(self):
        project = "/srv/example/external campaign"
        commands = []
        def fake_run(args, **kwargs):
            if args[:1] == ["bash"]:
                model = Path(args[-1]) / "workbench/bundle.json"
                model.parent.mkdir(parents=True)
                model.write_text('{"inputs_sha256":"test"}')
            if args[:1] == ["ssh"]:
                remote = shlex.split(args[-1])
                self.assertIn("operator@research-vm", args)
                commands.append(remote)
                if remote[:1] == ["mktemp"]:
                    return subprocess.CompletedProcess(args, 0, stdout=remote[-1].replace("XXXXXXXX", "abcdefgh") + "\n")
            return subprocess.CompletedProcess(args, 0)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        profile = Path(temporary.name) / "site.local.json"
        profile.write_bytes((Path(deploy_project.__file__).resolve().parents[1] / "configs/project/site.json").read_bytes())
        for mode in ("--preflight", "--deploy"):
            with self.subTest(mode=mode), patch.object(sys, "argv", ["deploy", "simulation", mode, "--site-profile", str(profile), "--ssh-host", "research-vm", "--user", "operator", "--external-gpu-root", project, "--research-components", "core"]), \
                    patch.object(deploy_project.subprocess, "run", side_effect=fake_run):
                commands.clear()
                deploy_project.main()
                action = next(args for args in commands if args[:1] == ["python3"])
                self.assertIn(mode[2:], action)
                self.assertEqual(action[-4:], ["--external-gpu-root", project, "--research-components", "core"])
