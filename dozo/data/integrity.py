"""Verify catalog metadata and the exact bytes handed to readers."""

from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
from tempfile import SpooledTemporaryFile

from .native import open_native


def file_hash(path, algorithm="sha256", prefix=b""):
    digest = hashlib.new(algorithm, prefix)
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


class IntegrityError(RuntimeError):
    """A persisted record disagrees with its independently stored identity or digest."""


def digest_json(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(raw).hexdigest()


def check_object(path, expected, chunk_bytes, output=None, heartbeat=None):
    """Hash one regular file, optionally retaining the same bytes for the consumer."""
    digest = hashlib.sha256()
    size = 0
    try:
        with open_native(path) as stream:
            for block in iter(lambda: stream.read(chunk_bytes), b""):
                if heartbeat:
                    heartbeat()
                digest.update(block)
                size += len(block)
                if output is not None:
                    output.write(block)
    except (OSError, ValueError) as exc:
        raise IntegrityError(f"Pinned object {expected} could not be read. Check the dataset backup.") from exc
    if digest.hexdigest() != expected:
        raise IntegrityError(f"Pinned object {expected} failed SHA-256 verification. Restore its verified contents.")
    return size


class _Snapshot(SpooledTemporaryFile):
    # Python 3.10 spools lack seekable(), which zipfile queries when it opens a member.
    def seekable(self):
        return True


@contextmanager
def verified_copy(path, expected, settings):
    # Yield only after validation. A changed/replaced file cannot alter bytes
    # subsequently downloaded or fed to a decoder. Larger shards spill to disk.
    with _Snapshot(max_size=settings.spool_memory_bytes) as snapshot:
        check_object(path, expected, settings.stream_chunk_bytes, snapshot)
        snapshot.seek(0)
        yield snapshot


def catalog_name(name, workspace=None):
    """Use independent version numbers and idempotency within each workspace; preserve historical index keys."""
    return name if workspace is None else "\n" + json.dumps([workspace,name],separators=(",",":"))


def read_manifest(row, adapters):
    """Cross-check a complete catalog row; legacy versions retain their published digest."""
    version_id, name, version, digest, summary_json, manifest_json = row
    try:
        manifest = json.loads(manifest_json)
        summary = json.loads(summary_json)
        channel = manifest["channel"]
        adapter = adapters[channel]
        sources = manifest["sources"]
        if (not isinstance(sources, list) or not sources or
                manifest["id"] != version_id or catalog_name(manifest["name"], manifest.get("origin_workspace")) != name or
                manifest["version"] != version or manifest["digest"] != digest or
                manifest["features"] != adapter.FEATURES or manifest["schema"] != adapter.SCHEMA or
                {k: v for k, v in manifest.items() if k not in ("schema", "sources")} != summary):
            raise ValueError("catalog identity, summary or schema")
        totals = {"train": 0, "validation": 0}
        groups = {}
        run_ids = []
        for source in sources:
            for key in ("sha256", "result_sha256", "channel_sha256"):
                if not re.fullmatch(r"[a-f0-9]{64}", source[key]):
                    raise ValueError("object identifier")
            for key in ("sample_count", "source_bytes", "channel_bytes"):
                if type(source[key]) is not int or source[key] <= 0:
                    raise ValueError("invalid source size")
            run_ids.append(source["run_id"])
            split = source["split"]
            if groups.setdefault(source["channel_sha256"], split) != split:
                raise ValueError("one episode appears in both splits")
            totals[split] += source["sample_count"]
        if "config_revision" in manifest or "split_policy" in manifest:
            fraction = manifest["split_policy"]["validation_fraction"]
            if (not re.fullmatch(r"[a-f0-9]{64}", manifest["config_revision"]) or
                    type(fraction) not in (float, int) or not 0 < fraction < 1):
                raise ValueError("invalid pinned split policy or configuration revision")
            holdout = int(len(groups) * fraction)
        else:
            holdout = len(groups) // 5  # Published v1 manifests predate the settings registry.
        n_validation = max(1, holdout) if len(groups) > 1 else 0
        policy = manifest.get("split_policy", {})
        frozen = policy.get("mode") == "frozen-groups-v1"
        if frozen:
            if (set(policy) != {"mode", "plan_id", "seed", "validation_fraction"}
                    or not re.fullmatch(r"[a-f0-9]{64}", policy["plan_id"]) or type(policy["seed"]) is not int):
                raise ValueError("invalid frozen split plan")
            by_session = {}
            for source in sources:
                group = source["split_group"]
                if (not re.fullmatch(r"[a-f0-9]{64}", group)
                        or source["group_origin"] not in {"declared_session", "recorded_session", "projection"}
                        or by_session.setdefault(group, source["split"]) != source["split"]):
                    raise ValueError("a capture group crosses the frozen split")
        elif sorted(k for k, v in groups.items() if v == "validation") != sorted(groups)[:n_validation]:
            raise ValueError("split assignments differ from published policy")
        # Versions created with carried-over labels also pin that label snapshot.
        labels = manifest.get("annotations")
        identity = [channel, sources, policy] if frozen else [channel, sources]
        if labels is not None:
            if (set(labels) != {"sha256", "count", "from_version"} or not re.fullmatch(r"[a-f0-9]{64}", labels["sha256"])
                    or type(labels["count"]) is not int or not 1 <= labels["count"] <= len(sources)
                    or not isinstance(labels["from_version"], str)):
                raise ValueError("label snapshot")
            identity.append(labels)
        if (sorted(set(run_ids)) != run_ids or not totals["train"] or
                totals != manifest["splits"] or manifest["run_count"] != len(sources) or
                manifest["sample_count"] != sum(totals.values()) or
                any(sum(s[k] for s in sources) != manifest[k] for k in ("source_bytes", "channel_bytes")) or
                digest_json(identity) != digest):
            raise ValueError("source pins, split or counts")
    except (KeyError, IndexError, OverflowError, TypeError, ValueError) as exc:
        raise IntegrityError(f"Dataset {version_id} failed manifest verification. Check the catalog backup.") from exc
    return manifest
