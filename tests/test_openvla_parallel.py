"""Exercise the native optimizer and metric reductions on two disposable CPU/Gloo ranks."""
from itertools import islice
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest

from dozo.robot_learning.policies.vla.openvla.openvla_finetune import optimize_adapter, sample_indices

try:
    import torch
except ImportError:
    torch = None


def optimize(rank, world_size, directory):
    from torch import distributed as dist

    class Samples:
        def samples(self, split):
            return list(range(9))

        def read(self, key):
            return key, 2 * key, ""

    class Runner:
        def __init__(self):
            self.model = torch.nn.Linear(1, 1, bias=False)
            self.model.weight.data.fill_(.25)

        def train_sample(self, image, instruction, raw):
            value = self.model(torch.tensor([[float(image)]]))
            return (value - raw).square().mean(), 7, [1.] * 7

    root = Path(directory)
    if world_size > 1:
        dist.init_process_group("gloo", init_method=(root/"join").as_uri(), rank=rank, world_size=world_size)
    try:
        cfg = dict(seed=17, accumulation_steps=4//world_size, learning_rate=.002, max_grad_norm=10., steps=3)
        runner = Runner()
        optimize_adapter(cfg, root, Samples(), runner, rank, world_size, torch.device("cpu"), time.monotonic())
        (root/f"weight-{rank}").write_text(str(runner.model.weight.item()))
    finally:
        if world_size > 1:
            dist.destroy_process_group()


class ParallelTrainerTest(unittest.TestCase):
    def test_rank_stream_reconstructs_serial_permutation(self):
        expected = list(islice(sample_indices(9,17), 36))
        even = list(islice(sample_indices(9,17,0,2),18))
        odd = list(islice(sample_indices(9,17,1,2),18))
        self.assertEqual([key for pair in zip(even,odd) for key in pair], expected)

    @unittest.skipUnless(torch and torch.distributed.is_available() and torch.distributed.is_gloo_available(),
                         "Optional PyTorch Gloo runtime")
    def test_two_rank_training_matches_serial_effective_batch(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            serial, multi = root/"serial", root/"multi"
            serial.mkdir()
            multi.mkdir()
            optimize(0, 1, serial)
            torch.multiprocessing.spawn(optimize, args=(2, str(multi)), nprocs=2)
            self.assertEqual((multi/"weight-0").read_bytes(), (multi/"weight-1").read_bytes())
            self.assertAlmostEqual(float((multi/"weight-0").read_text()), float((serial/"weight-0").read_text()), places=6)
            logs = [[json.loads(row) for row in (p/"metrics.jsonl").read_text().splitlines()] for p in (serial,multi)]
            self.assertEqual(len(logs[1]), 3)
            for expected, observed in zip(*logs):
                for field in ("step", "train_loss", "token_accuracy", "action_mae", "valid_token_fraction", "grad_norm"):
                    self.assertAlmostEqual(observed[field], expected[field], delta=1e-4)
