"""Standalone numerical worker. This module is sent to a private, disposable container."""

import base64
from importlib import metadata
import json
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile


def main():
    reply = os.fdopen(os.dup(sys.stdout.fileno()), "w", buffering=1)
    with open(os.devnull, "w") as null:
        os.dup2(null.fileno(), 1)

    def send(value):
        reply.write(json.dumps(value, allow_nan=False, separators=(",", ":")) + "\n")

    try:
        boot = json.loads(sys.stdin.buffer.readline())
        folder = Path("/tmp/wheels")
        folder.mkdir()
        paths = []
        for item in boot.pop("files"):
            file = folder / item["name"]
            file.write_bytes(base64.b64decode(item["data"]))
            paths.append(file)
        # A disposable system-site venv reuses the pinned base NumPy. Pip resolves local wheels offline.
        env = Path("/tmp/env")
        subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "venv",
                "--system-site-packages",
                "--without-pip",
                env,
            ],
            check=True,
        )
        python = env / "bin/python"
        install = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "pip",
                "--isolated",
                "--python",
                python,
                "install",
                "--disable-pip-version-check",
                "--no-cache-dir",
                "--no-index",
                "--only-binary=:all:",
                "--find-links",
                folder,
                *paths,
            ],
            capture_output=True,
        )
        if install.returncode:
            raise ValueError(
                "Installation failed: "
                + install.stderr.decode(errors="replace")[-1200:]
            )
        # Load only the new environment's site directory inside the container.
        import site

        (sitepath,) = env.glob("lib/python*/site-packages")
        sys.path.insert(0, str(sitepath))
        site.addsitedir(str(sitepath))
        from pip._vendor.packaging.utils import parse_wheel_filename

        name, _, _, _ = parse_wheel_filename(paths[0].name)
        dist = metadata.distribution(name)
        entries = {
            e.name: e for e in dist.entry_points if e.group == "dozo.inference.v1"
        }
        manifests = []
        with ZipFile(paths[0]) as source:
            for file in source.infolist():
                if Path(
                    file.filename
                ).parent.name == "dozo_adapters" and file.filename.endswith(".json"):
                    if (
                        file.file_size > boot["limits"]["max_manifest_bytes"]
                        or len(manifests) >= 16
                    ):
                        raise ValueError("Embedded adapter manifests exceed the limit.")
                    manifest = json.loads(source.read(file))
                    # Bound the form the host receives and registers, not just the file in the wheel.
                    if len(json.dumps(manifest, allow_nan=False, separators=(",", ":"))) > boot["limits"]["max_manifest_bytes"]:
                        raise ValueError("Embedded adapter manifests exceed the limit.")
                    manifests.append(manifest)
        for path in paths:
            path.unlink()
        del item
        if not entries:
            raise ValueError("The primary wheel has no dozo.inference.v1 entry points.")
        send(
            dict(
                distribution=dist.metadata["Name"],
                version=dist.version,
                runtimes=sorted(entries),
                manifests=manifests,
            )
        )
        import numpy as np

        for line in sys.stdin.buffer:
            msg = json.loads(line)
            if "manifest" in msg:
                m = msg["manifest"]
                impl = entries[m["adapter"]].load()
                if not callable(getattr(impl, "predict", None)):
                    raise ValueError("Missing adapter predict method.")
                if hasattr(impl, "validate_io"):
                    impl.validate_io(m["inputs"], m["outputs"])
                impl.validate(
                    m["parameters"],
                    next(iter(m["inputs"].values()))["shape"][0],
                    next(iter(m["outputs"].values()))["shape"][0],
                    boot["limits"],
                )
                send(True)
            else:
                result = impl.predict(
                    m["parameters"], np.asarray(msg["values"], dtype=np.float32)
                )
                if (
                    not isinstance(result, np.ndarray)
                    or result.dtype != np.float32
                    or list(result.shape) != next(iter(m["outputs"].values()))["shape"]
                    or not np.isfinite(result).all()
                ):
                    raise ValueError("Invalid finite float32 prediction.")
                send(result.tolist())
    except Exception as exc:
        send({"error": str(exc)[:1400]})


if __name__ == "__main__":
    main()
