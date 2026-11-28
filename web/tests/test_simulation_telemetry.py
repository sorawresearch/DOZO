import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import simulation_telemetry as telemetry


class SimulationTelemetryTests(unittest.TestCase):
    def test_percentages_and_missing_values(self):
        with tempfile.TemporaryDirectory() as folder:
            proc = Path(folder)
            (proc / "stat").write_text("cpu 110 0 50 880 10 0 0 0 50 0\n")
            (proc / "meminfo").write_text("MemTotal: 100000 kB\nMemAvailable: 75000 kB\n")
            with patch.object(telemetry, "gpu_memory_and_load", return_value=(19, 8192, 24576)):
                row, counters = telemetry.sample((1000, 850), proc)
                # Guest time is already in the CPU user count. Idle includes I/O wait.
                self.assertEqual(counters, (1050, 890))
                self.assertEqual((row["cpu_percent"], row["gpu_percent"], row["ram_percent"]), (20, 19, 25))
                self.assertAlmostEqual(row["vram_percent"], 100 / 3)
                row, _ = telemetry.sample(counters, proc)
                self.assertIsNone(row["cpu_percent"])
                (proc / "meminfo").unlink()
                row, _ = telemetry.sample(None, proc)
                self.assertIsNone(row["ram_percent"])

    def test_missing_gpu_counter_is_a_gap_without_discarding_other_fields(self):
        with patch.object(telemetry.subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, "[N/A], 8192, 24576\n")
            self.assertEqual(telemetry.gpu_memory_and_load(), (None, 8192, 24576))
            run.side_effect = FileNotFoundError()
            self.assertEqual(telemetry.gpu_memory_and_load(), (None, None, None))

    def test_host_io_does_not_overwrite_discrete_gpu(self):
        with tempfile.TemporaryDirectory() as root, patch.object(telemetry, "sample", side_effect=[
            ({"time": 10, "gpu_percent": 81}, (10,1)), ({"time": 12, "gpu_percent": 87}, (20,2))
        ]) as sample, patch("host_io.HostIO.read", return_value={"gpu_percent": None, "disk_free_gib": 12}):
            read = telemetry.research_sampler(root)
            row, state = read()
            self.assertEqual((row["gpu_percent"], row["disk_free_gib"], state["research"]), (81,12,("online",10)))
            read()
            self.assertEqual(sample.call_args.args, ((10,1),))
