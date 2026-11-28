"""Optional CPU PyTorch test; uses the real pinned reader and multiple subprocess workers."""
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from dozo.data import DatasetStore


@unittest.skipIf(importlib.util.find_spec("torch") is None, "optional PyTorch adapter")
class TorchDataChannelTests(unittest.TestCase):
    def test_two_ranks_four_workers_equal_serial(self):
        from dozo.data.torch_loader import make_dataloader
        with TemporaryDirectory() as loc:
            root = Path(loc)
            sources = []
            for i in range(8):
                folder = root / f"episode-{i}"
                folder.mkdir()
                row = {"id":folder.name, "state":"finished", "simulator":"isaac", "task":"yellow_cube_grasp"}
                frame = lambda j: dict(sim_time=j*0.1,lift_mm=i+j/10,pads=0,table=True)
                (folder / "trajectory.jsonl").write_text("".join(json.dumps(frame(j))+"\n" for j in range(5+i)))
                (folder / "result.json").write_text('{"status":"grasp_failed"}')
                sources.append((row,folder))
            version = DatasetStore(root).create("torch-test", sources)
            def keys(loader):
                found = []
                for batch in loader:
                    self.assertEqual(batch["state"].shape[1],3)
                    self.assertEqual(batch["state"].shape,batch["next_state"].shape)
                    self.assertEqual(batch["dt_s"].shape[1],1)
                    self.assertNotIn("action",batch)
                    found.extend(zip(batch["run_id"],batch["t_s"].tolist()))
                return found
            serial = keys(make_dataloader(root,version["id"],batch_size=3))
            parts = [keys(make_dataloader(root,version["id"],batch_size=3,workers=2,prefetch=1,
                                          rank=r,world_size=2)) for r in range(2)]
            self.assertEqual(len(serial), version["splits"]["train"])
            self.assertEqual(sorted(serial),sorted(parts[0]+parts[1]))
            self.assertFalse(set(parts[0]) & set(parts[1]))
            self.assertEqual(len(keys(make_dataloader(root,version["id"],"validation"))),
                             version["splits"]["validation"])

if __name__ == "__main__":
    unittest.main()
