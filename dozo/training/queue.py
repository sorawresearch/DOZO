"""A bounded persistent numerical training queue, with dataset lineage and atomic epoch commits."""
from __future__ import annotations

from contextlib import contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import time
import uuid

from dozo.data.integrity import IntegrityError, digest_json

from dozo.core.research_config import ArchivedConfigError, ConfigChanged, recorded_settings, research_config
from .recipes import REGISTERED, recipe_catalog
from . import gpu_devices, numerical_cuda
from .checkpoints import default_card, dependency_message, edit_card, purge_receipt

RECIPES = recipe_catalog()
_UNSET = object()

PUBLIC_JOB = ("id,request_id,version_id,dataset_digest,config_revision,recipe,parent_job_id,epochs,learning_rate,compute_device,gpu_index,gpu_uuid,"
              "state,epoch,created_at,updated_at,worker_id,attempts,metrics,error,"
              "checkpoint IS NOT NULL AS has_checkpoint,checkpoint_card,launch_settings")

DDL = """
CREATE TABLE IF NOT EXISTS jobs(
 id TEXT PRIMARY KEY, request_id TEXT UNIQUE, version_id TEXT NOT NULL, dataset_digest TEXT NOT NULL,
 recipe TEXT NOT NULL, parent_job_id TEXT REFERENCES jobs(id), epochs INTEGER NOT NULL,
 learning_rate REAL NOT NULL, state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0,
 created_at REAL NOT NULL, updated_at REAL NOT NULL, worker_id TEXT, lease_until REAL,
 attempts INTEGER NOT NULL DEFAULT 0, metrics TEXT NOT NULL DEFAULT '{}', checkpoint TEXT, error TEXT,
 config_revision TEXT, checkpoint_sha256 TEXT,checkpoint_card TEXT
);
CREATE INDEX IF NOT EXISTS by_state ON jobs(state, created_at);
CREATE TABLE IF NOT EXISTS epochs(job_id TEXT REFERENCES jobs(id), epoch INTEGER, metrics TEXT NOT NULL,
 PRIMARY KEY(job_id,epoch));
CREATE TABLE IF NOT EXISTS workers(worker_id TEXT PRIMARY KEY, pid INTEGER, seen_at REAL NOT NULL, job_id TEXT, config_revision TEXT);
"""


class LeaseLost(RuntimeError):
    """A cancelled or recovered job cannot publish using a superseded claim."""


def _encode(data):
    return json.dumps(data, allow_nan=False, separators=(",", ":"))


class TrainingQueue:
    """One SQLite DB per deployment; no queue state lives in an HTTP process."""

    schema_version = 9

    def __init__(self, root, config=None):
        self.config = config or research_config()
        self.root = Path(root)
        self.path = self.root / "var/dozo/training/queue.sqlite3"
        self.lock_path = self.path.with_suffix(".lock")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        # Polls only read a schema stamp. Serialize the first-ever open: switching
        # an empty SQLite file to WAL can otherwise race another new worker.
        with self._db() as db:
            created = db.execute("PRAGMA user_version").fetchone()[0]
        if created != self.schema_version:
            with self.lock_path.open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                with self._db() as db:
                    db.execute("PRAGMA journal_mode=WAL")
                with self._db(write=True) as db:
                    schema_version = db.execute("PRAGMA user_version").fetchone()[0]
                    if schema_version > self.schema_version:
                        raise IntegrityError("This training database requires a newer DOZO version.")
                    if schema_version < 2:
                        for statement in DDL.split(";"):
                            if statement.strip():
                                db.execute(statement)
                        for table, columns in (("jobs", ("config_revision", "checkpoint_sha256")),
                                               ("workers", ("config_revision",))):
                            existing = {r["name"] for r in db.execute(f"PRAGMA table_info({table})")}
                            for column in columns:
                                if column not in existing:
                                    db.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT")
                        # Older releases stored the exact JSON and lineage, but no external seal.
                        # Validate its recorded identity before adopting a canonical byte digest.
                        for row in db.execute("SELECT * FROM jobs WHERE checkpoint IS NOT NULL"):
                            payload = self._checked_checkpoint(row, legacy=True)
                            db.execute("UPDATE jobs SET checkpoint_sha256=? WHERE id=?",
                                       (digest_json(payload), row["id"]))
                    if schema_version < 3:
                        if "checkpoint_card" not in {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}:
                            db.execute("ALTER TABLE jobs ADD COLUMN checkpoint_card TEXT")
                    if schema_version < 4:
                        if "augmentation_snapshot" not in {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}:
                            db.execute("ALTER TABLE jobs ADD COLUMN augmentation_snapshot TEXT")
                    if schema_version < 5:
                        # Every numerical run admitted before device-aware scheduling used the CPU.
                        if "compute_device" not in {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}:
                            db.execute("ALTER TABLE jobs ADD COLUMN compute_device TEXT NOT NULL DEFAULT 'CPU'")
                        # Existing finished jobs keep their original CPU provenance. Jobs still
                        # waiting or awaiting recovery must use CUDA for future fine-tune steps.
                        db.execute("UPDATE jobs SET compute_device='CUDA' WHERE parent_job_id IS NOT NULL AND state IN ('queued','running')")
                        db.execute("CREATE INDEX IF NOT EXISTS by_device_state ON jobs(compute_device,state,created_at)")
                    if schema_version < 6:
                        columns = {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}
                        for name, kind in (("gpu_index", "INTEGER"), ("gpu_uuid", "TEXT")):
                            if name not in columns:
                                db.execute(f"ALTER TABLE jobs ADD COLUMN {name} {kind}")
                    if schema_version < 7:
                        # Snapshot the current state of historical jobs; earlier transition times are unknown.
                        db.execute("""CREATE TABLE IF NOT EXISTS job_events(
                            sequence INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
                            event TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL,
                            epoch INTEGER NOT NULL, at REAL NOT NULL, worker TEXT, detail TEXT)""")
                        db.execute("CREATE INDEX IF NOT EXISTS job_event_order ON job_events(job_id,sequence)")
                        db.execute("""INSERT INTO job_events(job_id,event,state,attempt,epoch,at,worker,detail)
                            SELECT id,'legacy_snapshot',state,attempts,epoch,updated_at,worker_id,error
                            FROM jobs WHERE NOT EXISTS(SELECT 1 FROM job_events WHERE job_id=jobs.id)""")
                        # Events and checkpoints commit in the same transaction as the state transition.
                        db.execute("""CREATE TRIGGER IF NOT EXISTS job_submitted AFTER INSERT ON jobs BEGIN
                            INSERT INTO job_events(job_id,event,state,attempt,epoch,at,worker,detail)
                            VALUES(NEW.id,'submitted',NEW.state,NEW.attempts,NEW.epoch,NEW.created_at,NULL,NULL);
                            END""")
                        db.execute("""CREATE TRIGGER IF NOT EXISTS job_state_changed
                            AFTER UPDATE OF state ON jobs WHEN OLD.state <> NEW.state BEGIN
                            INSERT INTO job_events(job_id,event,state,attempt,epoch,at,worker,detail)
                            VALUES(NEW.id,CASE
                                WHEN NEW.state='queued' AND OLD.state='running' AND OLD.lease_until<=NEW.updated_at THEN 'lease_expired'
                                WHEN NEW.state='queued' AND OLD.state='running' THEN 'worker_released'
                                WHEN NEW.state='queued' THEN 'retried'
                                WHEN NEW.state='running' THEN 'claimed'
                                ELSE NEW.state END,
                                NEW.state,NEW.attempts,NEW.epoch,NEW.updated_at,
                                COALESCE(NEW.worker_id,OLD.worker_id),NEW.error);
                            END""")
                    if schema_version < 8:
                        db.execute("CREATE INDEX IF NOT EXISTS recent_terminal ON jobs(updated_at DESC,id) "
                                   "WHERE state NOT IN ('queued','running')")
                        db.execute("PRAGMA user_version=8")
                    if schema_version < 9:
                        if "launch_settings" not in {r["name"] for r in db.execute("PRAGMA table_info(jobs)")}:
                            db.execute("ALTER TABLE jobs ADD COLUMN launch_settings TEXT")
                        db.execute("PRAGMA user_version=9")

    @contextmanager
    def _db(self, write=False):
        db = sqlite3.connect(self.path, timeout=self.config.api.sqlite_timeout_seconds, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        try:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db
            if write:
                db.commit()
        finally:
            db.close()  # rolls back uncommitted changes

    def _signal_demand(self):
        # A hint on the existing regular schema lock; never change SQLite/WAL timestamps.
        try:
            os.utime(self.lock_path, None, follow_symlinks=False)
        except (OSError, NotImplementedError):
            pass  # Committed demand is independently discovered via SQLite data_version.

    def _check_recorded_settings(self, row):
        if row["config_revision"] is not None:
            published = recorded_settings(self.root, row["config_revision"])["training"]
            if not 1 <= row["epochs"] <= published["max_epochs"] or not 0 < row["learning_rate"] <= published["max_learning_rate"]:
                raise IntegrityError("Stored training parameters conflict with the recorded settings.")

    def _job(self, row, *, with_augmentation=False, summary=False):
        if row is None:
            raise KeyError("Unknown training job")
        job = dict(row)
        try:
            self._check_recorded_settings(row)
        except ArchivedConfigError as exc:
            if not summary:
                raise
            # A list can show the recorded queue state without offering unverifiable weights.
            job["archive_error"] = str(exc)
        if "launch_settings" in job:
            job["launch_settings"] = json.loads(job["launch_settings"]) if job["launch_settings"] else None
        if job.get("request_id"):
            # The public key alphabet excludes the separator used for authenticated submissions.
            job["request_id"] = job["request_id"].rsplit(":", 1)[-1]
        raw = job.pop("augmentation_snapshot", None)
        if with_augmentation:
            # SQL NULL predates this field. JSON null explicitly records that no recipe was selected.
            if raw is None:
                from dozo.data import DatasetStore
                saved = DatasetStore(self.root, self.config).legacy_job_augmentation(job["id"])
            else:
                try:
                    saved = json.loads(raw)
                    if saved is not None and (digest_json(saved["recipe"]) != saved["revision"] or
                                              saved["recorded_at"] != row["created_at"]):
                        raise ValueError("Snapshot metadata differs from its job.")
                except (KeyError, TypeError, ValueError) as exc:
                    raise IntegrityError("The training job's augmentation snapshot failed verification.") from exc
            if saved is not None and saved.get("version_id") != row["version_id"]:
                raise IntegrityError("The recorded augmentation belongs to a different job dataset.")
            job["augmentation"] = saved
            job["augmentation_status"] = "recorded" if saved is not None else ("unrecorded" if raw is None else "none")
        job["mode"] = "fine-tune" if job["parent_job_id"] else "train"
        if "checkpoint" in job:
            job["has_checkpoint"] = job.pop("checkpoint") is not None
        else:
            job["has_checkpoint"] = bool(job["has_checkpoint"])
        card = json.loads(job["checkpoint_card"]) if job.get("checkpoint_card") else default_card()
        job["checkpoint_card"] = card
        if card["trashed"] or "archive_error" in job:
            job["has_checkpoint"] = False
        job["metrics"] = json.loads(job["metrics"])
        job.pop("checkpoint_sha256", None)
        job.pop("lease_until", None)
        return job

    def enqueue(self, version_id, *, epochs=_UNSET, learning_rate=_UNSET, parent_job_id=None,
                recipe=_UNSET, request_id=None, gpu_status=None, gpu_indices=None, on_create=None,
                request_scope=None, owns_legacy_job=None, workspace_revision=_UNSET, workspace=None):
        from dozo.data import DatasetStore
        settings = self.config.training
        if request_id is not None and (not isinstance(request_id, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,96}", request_id)):
            raise ValueError("Invalid request_id")
        stored_key = (f"{digest_json(request_scope)}:{request_id}"
                      if request_scope is not None and request_id else request_id)
        workspace = request_scope[0] if request_scope else workspace
        def previous_submission(db):
            previous = db.execute("SELECT id,launch_settings FROM jobs WHERE request_id=?", (stored_key,)).fetchone()
            if previous is None and request_scope is not None and owns_legacy_job is not None:
                # Pre-account keys used the workspace and different JSON spacing.
                legacy_key = hashlib.sha256(json.dumps([request_scope[0], request_id]).encode()).hexdigest()
                legacy = db.execute("SELECT id,launch_settings FROM jobs WHERE request_id=?", (legacy_key,)).fetchone()
                if legacy and owns_legacy_job(legacy["id"]):
                    previous = legacy
            return previous

        overrides = {k: v for k, v in (("epochs", epochs), ("learning_rate", learning_rate), ("recipe", recipe)) if v is not _UNSET}
        if workspace_revision is not _UNSET and workspace_revision is not None and (
                not isinstance(workspace_revision, str) or not re.fullmatch("[0-9a-f]{64}", workspace_revision)):
            raise ValueError("Invalid workspace training revision.")
        intent = dict(version=version_id, parent=parent_job_id, gpu_indices=gpu_indices, overrides=overrides,
                      site_revision=self.config.revision)
        if workspace_revision is not _UNSET:
            intent["workspace_revision"] = workspace_revision
        request_hash = digest_json(intent)
        revision = None
        if workspace:
            from dozo.core.workspace_settings import WorkspaceSettings
            from dozo.core.research_config import workspace_training
            versions = WorkspaceSettings(self.root, workspace)
            revision = versions.heads("training").get("defaults") if workspace_revision is _UNSET else workspace_revision
            if request_id and revision and workspace_revision is _UNSET:
                with self._db() as db:
                    old = previous_submission(db)
                if old:
                    revision = json.loads(old["launch_settings"])["workspace_revision"] if old["launch_settings"] else None
            if revision:
                settings = workspace_training(self.config, versions.get("training", revision))
        launch_settings = dict(workspace_revision=revision, overrides=overrides, request_hash=request_hash)
        if epochs is _UNSET:
            epochs = settings.default_epochs
        if learning_rate is _UNSET:
            learning_rate = settings.finetune_learning_rate if parent_job_id else settings.default_learning_rate
        if not isinstance(version_id, str) or not version_id or len(version_id) > 200:
            raise ValueError("Select a dataset version")
        if type(epochs) is not int or not 1 <= epochs <= settings.max_epochs:
            raise ValueError(f"epochs must be an integer from 1 to {settings.max_epochs}")
        if type(learning_rate) not in (int, float) or not 0 < learning_rate <= settings.max_learning_rate or not math.isfinite(learning_rate):
            raise ValueError(f"learning_rate must be in (0, {settings.max_learning_rate}]")
        if parent_job_id is not None and not isinstance(parent_job_id, str):
            raise ValueError("Invalid parent training job")
        if gpu_indices is not None and (not parent_job_id or not isinstance(gpu_indices, list) or len(gpu_indices) != 1
                                         or type(gpu_indices[0]) is not int or gpu_indices[0] < 0):
            raise ValueError("Numerical fine-tuning requires exactly one GPU. Training from scratch uses CPU.")
        store = DatasetStore(self.root, self.config)
        version = store.get(version_id)
        if recipe is _UNSET:
            if parent_job_id:
                try:
                    recipe = self.get(parent_job_id)["recipe"]
                except KeyError:
                    raise ValueError("Unknown parent training job") from None
            else:
                compatible = [r.id for r in REGISTERED.values() if r.channel == version["channel"]]
                recipe = settings.default_recipe if settings.default_recipe in compatible else next(iter(compatible), None)
        if not isinstance(recipe, str) or recipe not in REGISTERED:
            raise ValueError("This training recipe is unavailable for the registered numerical channels")
        if version["channel"] != REGISTERED[recipe].channel:
            raise ValueError("This training recipe is incompatible with the selected data channel")
        if not version["splits"]["train"]:
            raise ValueError("Selected version has no training transitions")
        store.require_verified(version_id)
        self.config.pin(self.root)
        fields = (version_id, version["digest"], recipe, parent_job_id, epochs, float(learning_rate))
        with self._db(write=True) as db:
            self.config.require_current()
            if request_id:
                previous = previous_submission(db)
                if previous:
                    old = db.execute("SELECT * FROM jobs WHERE id=?", (previous["id"],)).fetchone()
                    keys = ("version_id","dataset_digest","recipe","parent_job_id","epochs","learning_rate")
                    if old["launch_settings"]:
                        matches = json.loads(old["launch_settings"])["request_hash"] == request_hash
                    else:
                        matches = (tuple(old[k] for k in keys) == fields and old["config_revision"] in (None, self.config.revision)
                                   and (gpu_indices is None or old["gpu_index"] == gpu_indices[0]))
                    if not matches:
                        raise ValueError("Request ID belongs to a different training configuration")
                    job = self._job(old, with_augmentation=True)
                    job["request_id"] = request_id
                    return job
            if parent_job_id is not None:
                parent = db.execute("SELECT * FROM jobs WHERE id=?", (parent_job_id,)).fetchone()
                if not parent or parent["state"] != "completed" or parent["recipe"] != recipe or not self._job(parent)["has_checkpoint"]:
                    raise ValueError("Fine-tuning requires a completed compatible parent checkpoint")
                payload = self._verified_lineage(db, parent, child_version=version)
                spec = REGISTERED[recipe]
                if payload.get("schema") != spec.schema or payload.get("channel") != spec.channel:
                    raise ValueError("Parent checkpoint has an incompatible model schema or data channel")
                if not spec.prepare_cuda:
                    raise ValueError("This recipe does not implement CUDA fine-tuning")
            selected = None
            if gpu_indices is not None:
                selected, = gpu_devices.allocation(gpu_devices.inventory(refresh=True), gpu_indices, None, distributed=False)
            if parent_job_id and gpu_status is not None:
                availability = numerical_cuda.readiness(lambda: {"ready": True}) if selected else gpu_status()
                if not availability["ready"]:
                    raise ConfigChanged(availability["message"])
            # Only the queue writes. Copy the verified recipe as observed at admission into this
            # transaction so failure, duplicate POSTs and later dataset edits cannot change it.
            _, saved = store.augmentation(version_id)
            now = time.time()
            snapshot = None if saved is None else dict(version_id=version_id, recipe=saved["recipe"],
                                                        revision=saved["revision"], recorded_at=now)
            job_id = "train-" + uuid.uuid4().hex
            db.execute("""INSERT INTO jobs
                (id,request_id,version_id,dataset_digest,recipe,parent_job_id,epochs,learning_rate,config_revision,state,created_at,updated_at,augmentation_snapshot,compute_device,gpu_index,gpu_uuid,launch_settings)
                VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?)""", (job_id, stored_key, *fields, self.config.revision, now, now, _encode(snapshot), "CUDA" if parent_job_id else "CPU",
                selected["index"] if selected else None, selected["uuid"] if selected else None, _encode(launch_settings)))
            row = db.execute(f"SELECT {PUBLIC_JOB},augmentation_snapshot FROM jobs WHERE id=?", (job_id,)).fetchone()
            if on_create is not None:
                on_create(job_id)
            submitted = self._job(row, with_augmentation=True)
        self._signal_demand()
        return submitted

    def jobs(self, limit=None):
        limit = self.config.training.jobs_per_page if limit is None else limit
        if type(limit) is not int or not 1 <= limit <= self.config.training.max_jobs_per_page:
            raise ValueError("Invalid training job limit")
        with self._db() as db:
            return self._jobs(db, limit)

    def compute_jobs(self, since, recent_limit=50):
        """All active occupancy plus bounded recent completions, in one consistent read."""
        with self._db() as db:
            db.execute("BEGIN")
            active = db.execute(f"SELECT {PUBLIC_JOB} FROM jobs WHERE state IN ('queued','running') "
                                "ORDER BY created_at DESC,id").fetchall()
            recent = db.execute(f"SELECT {PUBLIC_JOB} FROM jobs WHERE state NOT IN ('queued','running') "
                                "AND updated_at >= ? ORDER BY updated_at DESC,id LIMIT ?", (since, recent_limit))
            return [self._job(row, summary=True) for row in (*active, *recent)]

    def terminal_events(self, since):
        """Observed completions and failures, including attempts superseded by a retry."""
        with self._db() as db:
            return [dict(row) for row in db.execute("""
                SELECT j.id,j.recipe,j.epochs,e.attempt,e.at,e.state,e.detail
                FROM job_events e JOIN jobs j ON j.id=e.job_id
                WHERE e.event IN ('completed','failed') AND e.at>=? ORDER BY e.sequence
            """, (since,))]

    def usage_attempts(self, cursor, since):
        """GPU claim intervals changed since the durable event cursor, plus all running claims."""
        with self._db() as db:
            db.execute("BEGIN")
            last = db.execute("SELECT coalesce(max(sequence),0) FROM job_events").fetchone()[0]
            if cursor > last:
                cursor = 0  # A restored queue may precede the ledger checkpoint.
            attempts = db.execute("""
                WITH relevant(id,attempt) AS (
                    SELECT job_id,attempt FROM job_events WHERE sequence>? AND at>=?
                    UNION SELECT id,attempts FROM jobs WHERE state='running'
                )
                SELECT j.id,j.recipe,j.epochs,j.created_at,j.compute_device,j.gpu_index,
                       b.attempt,b.event,b.at,(
                           SELECT e.at FROM job_events e WHERE e.job_id=j.id AND e.sequence>b.sequence
                           AND e.state<>'running' ORDER BY e.sequence LIMIT 1
                       ) AS stop
                FROM relevant r JOIN jobs j ON j.id=r.id AND j.compute_device='CUDA'
                JOIN job_events b ON b.job_id=r.id AND b.attempt=r.attempt AND b.state='running'
                """, (cursor, since))
            rows = []
            for attempt in attempts:
                row = dict(attempt)
                row["state"] = "running" if row["stop"] is None else "completed"
                row["meter_start"] = row["at"] if row["event"] == "claimed" else None
                row["meter_id"] = row["id"] if row["attempt"] <= 1 or row["event"] == "legacy_snapshot" else (
                    row["id"] + "/attempt/" + str(row["attempt"]))
                rows.append(row)
            return rows, last

    def _jobs(self, db, limit, clause="", bindings=()):
        return [self._job(r, summary=True) for r in db.execute(
            f"SELECT {PUBLIC_JOB} FROM jobs {clause} ORDER BY created_at DESC,id LIMIT ?", (*bindings, limit))]

    def get(self, job_id):
        with self._db() as db:
            return self._job(db.execute(f"SELECT {PUBLIC_JOB} FROM jobs WHERE id=?", (job_id,)).fetchone())

    def _checked_checkpoint(self, row, *, legacy=False):
        if row is None:
            raise KeyError("Unknown training job")
        self._check_recorded_settings(row)
        if row["checkpoint"] is None:
            raise ValueError("This training job has no checkpoint yet")
        try:
            payload = json.loads(row["checkpoint"])
            for key in ("recipe", "version_id", "dataset_digest", "parent_job_id", "epoch", "learning_rate"):
                if payload[key] != row[key]:
                    raise ValueError("checkpoint identity")
            if (payload["job_id"] != row["id"] or row["epoch"] < 1 or
                    row["epoch"] > row["epochs"] or payload.get("config_revision") != row["config_revision"]):
                raise ValueError("checkpoint job or revision")
            if "compute_device" in payload and payload["compute_device"] != row["compute_device"]:
                raise ValueError("checkpoint compute device")
            registered = REGISTERED.get(row["recipe"])
            if registered and (payload["channel"], payload["schema"]) != (registered.channel, registered.schema):
                raise ValueError("checkpoint recipe schema")
            if not legacy and digest_json(payload) != row["checkpoint_sha256"]:
                raise ValueError("checkpoint digest")
        except (KeyError, TypeError, ValueError) as exc:
            raise IntegrityError(f"Checkpoint for {row['id']} failed verification. Check the training backup.") from exc
        return payload

    def _verified_lineage(self, db, row, *, child_version=None):
        """Reconstruct training membership from all pinned datasets before reusing a model."""
        from dozo.data import DatasetStore
        store = DatasetStore(self.root, self.config)
        result = self._checked_checkpoint(row)
        ancestry = []
        visited = set()
        while row:
            if row["id"] in visited:
                raise IntegrityError("The stored training ancestry contains a cycle.")
            visited.add(row["id"])
            checkpoint = result if not ancestry else self._checked_checkpoint(row)
            try:
                version = store.get(row["version_id"])
            except KeyError as exc:
                raise IntegrityError(f"Dataset for checkpoint {row['id']} is unavailable.") from exc
            if version["digest"] != row["dataset_digest"] or version["channel"] != checkpoint["channel"]:
                raise IntegrityError(f"Checkpoint for {row['id']} disagrees with its pinned dataset.")
            ancestry.append((checkpoint, version))
            parent_id = row["parent_job_id"]
            if parent_id is None:
                break
            row = db.execute("SELECT * FROM jobs WHERE id=?", (parent_id,)).fetchone()
            if not row or row["state"] != "completed" or row["recipe"] != result["recipe"]:
                raise IntegrityError(f"Parent checkpoint {parent_id} is missing or incompatible.")
        trained = set()
        sessions = set()

        def session(version, source):
            if source.get("group_origin") == "recorded_session":
                return source["split_group"]
            if source.get("group_origin") == "declared_session":
                # Operator labels are local to one workspace dataset, across its split plans.
                return version.get("origin_workspace"), version["name"], source["split_group"]

        def overlaps(version):
            return any(s["channel_sha256"] in trained or session(version, s) in sessions
                       for s in version["sources"] if s["split"] == "validation")

        for checkpoint, version in reversed(ancestry):
            if overlaps(version):
                raise IntegrityError(f"Validation for {checkpoint['job_id']} overlaps an ancestor's training shards or capture sessions.")
            # Recorded session identities survive a new split plan. Legacy manifests only pin shards.
            for source in version["sources"]:
                if source["split"] == "train":
                    trained.add(source["channel_sha256"])
                    if (group := session(version, source)) is not None:
                        sessions.add(group)
            if sorted(trained) != checkpoint.get("training_shards"):
                raise IntegrityError(f"Checkpoint {checkpoint['job_id']} records inconsistent training shards.")
        if child_version is not None and overlaps(child_version):
            raise ValueError("Validation overlaps training data or a capture session in the parent checkpoint lineage. Choose a disjoint validation split.")
        return result

    def checkpoint(self, job_id, *, for_admitted_job=False, child_version=None):
        with self._db() as db:
            db.execute("BEGIN")
            row = db.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
            if not for_admitted_job and not self._job(row)["has_checkpoint"]:
                raise KeyError(job_id)
            return self._verified_lineage(db, row, child_version=child_version)

    def checkpoint_bytes(self, job_id):
        """Return the exact stored UTF-8 payload after checking its model and training ancestry."""
        with self._db() as db:
            db.execute("BEGIN")
            row = db.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
            if not self._job(row)["has_checkpoint"]:
                raise KeyError(job_id)
            self._verified_lineage(db, row)
            return row["checkpoint"].encode()

    def checkpoint_rows(self, include=None):
        """Include all saved numerical models, independent of the recent-runs display limit."""
        import hashlib
        rows = []
        with self._db() as db:
            # This additive index also works with deployed workers that still write the old schema.
            cached = True
            try:
                if not db.execute("SELECT 1 FROM sqlite_master WHERE name='checkpoint_files_v1'").fetchone():
                    db.execute("PRAGMA busy_timeout=0")
                    db.execute("BEGIN IMMEDIATE")
                    db.execute("""CREATE TABLE IF NOT EXISTS checkpoint_files_v1(
                        job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
                        bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, seal TEXT NOT NULL)""")
                    db.execute("""CREATE TRIGGER IF NOT EXISTS checkpoint_files_v1_changed
                        AFTER UPDATE OF id,checkpoint,checkpoint_sha256,config_revision,recipe,version_id,dataset_digest,
                            parent_job_id,epoch,epochs,learning_rate,compute_device ON jobs
                        BEGIN DELETE FROM checkpoint_files_v1 WHERE job_id=OLD.id; END""")
                    db.commit()
                db.execute("SELECT bytes,sha256,seal FROM checkpoint_files_v1 LIMIT 0")
            except sqlite3.Error:
                db.rollback()
                cached = False
            db.execute(f"PRAGMA busy_timeout={int(self.config.api.sqlite_timeout_seconds * 1000)}")
            db.execute("BEGIN")
            where = "(jobs.checkpoint IS NOT NULL OR jobs.checkpoint_card IS NOT NULL)"
            if include is not None:
                db.create_function("checkpoint_visible", 1, include)
                where += " AND checkpoint_visible(jobs.id)"
            join = " FROM jobs LEFT JOIN checkpoint_files_v1 AS files ON files.job_id=jobs.id" if cached else " FROM jobs"
            descriptor = ("files.bytes, files.sha256, files.seal" if cached else
                          "NULL AS bytes, NULL AS sha256, NULL AS seal")
            pending = []
            children = {r["parent_job_id"]: r["id"] for r in db.execute("SELECT id,parent_job_id FROM jobs WHERE parent_job_id IS NOT NULL")}
            query = f"""SELECT {PUBLIC_JOB}, checkpoint_sha256, {descriptor},
                        (SELECT metrics FROM epochs WHERE job_id=jobs.id AND epoch=jobs.epoch) AS saved_metrics"""
            for row in db.execute(query + join + " WHERE " + where):
                job = self._job(row, summary=True)
                identity = job["id"]
                if row["saved_metrics"] is None or job["metrics"] != json.loads(row["saved_metrics"]):
                    raise IntegrityError(f"Stored metrics differ from the saved epoch for {identity}.")
                size, file_sha = row["bytes"], row["sha256"]
                if "archive_error" in job:
                    size, files = None, []
                elif row["has_checkpoint"]:
                    recipe = REGISTERED.get(job["recipe"])
                    contract = [identity, row["checkpoint_sha256"], [recipe.channel, recipe.schema] if recipe else None]
                    if size is None or row["seal"] != digest_json([contract, size, file_sha]):
                        source = db.execute("SELECT * FROM jobs WHERE id=?", (identity,)).fetchone()
                        self._checked_checkpoint(source)
                        raw = source["checkpoint"].encode()
                        size, file_sha = len(raw), hashlib.sha256(raw).hexdigest()
                        pending.append((identity, size, file_sha, digest_json([contract, size, file_sha])))
                    files = [{"name": "checkpoint.json", "bytes": size, "sha256": file_sha,
                              "url": f"/api/training/jobs/{identity}/checkpoint" if job["has_checkpoint"] else None}]
                elif job["checkpoint_card"].get("purged"):
                    size, files = 0, []
                else:
                    continue
                child = children.get(identity)
                blocked = dependency_message(child) if child else None
                if child and include and not include(child):
                    blocked = "A dependent run requires the saved weights."
                if "archive_error" in job:
                    blocked = job["archive_error"]
                rows.append({"id": identity, "kind": "dynamics", "label": REGISTERED[job["recipe"]].label if job["recipe"] in REGISTERED else job["recipe"],
                             "inference_available": "archive_error" not in job and job["recipe"] in REGISTERED and REGISTERED[job["recipe"]].predict is not None,
                             "recipe": job["recipe"], "state": job["state"], "created_at": job["created_at"],
                             "saved_at": job["updated_at"], "parent_id": job["parent_job_id"],
                             "base_model": None, "dataset": job["version_id"], "files": files, "bytes": size,
                             "digest": row["checkpoint_sha256"], "card": job["checkpoint_card"],
                             "purge_blocked": blocked, **({"archive_error": job["archive_error"]} if "archive_error" in job else {}),
                             "metrics": job["metrics"], "benchmarks": []})
            if cached and pending:
                try:
                    # Upgrade this exact read snapshot only after verifying the weights. A newer
                    # epoch/heartbeat wins the write race and a subsequent read fills any misses.
                    db.execute("PRAGMA busy_timeout=0")
                    db.executemany("INSERT OR REPLACE INTO checkpoint_files_v1 VALUES(?,?,?,?)", pending)
                    db.commit()
                except sqlite3.Error:
                    db.rollback()  # The source snapshot was verified before this optional cache write.
        return rows

    def edit_checkpoint(self, job_id, request):
        with self._db(write=True) as db:
            self.config.require_current()
            row = db.execute("SELECT * FROM jobs WHERE id=? AND (checkpoint IS NOT NULL OR checkpoint_card IS NOT NULL)", (job_id,)).fetchone()
            job = self._job(row)
            current = job["checkpoint_card"]
            if request.get("action") == "purge":
                if current.get("purged"):
                    return purge_receipt(job_id, request, current, row["checkpoint_sha256"], 0, 0, None)
                self._checked_checkpoint(row)
                child = db.execute("SELECT id FROM jobs WHERE parent_job_id=? LIMIT 1", (job_id,)).fetchone()
                card = purge_receipt(job_id, request, current, row["checkpoint_sha256"], len(row["checkpoint"].encode()),
                                     1, dependency_message(child["id"]) if child else None)
                db.execute("UPDATE jobs SET checkpoint=NULL,checkpoint_card=? WHERE id=?", (_encode(card), job_id))
                return card
            card = edit_card(current, request, row["checkpoint_sha256"], job["state"], self.config.dataset.max_name_length)
            db.execute("UPDATE jobs SET checkpoint_card=? WHERE id=?", (_encode(card), job_id))
            return card

    def detail(self, job_id):
        """Read the job and all its committed epochs from one SQLite snapshot."""
        with self._db() as db:
            db.execute("BEGIN")
            row = db.execute(f"SELECT {PUBLIC_JOB},augmentation_snapshot FROM jobs WHERE id=?", (job_id,)).fetchone()
            job = self._job(row, with_augmentation=True)
            history = [json.loads(r[0]) for r in db.execute(
                "SELECT metrics FROM epochs WHERE job_id=? ORDER BY epoch", (job_id,))]
            events = [dict(event) for event in db.execute("""
                SELECT event,state,attempt,epoch,at,worker,detail FROM job_events WHERE job_id=? ORDER BY sequence
            """, (job_id,))]
        if (len(history) != job["epoch"] or any(v.get("epoch") != i for i, v in enumerate(history, 1))
                or (history and history[-1] != job["metrics"])):
            raise IntegrityError(f"Epoch history for {job_id} disagrees with its latest committed job state.")
        return {**job, "history": history, "events": events}

    def metrics(self, job_id):
        return self.detail(job_id)["history"]

    def _transition(self, job_id, states, new_state):
        with self._db(write=True) as db:
            self.config.require_current()
            row = db.execute("SELECT state,checkpoint_card FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError("Unknown training job")
            if new_state == "queued" and row["checkpoint_card"] and json.loads(row["checkpoint_card"])["trashed"]:
                raise ValueError("Restore this checkpoint before resuming training")
            if row[0] != new_state:
                if row[0] not in states:
                    raise ValueError(f"Cannot move {row[0]} job to {new_state}")
                db.execute("""UPDATE jobs SET state=?,updated_at=?,worker_id=NULL,lease_until=NULL,error=NULL,
                              compute_device=CASE WHEN ?='queued' AND parent_job_id IS NOT NULL THEN 'CUDA' ELSE compute_device END
                              WHERE id=?""", (new_state, time.time(), new_state, job_id))
            job = self._job(db.execute(f"SELECT {PUBLIC_JOB} FROM jobs WHERE id=?", (job_id,)).fetchone())
        if new_state == "queued" and row[0] != new_state:
            self._signal_demand()
        return job

    def retry(self, job_id):
        return self._transition(job_id, ("failed", "cancelled"), "queued")

    def cancel(self, job_id):
        return self._transition(job_id, ("running", "queued"), "cancelled")

    def overview(self, selection=None, *, with_health=True):
        """Apply workspace ownership before pagination and state aggregation in the same snapshot."""
        clause, bindings = "", ()
        if selection is not None:
            inclusive, identities = selection
            comparison = "IN" if inclusive else "NOT IN"
            clause = f"WHERE id {comparison} (SELECT value FROM json_each(?))"
            bindings = (json.dumps(identities),)
        with self._db() as db:
            db.execute("BEGIN")
            data = {"jobs": self._jobs(db, self.config.training.jobs_per_page, clause, bindings)}
            if with_health:
                data["health"] = self._health(db, clause, bindings)
            return data

    def health(self):
        with self._db() as db:
            db.execute("BEGIN")
            return self._health(db)

    def _health(self, db, clause="", bindings=()):
        rows = db.execute("SELECT worker_id,pid,seen_at AS last_seen,job_id,config_revision FROM workers WHERE seen_at>=? AND config_revision=? ORDER BY worker_id",
                          (time.time() - self.config.training.lease_seconds, self.config.revision))
        workers = [dict(r) for r in rows]
        counts = dict(db.execute(f"SELECT state,count(*) FROM jobs {clause} GROUP BY state", bindings))
        return {"workers": workers, "online_workers": len(workers), "max_workers": self.config.training.workers, "counts": counts}

    def heartbeat(self, owner, job_id=None):
        now = time.time()
        with self._db(write=True) as db:
            self.config.require_current()
            db.execute("DELETE FROM workers WHERE seen_at<?", (now - 3 * self.config.training.lease_seconds,))
            db.execute("INSERT OR REPLACE INTO workers(worker_id,pid,seen_at,job_id,config_revision) VALUES(?,?,?,?,?)",
                       (owner, os.getpid(), now, job_id, self.config.revision))
            if job_id and not db.execute("""UPDATE jobs SET lease_until=?
                WHERE id=? AND worker_id=? AND state='running'""", (now+self.config.training.lease_seconds, job_id, owner)).rowcount:
                raise LeaseLost(job_id)

    def disconnect(self, owner):
        with self._db(write=True) as db:
            # Graceful shutdown releases work immediately. A hard kill still
            # follows the expired-lease path in claim(). Both keep saved epochs.
            released = db.execute("""UPDATE jobs SET state='queued',worker_id=NULL,lease_until=NULL,updated_at=?
                WHERE worker_id=? AND state='running'""", (time.time(), owner)).rowcount
            db.execute("DELETE FROM workers WHERE worker_id=?", (owner,))
        if released:
            self._signal_demand()

    def pending_cuda(self):
        with self._db() as db:
            return [dict(row) for row in db.execute("""SELECT id,gpu_uuid FROM jobs WHERE compute_device='CUDA'
                AND (state='queued' OR (state='running' AND lease_until<?)) ORDER BY created_at,id""", (time.time(),))]

    def claim(self, owner, device="CPU", identity=None):
        """A dead worker's expired lease is recoverable from its last atomic epoch."""
        now = time.time()
        with self._db(write=True) as db:
            self.config.require_current()
            db.execute("""UPDATE jobs SET state='queued',worker_id=NULL,lease_until=NULL,updated_at=?
                WHERE state='running' AND lease_until<?""", (now, now))
            active = db.execute("SELECT count(*) FROM jobs WHERE state='running'").fetchone()[0]
            if active >= self.config.training.workers:
                return None
            row = db.execute("""SELECT id FROM jobs WHERE state='queued' AND compute_device=?
                AND (? IS NULL OR id=?) ORDER BY created_at,id LIMIT 1""", (device, identity, identity)).fetchone()
            if not row:
                return None
            db.execute("""UPDATE jobs SET state='running',attempts=attempts+1,worker_id=?,lease_until=?,updated_at=?
                WHERE id=?""", (owner, now+self.config.training.lease_seconds, now, row[0]))
            try:
                return self._job(db.execute("SELECT * FROM jobs WHERE id=?", (row[0],)).fetchone())
            except ArchivedConfigError as exc:
                # Persist both events in the claim transaction before reporting the rejected job.
                self._fail(db, owner, row[0], exc)
                failure = exc
        raise failure

    def save_epoch(self, owner, job, metrics, weights, training_shards):
        metrics = {**metrics, "recorded_at": time.time()}
        epoch = metrics["epoch"]
        recipe = REGISTERED[job["recipe"]]
        # The argument name "weights" remains compatible with the original
        # numerical recipes. The registry owns the layout of this opaque state.
        model_fields = recipe.checkpoint_fields(weights)
        envelope = {"schema": recipe.schema, "recipe": recipe.id, "channel": recipe.channel,
                    "training_shards": training_shards, "job_id": job["id"],
                    "parent_job_id": job["parent_job_id"], "version_id": job["version_id"],
                    "dataset_digest": job["dataset_digest"], "epoch": epoch,
                    "learning_rate": job["learning_rate"]}
        envelope["compute_device"] = job["compute_device"]
        if job.get("config_revision") is not None:
            envelope["config_revision"] = job["config_revision"]
        if envelope.keys() & model_fields.keys():
            raise ValueError("Recipe checkpoint fields conflict with reserved job provenance")
        checkpoint = {**envelope, **model_fields}
        done = epoch == job["epochs"]
        now = time.time()
        with self._db(write=True) as db:
            self.config.require_current()
            changed = db.execute("""UPDATE jobs SET epoch=?,metrics=?,checkpoint=?,checkpoint_sha256=?,state=?,updated_at=?,worker_id=?,lease_until=?
                WHERE id=? AND state='running' AND worker_id=? AND epoch=?""",
                (epoch, _encode(metrics), _encode(checkpoint), digest_json(checkpoint), "completed" if done else "running", now,
                 None if done else owner, None if done else now+self.config.training.lease_seconds, job["id"], owner, epoch-1))
            if changed.rowcount != 1:
                raise LeaseLost(job["id"])
            db.execute("INSERT INTO epochs VALUES(?,?,?)", (job["id"], epoch, _encode(metrics)))
            if done:
                db.execute("UPDATE workers SET job_id=NULL,seen_at=? WHERE worker_id=? AND job_id=?",
                           (now, owner, job["id"]))

    def fail(self, owner, job_id, error):
        with self._db(write=True) as db:
            self._fail(db, owner, job_id, error)

    @staticmethod
    def _fail(db, owner, job_id, error):
        db.execute("""UPDATE jobs SET state='failed',updated_at=?,worker_id=NULL,lease_until=NULL,error=?
            WHERE id=? AND state='running' AND worker_id=?""", (time.time(), str(error)[:1000], job_id, owner))
