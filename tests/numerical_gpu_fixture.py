"""Portable queue/UI test double. Physical CUDA execution is tested on the RTX host."""
from contextlib import contextmanager
from dataclasses import replace
import os
from pathlib import Path
import subprocess
import sys
import time
from unittest.mock import patch

from dozo.training import gpu_devices, numerical_cuda
from dozo.training.recipes import REGISTERED
from dozo.training.worker import train_claim


def reference_claim(queue, owner, job, lease=None, should_stop=None):
    assert job["compute_device"] == "CUDA"
    recipe = REGISTERED[job["recipe"]]
    # Exercise the same checkpoint, split and epoch transactions using the
    # reference mathematics without claiming access to a GPU on the test host.
    with patch.dict(REGISTERED, {recipe.id: replace(recipe, prepare_cuda=recipe.prepare)}):
        train_claim(queue, owner, job, should_stop)


@contextmanager
def gpu_double():
    with patch.object(numerical_cuda, "readiness", return_value={"ready":True, "message":"Fixture GPU"}), \
            patch("dozo.training.worker.run_cuda_claim", side_effect=reference_claim):
        yield


@contextmanager
def browser_gpu_worker(queue):
    # Keep the test optimizer and its SQLite connections out of the HTTP process,
    # just like the deployed workers. Only advertise the fake device to this fixture.
    project = Path(__file__).resolve().parents[1]
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(project), str(project / "tests")])}
    card = dict(index=0, uuid="GPU-test-0", name="Fixture GPU", memory_mib=24576, ready=True)
    with patch.object(numerical_cuda, "readiness", return_value={"ready": True, "message": "Fixture GPU"}), \
            patch.object(gpu_devices, "inventory", return_value=[card]):
        worker = subprocess.Popen([sys.executable, "-m", "numerical_gpu_fixture", str(queue.root)],
                                  cwd=project, env=env)
        try:
            yield
        finally:
            if worker.poll() is None:
                worker.terminate()
                try:
                    worker.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    worker.kill()
                    worker.wait()
            else:
                raise RuntimeError(f"Portable GPU fixture exited early ({worker.returncode})")


if __name__ == "__main__":
    from dozo.training.queue import TrainingQueue
    queue = TrainingQueue(Path(sys.argv[1]))
    while True:
        job = queue.claim("fixture-gpu", device="CUDA")
        if not job:
            time.sleep(0.1)
            continue
        try:
            reference_claim(queue, "fixture-gpu", job)
        except Exception as error:
            queue.fail("fixture-gpu", job["id"], str(error))
            raise
        finally:
            queue.disconnect("fixture-gpu")
