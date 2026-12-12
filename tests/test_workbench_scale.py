"""Every workbench stylesheet uses the shared type and radius scale."""
from pathlib import Path
import re
import unittest

SRC = Path(__file__).resolve().parents[1] / "workbench/src"
FONT_SIZES = {11, 12, 13, 14, 16, 20, 24}
RADII = {0, 4, 8, 12, 16, 999}
PX = re.compile(r"(-?\d*\.?\d+)px")


def off_scale(prop, allowed):
    """``file:line value`` for each ``prop`` whose px values fall outside ``allowed``."""
    found = []
    pattern = re.compile(rf"(?<![\w-]){prop}\s*:\s*([^;{{}}]+)")
    for path in sorted(SRC.rglob("*.css")):
        for number, line in enumerate(path.read_text().splitlines(), 1):
            for value in pattern.findall(line):
                if any(float(px) not in allowed for px in PX.findall(value.split("var(")[0])):
                    found.append(f"{path.relative_to(SRC)}:{number} {value.strip()}")
    return found


class WorkbenchScaleTest(unittest.TestCase):
    def test_font_sizes_are_on_the_scale(self):
        self.assertEqual(off_scale("font-size", FONT_SIZES), [])

    def test_radii_are_on_the_scale(self):
        self.assertEqual(off_scale("border-radius", RADII), [])


if __name__ == "__main__":
    unittest.main()
