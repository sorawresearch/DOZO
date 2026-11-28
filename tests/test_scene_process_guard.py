"""A crashed native scene must keep the GPU reserved until all its workers stop."""

import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from dozo.core.child_process import child_exit_code, signal_child_group
from dozo.core.research_config import ConfigChanged
from dozo.scenes import SceneStore, policy_registry, runtime
from dozo.training import vla_runs


def eventually(predicate):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.02)
    raise AssertionError("Timed out waiting for test process or lease")


def alive(pid):
    result = subprocess.run(
        ["ps", "-o", "state=", "-p", str(pid)], capture_output=True, text=True
    )
    # A zombie has already released its GPU handles and file descriptors.
    return bool(result.stdout.strip()) and not result.stdout.lstrip().startswith("Z")


def leased(path):
    with path.open("a") as handle:
        return vla_runs.locked(handle)


class SceneProcessGuardTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.env = patch.dict(
            os.environ,
            {
                "DOZO_TEST_ROOT": str(self.root),
                "PATH": str(self.bin) + os.pathsep + os.environ["PATH"],
            },
        )
        self.env.start()
        self.addCleanup(self.env.stop)
        self.scene = SceneStore(self.root).save(
            {
                "name": "test simulation",
                "objects": [
                    {
                        "id": "arm",
                        "asset_id": "roarm-m3",
                        "position_m": [0, 0, 0],
                        "rotation_deg": [0, 0, 0],
                        "scale": [1, 1, 1],
                    }
                ],
            }
        )
        self.gpu = self.root / "logs/simulation-gpu.lock"
        self.release_docker = self.root / "allow-docker-cleanup"
        # Never run a real Docker operation, including when an assertion fails.
        self.executable(
            self.bin / "docker",
            """
import json, os, sys, time
from pathlib import Path
root = Path(os.environ['DOZO_TEST_ROOT'])
(root / 'docker-args').write_text(json.dumps(sys.argv[1:]))
while not (root / 'allow-docker-cleanup').exists():
    time.sleep(0.02)
""",
        )
        self.addCleanup(self.release_docker.touch)
        self.native = """
import json, os, subprocess, sys, time
from pathlib import Path
root = Path(os.environ['DOZO_TEST_ROOT'])
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
(root / 'native-pids').write_text(json.dumps([os.getppid(), os.getpid(), child.pid]))
time.sleep(30)
"""
        self.executable(self.bin / "dozo-container", self.native)
        interpreter = self.root / ".mujoco-venv/bin/python"
        interpreter.parent.mkdir(parents=True)
        interpreter.symlink_to(sys.executable)
        native = self.root / "mujoco/authored_scene.py"
        native.parent.mkdir()
        native.write_text(self.native)

    @staticmethod
    def executable(path, source):
        path.write_text("#!" + sys.executable + "\n" + source)
        path.chmod(0o755)

    def launch(self, **kwargs):
        return runtime.launch(
            self.root,
            {"scene_id": self.scene["id"], **kwargs},
            lambda **_: {"ready": True},
        )

    def crash_worker(self):
        import json

        marker = self.root / "native-pids"
        eventually(marker.exists)
        worker, native, encoder = json.loads(marker.read_text())
        os.kill(worker, signal.SIGKILL)
        return native, encoder

    def assert_recovered(self, job, pids):
        folder = runtime.run_folder(self.root, job["id"])
        eventually(lambda: not leased(self.gpu))
        self.assertFalse(leased(folder / "owner.lock"))
        self.assertEqual(runtime.status(folder)["state"], "interrupted")
        eventually(lambda: not any(alive(pid) for pid in pids))

    def test_mujoco_terminates_inference_native_and_encoder(self):
        from dozo.scenes.tasks import SweepLeftReturn
        model = {"id": "vla-" + "a" * 32, "digest": "1" * 64,
                 "task_id": SweepLeftReturn.id, "instruction": SweepLeftReturn.instruction}
        vla = vla_runs.run_path(self.root, model["id"])
        vla.mkdir(parents=True)
        vla_runs.write(vla / "job.json", {})
        inference = self.bin / "inference"
        self.executable(
            inference,
            """
import os, time
from pathlib import Path
(Path(os.environ['DOZO_TEST_ROOT']) / 'inference-pid').write_text(str(os.getpid()))
time.sleep(30)
""",
        )
        with (
            patch.object(policy_registry, "pin", return_value=model),
            patch.object(
                vla_runs,
                "catalog",
                return_value=[{"python": str(inference), "gpu_index": 0}],
            ),
        ):
            job = self.launch(
                engine="mujoco",
                mode="policy",
                robot_id="arm",
                checkpoint_id=model["id"],
                checkpoint_digest=model["digest"],
            )
        marker = self.root / "inference-pid"
        eventually(marker.exists)
        self.assert_recovered(job, [*self.crash_worker(), int(marker.read_text())])
        self.assertFalse((self.root / "docker-args").exists())

    def test_exited_child_stays_waitable_until_cleanup(self):
        for code in (0, 7):
            with subprocess.Popen([sys.executable, "-c", f"raise SystemExit({code})"], start_new_session=True) as child:
                # The child is an unreaped zombie when the supervisor first looks.
                eventually(lambda: not alive(child.pid))
                self.assertEqual(child_exit_code(child.pid, block=False), code)
                self.assertEqual(child_exit_code(child.pid, block=True), code)
                signal_child_group(child.pid, signal.SIGKILL)
                self.assertEqual(child.wait(), code)
        with subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"], start_new_session=True) as child:
            self.assertIsNone(child_exit_code(child.pid, block=False))
            signal_child_group(child.pid, signal.SIGKILL)
            self.assertEqual(child_exit_code(child.pid, block=True), -signal.SIGKILL)
            self.assertEqual(child.wait(), -signal.SIGKILL)

    def test_isaac_keeps_both_leases_while_cleaning_only_its_container(self):
        import json

        job = self.launch(engine="isaac", mode="preview")
        folder = runtime.run_folder(self.root, job["id"])
        with subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(20)"]
        ) as unrelated:
            try:
                pids = self.crash_worker()
                command = self.root / "docker-args"
                eventually(command.exists)
                self.assertEqual(
                    json.loads(command.read_text()), ["rm", "-f", "dozo-" + job["id"]]
                )
                self.assertTrue(leased(self.gpu))
                self.assertTrue(leased(folder / "owner.lock"))
                self.assertIn(runtime.status(folder)["state"], runtime.ACTIVE)
                with self.assertRaises(ConfigChanged):
                    self.launch(engine="mujoco", mode="preview")
                self.release_docker.touch()
                self.assert_recovered(job, pids)
                self.assertIsNone(unrelated.poll())
            finally:
                self.release_docker.touch()
                unrelated.terminate()
