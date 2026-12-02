"""Read only committed trajectory rows and replay across disk-index boundaries."""
import importlib.util
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest


@unittest.skipUnless(importlib.util.find_spec("mujoco.studio") if importlib.util.find_spec("mujoco") else False,
                     "MuJoCo Studio is optional")
class StudioTrajectoryTests(unittest.TestCase):
    def test_partial_tail_and_random_access(self):
        repo = Path(__file__).resolve().parents[1]
        sys.path[:0] = [str(repo / "simulation/mujoco"), str(repo / "web")]
        try:
            from studio import Trajectory
        finally:
            del sys.path[:2]
        with TemporaryDirectory() as folder:
            path = Path(folder) / "trajectory.jsonl"
            path.write_bytes(b"".join(b'{"t":%d}\n' % index for index in range(260)) + b'{"t":')
            track = Trajectory(path)
            try:
                track.refresh()
                self.assertEqual(track.count, 260)
                with path.open("ab") as output:
                    output.write(b"260}\n")
                track.refresh()
                self.assertEqual(track.count, 261)
                for index in [260, 130, 131, 0, 259]:
                    self.assertEqual(track.row(index), {"t": index})
                self.assertFalse(track.refresh())
                self.assertEqual(track.next_index, 260)
                new = path.with_suffix(".new")
                new.write_bytes(b'{"t":701}\n')
                new.replace(path)
                self.assertTrue(track.refresh())
                self.assertEqual(track.count, 1)
                self.assertEqual(track.row(0), {"t": 701})
                path.write_bytes(b'{"t":2}\n')
                self.assertTrue(track.refresh())
                self.assertEqual(track.row(0), {"t": 2})
            finally:
                track.close()
