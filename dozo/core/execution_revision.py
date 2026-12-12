"""Content identity of the Python sources and project configuration a Study can run."""
import hashlib
from importlib.machinery import PathFinder
import json
import os
from pathlib import Path
import subprocess
import sys

from dozo.core.records import file_hash


def execution_revision(package, module=None):
    return execution_manifest(package, module)[0]


def execution_manifest(package, module=None):
    """Return the runtime revision and the source paths and digests used to compute it."""
    package = Path(package)
    checkout = (package / ".git").exists()
    release = package if (package / "configs").is_dir() else package.parent
    roots = {"dozo": package / "dozo", "configs": release / "configs"}
    if module and (top := module.split(".")[0]) != "dozo":
        search = [str(package), *filter(None, os.environ.get("PYTHONPATH", "").split(os.pathsep)), *sys.path]
        spec = PathFinder.find_spec(top, search)
        if spec and spec.origin and Path(spec.origin).is_file():
            origin = Path(spec.origin)
            roots[top] = origin.parent if spec.submodule_search_locations else origin
    files = {}
    for name, root in roots.items():
        if root.is_file():
            files[name] = (root, file_hash(root))
            continue
        for folder, dirs, filenames in os.walk(root):
            dirs[:] = sorted(d for d in dirs if d not in {"__pycache__", "node_modules", "dist", ".git"})
            for filename in sorted(filenames):
                path = Path(folder) / filename
                if path.suffix not in {".py", ".json", ".toml"} or ".local." in filename:
                    continue
                if path.is_symlink():
                    target = path.resolve(strict=True)
                    if ".local." in target.name or not any(target.is_relative_to(base.resolve()) for base in
                                                            (root, release / "examples")):
                        continue
                files[name + "/" + path.relative_to(root).as_posix()] = (path, file_hash(path))
    if not files:
        return None, files
    content = {name: digest for name, (_, digest) in files.items()}
    runtime_digest = hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    result = {"source": "checkout-runtime" if checkout else "installed-runtime", "revision": runtime_digest, "dirty": False}
    if checkout:
        def git(*args):
            return subprocess.check_output(["git", "-C", str(package), *args], stderr=subprocess.DEVNULL,
                                           stdin=subprocess.DEVNULL, timeout=8, text=True).strip()
        result.update(commit=git("rev-parse", "HEAD"), dirty=bool(git("status", "--porcelain", "--", "dozo", "configs")))
    else:
        receipt = release / "var/dozo/releases/simulation.json"
        result["release_receipt_sha256"] = file_hash(receipt) if receipt.is_file() else None
    return result, files
