"""Provision the exact publisher source and model files without importing downloaded code."""
from concurrent.futures import ThreadPoolExecutor
import base64
import fcntl
import fnmatch
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import quote, urlencode
from urllib.request import urlopen

from dozo.data.integrity import file_hash
from dozo.hub.verified_download import fetch

RECEIPT = ".dozo-weights.json"


def relative(name):
    path = PurePosixPath(name)
    if (not path.parts or path.is_absolute() or path.as_posix() != name or ".." in path.parts
            or "\\" in name or name == RECEIPT or any(ord(c) < 32 for c in name)):
        raise ValueError("Invalid file in the official inventory")
    return name


def content_id(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def source_path(home, model):
    return home.resolve() / "sources" / model["id"] / model["source"]["revision"]


def weight_path(home, model, weight):
    return home.resolve() / "weights" / model["id"] / weight["id"] / weight["revision"]


def check_source(folder, expected):
    if not (folder / ".git").exists():
        raise ValueError("Install the pinned trainer source")
    def git(*args):
        return subprocess.check_output(["git", "-C", str(folder), *args], text=True, stderr=subprocess.DEVNULL).strip()
    if git("rev-parse", "HEAD") != expected or git("status", "--porcelain", "--untracked-files=normal"):
        raise ValueError("The trainer source differs from its pinned commit")
    if any(line[:1] in {"+", "U"} for line in git("submodule", "status", "--recursive").splitlines()):
        raise ValueError("An initialized trainer submodule differs from its pinned version")


def prepare_source(home, model):
    source = model["source"]
    target = source_path(home, model)
    target.parent.mkdir(parents=True, exist_ok=True)
    with (target.parent / ".source.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not target.exists():
            with TemporaryDirectory(dir=target.parent) as temp:
                tree = Path(temp) / "tree"
                subprocess.run(["git", "init", "-q", str(tree)], check=True)
                for cmd in (["remote", "add", "origin", source["url"]], ["fetch", "--depth=1", "origin", source["revision"]],
                            ["checkout", "--detach", "-q", "FETCH_HEAD"]):
                    subprocess.run(["git", "-C", str(tree), *cmd], check=True)
                check_source(tree, source["revision"])
                tree.rename(target)
        check_source(target, source["revision"])
    return target


def remote_files(weight):
    repo, revision = weight["repo"], weight["revision"]
    if weight["provider"] == "gcs":
        objects = weight["objects"]
        if content_id(objects) != revision:
            raise ValueError("The signed-off Google Cloud object inventory differs from its revision")
        for obj in objects:
            query = urlencode({"alt": "media", "generation": obj["generation"]})
            url = "https://storage.googleapis.com/download/storage/v1/b/" + obj["bucket"] + "/o/" + quote(obj["name"], safe="") + "?" + query
            algorithm = "md5" if obj.get("md5") else "crc32c"
            yield relative(obj["path"]), int(obj["size"]), algorithm, base64.b64decode(obj[algorithm], validate=True).hex(), url
        return
    if weight["provider"] != "hf" or not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("Expected an immutable Hugging Face revision")
    with urlopen(f"https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true", timeout=45) as stream:
        record = json.load(stream)
    if record["sha"] != revision:
        raise ValueError("The Hub returned a different revision")
    patterns = weight.get("files", ["*"])
    found = set()
    for obj in record["siblings"]:
        name = relative(obj["rfilename"])
        matches = {p for p in patterns if fnmatch.fnmatchcase(name, p)}
        if not matches:
            continue
        found.update(matches)
        lfs = obj.get("lfs")
        yield name, obj["size"], "sha256" if lfs else "git-sha1", lfs["sha256"] if lfs else obj["blobId"], (
            f"https://huggingface.co/{repo}/resolve/{revision}/" + quote(name) + "?download=true")
    if found != set(patterns):
        raise ValueError("Some selected weight files are missing at the pinned revision")


def file_matches(path, size, algorithm, expected):
    if path.is_symlink() or not path.is_file() or path.stat().st_size != size:
        return False
    if algorithm == "crc32c":
        try:
            import google_crc32c
        except ImportError as exc:
            raise ValueError("Install google-crc32c in the preparation environment for composite GCS objects") from exc
        checksum = google_crc32c.Checksum()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(8 << 20), b""):
                checksum.update(block)
        return checksum.digest().hex() == expected
    name = "sha1" if algorithm == "git-sha1" else algorithm
    prefix = f"blob {size}\0".encode() if algorithm == "git-sha1" else b""
    return file_hash(path, name, prefix) == expected


def prepare_weight(home, model, weight, workers):
    target = weight_path(home, model, weight)
    target.mkdir(parents=True, exist_ok=True)
    with (target.parent / ".prepare.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        files = list(remote_files(weight))
        if not files or len({f[0] for f in files}) != len(files):
            raise ValueError("Expected distinct official checkpoint files")
        approved = weight.get("publisher_inventory_sha256")
        if approved and content_id(sorted([n, size, alg, d] for n, size, alg, d, _ in files)) != approved:
            raise ValueError("Publisher file inventory differs from the pinned registration")
        def materialize(entry):
            name, size, algorithm, expected, url = entry
            path = target / name
            if path.resolve() != path:
                raise ValueError("Model directories must contain local files")
            fetch(url, path, lambda candidate: file_matches(candidate, size, algorithm, expected))
            return {"path": name, "size": size, "algorithm": algorithm, "digest": expected,
                    "sha256": expected if algorithm == "sha256" else file_hash(path)}
        with ThreadPoolExecutor(max_workers=workers) as pool:
            rows = list(pool.map(materialize, files))
        strong_pin = weight.get("verified_files_sha256")
        if strong_pin and content_id(sorted([r["path"], r["sha256"]] for r in rows)) != strong_pin:
            raise ValueError("The verified publisher files differ from the registered SHA-256 list")
        record = {"repo": weight["repo"], "revision": weight["revision"], "files": rows, "inventory_sha256": content_id(rows)}
        temp = target / (RECEIPT + ".tmp")
        temp.write_text(json.dumps(record, indent=2) + "\n")
        os.replace(temp, target / RECEIPT)
        return record


def check_weight(folder, weight, *, full=False):
    receipt = folder / RECEIPT
    if not receipt.is_file() or receipt.is_symlink():
        raise ValueError(f"Prepare the official {weight['id']} weights on the Simulation Computer")
    record = json.loads(receipt.read_bytes())
    rows = record["files"]
    if (not rows or record["repo"] != weight["repo"] or record["revision"] != weight["revision"]
            or content_id(rows) != record["inventory_sha256"]):
        raise ValueError("The installed weight receipt differs from its registration")
    names = {item["path"] for item in rows}
    if len(names) != len(rows) or set(weight.get("sha256", {})) - names:
        raise ValueError("The receipt omits a required publisher file or contains duplicates")
    approved = weight.get("publisher_inventory_sha256")
    original = sorted([item["path"], item["size"], item["algorithm"], item["digest"]] for item in rows)
    strong_pin = weight.get("verified_files_sha256")
    if strong_pin and content_id(sorted([r["path"], r["sha256"]] for r in rows)) != strong_pin:
        raise ValueError("The local SHA-256 file list differs from the verified model registration")
    if approved and content_id(original) != approved:
        raise ValueError("The installed file list differs from the pinned publisher inventory")
    for item in rows:
        path = folder / relative(item["path"])
        if path.resolve() != path or not path.is_file() or path.stat().st_size != item["size"]:
            raise ValueError("An installed weight file is missing or changed")
        pinned = weight.get("sha256", {}).get(item["path"])
        if (pinned is not None and item["sha256"] != pinned
                or item["algorithm"] == "sha256" and item["sha256"] != item["digest"]):
            raise ValueError("The recorded file differs from the digest pinned by this adapter")
        if full and file_hash(path) != item["sha256"]:
            raise ValueError("An installed weight failed its publisher digest")
    return record["inventory_sha256"]
