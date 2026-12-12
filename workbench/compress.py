"""Ship locally embedded font licenses and precompress the workbench bundle."""

import gzip
from pathlib import Path

from bundle import seal

font_packages = ("@fontsource-variable/figtree", "@fontsource-variable/jetbrains-mono")
for folder in ("dist/model", "dist/assets"):
    for path in Path(folder).iterdir():
        if path.suffix not in (".stl", ".urdf", ".js", ".css", ".glb"):
            continue
        data = path.read_bytes()
        if path.suffix == ".css" and b"@font-face" in data and b"Embedded font licenses" not in data:
            licenses = [Path("node_modules", package, "LICENSE").read_bytes() for package in font_packages]
            data += b"\n/*! Embedded font licenses\n" + b"\n\n".join(licenses) + b"\n*/\n"
            path.write_bytes(data)
        path.with_suffix(path.suffix + ".gz").write_bytes(gzip.compress(data, mtime=0))

for path in Path("dist/handbook").rglob("*.json"):
    path.with_suffix(".json.gz").write_bytes(gzip.compress(path.read_bytes(), mtime=0))

for path in Path("dist/docs").rglob("*"):
    if path.suffix in (".html", ".js", ".css", ".json", ".mjs"):
        path.with_suffix(path.suffix + ".gz").write_bytes(gzip.compress(path.read_bytes(), mtime=0))

seal(Path("dist"))
