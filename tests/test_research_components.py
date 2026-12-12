"""Dry-run the actual component installer with recording executables on a clean candidate."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from dozo.core import research_components as components

SOURCE = Path(__file__).resolve().parents[1]


class ResearchComponentsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "candidate"
        self.bin = self.base / "tools"
        self.bin.mkdir()
        for name in ("bin", "runtime/dozo/core", "runtime/dozo/assistant", "deploy"):
            (self.root / name).mkdir(parents=True)
        shutil.copy2(components.__file__, self.root / "runtime/dozo/core/research_components.py")
        shutil.copy2(SOURCE / "dozo/assistant/node_version.py", self.root / "runtime/dozo/assistant/node_version.py")
        (self.root / "configs/assistant").mkdir(parents=True)
        shutil.copy2(SOURCE / "configs/assistant/assistant.json", self.root / "configs/assistant/assistant.json")
        (self.root / "deploy/deploy_project.py").write_text("pass  # Fixture accepts the venv rebase.\n")
        self.log = self.base / "commands.jsonl"

        def executable(name, script):
            path = self.bin / name
            path.write_text(f"#!{sys.executable}\n" + """import json, os, sys, shutil
from pathlib import Path
with open(os.environ["RECORDED"], "a") as f:
    print(json.dumps([Path(sys.argv[0]).name, *sys.argv[1:]]), file=f)
""" + script)
            path.chmod(0o755)

        executable("python", "pass\n")
        executable("uv", """args=sys.argv[1:]
if args[:2]==['python','find']:
    print(sys.executable)
if args[0]=='venv':
    to=Path(args[-1])/'bin/python'
    to.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(Path(__file__).with_name('python'), to)
""")
        executable("node", "print('v22.23.1')\n")
        executable("curl", "raise SystemExit('This fixture never downloads')\n")
        executable("mv", "os.rename(sys.argv[-2], sys.argv[-1])\n")
        self.env = {**os.environ, "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
                    "RECORDED": str(self.log), "DOZO_UV": str(self.bin / "uv")}

    def configure(self, enabled):
        receipt = self.root / components.RECEIPT
        receipt.parent.mkdir(parents=True, exist_ok=True)
        receipt.write_text(json.dumps({"schema_version": 1, "enabled": enabled}))

    def installer(self, mode):
        self.log.unlink(missing_ok=True)
        run = subprocess.run(["bash", SOURCE / "scripts/install_research_components.sh", self.root, self.root, mode],
                             env=self.env, text=True, capture_output=True, timeout=20)
        self.assertEqual(run.returncode, 0, run.stderr)
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def test_clean_core_installs_and_checks_only_gateway_requirements(self):
        foreign = self.base / "foreign" / "dozo"
        foreign.mkdir(parents=True)
        (foreign / "__init__.py").write_text("raise RuntimeError('Loaded a different release')\n")
        self.env["PYTHONPATH"] = str(foreign.parent)
        self.configure([])
        for mode in ("install", "check"):
            trace = self.installer(mode)
            self.assertFalse(any(a[0] in {"node", "curl"} or "dozo.scenes.astra" in a for a in trace))
            self.assertFalse(any("requirements.lock.txt" in word for a in trace for word in a))
            self.assertEqual(sum(a[:3] == ["uv", "pip", "install"] for a in trace), int(mode == "install"))
            self.assertFalse((self.root / ".mujoco-venv").exists())
            self.assertFalse((self.root / "tools/scene-usd").exists())
            self.assertFalse((self.root / "bin/node").exists())

    def test_full_install_and_individual_checks_use_matching_commands(self):
        self.assertEqual(components.installed(self.root), components.DEFAULT)
        trace = self.installer("install")
        self.assertEqual(sum(a[:3] == ["uv", "pip", "install"] for a in trace), 3)
        self.assertTrue(any(a[0] == "node" and "--check" in a for a in trace))
        self.assertTrue(any(a[-2:] == ["dozo.scenes.astra", "install"] for a in trace))
        for selected in components.DEFAULT:
            with self.subTest(selected=selected):
                self.configure([selected])
                trace = self.installer("check")
                enabled = {"studio": any("import studio" in word for a in trace for word in a),
                           "usd": any("from pxr import Usd" in word for a in trace for word in a),
                           "assistant": any(a[0] == "node" and "--check" in a for a in trace),
                           "astra": any("astra-e2e" in a for a in trace)}
                self.assertEqual(enabled, {k: v for k, v in components.flags([selected]).items() if k in components.DEFAULT})
                self.assertFalse(any(a[0] == "curl" or a[:3] == ["uv", "pip", "install"] for a in trace))

    def test_full_excludes_opt_in(self):
        self.assertEqual(components.selection("full"), ("studio", "usd", "assistant", "astra"))

    def test_missing_receipt_excludes_opt_in(self):
        self.assertEqual(components.installed(self.root), components.DEFAULT)
        self.assertFalse(components.enabled(self.root, "rsi"))

    def test_named_opt_in(self):
        self.assertEqual(components.selection("studio,rsi"), ("studio", "rsi"))
        self.assertEqual(components.selection(["rsi"]), ("rsi",))

    def test_receipt_with_rsi(self):
        self.configure(["rsi"])
        self.assertTrue(components.enabled(self.root, "rsi"))
        self.assertFalse(components.enabled(self.root, "studio"))
        self.assertEqual(components.flags(("rsi",))["rsi"], True)

    def test_full_cannot_be_combined_with_opt_in(self):
        with self.assertRaises(ValueError):
            components.selection("full,rsi")

    def test_receipt_with_standard_components_leaves_rsi_off(self):
        self.configure(list(components.DEFAULT))
        self.assertFalse(components.enabled(self.root, "rsi"))

    def test_failed_astra_repair_preserves_selected_runtime(self):
        from dozo.scenes import astra
        release = self.base / "world" / ("a" * 40)
        (release / "source").mkdir(parents=True)
        old = release / "venv-3.12"
        old.mkdir()
        (old / "preserved").write_bytes(b"published")
        (release / "runtime").write_text(old.name)
        cfg = {"revision": "a" * 40, "packages": ["fixture"]}
        def install(command, **kwargs):
            if command[1] == "pip":
                raise subprocess.CalledProcessError(1, command)
        with patch.object(astra, "check_interfaces", side_effect=FileNotFoundError), \
                patch.object(astra, "installation_python", return_value=(sys.executable, "3.12")), \
                patch.object(astra, "uv_command", return_value="uv"), \
                patch.object(astra.subprocess, "check_output", return_value="a" * 40), \
                patch.object(astra.subprocess, "run", side_effect=install), self.assertRaises(subprocess.CalledProcessError):
            astra.run(cfg, release.parent, "install", [])
        self.assertEqual((old / "preserved").read_bytes(), b"published")
        self.assertEqual((release / "runtime").read_text(), old.name)
        self.assertEqual(list(release.glob("venv-*")), [old])

    def test_disabled_runtimes_report_the_selection_even_when_old_files_exist(self):
        from dozo.assistant import runner, store
        from dozo.scenes import SceneStore, astra
        self.configure([])
        scene = SceneStore(self.root)
        with self.assertRaisesRegex(ValueError, "disabled"):
            _ = scene.inspector_python
        with patch.object(runner, "CONFIG_DIR", self.root / "configs"), patch.object(runner, "_node_version") as probe:
            self.assertIn("disabled", runner.status()["message"])
            probe.assert_not_called()
        with patch.object(store.threading, "Thread") as thread:
            store.start_catalog_maintenance(self.root)
            thread.assert_not_called()
        with patch.object(astra, "CONFIG_DIR", self.root / "configs"), patch.object(astra, "run") as run, \
             patch.object(sys, "argv", ["astra", "install"]), self.assertRaises(SystemExit):
            astra.main()
        run.assert_not_called()
