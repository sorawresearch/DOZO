"""Exercise admission, the real detached supervisor and the next GPU lease without CUDA."""
import fcntl
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
import time
import unittest
from unittest.mock import patch

from dozo.core.research_config import ConfigChanged, research_config
from dozo.training import gpu_devices, vla_runs


class GpuAllocationTest(unittest.TestCase):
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
                if cuda_python:
                    self.assertEqual(json.loads((next_folder/"device.json").read_bytes())["sum"], 1024)
                    print("Native follow-on GPU job completed:", (next_folder/"device.json").read_text(), flush=True)
