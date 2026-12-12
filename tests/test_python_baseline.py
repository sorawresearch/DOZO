"""The checkout's tools, CI and the research-host deployment run one Python minor version."""
import re
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def baseline() -> str:
    return (ROOT / ".python-version").read_text().strip()


class PythonBaselineTest(unittest.TestCase):
    def test_every_pin_names_the_checkout_baseline(self):
        want = baseline()
        self.assertEqual(want, "3.12")
        installer = (ROOT / "scripts/install_research_components.sh").read_text()
        self.assertIn("python_request=${DOZO_PYTHON:-%s}" % want, installer)
        ruff = re.search(r'target-version = "py(\d)(\d+)"', (ROOT / "pyproject.toml").read_text())
        self.assertEqual(f"{ruff[1]}.{ruff[2]}", want)
        for workflow in (ROOT / ".github/workflows").glob("*.yml"):
            for pinned in re.findall(r"python-version: '([^']+)'", workflow.read_text()):
                self.assertEqual(pinned, want, workflow.name)

    def test_make_refuses_another_minor_version(self):
        make = shutil.which("make")
        if make is None:
            self.skipTest("make is not installed")
        ok = subprocess.run([make, "-s", "python-version", f"PYTHON={sys.executable}"], cwd=ROOT,
                            capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0 if "%d.%d" % sys.version_info[:2] == baseline() else 2, ok.stderr)
        other = next((path for name in ("python3.13", "python3.14", "python3.11", "python3.10", "python3.9")
                      if (path := shutil.which(name))), None)
        if other is None:
            self.skipTest("no interpreter of another minor version on PATH")
        refused = subprocess.run([make, "-s", "python-version", f"PYTHON={other}"], cwd=ROOT,
                                 capture_output=True, text=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("DOZO tools use Python 3.12", refused.stderr)


if __name__ == "__main__":
    unittest.main()
