"""Fetch the pinned public OpenVLA model and only the selected LIBERO tasks."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
from pathlib import Path
from urllib.request import urlopen

from dozo.data.integrity import digest_json, file_hash
from dozo.hub.verified_download import fetch

OPENVLA_HUB_URL = "https://huggingface.co"


def prepare_openvla_assets(cfg):
    repo, rev = "openvla/openvla-7b", cfg["base_revision"]
    with urlopen(f"{OPENVLA_HUB_URL}/api/models/{repo}/tree/{rev}", timeout=45) as response:
        records = json.load(response)
    if digest_json(records) != cfg["source_tree_sha256"]:
        raise ValueError("Hugging Face tree differs from the recorded release")
    base = Path(cfg["checkpoint"])
    def model_file(row):
        name = row["path"]
        if name in ("README.md", ".gitattributes"):
            return
        def valid(path):
            if path.stat().st_size != row["size"]:
                return False
            if "lfs" in row:
                return file_hash(path) == row["lfs"]["oid"]
            return file_hash(path, "sha1", f"blob {row['size']}\0".encode()) == row["oid"]
        fetch(f"{OPENVLA_HUB_URL}/{repo}/resolve/{rev}/{name}?download=true", base/name, valid)
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(model_file, records))
    with (base/"dozo-source.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        manifest = base/"dozo-source.tmp"
        manifest.write_text(json.dumps(dict(repository=repo, revision=rev, files=records)))
        manifest.replace(base/"dozo-source.json")
    dataset = Path(cfg["dataset_root"])
    for task in cfg["tasks"]:
        name = task + "_demo.hdf5"
        url = f"{OPENVLA_HUB_URL}/datasets/yifengzhu-hf/LIBERO-datasets/resolve/{cfg['dataset_revision']}/libero_spatial/{name}?download=true"
        fetch(url, dataset/name, lambda path: file_hash(path) == cfg["dataset_sha256"][task])



if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    prepare_openvla_assets(json.loads(parser.parse_args().config.read_text()))
