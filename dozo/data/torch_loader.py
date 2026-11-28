"""Optional PyTorch adapter over DOZO's immutable numerical data channels.

    from dozo.data.torch_loader import make_dataloader
    loader = make_dataloader(root, version_id, batch_size=64, workers=2)
    for batch in loader:
        state = batch["state"]  # float32[B,D], D=3 (grasp) or 14 (RoboDojo)

The parent process resolves rank/world_size before spawning data workers.
One source episode is read by exactly one (rank, worker) pair. Uneven episode
lengths can produce uneven rank batch counts; use DDP.join() when doing
synchronous training on such a version. An empty held-out split yields no rows.
"""
from __future__ import annotations

from pathlib import Path

import torch
from torch.utils.data import DataLoader, IterableDataset, get_worker_info

from dozo.core.research_config import research_config
from .store import DatasetStore


class TransitionDataset(IterableDataset):
    def __init__(self, root, version_id, split="train", *, rank=None, world_size=None):
        super().__init__()
        if (rank is None) != (world_size is None):
            raise ValueError("Pass both rank and world_size, or infer both from torch.distributed")
        if rank is None:
            distributed = torch.distributed.is_available() and torch.distributed.is_initialized()
            rank = torch.distributed.get_rank() if distributed else 0
            world_size = torch.distributed.get_world_size() if distributed else 1
        if type(rank) is not int or type(world_size) is not int or not 0 <= rank < world_size:
            raise ValueError("Expected 0 <= rank < world_size")
        if split not in ("train", "validation"):
            raise ValueError("Select train or validation")
        self.root, self.version_id, self.split = Path(root), version_id, split
        self.rank, self.world_size = rank, world_size

    def __iter__(self):
        worker = get_worker_info()
        index, count = (worker.id, worker.num_workers) if worker else (0, 1)
        # First partition sources over DDP ranks; partition each rank's sources
        # over its local DataLoader workers. No skipped-row full-file rescans.
        yield from DatasetStore(self.root).samples(self.version_id, self.split,
                shard_index=self.rank + index*self.world_size, shard_count=count*self.world_size)


def _collate(rows):
    # Tensorize a whole field in one operation. Native units and the distinction
    # between a recorded action and an observation survive the batching boundary.
    result = {"run_id": [row["run_id"] for row in rows],
              "t_s": torch.tensor([row["t_s"] for row in rows], dtype=torch.float64),
              "dt_s": torch.tensor([[row["dt_s"]] for row in rows], dtype=torch.float32)}
    fields = ("state", "next_state", "action") if "action" in rows[0] else ("state", "next_state")
    for name in fields:
        result[name] = torch.tensor([row[name] for row in rows], dtype=torch.float32)
    return result


def make_dataloader(root, version_id, split="train", *, batch_size=None, workers=None,
                    prefetch=None, pin_memory=None, rank=None, world_size=None):
    """Batched [B,D] state/target and optional [B,14] executed command, dt_s [B,1].

    Process and buffer limits come from configs/research/workbench.json. Prefetch
    applies to multiprocess reads; pin_memory enables pinned host-to-GPU transfers.
    """
    settings = research_config().loader
    batch_size = settings.batch_size if batch_size is None else batch_size
    workers = settings.workers if workers is None else workers
    prefetch = settings.prefetch if prefetch is None else prefetch
    pin_memory = settings.pin_memory if pin_memory is None else pin_memory
    if type(batch_size) is not int or not 1 <= batch_size <= settings.max_batch_size:
        raise ValueError(f"batch_size must be an integer from 1 to {settings.max_batch_size}")
    if type(workers) is not int or not 0 <= workers <= settings.max_workers:
        raise ValueError(f"workers must be an integer from 0 to {settings.max_workers}")
    if type(prefetch) is not int or not 1 <= prefetch <= settings.max_prefetch:
        raise ValueError(f"prefetch must be an integer from 1 to {settings.max_prefetch}")
    if type(pin_memory) is not bool:
        raise ValueError("pin_memory must be boolean")
    data = TransitionDataset(root, version_id, split, rank=rank, world_size=world_size)
    return DataLoader(data, batch_size=batch_size, num_workers=workers, collate_fn=_collate,
                      prefetch_factor=prefetch if workers else None, pin_memory=pin_memory)
