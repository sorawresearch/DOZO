"""The compute agent's Jetson reading and the gateway's sample cleaning."""
import unittest

from dozo.compute.agent import parse_tegrastats
from dozo.compute.registry import clean_sample

ORIN = ("12-01-2026 08:15:44 RAM 22400/62841MB (lfb 5x4MB) SWAP 0/31420MB CPU [24%@1984,18%@1984] "
        "GR3D_FREQ 18% cpu@48.1C soc2@46.9C gpu@52.4C VDD_GPU_SOC 3100mW/3050mW VDD_CPU_CV 1240mW/1200mW")


class AgentTest(unittest.TestCase):
    def test_orin_line(self):
        gpu = parse_tegrastats(ORIN)
        self.assertEqual((gpu["util"], gpu["temperature"], gpu["power"]), (18, 52.4, 3.1))
        self.assertEqual(gpu["memory_used"], 22400 * 2**20)
        self.assertTrue(gpu["shared_memory"])
        self.assertIsNone(parse_tegrastats("RAM 1/2MB without a GPU reading"))

    def test_clean_sample_drops_unbounded_values(self):
        cleaned = clean_sample({"cpu_percent": 101, "gpus": [{"util": float("inf"), "temperature": 66}], "processes": [{"pid": "x"}, {"pid": 7, "label": "a" * 200}],
                                "extra": "ignored"}, 64)
        self.assertIsNone(cleaned["cpu_percent"])
        self.assertIsNone(cleaned["gpus"][0]["util"])
        self.assertEqual(cleaned["gpus"][0]["temperature"], 66)
        self.assertEqual([p["pid"] for p in cleaned["processes"]], [7])
        self.assertEqual(len(cleaned["processes"][0]["label"]), 80)
        self.assertNotIn("extra", cleaned)


if __name__ == "__main__":
    unittest.main()
