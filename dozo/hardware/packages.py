"""Content-addressed hardware model packages: robot descriptions, meshes and sensor models.

A package is an immutable folder named by the digest of its file list. Files are data: nothing
in a package is executed. Arrival checks read URDF and MJCF descriptions and report what a
simulator or the browser viewer would need.
"""

from functools import lru_cache
import hashlib
import json
import math
import struct
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import tempfile
import xml.etree.ElementTree as ET
import zipfile
from urllib.parse import unquote, urlsplit

from dozo.core.paths import CONFIG_DIR
from dozo.scenes.assets import blob_hash, relative, locked


PACKAGE = re.compile(r"[a-f0-9]{64}\Z")
VIEWABLE_MESHES = (".stl", ".dae", ".obj", ".gltf", ".glb")
METADATA = ".dozo-package.json"  # Hidden paths cannot occur in publisher input.
PLAIN_NAMES = ("LICENSE", "NOTICE", "README")


@lru_cache(maxsize=1)
def limits():
    settings = json.loads((CONFIG_DIR / "project/hardware-library.json").read_text())
    for key in ("upload_bytes", "package_bytes", "package_files", "import_files", "network_timeout_s", "max_metadata_bytes", "draft_retention_s", "draft_sweep_s"):
        if type(settings.get(key)) is not int or settings[key] < 1:
            raise ValueError(f"Invalid hardware library setting: {key}.")
    return settings


def store_root(root):
    return Path(root) / "var/dozo/hardware/packages"


def permitted(name):
    path = PurePosixPath(name)
    return all(not part.startswith(".") for part in path.parts) and (
        path.suffix.lower() in limits()["file_suffixes"] or path.stem.upper() in PLAIN_NAMES
    )


def _publish(root, staging, files):
    """Name the package by its file list so repeated uploads of the same bytes resolve to one package."""
    listing = sorted(files, key=lambda row: row["path"])
    identity = hashlib.sha256(json.dumps([[f["path"], f["sha256"]] for f in listing]).encode()).hexdigest()
    manifest = analyze(staging, listing)
    manifest["id"] = identity
    (staging / METADATA).write_text(json.dumps(manifest, sort_keys=True, allow_nan=False))
    for path in staging.rglob("*"):
        if path.is_file():
            path.chmod(0o444)
    target = store_root(root) / identity
    with package_lock(root):
        if target.is_dir():
            # A v1 package could contain a publisher manifest.json overwritten by our legacy index.
            # Install the new index first, then restore the original file from the verified reupload.
            os.replace(staging / METADATA, target / METADATA)
            for row in listing:
                destination = target / row["path"]
                if not destination.is_file() or blob_hash(destination) != row["sha256"]:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(staging / row["path"], destination)
            shutil.rmtree(staging)
            os.utime(target)
        else:
            os.rename(staging, target)
    return read_manifest(root, identity)


def _staging(root):
    parent = store_root(root)
    parent.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix=".incoming-", dir=parent))


def store_archive(root, stream):
    """Accept a seekable zip of one model. A single top-level folder is removed from every path."""
    settings = limits()
    try:
        archive = zipfile.ZipFile(stream)
    except zipfile.BadZipFile:
        raise ValueError("Upload a .zip archive of the model folder.") from None
    entries = [info for info in archive.infolist() if not info.is_dir()]
    if not entries or len(entries) > settings["package_files"]:
        raise ValueError(f"A package holds 1 to {settings['package_files']} files.")
    if sum(info.file_size for info in entries) > settings["package_bytes"]:
        raise ValueError("The unpacked model exceeds the package size limit.")
    names = [info.filename for info in entries]
    tops = {name.split("/", 1)[0] for name in names}
    strip = len(tops) == 1 and all("/" in name for name in names)
    staging = _staging(root)
    try:
        files, seen = [], set()
        for info in entries:
            if stat.S_ISLNK(info.external_attr >> 16):
                raise ValueError("Archives with symbolic links are not accepted.")
            name = relative(info.filename.split("/", 1)[1] if strip else info.filename)
            if name.startswith("__MACOSX/") or PurePosixPath(name).name == ".DS_Store":
                continue
            if not permitted(name):
                raise ValueError(f"Unsupported file type in the archive: {name}.")
            if name.lower() in seen:
                raise ValueError(f"The archive repeats a path: {name}.")
            seen.add(name.lower())
            files.append(_write(staging, name, archive.open(info), info.file_size))
        if not files:
            raise ValueError("The archive has no model files.")
        return _publish(root, staging, files)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def _write(staging, name, stream, declared):
    destination = staging / name
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest, count = hashlib.sha256(), 0
    with stream, destination.open("xb") as output:
        while block := stream.read(1024 * 1024):
            count += len(block)
            if count > declared:
                raise ValueError(f"{name} is larger than its archive entry declares.")
            digest.update(block)
            output.write(block)
    return {"path": name, "size": count, "sha256": digest.hexdigest()}


def store_download(root, names, fetch):
    """Publish files a source provider writes. `fetch(name, destination)` verifies each file."""
    staging = _staging(root)
    try:
        files = []
        for name in names:
            destination = staging / relative(name)
            destination.parent.mkdir(parents=True, exist_ok=True)
            files.append(fetch(name, destination))
        return _publish(root, staging, files)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def package_lock(root):
    return locked(store_root(root).parent / "packages.lock")


def _metadata(root, identity):
    if not isinstance(identity, str) or not PACKAGE.fullmatch(identity):
        raise KeyError(identity)
    folder = store_root(root) / identity
    for filename in (METADATA, "manifest.json"):
        source = folder / filename
        try:
            stamp = source.stat()
            return source, stamp.st_ino, stamp.st_mtime_ns, stamp.st_size
        except FileNotFoundError:
            continue
    raise KeyError(identity)


@lru_cache(maxsize=32)
def _read_metadata(path, inode, modified, size):
    record = json.loads(path.read_bytes())
    if not isinstance(record, dict) or record.get("id") != path.parent.name or not isinstance(record.get("files"), list):
        raise ValueError("Invalid hardware package index.")
    if path.name == "manifest.json":
        # A publisher may also supply manifest.json. Only accept a legacy index whose complete
        # file listing proves the digest in the directory name before treating its paths as data.
        listing = record["files"]
        try:
            items = [[relative(f["path"]), f["sha256"]] for f in listing]
            valid = all(PACKAGE.fullmatch(sha) and permitted(name) for name, sha in items)
        except (TypeError, ValueError, KeyError):
            valid = False
        if not valid or hashlib.sha256(json.dumps(items).encode()).hexdigest() != record["id"]:
            raise KeyError(record["id"])
        # Old indexes used raw MJCF ranges and one entry for all consumers. Interpret the source
        # again using the current units and dependency rules without touching archived source files.
        record = dict(analyze(path.parent, record["files"]), id=record["id"])
        if any(f["path"] == "manifest.json" for f in record["files"]):
            record["checks"].append(_check("original", "Original files", False,
                                          "Reupload this package to restore the publisher's manifest.json."))
    return record


def read_manifest(root, identity):
    return _read_metadata(*_metadata(root, identity))


@lru_cache(maxsize=1024)
def _cached_summary(path, inode, modified, size):
    return summary(_read_metadata(path, inode, modified, size))


def read_summary(root, identity):
    return _cached_summary(*_metadata(root, identity))


def package_file(root, identity, name):
    manifest = read_manifest(root, identity)
    if name not in {row["path"] for row in manifest["files"]}:
        raise KeyError(name)
    folder = store_root(root) / identity
    if name == "manifest.json" and not (folder / METADATA).exists():
        raise KeyError(name)
    path = folder / relative(name)
    if not path.is_file():
        raise KeyError(name)
    return path


# Arrival checks -------------------------------------------------------------------------------

def _check(key, label, ok, detail, review=False):
    return {"id": key, "label": label, "status": "pass" if ok else "review" if review else "fail", "detail": detail}


def _xml(path):
    if path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError("Description files over 16 MB are not read.")
    return ET.parse(path).getroot()


def _resolve(reference, base, names, suffix=True):
    """Map a mesh reference to a package path. package:// URIs match on the path after the package name."""
    if reference.startswith("package://"):
        rest = reference[len("package://"):]
        candidates = [rest, rest.split("/", 1)[1] if "/" in rest else rest]
    elif "://" in reference:
        return None
    else:
        candidates = [str(PurePosixPath(base, reference))]
    for candidate in candidates:
        parts = []
        for part in candidate.split("/"):
            if part == "..":
                if not parts:
                    break
                parts.pop()
            elif part not in ("", "."):
                parts.append(part)
        else:
            joined = "/".join(parts)
            if joined in names:
                return joined
            if not suffix:
                continue
            matches = [name for name in names if name.endswith("/" + joined)]
            if len(matches) == 1:
                return matches[0]
    return None


def _number(value, default=None):
    try:
        number = float(value)
        return number if math.isfinite(number) else default
    except (TypeError, ValueError):
        return default


def _urdf(path, entry, names):
    robot = _xml(path)
    if robot.tag != "robot":
        raise ValueError("The URDF root element is not <robot>.")
    base = str(PurePosixPath(entry).parent)
    meshes, missing, scales = {}, [], set()
    for mesh in robot.iter("mesh"):
        reference = mesh.get("filename", "")
        found = _resolve(reference, base, names)
        if found:
            meshes[reference] = found
        elif reference not in missing:
            missing.append(reference)
        scales.add(mesh.get("scale", "1 1 1"))
    textures = {}
    for texture in robot.iter("texture"):
        reference = texture.get("filename")
        if reference:
            found = _resolve(reference, base, names)
            if found:
                textures[reference] = found
            elif reference not in missing:
                missing.append(reference)
    joints, zero_limits = [], []
    for joint in robot.findall("joint"):
        kind = joint.get("type", "")
        limit = joint.find("limit")
        row = {"name": joint.get("name", ""), "type": kind,
               "parent": (joint.find("parent").get("link") if joint.find("parent") is not None else ""),
               "child": (joint.find("child").get("link") if joint.find("child") is not None else "")}
        if kind in ("revolute", "prismatic", "continuous"):
            row.update(unit="m" if kind == "prismatic" else "rad", lower=_number(limit.get("lower")) if limit is not None else None,
                       upper=_number(limit.get("upper")) if limit is not None else None,
                       effort=_number(limit.get("effort")) if limit is not None else None,
                       velocity=_number(limit.get("velocity")) if limit is not None else None)
            if not row["effort"] or not row["velocity"]:
                zero_limits.append(row["name"])
        joints.append(row)
    links = robot.findall("link")
    shaped = [link for link in links if link.find("visual") is not None]
    no_inertia = [link.get("name") for link in shaped if link.find("inertial/mass") is None]
    no_collision = [link.get("name") for link in shaped if link.find("collision") is None]
    mass = sum(_number(m.get("value"), 0) for m in robot.iter("mass"))
    movable = [j for j in joints if j["type"] in ("revolute", "prismatic")]
    unlimited = [j["name"] for j in movable if j["lower"] is None or j["upper"] is None]
    unviewable = sorted({p for p in meshes.values() if PurePosixPath(p).suffix.lower() not in VIEWABLE_MESHES})
    checks = [
        _check("parse", "Description parses", True, f"{len(links)} links, {len(joints)} joints."),
        _check("meshes", "Meshes resolve", not missing,
               f"All {len(meshes)} mesh references point to files in the package." if not missing
               else f"{len(missing)} mesh references are missing: {', '.join(missing[:4])}."),
        _check("limits", "Joint limits", not unlimited,
               f"{len(movable)} movable joints have lower and upper limits." if not unlimited
               else f"No position limits on {', '.join(unlimited[:4])}."),
        _check("dynamics", "Effort and velocity limits", not zero_limits,
               "Every actuated joint has non-zero effort and velocity." if not zero_limits
               else f"Zero or missing on {', '.join(zero_limits[:4])}. Simulators may not drive these joints.", review=True),
        _check("inertia", "Inertia", not no_inertia,
               f"Total mass {mass:.3f} kg." if not no_inertia
               else f"No mass on {', '.join(no_inertia[:4])}.", review=True),
        _check("collision", "Collision geometry", not no_collision,
               "Every visible link has collision geometry." if not no_collision
               else f"No collision geometry on {', '.join(no_collision[:4])}.", review=True),
        _check("units", "Mesh scale", len(scales) <= 1,
               f"Meshes use scale {next(iter(scales), '1 1 1')}." if len(scales) <= 1
               else "Meshes use different scales. Confirm the units of each file.", review=True),
        _check("viewer", "Browser preview", not unviewable and not missing,
               "The viewer can draw every mesh." if not unviewable and not missing
               else f"The viewer cannot draw {', '.join((unviewable + missing)[:3])}."),
    ]
    return {"name": robot.get("name", ""), "links": len(links), "joints": joints, "mass_kg": round(mass, 6),
            "meshes": meshes, "textures": textures}, checks


def _mjcf(path, entry, names):
    root = _xml(path)
    compiler = root.find("compiler")
    base = str(PurePosixPath(entry).parent)
    meshdir = compiler.get("meshdir", compiler.get("assetdir", "")) if compiler is not None else ""
    missing, found = [], 0
    checked = set()
    package_root = path.parents[len(PurePosixPath(entry).parts) - 1]
    elements = []
    pending = [(root, entry)]
    while pending:
        document, document_path = pending.pop()
        if document_path in checked:
            raise ValueError(f"MJCF includes {document_path} more than once.")
        checked.add(document_path)
        elements.append(document)
        parent = str(PurePosixPath(document_path).parent)
        for include in document.iter("include"):
            reference = include.get("file", "")
            resolved = _resolve(reference, parent, names) or _resolve(reference, base, names)
            if resolved:
                pending.append((_xml(package_root / resolved), resolved))
            else:
                missing.append(reference)
        for mesh in document.iter("mesh"):
            reference = mesh.get("file")
            if reference:
                candidate = str(PurePosixPath(meshdir, reference))
                if _resolve(candidate, base, names) or _resolve(candidate, parent, names):
                    found += 1
                else:
                    missing.append(reference)
    degree = compiler is None or compiler.get("angle", "degree") == "degree"
    joints = []
    for document in elements:
        for joint in document.findall(".//body/joint"):
            kind = joint.get("type", "hinge")
            values = (joint.get("range") or "").split()
            lo, hi = [_number(v) for v in values] if len(values) == 2 else (None, None)
            unit = "m" if kind == "slide" else "rad" if kind in ("hinge", "ball") else None
            if degree and unit == "rad":
                lo = math.radians(lo) if lo is not None else None
                hi = math.radians(hi) if hi is not None else None
            joints.append({"name": joint.get("name", ""), "type": kind, "unit": unit, "lower": lo, "upper": hi})
    checks = [
        _check("parse", "Description parses", not missing, "The description and included documents resolve."
               if not missing else f"Missing dependencies: {', '.join(missing[:4])}."),
        _check("meshes", "Assets resolve", not missing,
               f"All {found} meshes and {len(checked) - 1} included documents resolve." if not missing
               else f"Missing dependencies: {', '.join(missing[:4])}."),
    ]
    return {"name": root.get("model", ""), "links": sum(1 for document in elements for _ in document.iter("body")), "joints": joints}, checks


def _is_mjcf(path):
    try:
        return path.stat().st_size < 16 * 1024 * 1024 and _xml(path).tag == "mujoco"
    except (ET.ParseError, OSError, ValueError):
        return False


def _gltf_check(path, entry, names):
    with path.open("rb") as stream:
        if path.suffix.lower() == ".glb":
            header = stream.read(20)
            if len(header) != 20:
                raise ValueError("Invalid GLB header.")
            magic, version, total, size, chunk = struct.unpack("<4sIIII", header)
            if magic != b"glTF" or version != 2 or total != path.stat().st_size or chunk != 0x4e4f534a or size > total - 20:
                raise ValueError("Invalid GLB container.")
        else:
            size = path.stat().st_size
        if size > limits()["max_metadata_bytes"]:
            raise ValueError("glTF metadata exceeds the configured limit.")
        document = json.loads(stream.read(size))
    if not isinstance(document, dict) or not isinstance(document.get("asset"), dict) or document["asset"].get("version") != "2.0":
        raise ValueError("A glTF 2.0 asset header is required.")
    missing = []
    for resource in [*document.get("buffers", []), *document.get("images", [])]:
        uri = resource.get("uri")
        if uri is None or isinstance(uri, str) and uri.startswith("data:"):
            continue
        if not isinstance(uri, str):
            raise ValueError("Invalid glTF resource URI.")
        target = urlsplit(uri)
        if target.scheme or target.netloc or target.query or target.path.startswith("/") or not _resolve(unquote(target.path), str(PurePosixPath(entry).parent), names, suffix=False):
            missing.append(uri)
    return _check("viewer", "Browser preview", not missing,
                  "glTF 2.0 description and external buffers and images resolve." if not missing
                  else f"Missing or non-package glTF resources: {', '.join(missing[:4])}.")


def analyze(folder, files):
    names = {row["path"] for row in files}
    order = sorted(names, key=lambda n: (n.count("/"), n))
    pick = lambda *suffixes: [n for n in order if n.lower().endswith(suffixes)]
    formats = []
    urdf, gltf, usd = pick(".urdf"), pick(".gltf", ".glb"), pick(".usd", ".usda", ".usdc")
    mjcf = [n for n in pick(".xml", ".mjcf") if _is_mjcf(folder / n)]
    for label, found in (("URDF", urdf), ("MJCF", mjcf), ("glTF", gltf), ("USD", usd)):
        if found:
            formats.append(label)
    entry = (urdf or mjcf or gltf or usd or [None])[0]
    manifest = {"files": files, "bytes": sum(row["size"] for row in files), "formats": formats,
                "entry": entry, "format": None, "robot": None, "checks": []}
    manifest["simulation"] = next(({"entry": entries[0], "format": kind} for kind, entries in
                                   (("URDF", urdf), ("MJCF", mjcf), ("USD", usd)) if entries), None)
    manifest["preview"] = None
    if entry is None:
        manifest["checks"] = [_check("entry", "Model description", False, "Add a URDF, MJCF, glTF or USD file.")]
        return manifest
    manifest["format"] = next(label for label, found in (("URDF", urdf), ("MJCF", mjcf), ("glTF", gltf), ("USD", usd)) if entry in found)
    try:
        if urdf:
            manifest["robot"], manifest["checks"] = _urdf(folder / entry, entry, names)
            if next(c for c in manifest["checks"] if c["id"] == "viewer")["status"] == "pass":
                manifest["preview"] = {"entry": entry, "format": "URDF"}
        elif mjcf:
            manifest["robot"], manifest["checks"] = _mjcf(folder / entry, entry, names)
    except (ET.ParseError, ValueError) as error:
        manifest["checks"] = [_check("parse", "Description parses", False, f"{entry}: {error}")]
    if not manifest["preview"]:
        for filename in gltf:
            try:
                check = _gltf_check(folder / filename, filename, names)
            except (ValueError, AttributeError, TypeError, KeyError) as error:
                check = _check("viewer", "Browser preview", False, f"{filename}: {error}")
            if check["status"] == "pass":
                manifest["preview"] = {"entry": filename, "format": "glTF"}
                break
        else:
            if not gltf:
                check = _check("viewer", "Browser preview", False,
                               "Supply a complete URDF or glTF model for browser preview.", review=True)
        if gltf or not any(c["id"] == "viewer" for c in manifest["checks"]):
            manifest["checks"] = [c for c in manifest["checks"] if c["id"] != "viewer"] + [check]
    return manifest


def picture(files, entry):
    """A root-level image to show for a package: the one named like its entry, else the first by name."""
    images = sorted(f for f in files if "/" not in f and PurePosixPath(f).suffix.lower() in (".png", ".jpg", ".jpeg"))
    stem = PurePosixPath(entry).stem if entry else None
    return next((f for f in images if PurePosixPath(f).stem == stem), images[0] if images else None)


def summary(manifest):
    counts = {state: sum(1 for c in manifest["checks"] if c["status"] == state) for state in ("pass", "review", "fail")}
    return {"id": manifest["id"], "entry": manifest["entry"], "format": manifest["format"], "formats": manifest["formats"],
            "bytes": manifest["bytes"], "files": len(manifest["files"]), "checks": counts,
            "preview": manifest["preview"], "simulation": manifest["simulation"],
            "picture": picture([f["path"] for f in manifest["files"]], manifest["entry"])}
