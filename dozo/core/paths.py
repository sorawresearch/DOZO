"""Locate the authored Python packages, configuration tree and shipped example data.

In a checkout they share a parent. On the lab GPU host the Python packages
sit under runtime/ while configs/ and examples/ sit together at the release root.
"""
from pathlib import Path


def configuration_directory(package_root: Path) -> Path:
    for candidate in (package_root / 'configs', package_root.parent / 'configs'):
        if (candidate / 'project/site.json').is_file():
            return candidate
    raise FileNotFoundError(f"Cannot locate DOZO configs/project/site.json from {package_root}")


PACKAGE_ROOT = Path(__file__).resolve().parents[2]
CONFIG_DIR = configuration_directory(PACKAGE_ROOT)
EXAMPLES_DIR = CONFIG_DIR.parent / "examples"
