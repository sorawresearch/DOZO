"""Locate the DOZO Python packages from a source checkout or an installed service."""
import sys
from pathlib import Path


def load_project():
    adapter = Path(__file__).resolve().parent
    root = adapter.parent / "runtime" if adapter.name == "deploy" else adapter.parent
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
