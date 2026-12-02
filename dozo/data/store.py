"""Content-addressed run snapshots and a transactional, versioned SQLite catalog.

An experiment may be moved to Trash, or its native archive may be relocated. A
published version reads its own source and channel objects. No training reader
opens a live simulator file. Separate versions share blobs by byte identity.
"""

from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import closing
import fcntl
from functools import lru_cache
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import time
from threading import Lock
import uuid

from dozo.core.research_config import recorded_settings, research_config
from . import joint_control, preview_pages, split_plan, trajectory, trajectory_projection
from .annotations import STATUSES, validate_label, validate_recipe
from .integrity import IntegrityError, catalog_name, check_object, digest_json, read_manifest, verified_copy

_CHANNELS = {adapter.CHANNEL: adapter for adapter in (trajectory, joint_control)}

# HTTP handlers share a bounded pool. A config change drains the old pool before
# new submissions, so a lower limit never leaves two sets of capture workers running.
_pool_lock = Lock()
_pool = None
_pool_size = 0


def _capture_jobs(config, capture, selected, working):
    global _pool, _pool_size
    with _pool_lock:
        config.require_current()
        if config.dataset.capture_threads != _pool_size:
            if _pool is not None:
                _pool.shutdown(wait=True)
            _pool_size = config.dataset.capture_threads
            _pool = ThreadPoolExecutor(max_workers=_pool_size, thread_name_prefix="dozo-capture")
        return [_pool.submit(capture, row, folder, working / str(i))
                for i, (row, folder) in enumerate(selected)]


def _encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


class StaleWrite(RuntimeError):
    """Someone saved a newer revision since this client loaded the record."""


def _version_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL,
        digest TEXT NOT NULL, summary TEXT NOT NULL, manifest TEXT NOT NULL,
        UNIQUE(name, version), UNIQUE(name, digest)
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS split_members(
        name TEXT, plan TEXT, member TEXT, side TEXT NOT NULL, PRIMARY KEY(name,plan,member))""")
    trajectory_projection.schema(db)
    _episode_schema(db)
    _summary_schema(db)
    # Working labels and recipes are editable. Each row is sealed by the digest of its
    # content; a label set is frozen into a content-addressed object when a version is pinned.
    db.execute("""CREATE TABLE IF NOT EXISTS annotations (
        version_id TEXT NOT NULL REFERENCES versions(id), run_id TEXT NOT NULL, status TEXT NOT NULL,
        label TEXT NOT NULL, digest TEXT NOT NULL, updated_at REAL NOT NULL, PRIMARY KEY(version_id, run_id)
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS augmentations (
        version_id TEXT PRIMARY KEY REFERENCES versions(id), recipe TEXT NOT NULL, digest TEXT NOT NULL,
        updated_at REAL NOT NULL
    )""")


def _summary_schema(db):
    # A version's manifest and public summary are validated together before sealing.
    # Old writers and manual repairs invalidate that receipt in the same SQLite transaction.
    db.execute("CREATE TABLE IF NOT EXISTS version_summary_seals(id TEXT PRIMARY KEY, seal TEXT NOT NULL)")
    for operation, row in (("INSERT", "NEW"), ("UPDATE", "OLD"), ("DELETE", "OLD")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS version_summary_{operation.lower()} AFTER {operation} ON versions
                       BEGIN DELETE FROM version_summary_seals WHERE id={row}.id; END""")


def _episode_schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS episode_facts (
        channel_sha TEXT, native_sha TEXT, body TEXT NOT NULL, seal TEXT NOT NULL,
        PRIMARY KEY (channel_sha, native_sha)) WITHOUT ROWID""")


def _save_facts(db, source, facts):
    keys = source["channel_sha256"], source["sha256"]
    db.execute("INSERT OR REPLACE INTO episode_facts VALUES (?,?,?,?)",
               (*keys, _encode(facts), digest_json([*keys, facts])))


def _sealed(row_digest, value):
    if digest_json(value) != row_digest:
        raise IntegrityError("A saved label or recipe failed its digest check. Restore the catalog backup.")
    return value


@lru_cache(maxsize=4096)
def _episode_facts(objects, channel, channel_sha, native_sha, api):
    """Duration and recorded instruction of one pinned episode. Objects are immutable."""
    first = last = None
    with verified_copy(Path(objects) / channel_sha, channel_sha, api) as stream:
        for line in stream:
            row = json.loads(line)
            first = row["t_s"] if first is None else first
            last = row["t_s"] + row["dt_s"]
    instruction = None
    if channel == joint_control.CHANNEL:
        with verified_copy(Path(objects) / native_sha, native_sha, api) as stream:
            for line in stream:
                entry = json.loads(line)
                if entry["path"] == "sim/observations/000000/state.json":
                    text = json.loads(entry["raw"]).get("instruction")
                    instruction = text if isinstance(text, str) and text.strip() else None
                    break
    return dict(start_s=first, duration_s=None if first is None else last - first, instruction=instruction)


class DatasetStore:
    """Store independent immutable versions below a DOZO deployment root."""

    @staticmethod
    def channel_for(row, folder):
        """Classify native source files cheaply without walking frames during polling."""
        return next((key for key, adapter in _CHANNELS.items() if adapter.eligible(row, folder)), None)

    @classmethod
    def eligible(cls, row, folder):
        return cls.channel_for(row, folder) is not None

    def __init__(self, root, config=None):
        self.config = config or research_config()
        self.root = Path(root)
        self.directory = self.root / "var/dozo/datasets"
        self.objects = self.directory / "objects"
        self.database = self.directory / "catalog.sqlite3"

    def _connect(self):
        return sqlite3.connect(self.database, timeout=self.config.api.sqlite_timeout_seconds)

    def _initialize(self):
        self.objects.mkdir(parents=True, exist_ok=True)
        # Two processes can create their very first dataset at the same time.
        # Serialize only the journal-mode/DDL transition. Normal writes use WAL.
        with (self.directory / "catalog.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with closing(self._connect()) as db:
                db.execute("PRAGMA journal_mode=WAL")
                _version_schema(db)

    def create(self, name, sources, labels_from=None, *, on_create=None, workspace=None,
               split_from=None, split_groups=None, split_seed=None):
        """Pin a set of (archive row, native folder) pairs. An identical request is idempotent.

        With labels_from, the working labels of that earlier version of the same dataset are
        frozen into this version for every source whose pinned episode bytes are unchanged.
        A changed or new source starts unlabeled, because its frame indices may differ.
        """
        settings = self.config.dataset
        if not isinstance(name, str) or not (0 < len(name.strip()) <= settings.max_name_length) or not name.strip().isprintable():
            raise ValueError(f"Dataset name must contain 1–{settings.max_name_length} printable characters")
        name = name.strip()
        name_key = catalog_name(name,workspace)
        selected = sorted(sources, key=lambda pair: pair[0]["id"])
        if not 1 <= len(selected) <= settings.max_sources or len({row["id"] for row, _ in selected}) != len(selected):
            raise ValueError(f"Select 1 to {settings.max_sources} distinct run IDs")
        channels = {self.channel_for(row, folder) for row, folder in selected}
        if None in channels:
            raise ValueError("A selected run has no supported finalized data channel")
        if len(channels) != 1:
            raise ValueError("Choose runs from the same data channel")
        adapter = _CHANNELS[channels.pop()]
        parent = None
        if labels_from is not None:
            parent = self.get(labels_from)
            if parent["name"] != name or parent["channel"] != adapter.CHANNEL:
                raise ValueError("Labels can only carry over from an earlier version of the same dataset and channel")
        self.config.pin(self.root)
        self._initialize()
        with TemporaryDirectory(prefix=".capture-", dir=self.directory) as tmp:
            working = Path(tmp)
            def capture(row, folder, temp):
                if adapter is trajectory:
                    return trajectory_projection.capture(self, workspace, row, folder, temp)
                return adapter.capture(row, folder, temp), False

            jobs = _capture_jobs(self.config, capture, selected, working)
            wait(jobs)  # All writers finish before an error can trigger temp directory cleanup.
            pins, reused = zip(*(job.result() for job in jobs))
            pins = list(pins)
            facts = [pin.pop("capture_facts") for pin in pins]
            carried = self._carried_labels(parent, pins) if parent else {}
            annotations = None
            if carried:
                snapshot = _encode({"from_version": parent["id"], "labels": carried}).encode()
                annotations = dict(sha256=hashlib.sha256(snapshot).hexdigest(), count=len(carried),
                                   from_version=parent["id"])
                labels_blob = working / "labels"
                with labels_blob.open("wb") as stream:
                    stream.write(snapshot)
                    stream.flush()
                    os.fsync(stream.fileno())
                labels_blob.chmod(0o444)
                try:
                    os.link(labels_blob, self.objects / annotations["sha256"])
                except FileExistsError:
                    check_object(self.objects / annotations["sha256"], annotations["sha256"], self.config.api.stream_chunk_bytes)
            # Publish all complete, fsynced objects before the manifest commit. Concurrent
            # writers of identical content may race on link(); either object is the same.
            for i, source in enumerate(pins):
                for stage, key in (("source", "sha256"), ("channel", "channel_sha256"), ("result", "result_sha256")):
                    if reused[i] and stage in ("source", "channel"):
                        check_object(self.objects / source[key], source[key], self.config.api.stream_chunk_bytes)
                        continue
                    blob = working / str(i) / stage
                    blob.chmod(0o444)
                    try:
                        os.link(blob, self.objects / source[key])
                    except FileExistsError:
                        check_object(self.objects / source[key], source[key], self.config.api.stream_chunk_bytes)
            fd = os.open(self.objects, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)

        # Allocate the next human-readable version and publish its pin atomically.
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self.config.require_current()
            sizes, policy = split_plan.assign(self, db, name_key, adapter.CHANNEL, pins,
                                             {row["id"]: row for row, _ in selected}, settings.validation_fraction,
                                             split_from, split_groups, split_seed)
            identity = [adapter.CHANNEL, pins, policy]
            if annotations is not None:
                identity.append(annotations)
            digest = digest_json(identity)
            for pin, entry, hit in zip(pins, facts, reused):
                if adapter is trajectory and not hit:
                    trajectory_projection.save(db, workspace, pin, entry)
                _save_facts(db, pin, entry)
            existing = db.execute("SELECT * FROM versions WHERE name=? AND digest=?", (name_key, digest)).fetchone()
            if existing:
                return self._manifest(existing)
            version = db.execute("SELECT COALESCE(MAX(version),0)+1 FROM versions WHERE name=?", (name_key,)).fetchone()[0]
            summary = dict(id="ds-" + uuid.uuid4().hex, name=name, version=version, digest=digest,
                           channel=adapter.CHANNEL, features=adapter.FEATURES, created_at=time.time(),
                           config_revision=self.config.revision, split_policy=policy,
                           run_count=len(pins), sample_count=sum(sizes.values()), splits=sizes,
                           source_bytes=sum(s["source_bytes"] for s in pins),
                           channel_bytes=sum(s["channel_bytes"] for s in pins))
            if workspace is not None:
                summary["origin_workspace"] = workspace
            if annotations:
                summary["annotations"] = annotations
            manifest = dict(**summary, sources=pins, schema=adapter.SCHEMA)
            row = (summary["id"], name_key, version, digest, _encode(summary), _encode(manifest))
            validated = self._manifest(row)
            db.execute("INSERT INTO versions VALUES (?,?,?,?,?,?)", row)
            db.execute("INSERT OR REPLACE INTO version_summary_seals VALUES (?,?)", (row[0], digest_json(row[:5])))
            for run_id, record in carried.items():
                db.execute("INSERT INTO annotations VALUES (?,?,?,?,?,?)",
                           (summary["id"], run_id, record["status"], _encode(record["label"]),
                            digest_json(record), summary["created_at"]))
            if on_create is not None:
                on_create(summary["id"])
            return validated

    def _carried_labels(self, parent, pins):
        # An unchanged numerical projection can conceal a different instruction or outcome.
        def episode_bytes(source):
            return source["sha256"], source["channel_sha256"], source["result_sha256"]
        before = {s["run_id"]: episode_bytes(s) for s in parent["sources"]}
        labels = {row["run_id"]: row for row in self.annotations(parent["id"], full=True)}
        return {p["run_id"]: {"status": labels[p["run_id"]]["status"], "label": labels[p["run_id"]]["label"]}
                for p in pins if p["run_id"] in labels and before.get(p["run_id"]) == episode_bytes(p)}

    def _manifest(self, row):
        manifest = read_manifest(row, _CHANNELS)
        self._check_publication(manifest)
        return manifest

    def _check_publication(self, manifest):
        revision = manifest.get("config_revision")
        if revision is not None:
            published = recorded_settings(self.root, revision)["dataset"]
            if (manifest["split_policy"]["validation_fraction"] != published["validation_fraction"]
                    or manifest["run_count"] > published["max_sources"]
                    or len(manifest["name"]) > published["max_name_length"]):
                raise IntegrityError("Dataset conflicts with the recorded publication settings.")

    def get(self, version_id):
        """Return the immutable manifest, including source, result and channel hashes."""
        if not self.database.exists():
            raise KeyError(version_id)
        with closing(self._connect()) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='versions'").fetchone():
                raise KeyError(version_id)
            row = db.execute("SELECT * FROM versions WHERE id=?", (version_id,)).fetchone()
        if not row:
            raise KeyError(version_id)
        return self._manifest(row)

    def list(self, include=None, *, ids=None):
        """List lightweight summaries. Size is independent of the number of training samples."""
        if not self.database.exists():
            return []
        with closing(self._connect()) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='versions'").fetchone():
                return []
            cached = True
            try:
                if not db.execute("SELECT 1 FROM sqlite_master WHERE name='version_summary_insert'").fetchone():
                    with db:
                        db.execute("BEGIN IMMEDIATE")
                        _summary_schema(db)
            except sqlite3.OperationalError:
                cached = False
            db.execute("BEGIN")
            columns = "v.id,v.name,v.version,v.digest,v.summary"
            query = f"SELECT {columns},s.seal FROM versions v LEFT JOIN version_summary_seals s ON s.id=v.id" if cached else f"SELECT {columns},NULL FROM versions v"
            clauses, bindings = [], []
            if ids is not None:
                clauses.append("v.id IN (SELECT value FROM json_each(?))")
                bindings.append(json.dumps(list(ids)))
            if include is not None:
                db.create_function("dataset_visible", 1, include)
                clauses.append("dataset_visible(v.id)")
            if clauses:
                query += " WHERE " + " AND ".join(clauses)
            summaries, verified = [], []
            for row in db.execute(query + " ORDER BY v.rowid DESC", bindings):
                seal = digest_json(row[:5])
                if row[5] == seal:
                    summary = json.loads(row[4])
                    self._check_publication(summary)
                else:
                    full = db.execute("SELECT * FROM versions WHERE id=?", (row[0],)).fetchone()
                    manifest = self._manifest(full)
                    summary = {k:v for k,v in manifest.items() if k not in ("schema", "sources")}
                    verified.append((row[0], seal))
                summaries.append(summary)
            if verified and cached:
                try:
                    with db:
                        db.executemany("INSERT OR REPLACE INTO version_summary_seals VALUES (?,?)", verified)
                except sqlite3.OperationalError:
                    pass  # Concurrent writers may have superseded this read transaction.
            return summaries

    def _source_path(self, version_id, run_id, kind):
        """Return an immutable native or result object only if it belongs to this version."""
        key = {"native": "sha256", "result": "result_sha256"}.get(kind)
        if key is None:
            raise ValueError("Unknown pinned object kind")
        for source in self.get(version_id)["sources"]:
            if source["run_id"] == run_id:
                return self.objects / source[key]
        raise KeyError(run_id)

    def source_file(self, version_id, run_id, kind):
        """Return the validated immutable path for existing filesystem clients."""
        path = self._source_path(version_id, run_id, kind)
        check_object(path, path.name, self.config.api.stream_chunk_bytes)
        return path

    def open_source(self, version_id, run_id, kind):
        """Open a stable verified snapshot for HTTP downloads."""
        path = self._source_path(version_id, run_id, kind)
        return verified_copy(path, path.name, self.config.api)

    def verify(self, version_id, *, heartbeat=None):
        """Recompute the pins for all distinct source, result and training objects."""
        manifest = self.get(version_id)
        hashes = {source[k] for source in manifest["sources"] for k in ("sha256", "channel_sha256", "result_sha256")}
        if "annotations" in manifest:
            hashes.add(manifest["annotations"]["sha256"])
        invalid, checked_bytes = [], 0
        for expected in sorted(hashes):
            try:
                checked_bytes += check_object(self.objects / expected, expected, self.config.api.stream_chunk_bytes, heartbeat=heartbeat)
            except IntegrityError:
                invalid.append(expected)
        return dict(id=version_id, ok=not invalid, objects=len(hashes), bytes=checked_bytes, invalid=invalid)

    def require_verified(self, version_id, *, heartbeat=None):
        report = self.verify(version_id, heartbeat=heartbeat)
        if not report["ok"]:
            raise IntegrityError(f"Dataset {version_id} contains a damaged or missing object {report['invalid'][0]}. "
                                 "Restore the pinned object from a verified backup.")

    def _source_rows(self, source, start=0, stop=None):
        with verified_copy(self.objects / source["channel_sha256"], source["channel_sha256"], self.config.api) as stream:
            for line in islice(stream, start, stop):
                yield dict(run_id=source["run_id"], split=source["split"], **json.loads(line))

    def preview(self, version_id, run_id=None, *, offset=0, limit=None):
        """Page through one episode or the version. Skip unrelated shards by their manifest counts."""
        settings = self.config.dataset
        limit = settings.preview_page_size if limit is None else limit
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= settings.max_preview_page_size:
            raise ValueError(f"Use a nonnegative offset and a page size from 1 to {settings.max_preview_page_size}")
        sources = self.get(version_id)["sources"]
        if run_id is not None:
            sources = [s for s in sources if s["run_id"] == run_id]
            if not sources:
                raise KeyError(run_id)
        total = sum(s["sample_count"] for s in sources)
        skip, rows = offset, []
        for source in sources:
            if skip >= source["sample_count"]:
                skip -= source["sample_count"]
                continue
            key = source["channel_sha256"]
            stop = min(source["sample_count"], skip + limit - len(rows))
            page = preview_pages.read_page(self.objects / key, key, self.directory / "preview-pages.sqlite3",
                                           settings.max_preview_page_size, skip, stop)
            rows.extend(dict(run_id=source["run_id"], split=source["split"], **sample) for sample in page)
            if len(rows) == limit:
                break
            skip = 0
        return dict(preview=rows, total=total, offset=offset, limit=limit)

    def samples(self, version_id, split=None, *, shard_index=0, shard_count=1):
        """Yield one typed training example at a time; see the manifest for shapes and units."""
        if split not in (None, "train", "validation"):
            raise ValueError("Unknown dataset split")
        if type(shard_count) is not int or type(shard_index) is not int or not 0 <= shard_index < shard_count:
            raise ValueError("Expected integer worker index from zero to shard_count − 1")
        selected = (source for source in self.get(version_id)["sources"] if not split or source["split"] == split)
        for index, source in enumerate(selected):
            # Partition whole pinned sources before any I/O. Separate data-loader workers
            # do not even open files assigned to another worker.
            if index % shard_count != shard_index:
                continue
            yield from self._source_rows(source)

    # Labels, augmentation recipes and episode facts. These never change a pinned version.

    def _read(self, sql, args=()):
        """Rows from a catalog table, or none before the first write created it."""
        if not self.database.exists():
            return []
        with closing(self._connect()) as db:
            table = sql.split(" FROM ", 1)[1].split()[0]
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
                return []
            return db.execute(sql, args).fetchall()

    def _source(self, version_id, run_id):
        manifest = self.get(version_id)
        for source in manifest["sources"]:
            if source["run_id"] == run_id:
                return manifest, source
        raise KeyError(run_id)

    def annotations(self, version_id, *, full=False):
        """Working labels of one version: status and revision, or the complete records."""
        rows = self._read("SELECT run_id,status,label,digest,updated_at FROM annotations WHERE version_id=? ORDER BY run_id",
                          (version_id,))
        result = []
        for run_id, status, label, digest, updated_at in rows:
            value = _sealed(digest, {"status": status, "label": json.loads(label)})
            item = dict(run_id=run_id, status=status, revision=digest, updated_at=updated_at)
            if full:
                item["label"] = value["label"]
            result.append(item)
        return result

    def annotation_counts(self):
        counts = {}
        for version_id, status, n in self._read("SELECT version_id,status,count(*) FROM annotations GROUP BY version_id,status"):
            counts.setdefault(version_id, {status: 0 for status in STATUSES})[status] = n
        return counts

    def annotation(self, version_id, run_id):
        self._source(version_id, run_id)
        rows = [r for r in self.annotations(version_id, full=True) if r["run_id"] == run_id]
        return rows[0] if rows else dict(run_id=run_id, status=None, revision=None, updated_at=None, label=None)

    def save_annotation(self, version_id, run_id, label, status, revision):
        """Replace one episode's labels if the client saw the current revision (None: unlabeled)."""
        _, source = self._source(version_id, run_id)
        if status not in STATUSES:
            raise ValueError("Status must be labeled or review")
        record = {"status": status, "label": validate_label(label, source["sample_count"] + 1)}
        digest, now = digest_json(record), time.time()
        self._initialize()
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT digest FROM annotations WHERE version_id=? AND run_id=?",
                                 (version_id, run_id)).fetchone()
            if (current[0] if current else None) != revision:
                raise StaleWrite("These labels changed since you opened them. Reload the episode to see the saved version.")
            db.execute("INSERT OR REPLACE INTO annotations VALUES (?,?,?,?,?,?)",
                       (version_id, run_id, status, _encode(record["label"]), digest, now))
        return dict(run_id=run_id, status=status, revision=digest, updated_at=now, label=record["label"])

    def open_pinned_labels(self, version_id):
        """Serve the immutable snapshot recorded at publication, including its original bytes."""
        snapshot = self.get(version_id).get("annotations")
        if not snapshot:
            raise KeyError("This dataset version has no pinned labels")
        sha = snapshot["sha256"]
        return verified_copy(self.objects / sha, sha, self.config.api)

    def export_annotations(self, version_id):
        manifest = self.get(version_id)
        return dict(version_id=version_id, name=manifest["name"], version=manifest["version"],
                    digest=manifest["digest"], pinned=manifest.get("annotations"),
                    frame_index="Frame k is measured state k of the source; the last frame is the final next_state.",
                    coordinates="Boxes [frame, x, y, width, height, label] and keypoints [frame, x, y, label] "
                                "are normalized to the frame, origin top left.",
                    labels=self.annotations(version_id, full=True))

    def augmentation(self, version_id):
        manifest = self.get(version_id)
        rows = self._read("SELECT recipe,digest,updated_at FROM augmentations WHERE version_id=?", (version_id,))
        if not rows:
            return manifest, None
        recipe, digest, updated_at = rows[0]
        return manifest, dict(recipe=_sealed(digest, json.loads(recipe)), revision=digest, updated_at=updated_at)

    def save_augmentation(self, version_id, recipe, revision):
        manifest = self.get(version_id)
        clean = validate_recipe(recipe, manifest["channel"])
        digest, now = digest_json(clean), time.time()
        self._initialize()
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT digest FROM augmentations WHERE version_id=?", (version_id,)).fetchone()
            if (current[0] if current else None) != revision:
                raise StaleWrite("This recipe changed since you opened it. Reload to see the saved recipe.")
            db.execute("INSERT OR REPLACE INTO augmentations VALUES (?,?,?,?)", (version_id, _encode(clean), digest, now))
        return dict(recipe=clean, revision=digest, updated_at=now)

    def legacy_job_augmentation(self, job_id):
        """Read metadata saved by queue schema v3. Never infer missing history from a current recipe."""
        rows = self._read("SELECT version_id,recipe,digest,recorded_at FROM job_augmentations WHERE job_id=?", (job_id,))
        if not rows:
            return None
        version_id, recipe, digest, recorded_at = rows[0]
        return dict(version_id=version_id, recipe=_sealed(digest, json.loads(recipe)), revision=digest,
                    recorded_at=recorded_at)

    def versioned_runs(self):
        """Run IDs that appear in any saved version."""
        rows = self._read("SELECT * FROM versions")
        return {s["run_id"] for row in rows for s in self._manifest(row)["sources"]}

    def episodes(self, version_id, *, summaries_only=False, run_id=None):
        """Read indexed facts for a list. Only an explicit detail read backfills a legacy episode."""
        manifest = self.get(version_id)
        keep = ("run_id", "split", "sample_count", "simulator", "task", "method", "model", "outcome")
        sources = [s for s in manifest["sources"] if run_id is None or s["run_id"] == run_id]
        if run_id and not sources:
            raise KeyError(run_id)
        rows = []
        missing = {"start_s":None, "duration_s":None, "instruction":None}
        with closing(self._connect()) as db:
            available = db.execute("SELECT 1 FROM sqlite_master WHERE name='episode_facts'").fetchone()
            for source in sources:
                keys = source["channel_sha256"], source["sha256"]
                row = db.execute("SELECT body,seal FROM episode_facts WHERE channel_sha=? AND native_sha=?", keys).fetchone() if available else None
                facts = None
                if row:
                    try:
                        value = json.loads(row[0])
                        if digest_json([*keys, value]) == row[1]:
                            facts = value
                    except (ValueError, TypeError):
                        pass
                if facts is None and not summaries_only:
                    facts = _episode_facts(str(self.objects), manifest["channel"], *keys, self.config.api)
                    try:
                        with db:
                            if not available:
                                _episode_schema(db)
                                available = True
                            _save_facts(db, source, facts)
                    except sqlite3.OperationalError:
                        pass  # Read-only catalogs still serve verified episode facts.
                rows.append({**{k: source.get(k) for k in keep}, **(facts or missing), "facts_loaded":facts is not None})
        return manifest, rows
