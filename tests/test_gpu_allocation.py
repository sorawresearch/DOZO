"""Exercise admission, the real detached supervisor and the next GPU lease without CUDA."""
import fcntl
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from concurrent.futures import ThreadPoolExecutor
import threading
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

from dozo.core.research_config import ConfigChanged, research_config
from dozo.training import gpu_devices, vla_runs


class GpuAllocationTest(unittest.TestCase):
    def test_uuid_leases_are_atomic_across_processes_and_respect_existing_workers(self):
        cards = [dict(index=i, uuid=f"GPU-test-{i}", ready=True) for i in (0, 1)]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            reserve = lambda ids: gpu_devices.reservation(root, ids)
            a, b = [c["uuid"] for c in cards]
            with reserve([b]):
                self.assertEqual([c["ready"] for c in gpu_devices.available(root, cards)], [True, False])
                with self.assertRaises(ConfigChanged), reserve([b, a]):
                    pass
                with reserve([a]):  # Partial multi-card acquisition released A.
                    with self.assertRaises(ConfigChanged), reserve(None):
                        pass
                with reserve([]) as cpu:
                    self.assertEqual(cpu, ())
            with reserve(None):
                self.assertFalse(any(c["ready"] for c in gpu_devices.available(root, cards)))
                with self.assertRaises(ConfigChanged), reserve([a]):
                    pass
            with reserve([a, b]) as leases:
                with subprocess.Popen([sys.executable, "-c", "import sys;print('ready',flush=True);sys.stdin.read(1)"],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, pass_fds=leases) as child:
                    self.assertEqual(child.stdout.readline(), b"ready\n")
                    # A third process sees the same physical devices as occupied.
                    check = subprocess.run([sys.executable, "-c",
                        "from pathlib import Path;from dozo.training.gpu_devices import available;import sys;"
                        "assert not available(Path(sys.argv[1]), [dict(uuid='GPU-test-1',ready=True)])[0]['ready']", tmp],
                        capture_output=True, text=True)
                    child.stdin.write(b"x")
                    child.stdin.flush()
                    self.assertEqual(check.returncode, 0, check.stderr)
            gate, release = threading.Barrier(3), threading.Event()
            def task(uid):
                with reserve([uid]):
                    gate.wait(3)
                    release.wait(3)
            with ThreadPoolExecutor(max_workers=2) as pool:
                workers = [pool.submit(task, uid) for uid in (a, b)]
                try:
                    gate.wait(3)
                    self.assertFalse(any(c["ready"] for c in gpu_devices.available(root, cards)))
                finally:
                    release.set()
                for worker in workers:
                    worker.result()
            self.assertTrue(all(c["ready"] for c in gpu_devices.available(root, cards)))

    def test_selection_validates_identity_activity_and_topology(self):
        cards = [{"index": 1, "ready": True}, {"index": 2, "ready": False}]
        self.assertEqual(gpu_devices.allocation(cards, None, 1, distributed=True), [cards[0]])
        for selection in ([], [True], [1, 1], [1.5], "1"):
            with self.assertRaises(ValueError):
                gpu_devices.allocation(cards, selection, 1, distributed=True)
        for selection in ([3], [2]):
            with self.assertRaises(ConfigChanged):
                gpu_devices.allocation(cards, selection, 1, distributed=True)
        with self.assertRaisesRegex(ValueError, "one GPU"):
            gpu_devices.allocation(cards, [1, 2], 1, distributed=False)

    def test_sigkill_of_training_supervisor_reclaims_native_workers_and_uuid(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            native = root / "native.py"
            native.write_text("""
import fcntl, os, pathlib, signal, sys, time
root = pathlib.Path(sys.argv[1])
rank = os.fork() == 0
if rank and sys.platform == "linux":
    os.setsid()
lock = (root / ("rank.lock" if rank else "trainer.lock")).open("a")
fcntl.flock(lock, fcntl.LOCK_EX)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
while not (root / "finish-fixture").exists():
    time.sleep(.02)
""")
            supervisor = """
from pathlib import Path
import os, sys
from dozo.training import gpu_devices, vla_runs
folder = Path(sys.argv[1])
with gpu_devices.reservation(folder, ["GPU-orphan-test"]) as fds:
    vla_runs.run_command([sys.executable, str(folder/"native.py"), str(folder)], folder, os.environ.copy(), fds, .1, 1)
"""
            def held(name):
                with (root / name).open("a") as fp:
                    return vla_runs.locked(fp)

            def wait_for(predicate, limit):
                deadline = time.monotonic() + limit
                while time.monotonic() < deadline:
                    if predicate():
                        return True
                    time.sleep(.02)
                return False

            owner = subprocess.Popen([sys.executable, "-c", supervisor, str(root)], cwd=vla_runs.PACKAGE)
            try:
                self.assertTrue(wait_for(lambda: held("rank.lock") and held("trainer.lock"), 5))
                with self.assertRaises(ConfigChanged):
                    with gpu_devices.reservation(root, ["GPU-orphan-test"]):
                        pass
                owner.kill()
                owner.wait(timeout=3)
                def all_released():
                    return not any(held(name) for name in ("trainer.lock", "rank.lock", "logs/gpu-GPU-orphan-test.lock"))
                self.assertTrue(wait_for(all_released, 2),
                                "Native trainer, subprocess or GPU lease outlived its supervisor.")
                with gpu_devices.reservation(root, ["GPU-orphan-test"]):
                    pass
            finally:
                (root / "finish-fixture").touch()
                if owner.poll() is None:
                    owner.kill()
                owner.wait()

    def test_deadline_stops_descendants_preserves_progress_then_next_run_completes(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            executable = root / "native-fixture"
            cuda_python = os.environ.get("DOZO_ACCEPTANCE_CUDA_PYTHON")
            interpreter = cuda_python or sys.executable
            executable.write_text(f"#!{interpreter}\n" + """
import fcntl, json, os, pathlib, signal, sys, time
folder = pathlib.Path(sys.argv[sys.argv.index('--output')+1])
(folder / 'metrics.jsonl').write_text('{"step":1,"train_loss":3}\\n')
(folder / 'mask').write_text(os.environ['CUDA_VISIBLE_DEVICES'])
if os.environ.get('DOZO_ACCEPTANCE_CUDA_PYTHON'):
    import torch
    assert torch.cuda.device_count() == 1
    result = torch.ones(1024, device='cuda').sum().item()
    (folder / 'device.json').write_text(json.dumps({'name':torch.cuda.get_device_name(), 'sum':result}))
if (folder.parent / 'finish').exists():
    (folder / 'checkpoint').mkdir()
    (folder / 'checkpoint/adapter_model.safetensors').write_bytes(b'owned synthetic weights')
    (folder / 'report.json').write_text('{"steps":1}')
    sys.exit(0)
if os.fork() == 0:
    # Elastic launchers use a separate process session for each GPU rank on Linux.
    if sys.platform == 'linux':
        os.setsid()
    lock = (folder / 'descendant.lock').open('a')
    fcntl.flock(lock, fcntl.LOCK_EX)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    (folder / 'child-ready').touch()
    time.sleep(90)
    os._exit(0)
time.sleep(90)
""")
            executable.chmod(0o700)
            profile, configs, _ = vla_runs.catalog()
            profile.update(python=str(executable), gpu_index=0)
            revision = vla_runs.digest([profile, configs])
            cards = [dict(index=i, uuid=f"GPU-test-{i}", ready=True) for i in (0, 2)]
            if cuda_python:
                index = int(os.environ.get("DOZO_ACCEPTANCE_GPU_INDEX", "0"))
                cards = gpu_devices.allocation(gpu_devices.inventory(refresh=True), [index], index, distributed=False)
            selection = [c["index"] for c in reversed(cards)]
            current = research_config()

            def submit(limit, indices):
                return vla_runs.launch(root, {"kind":"finetune", "recipe":profile["recipes"][0]["id"],
                                       "gpu_indices":indices, "wall_time_s":limit},
                                       revision, current, None)

            def wait_for(condition):
                deadline = time.monotonic() + (50 if cuda_python else 18)
                while time.monotonic() < deadline:
                    if condition():
                        return
                    time.sleep(.05)
                self.fail("The detached supervisor failed to reach the expected state")

            with patch.object(vla_runs, "catalog", return_value=(profile,configs,revision)), \
                    patch.object(gpu_devices, "inventory", return_value=cards), \
                    patch.object(gpu_devices, "supports_ddp", return_value=True), \
                    patch.object(vla_runs, "readiness", return_value={"ready":True}):
                for limit in (0, True, profile["execution"]["max_wall_time_s"]+1):
                    with self.assertRaisesRegex(ValueError, "wall time"):
                        submit(limit, [0])
                job = submit(15 if cuda_python else 2, selection)
                folder = vla_runs.run_path(root, job["id"])
                wait_for(lambda: (folder/"child-ready").exists())
                self.assertEqual((folder/"mask").read_text(), ",".join(c["uuid"] for c in reversed(cards)))
                if cuda_python:
                    self.assertEqual(json.loads((folder/"device.json").read_bytes())["sum"], 1024)
                    print("Native GPU deadline probe:", (folder/"device.json").read_text(), flush=True)
                with self.assertRaisesRegex(ConfigChanged, "reserved"):
                    submit(2,selection)
                wait_for(lambda: vla_runs.read(folder/"job.json")["state"] == "failed")
                detail = vla_runs.detail(root, job["id"])
                self.assertEqual(detail["termination_reason"], "wall_time_exceeded")
                self.assertEqual(detail["history"][0]["step"], 1)
                self.assertEqual(detail["gpu_indices"], selection)
                # Parent's terminal record is fsynced just before it releases ownership.
                def released():
                    with (folder/"owner.lock").open("a") as handle:
                        return not vla_runs.locked(handle)
                wait_for(released)
                with (folder/"descendant.lock").open("a") as handle:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                (folder.parent / "finish").touch()
                next_job = submit(15 if cuda_python else 10, selection[:1])
                next_folder = vla_runs.run_path(root, next_job["id"])
                wait_for(lambda: vla_runs.read(next_folder/"job.json")["state"] not in vla_runs.ACTIVE)
                final = vla_runs.read(next_folder/"job.json")
                self.assertEqual(final["state"], "completed", (final.get("error"), (next_folder/"worker.log").read_text()))
                self.assertTrue(vla_runs.detail(root,next_job["id"])["has_checkpoint"])
                if not cuda_python:
                    wait_for(lambda: all(c["ready"] for c in gpu_devices.available(root, cards)))
                    (folder.parent / "finish").unlink()
                    slow = submit(15, [cards[0]["index"]])
                    slow_folder = vla_runs.run_path(root, slow["id"])
                    wait_for(lambda: (slow_folder / "child-ready").exists())
                    try:
                        with self.assertRaisesRegex(ConfigChanged, "reserved"):
                            submit(10, [cards[0]["index"]])
                        (folder.parent / "finish").touch()
                        other = submit(10, [cards[1]["index"]])
                        other_folder = vla_runs.run_path(root, other["id"])
                        wait_for(lambda: vla_runs.read(other_folder / "job.json")["state"] == "completed")
                        self.assertEqual((other_folder / "mask").read_text(), cards[1]["uuid"])
                        self.assertIn(vla_runs.read(slow_folder / "job.json")["state"], vla_runs.ACTIVE)
                    finally:
                        vla_runs.cancel(root, slow["id"], revision)
                    wait_for(lambda: vla_runs.read(slow_folder / "job.json")["state"] == "cancelled")
                if cuda_python:
                    self.assertEqual(json.loads((next_folder/"device.json").read_bytes())["sum"], 1024)
                    print("Native follow-on GPU job completed:", (next_folder/"device.json").read_text(), flush=True)
