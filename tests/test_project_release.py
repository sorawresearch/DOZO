"""Regression checks for the source, operations overlay and activation boundary."""
from pathlib import Path
import importlib.util
from importlib.metadata import distribution
import json
import os
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
import urllib.request
from unittest.mock import patch
from zipfile import ZipFile

from dozo.core.paths import configuration_directory
from scripts.deploy_project import ADAPTER_PROFILE, POLICY_PROFILE, activate, fingerprint, inventory, move_private_policy, protect_local_adapter_pins, publish_files
from scripts.export_public_source import check_tree
from scripts.stage_modules import operator_profile, stage
from workbench import bundle


class ProjectReleaseTests(unittest.TestCase):
    def test_local_settings_and_workspace_state_are_untracked(self):
        root = Path(__file__).resolve().parents[1]
        names = subprocess.check_output(["git", "ls-files", "-z", "--", "configs", "var/dozo"], cwd=root, text=True)
        private = [name for name in names.split("\0") if name and
                   (operator_profile(Path(name)) or name.startswith("var/dozo/") or ".local." in name)]
        self.assertEqual(private, [])

    def test_source_export_checks_private_paths_in_the_index(self):
        with TemporaryDirectory() as tmp:
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=tmp, text=True).strip()

            git("init", "-q")
            for name in ("LICENSE", "README.md", "THIRD_PARTY.md"):
                (Path(tmp) / name).write_text("Release")
            git("add", ".")
            check_tree(tmp, git("write-tree"))
            for name in ("papers/workspace-studies.json", "configs/project/site.local.yaml",
                         "configs/robot_learning/rsi.local.json", "configs/robot_learning/extensions/custom.json",
                         "configs/research/workbench.overrides.json"):
                path = Path(tmp) / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("{}")
                git("add", "-f", name)
                path.unlink()
                with self.assertRaisesRegex(ValueError, "private or generated"):
                    check_tree(tmp, git("write-tree"))
                git("rm", "-q", "--cached", name)

    def test_private_builder_umask_preserves_secrets_and_allows_the_dynamic_viewer(self):
        with TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            incoming, active, candidate = (base / name for name in ("incoming", "active", "candidate"))
            rel = Path("mujoco/studio.py")
            for root in (incoming, active, candidate):
                (root / rel.parent).mkdir(mode=0o700, parents=True)
            (incoming / rel).write_text("pass")
            (incoming / rel).chmod(0o600)
            (active / rel).write_text("pass")
            (active / rel).chmod(0o600)
            os.link(active / rel, candidate / rel)
            private = candidate / "mujoco/operator-private"
            private.mkdir(mode=0o700)
            record = inventory(incoming)
            publish_files(candidate, incoming, record, record)
            self.assertEqual((candidate / rel).stat().st_mode & 0o777, 0o644)
            self.assertEqual((candidate / rel.parent).stat().st_mode & 0o777, 0o755)
            self.assertEqual((active / rel).stat().st_mode & 0o777, 0o600)
            self.assertEqual(private.stat().st_mode & 0o777, 0o700)

    def test_checkout_can_be_named_runtime_and_installed_tree_finds_shared_config(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            installed = root / "runtime"
            installed.mkdir()
            (root / "configs/project").mkdir(parents=True)
            (root / "configs/project/site.json").touch()
            self.assertEqual(configuration_directory(installed), root / "configs")
            (installed / "configs/project").mkdir(parents=True)
            (installed / "configs/project/site.json").touch()
            self.assertEqual(configuration_directory(installed), installed / "configs")

    def test_simulation_overlay_refuses_an_installation_checkout_or_unspecified_target(self):
        repo = Path(__file__).resolve().parents[1]
        command = ["bash", repo / "scripts/install_overlay.sh", "simulation"]
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            protected = [[], [repo], ["/opt/dozo"]]
            for index, marker in enumerate(("var/dozo/releases/simulation.json", "var/dozo/auth", "runtime/.venv")):
                live = base / f"live-{index}"
                file = live / marker
                file.parent.mkdir(parents=True)
                file.write_text("keep")
                alias = base / f"alias-{index}"
                alias.symlink_to(live, target_is_directory=True)
                protected.extend(([live], [alias], [alias / "new-child"]))
            for argv in protected:
                with self.subTest(destination=argv):
                    run = subprocess.run([*command, *argv], capture_output=True, text=True)
                    self.assertNotEqual(run.returncode, 0)
                    self.assertIn("deploy_project.py simulation --stage-only", run.stderr)
            for index, marker in enumerate(("var/dozo/releases/simulation.json", "var/dozo/auth", "runtime/.venv")):
                live = base / f"live-{index}"
                self.assertEqual((live / marker).read_text(), "keep")
                self.assertFalse((live / "new-child").exists())
                self.assertFalse((live / "bin").exists())

    def test_nested_modules_are_installed_and_local_settings_are_preserved(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / 'source'
            nested = root / 'dozo/scenes/native/robot.py'
            nested.parent.mkdir(parents=True)
            nested.write_text('ready = True')
            target = Path(tmp) / 'gpu'
            local = [Path('configs/research/workbench.overrides.json'), Path('configs/project/listener.local.json'), Path('configs/project/site.local.json')]
            local.extend([Path("configs/robot_learning/rsi.local.json"),
                          Path("configs/robot_learning/extensions/private.json")])
            for conf in local:
                (root / conf).parent.mkdir(parents=True, exist_ok=True)
                (root / conf).write_text('local edits')
                (target / conf).parent.mkdir(parents=True, exist_ok=True)
                (target / conf).write_text('running host')
            catalogs = Path('configs/robot_learning')
            for name in ('studies.json', 'rsi.json'):
                shutil.copyfile(Path(__file__).resolve().parents[1] / catalogs / name, root / catalogs / name)
            site = Path('configs/project/site.json')
            configured = {'network': {'research': {'listen_host': '127.0.0.1'}}}
            (root / site).write_text(json.dumps(configured))
            stage(root, target)
            self.assertEqual((target / 'runtime/dozo/scenes/native/robot.py').read_text(), nested.read_text())
            for conf in local:
                self.assertEqual((target / conf).read_text(), 'running host')
            fresh = Path(tmp) / 'fresh'
            stage(root, fresh)
            self.assertEqual(json.loads((fresh / site).read_text()), configured)
            for conf in local:
                self.assertFalse((fresh / conf).exists())
            for name, field in (("studies", "studies"), ("rsi", "plugins")):
                path = root / catalogs / f"{name}.json"
                release = path.read_bytes()
                changed = json.loads(release)
                changed[field].append({"id": "local", "module": "workspace.experiment"})
                path.write_text(json.dumps(changed))
                with self.assertRaisesRegex(ValueError, "ships with DOZO"):
                    stage(root, fresh)
                path.write_bytes(release)

    def test_installed_domain_modules_and_learning_resources(self):
        repository = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as tmp:
            target = Path(tmp).resolve()
            stage(repository, target)
            package_root = target / "runtime"
            # Use a fresh interpreter outside the checkout; a passing import from the developer's
            # working directory cannot establish that the installer shipped its dependencies.
            check = """
from importlib import import_module
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from dozo.core.paths import CONFIG_DIR
assert CONFIG_DIR.resolve() == Path(sys.argv[1]).parent / "configs"
for package, store in (("dozo.data", "DatasetStore"), ("dozo.scenes", "SceneStore")):
    namespace = import_module(package)
    assert store in dir(namespace)
    assert getattr(namespace, store) is getattr(import_module(package + ".store"), store)
import dozo.assistant
import dozo.model_arena
assert callable(dozo.assistant.sessions) and callable(dozo.assistant.settings)
assert dozo.model_arena.registry()["models"]
for module in ("dozo.hardware.deployment.transfer", "dozo.robot_learning.policies.vla.openvla.openvla_actions",
               "dozo.robot_learning.world_models.transitions", "dozo.robot_learning.policies.agentic_robotics",
               "dozo.robot_learning.rsi"):
    assert Path(import_module(module).__file__).is_relative_to(Path(sys.argv[1]) / "dozo")
from dozo.robot_learning.rsi import plugins, profile
for entry in profile.load()["plugins"]:
    plugins.load_evaluator(plugins.load(entry))
assert {entry.name for entry in Path(sys.argv[1]).iterdir()} == {"dozo"}
assert {entry.name for entry in (Path(sys.argv[1]) / "dozo").glob("*.py")} == {"__init__.py"}
"""
            subprocess.run([sys.executable, "-I", "-c", check, str(package_root)], cwd=target, check=True)
            module = "dozo.robot_learning.policies.vla.openvla.openvla_inference"
            result = subprocess.run([sys.executable, "-m", module, "--help"], cwd=package_root,
                                    env={**os.environ, "PYTHONPATH": "", "PYTHONNOUSERSITE": "1"},
                                    capture_output=True, text=True, check=True)
            self.assertIn("usage:", result.stdout)
            for resource in ("policies/vla/openvla/openvla-requirements.txt", "policies/vla/openvla/openvla-finetune.en.md",
                             "policies/vla/openvla/openvla-finetune.zh-CN.md", "training/publisher/setup/xiaomi_robotics_1.sh",
                             "training/publisher/setup/molmoact2-cu128.txt"):
                path = Path("dozo/robot_learning") / resource
                self.assertEqual((package_root / path).read_bytes(), (repository / path).read_bytes())
            for name in ("servo-affine", "tcp-height-score", "joint-servo", "joint-accuracy"):
                manifest = Path("configs/integrations") / (name + ".json")
                self.assertEqual((target / manifest).read_bytes(), (repository / manifest).read_bytes())
            # Source and installed profiles both name the same sample. Only referenced JSON is staged.
            for name in ("configs/integrations/radial-step.json", "configs/simulation/reconstruction-example.json"):
                source = repository / name
                example = source.resolve(strict=True).relative_to(repository)
                installed = target / name
                self.assertTrue(installed.is_symlink(), installed)
                self.assertEqual(installed.resolve(strict=True), target / example)
                self.assertEqual(installed.read_bytes(), source.read_bytes())

    def test_studio_release_preserves_operator_limits(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            candidate, overlay = root / "candidate", root / "overlay"
            profile = Path("configs/simulation/scene-studio.json")
            for directory in (candidate, overlay):
                (directory / profile.parent).mkdir(parents=True)
            installed = candidate / profile
            installed.write_text('{"limits":{"max_preview_triangles":100}}')
            previous = inventory(candidate)
            (overlay / profile).write_text('{"limits":{"max_preview_triangles":200}}')
            installed.write_text('{"limits":{"max_preview_triangles":50}}')
            with self.assertRaisesRegex(ValueError, "scene-studio.local.json"):
                publish_files(candidate, overlay, inventory(overlay), previous)
            local = installed.with_suffix(".local.json")
            installed.rename(local)
            installed.write_text('{"limits":{"max_preview_triangles":100}}')
            publish_files(candidate, overlay, inventory(overlay), previous)
            self.assertEqual(json.loads(local.read_text())["limits"]["max_preview_triangles"], 50)
            self.assertEqual(installed.read_bytes(), (overlay / profile).read_bytes())

    def test_profile_publication_preserves_unpublished_settings(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            candidate, overlay = root / "candidate", root / "overlay"
            old = Path("configs/simulation/example.json")
            canonical = Path("configs/robot_learning/example.json")
            for directory in (candidate / old.parent, overlay / old.parent, overlay / canonical.parent):
                directory.mkdir(parents=True)
            (candidate / old).write_text('{"device":"cuda:0"}\n')
            previous = inventory(candidate)
            (overlay / canonical).write_text('{"device":"cuda:1"}\n')
            (overlay / old).symlink_to("../robot_learning/example.json")
            (candidate / old).write_text('{"device":"cuda:3"}\n')
            for receipt in (previous, {}):
                with self.assertRaisesRegex(ValueError, "unpublished settings"):
                    publish_files(candidate, overlay, inventory(overlay), receipt)
                self.assertEqual(json.loads((candidate / old).read_text()), {"device": "cuda:3"})
            (candidate / old).write_text('{"device":"cuda:0"}\n')
            publish_files(candidate, overlay, inventory(overlay), previous)
            self.assertTrue((candidate / old).is_symlink())
            self.assertEqual((candidate / old).resolve(strict=True), candidate / canonical)
            self.assertEqual(json.loads((candidate / old).read_text()), {"device": "cuda:1"})
            migrated = inventory(candidate)
            (candidate / old).write_text('{"device":"cuda:2"}\n')
            with self.assertRaisesRegex(ValueError, "unpublished settings"):
                publish_files(candidate, overlay, inventory(overlay), migrated)
            self.assertEqual(json.loads((candidate / canonical).read_text()), {"device": "cuda:2"})

    def test_upgrade_retires_importable_packages_and_keeps_unmanaged_files(self):
        import py_compile
        with TemporaryDirectory() as tmp:
            candidate, overlay = Path(tmp).resolve() / "candidate", Path(tmp).resolve() / "incoming"
            packages = ("retired", "site_extension")
            for name in packages:
                module = candidate / "runtime" / name / "__init__.py"
                module.parent.mkdir(parents=True)
                module.write_text("value = 1")
            previous = inventory(candidate)
            for name in packages:
                py_compile.compile(str(candidate / "runtime" / name / "__init__.py"), doraise=True)
            private = candidate / "runtime/site_extension/notes.txt"
            private.write_text("operator")
            overlay.mkdir()
            publish_files(candidate, overlay, {}, previous)
            self.assertFalse((candidate / "runtime/retired").exists())
            self.assertEqual(private.read_text(), "operator")

    def test_private_policy_moves_once_without_overwriting_different_choices(self):
        with TemporaryDirectory() as tmp:
            candidate = Path(tmp).resolve()
            previous = candidate / "configs/algorithms/agentic_robotics/policy.local.json"
            previous.parent.mkdir(parents=True)
            previous.write_text('{"model":"site-model"}')
            target = candidate / POLICY_PROFILE
            target.parent.mkdir(parents=True)
            target.write_text('{"model":"other-model"}')
            with self.assertRaisesRegex(ValueError, "two different"):
                move_private_policy(candidate)
            self.assertEqual(target.read_text(), '{"model":"other-model"}')
            target.unlink()
            move_private_policy(candidate)
            move_private_policy(candidate)
            self.assertFalse(previous.exists())
            self.assertEqual(target.read_text(), '{"model":"site-model"}')
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_station_entry_point_is_self_contained_and_matches_checkout(self):
        repository = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as tmp:
            target = Path(tmp).resolve() / "station"
            subprocess.run(["bash", repository / "scripts/install_overlay.sh", "jetson", target],
                           capture_output=True, text=True, check=True)
            runtime = target / "workcell-policy"
            command = [sys.executable, "-m", "dozo.hardware.deployment.physical_trial", "--help"]
            env = {**os.environ, "PYTHONPATH": "", "PYTHONNOUSERSITE": "1"}
            installed = subprocess.check_output(command, cwd=runtime, env=env, text=True)
            self.assertEqual(installed, subprocess.check_output(command, cwd=repository, env=env, text=True))
            # The import in the CLI after operator confirmation is deliberately local to main().
            # Exercise that dependency here without opening a tty, ROS, SSH or a device.
            check = """
from importlib.util import find_spec
import sys
sys.path.insert(0, sys.argv[1])
from dozo.robot_learning.robots.ros_station import RosStation
from dozo.hardware.deployment.transfer import profile
assert profile()["max_steps"] > 0
assert not any(find_spec(name) for name in ("dozo.robot_learning.policies", "dozo.training", "dozo.hardware.deployment.transfer_model",
                                            "dozo.scenes.store", "dozo.data.store"))
"""
            subprocess.run([sys.executable, "-I", "-c", check, str(runtime)], cwd=target, check=True)

    def test_release_preserves_unpublished_site_adapter_pins(self):
        with TemporaryDirectory() as tmp:
            root, overlay = Path(tmp) / "host", Path(tmp) / "release"
            site = root / ADAPTER_PROFILE
            incoming = overlay / ADAPTER_PROFILE
            site.parent.mkdir(parents=True)
            incoming.parent.mkdir(parents=True)
            receipt = root / "receipt.json"
            custom = {"id": "custom", "distribution": "lab-custom", "version": "3.1.0"}
            site.write_text(json.dumps({"enabled_plugins": []}))
            receipt.write_text(json.dumps({"files": {ADAPTER_PROFILE: fingerprint(site)}}))
            site.write_text(json.dumps({"enabled_plugins": [custom]}))
            incoming.write_text(json.dumps({"enabled_plugins": []}))
            with self.assertRaisesRegex(ValueError, "unpublished adapter pins"):
                protect_local_adapter_pins(root, overlay, receipt)
            self.assertEqual(json.loads(site.read_text())["enabled_plugins"], [custom])
            incoming.write_text(site.read_text())
            protect_local_adapter_pins(root, overlay, receipt)

    @unittest.skipUnless(all(importlib.util.find_spec(pkg) is not None for pkg in ("setuptools", "wheel")),
                         "Building the example wheels requires the reviewed setuptools and wheel.")
    def test_standalone_adapter_wheels_ship_the_root_license(self):
        repo = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            packages = (("band-controller","dozo_band_controller","-1"), ("radial-step","dozo_radial_step","-1"),
                        ("joint-task","dozo_example_joint_task",""))
            for adapter, distribution, build in packages:
                with self.subTest(adapter=adapter):
                    source = root / adapter
                    shutil.copytree(repo / "examples/adapters" / adapter, source)
                    # Use the adapters' declared build backend directly. The uv environment need not ship pip.
                    subprocess.run([sys.executable, "-c",
                                    "import sys, setuptools.build_meta as backend; backend.build_wheel(sys.argv[1])", root],
                                   cwd=source, check=True, capture_output=True)
                    prefix = distribution + ("-1.1.0" if adapter == "joint-task" else "-1.0.0")
                    with ZipFile(root / f"{prefix}{build}-py3-none-any.whl") as wheel:
                        metadata = wheel.read(f"{prefix}.dist-info/METADATA").decode()
                        self.assertIn("License-Expression: Apache-2.0", metadata)
                        self.assertIn("License-File: LICENSE", metadata)
                        self.assertEqual(wheel.read(f"{prefix}.dist-info/licenses/LICENSE"), (repo / "LICENSE").read_bytes())

    @unittest.skipUnless(all(importlib.util.find_spec(pkg) is not None for pkg in ("setuptools", "wheel", "numpy")),
                         "Building the reviewed adapter requires setuptools, wheel and NumPy.")
    def test_bundled_adapter_build_verify_and_repeat_without_network(self):
        repo = Path(__file__).resolve().parents[1]
        pin = {"id": "radial_step_v1", "distribution": "dozo-radial-step", "version": "1.0.0"}
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            project = folder / "source"
            project.mkdir()
            for name in ("pyproject.toml", "setup.cfg", "LICENSE", "dozo_radial_step.py"):
                shutil.copy(repo / "examples/adapters/radial-step" / name, project / name)
            env = folder / "venv"
            subprocess.run([sys.executable, "-m", "venv", env], check=True)
            child_site = Path(subprocess.check_output(
                [env / "bin/python", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"],
                text=True,
            ).strip())
            # Pass only the reviewed build tools and NumPy into the disposable interpreter.
            # A nested venv otherwise loses the outer venv's tools, while exposing every
            # outer package could make a preinstalled adapter satisfy the first negative check.
            for package in ("numpy", "setuptools", "wheel"):
                installed = distribution(package)
                roots = {path.parts[0] for path in installed.files if path.parts and not path.is_absolute()}
                # Conda's setuptools egg lists its modules but omits its own entry-point metadata.
                roots.update(path.name for path in Path(installed.locate_file("")).glob(
                    f"{package}-{installed.version}*.egg-info"))
                for name in sorted(roots - {"..", "__pycache__"}):
                    source = Path(installed.locate_file(name))
                    target = child_site / name
                    if source.exists() and not target.exists():
                        target.symlink_to(source, target_is_directory=source.is_dir())
            profile = folder / "registry.json"
            profile.write_text(json.dumps({"enabled_plugins": [pin]}))
            command = [env / "bin/python", repo / "scripts/install_bundled_adapter.py", project, profile]
            result = subprocess.run([*command, "--verify-only"], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            # Reproduce the two-file overlay and untagged 1.0.0 wheel shipped by the prior release.
            legacy = folder / "legacy"
            legacy.mkdir()
            (legacy / "pyproject.toml").write_text("".join(
                line for line in (project / "pyproject.toml").read_text().splitlines(keepends=True)
                if not line.startswith("license")))
            module = "dozo_radial_step.py"
            shutil.copyfile(project / module, legacy / module)
            old_command = [*command[:2], legacy, profile]
            subprocess.run(old_command, check=True, capture_output=True)
            subprocess.run([*old_command, "--verify-only"], check=True, capture_output=True)
            verify_old = subprocess.run([*command, "--verify-only"], capture_output=True, text=True)
            self.assertIn("predates the reviewed license", verify_old.stderr)
            (project / module).write_bytes((legacy / module).read_bytes() + b"\n")
            unsafe_upgrade = subprocess.run(command, capture_output=True, text=True)
            self.assertIn("differs from the reviewed source", unsafe_upgrade.stderr)
            shutil.copyfile(legacy / module, project / module)
            built = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(built.returncode, 0, built.stderr or built.stdout)
            subprocess.run([*command, "--verify-only"], check=True, capture_output=True)
            subprocess.run([*old_command, "--verify-only"], check=True, capture_output=True)
            info = child_site / "dozo_radial_step-1.0.0.dist-info"
            self.assertIn("License-Expression: Apache-2.0", (info / "METADATA").read_text())
            self.assertIn("Build: 1", (info / "WHEEL").read_text())
            self.assertEqual((info / "licenses/LICENSE").read_bytes(), (repo / "LICENSE").read_bytes())
            self.assertEqual(subprocess.run(command, check=True, capture_output=True).stdout, b"")
            self.assertEqual(sorted(p.name for p in project.iterdir()),
                             ["LICENSE", "dozo_radial_step.py", "pyproject.toml", "setup.cfg"])
            source = project / "dozo_radial_step.py"
            source.write_bytes(source.read_bytes() + b"\n")
            drift = subprocess.run([*command, "--verify-only"], capture_output=True, text=True)
            self.assertNotEqual(drift.returncode, 0)
            self.assertIn("differs from the reviewed source", drift.stderr)
            profile.write_text(json.dumps({"enabled_plugins": [dict(pin, version="2.0.0")]}))
            conflict = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(conflict.returncode, 0)
            self.assertIn("requires the reviewed", conflict.stderr)
            profile.write_text(json.dumps({"enabled_plugins": []}))
            subprocess.run([*command, "--verify-only"], check=True, capture_output=True)

    def test_stale_source_and_bundle_corruption_fail_verification(self):
        with TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / 'model').mkdir()
            (folder / 'model/roarm.urdf').write_text('mesh')
            (folder / 'index.html').write_text('entry')
            catalog = json.loads((bundle.HERE / "handbook/catalog.json").read_text())
            for lang in ("en", "zh-CN"):
                guide = folder / "handbook" / lang
                guide.mkdir(parents=True)
                public = folder / "docs" / lang
                public.mkdir(parents=True)
                for slug in ("index", "search", *(topic["slug"] for topic in catalog)):
                    (guide / (slug + ".json")).write_text("{}")
                (public / "search.json").write_text("{}")
                for topic in catalog:
                    (public / (topic["slug"] + ".html")).write_text("guide")
            for name in ("docs/index.html", "docs/en/start.html", "docs/zh-CN/start.html", "docs/en/ra-mark.html",
                         "docs/assets/search.js", "docs/examples/world-transfer/scene.json"):
                entry = folder / name
                entry.parent.mkdir(parents=True, exist_ok=True)
                entry.write_text("guide")
            stamp = folder.parent / (folder.name + '.stamp')
            self.addCleanup(stamp.unlink, missing_ok=True)
            with patch.object(bundle, 'BUILD_STAMP', stamp), patch.object(bundle, 'input_digest', return_value='A'):
                bundle.begin()
                with self.assertRaisesRegex(ValueError, 'Missing'):
                    bundle.seal(folder)
                (folder / 'docs/examples/world-transfer/capture.json').write_text('{}')
                chapter = folder / "docs/zh-CN/assistant.html"
                chapter.unlink()
                with self.assertRaisesRegex(ValueError, "docs/zh-CN/assistant.html"):
                    bundle.seal(folder)
                chapter.write_text("guide")
                bundle.seal(folder)
                bundle.verify(folder)
                with patch.object(bundle, 'input_digest', return_value='B'), self.assertRaisesRegex(ValueError, 'different sources'):
                    bundle.verify(folder)
                (folder / 'index.html').write_text('damaged')
                with self.assertRaisesRegex(ValueError, 'differ'):
                    bundle.verify(folder)

    def test_changed_publisher_mark_requires_a_new_cache_url(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "assets/publishers"
            folder.mkdir(parents=True)
            image = folder / "example.webp"
            image.write_bytes(b"first version")
            sha = bundle.checksum(image)
            versioned = image.rename(folder / f"example-{sha[:10]}.webp")
            self.assertEqual(bundle.assets(root)[str(versioned.relative_to(root))], sha)
            versioned.write_bytes(b"updated mark")
            with self.assertRaisesRegex(ValueError, "content hash"):
                bundle.assets(root)

    def test_release_receipt_retries_a_verified_overlay_and_detects_drift(self):
        with TemporaryDirectory() as tmp:
            host = Path(tmp) / 'host'
            host.mkdir()
            source = Path(tmp) / 'incoming'
            overlay = source / 'overlay'
            (overlay / 'src').mkdir(parents=True)
            entry = Path('src/task_feed.py')
            (overlay / entry).write_text('v1')
            (overlay / 'link').symlink_to(entry)
            (host / 'captures').mkdir()
            (host / 'captures/take').write_text('operator data')
            receipt = {'role':'jetson', 'files':inventory(overlay), 'bundle_input_sha256':None}
            (source / 'release.json').write_text(json.dumps(receipt))
            activate('jetson', host, source)
            self.assertFalse((host / 'workbench').exists())
            activate('jetson', host)
            (overlay / entry).write_text('truncated')
            with self.assertRaisesRegex(ValueError, 'differs'):
                activate('jetson', host, source)
            self.assertEqual((host / entry).read_text(), 'v1')
            (host / entry).write_text('drift')
            with self.assertRaisesRegex(ValueError, 'differs'):
                activate('jetson', host)
            (overlay / entry).write_text('v1')
            activate('jetson', host, source)
            self.assertEqual(os.readlink(host / 'link'), str(entry))
            self.assertEqual((host / 'captures/take').read_text(), 'operator data')

    def test_research_publication_and_startup_require_successful_account_provisioning(self):
        with TemporaryDirectory() as tmp:
            host = Path(tmp).resolve() / "research"
            source = Path(tmp) / "incoming"
            overlay = source / "overlay"
            entry = Path("workbench/index.html")
            (overlay / entry.parent).mkdir(parents=True)
            (host / entry.parent).mkdir(parents=True)
            (overlay / entry).write_text("new")
            (host / entry).write_text("old")
            with self.assertRaises(FileNotFoundError):
                activate("simulation", host)
            self.assertFalse((host / "var").exists())
            (source / "release.json").write_text(json.dumps({
                "role": "simulation", "files": inventory(overlay), "bundle_input_sha256": "release",
            }))
            # A stale file left in a staging directory cannot replace the operator's binding.
            listener = Path("configs/project/listener.local.json")
            (overlay / listener.parent).mkdir(parents=True)
            (overlay / listener).write_text('{"listen_host":"*"}')
            (host / listener.parent).mkdir(parents=True)
            operator_config = '{"listen_host":"127.0.0.1"}'
            (host / listener).write_text(operator_config)
            with self.assertRaisesRegex(RuntimeError, "simulation Python environment"):
                activate("simulation", host, source)

            runtime = host / "runtime/.venv/bin/python"
            runtime.parent.mkdir(parents=True)
            # A recording interpreter keeps the release test independent of PyPI and the system Python.
            runtime.write_text(
                '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DOZO_TEST_RUNTIME/commands"\n'
                'if [ -f "$DOZO_TEST_RUNTIME/unavailable" ] && [ "$1" != "-m" ]; then exit 1; fi\n'
            )
            runtime.chmod(0o755)
            calls = host / "commands"
            fail = host / "unavailable"
            receipt = host / "var/dozo/releases/simulation.json"
            uv = host.parent / "recording-uv"
            uv.write_text('#!/bin/sh\nprintf "uv %s\\n" "$*" >> "$DOZO_TEST_RUNTIME/commands"\n')
            uv.chmod(0o755)
            install = f"uv pip install --quiet --python {host}/runtime/.venv/bin/python -r {host}/deploy/access-requirements.txt"
            provision = f"{host}/deploy/accounts.py --root {host} provision-admin admin"
            with patch.dict(os.environ, {"DOZO_TEST_RUNTIME": str(host), "DOZO_UV": str(uv)}):
                fail.touch()
                with self.assertRaises(subprocess.CalledProcessError):
                    activate("simulation", host, source)
                self.assertEqual((host / entry).read_text(), "old")
                self.assertFalse(receipt.exists())

                fail.unlink()
                activate("simulation", host, source)
                activate("simulation", host, source)
                activate("simulation", host)
                # Dependencies and provisioning must run against an independent candidate.
                recorded = calls.read_text().splitlines()
                self.assertTrue(all(str(host.parent / ".research.dozo-candidate-") in line for line in recorded))
                canonical = [re.sub(r"\.research\.dozo-candidate-[^/ ]+", "research", line) for line in recorded]
                self.assertEqual(canonical, [install, provision] * 3)
                self.assertEqual((host / entry).read_text(), "new")
                self.assertEqual((host / listener).read_text(), operator_config)
                self.assertNotIn(listener.as_posix(), json.loads(receipt.read_text())["files"])
                (source / "release.json").write_text(json.dumps({
                    "role": "simulation", "files": inventory(overlay), "bundle_input_sha256": "release",
                }))
                with self.assertRaisesRegex(ValueError, "operator profile"):
                    activate("simulation", host, source)
                self.assertEqual((host / listener).read_text(), operator_config)

                launcher = host / "bin/serve-simulation"
                launcher.parent.mkdir(exist_ok=True)
                shutil.copy2(Path(__file__).resolve().parents[1] / "simulation/bin/serve-simulation", launcher)
                calls.write_text("")
                fail.touch()
                self.assertNotEqual(subprocess.run([launcher]).returncode, 0)
                self.assertEqual(calls.read_text().splitlines(), [provision])
                fail.unlink()
                subprocess.run([launcher], check=True)
                self.assertEqual(calls.read_text().splitlines()[-2:], [
                    provision, f"{host}/deploy/preview_server.py --root {host}/var/visualization/live "
                               f"--site-service research --launch-root {host}",
                ])

    def test_research_update_keeps_old_or_new_tree_at_each_visibility_boundary(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / "live"
            root.mkdir()
            for name, data in {
                "runtime/.venv/bin/python": "#!/bin/sh\nexit 0\n",
                "var/dozo/auth/credential": "operator secret",
                "var/dozo/private/secret": "private bytes",
                "var/runs/episode/replay.mp4": "retained evidence",
            }.items():
                dest = root / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text(data)
            (root / "runtime/.venv/bin/python").chmod(0o755)
            uv = root.parent / "fake-uv"  # Dependency installation is outside this visibility test.
            uv.write_text("#!/bin/sh\nexit 0\n")
            uv.chmod(0o755)
            self.enterContext(patch.dict(os.environ, {"DOZO_UV": str(uv)}))

            def stage(version):
                source = root.parent / version
                overlay = source / "overlay"
                for rel in ("deploy/backend.py", "workbench/index.html", "configs/project/site.json"):
                    path = overlay / rel
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if rel == "deploy/backend.py":
                        path.write_text("from http.server import BaseHTTPRequestHandler, HTTPServer\n"
                                        "from pathlib import Path\nimport json\n"
                                        "root = Path(__file__).parents[1]\n"
                                        "class Handler(BaseHTTPRequestHandler):\n"
                                        " def do_GET(self):\n"
                                        "  self.send_response(200)\n  self.end_headers()\n"
                                        f"  payload = [{version!r}, (root/'workbench/index.html').read_text(), "
                                        "json.loads((root/'var/dozo/releases/simulation.json').read_text())['bundle_input_sha256']]\n"
                                        "  self.wfile.write(json.dumps(payload).encode())\n"
                                        "server=HTTPServer(('127.0.0.1',0),Handler)\n"
                                        "print(server.server_port,flush=True)\nserver.handle_request()\n")
                    else:
                        path.write_text(version)
                (source / "release.json").write_text(json.dumps({
                    "role": "simulation", "files": inventory(overlay), "bundle_input_sha256": version}))
                return source

            def restart(expected):
                state = activate("simulation", root)
                self.assertEqual(state["bundle_input_sha256"], expected)
                with subprocess.Popen([sys.executable, root / "deploy/backend.py"], stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, text=True) as restarted:
                    port = int(restarted.stdout.readline())
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as response:
                        self.assertEqual(json.load(response), [expected] * 3)
                self.assertEqual((root / "workbench/index.html").read_text(), expected)
                self.assertEqual((root / "configs/project/site.json").read_text(), expected)
                self.assertEqual((root / "var/dozo/auth/credential").read_text(), "operator secret")
                self.assertEqual((root / "var/dozo/private/secret").read_text(), "private bytes")
                self.assertEqual((root / "configs/project/site.local.json").read_text(), "operator network")
                self.assertEqual((root / "configs/robot_learning/policies/agentic_robotics/agentic_policy_base/policy.local.json").read_text(), "site model")
                self.assertEqual((root / "var/runs/episode/replay.mp4").read_text(), "retained evidence")
                self.assertEqual((root / "runtime/.venv/bin/python").read_text(), "#!/bin/sh\nexit 0\n")

            previous, proposed = stage("one"), stage("two")
            private_settings = {"site.local.json": "operator network", "policy.local.json": "site model"}
            for name, value in private_settings.items():
                (previous / name).write_text(value)
                (proposed / name).write_text("unused replacement")
            activate("simulation", root, previous)
            for relative, name in (("configs/project", "site.local.json"),
                                   ("configs/robot_learning/policies/agentic_robotics/agentic_policy_base", "policy.local.json")):
                private = root / relative / name
                self.assertEqual(private.read_text(), private_settings[name])
                self.assertEqual(private.stat().st_mode & 0o777, 0o600)
            for when in ("during-copy", "during-provision", "before-exchange", "after-exchange"):
                # A new interpreter exits without finally blocks or in-process recovery.
                script = """
import os
from pathlib import Path
import sys
from scripts import deploy_project as release
root, proposed, when = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
if when == "during-copy":
    release.publish_files = lambda *_: os._exit(72)
elif when == "during-provision":
    def broken(candidate, *ignored):
        for name in ("var/dozo/auth/credential", "var/dozo/private/secret", "runtime/.venv/bin/python"):
            (candidate / name).write_text("partial provisioning")
        os._exit(72)
    release.prepare_research = broken
else:
    swap = release.exchange_directories
    def publish(left, right):
        if when == "after-exchange":
            swap(left, right)
        os._exit(72)
    release.exchange_directories = publish
release.activate("simulation", root, proposed)
"""
                child = subprocess.run([sys.executable, "-c", script, root, proposed, when],
                                       cwd=Path(__file__).resolve().parents[1], timeout=30)
                self.assertEqual(child.returncode, 72)
                restart("two" if when == "after-exchange" else "one")
            activate("simulation", root, proposed)
            restart("two")
