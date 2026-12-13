"""Catalog annotations are mutable. Checkpoint weights, reports and benchmark lineage stay independently sealed."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import logging
import re
import stat
import time

from dozo.data.integrity import IntegrityError
from dozo.data.native import open_native, plain_directory
from dozo.core.research_config import ConfigChanged
from . import registry_index


def default_card():
    return {"revision": 0, "tags": [], "starred": False, "trashed": False}


def edit_card(current, request, digest, state, tag_length):
    """Compare both annotation revision and the artifact shown in the editor (CPU epochs can advance)."""
    if not isinstance(request, dict) or set(request) != {"digest", "revision", "changes"}:
        raise ValueError("Submit the loaded checkpoint digest, revision and changes.")
    if type(request["revision"]) is not int or not isinstance(request["digest"], str):
        raise ValueError("Invalid checkpoint revision.")
    if request["digest"] != digest or request["revision"] != current["revision"]:
        raise ConfigChanged("This checkpoint changed. Reload its details before saving.")
    if current.get("purged"):
        raise ConfigChanged("The checkpoint weights were permanently deleted.")
    changes = request["changes"]
    if not isinstance(changes, dict) or not changes or set(changes) - {"tags", "starred", "trashed"}:
        raise ValueError("Choose tags, favorite or Trash.")
    result = dict(current)
    for key, val in changes.items():
        if key == "tags":
            if (not isinstance(val, list) or
                    any(not isinstance(t, str) or not t.strip() or len(t.strip()) > tag_length or
                        any(ord(c) < 32 or c == "," for c in t) for t in val)):
                raise ValueError(f"Use tags of 1–{tag_length} characters without commas or control characters.")
            # Preserve the author's spelling and first-seen order.
            seen, tags = set(), []
            for raw in val:
                tag = raw.strip()
                if tag.casefold() not in seen:
                    seen.add(tag.casefold())
                    tags.append(tag)
            result[key] = tags
        elif type(val) is bool:
            result[key] = val
        else:
            raise ValueError("Favorite and Trash take true or false.")
    if result["trashed"] and state in {"running", "starting", "queued"}:
        raise ConfigChanged("This checkpoint is being written. Wait for the training run to finish.")
    if result != current:
        result["revision"] += 1
    return result


def purge_receipt(identity, request, current, digest, size, count, blocked):
    required = {"action", "confirmation", "bytes", "digest", "revision"}
    if set(request) != required or request["action"] != "purge" or request["confirmation"] != identity:
        raise ValueError("Type the exact checkpoint ID to permanently delete its weights.")
    if current.get("purged"):
        if (type(request["revision"]) is int and request["revision"] == current["revision"] - 1 and
                type(request["bytes"]) is int and request["bytes"] == current["removed_bytes"] and
                request["digest"] == digest):
            return current  # A lost HTTP response can be retried safely.
        raise ConfigChanged("The weights were deleted by a different request.")
    if not current["trashed"]:
        raise ConfigChanged("Only a checkpoint in Trash can be permanently deleted.")
    if (type(request["bytes"]) is not int or request["bytes"] != size or
            request["digest"] != digest or type(request["revision"]) is not int or
            request["revision"] != current["revision"]):
        raise ConfigChanged("The checkpoint version or file size changed. Reload before deleting.")
    if blocked:
        raise ConfigChanged(blocked)
    return {**current, "revision": current["revision"] + 1, "purged": True,
            "purged_at": time.time(), "removed_bytes": size, "removed_files": count}


def _vla_weight_files(folder, manifest, *, resume=False):
    """Return only sealed weight package files. Never traverse links or remove extra contents."""
    from .vla_runs import file_digest
    package = folder / "checkpoint"
    expected = {name.removeprefix("checkpoint/"): sha for name, sha in manifest.items() if name.startswith("checkpoint/")}
    if not expected or any(any(part in ("", ".", "..") for part in name.split("/")) for name in expected):
        raise IntegrityError("Checkpoint package contains unsupported entries.")
    if package.is_symlink():
        raise IntegrityError("The checkpoint package was replaced with a link.")
    if not package.exists():
        if resume:
            return []
        raise IntegrityError("The sealed checkpoint directory is unavailable.")
    files = []
    for path in package.rglob("*"):
        name = path.relative_to(package).as_posix()
        if path.is_symlink():
            raise IntegrityError("The checkpoint contains an unregistered symbolic link.")
        if path.is_dir():
            if not any(key.startswith(name + "/") for key in expected) and any(path.iterdir()):
                raise IntegrityError("The checkpoint contains an unregistered directory.")
            continue
        if name not in expected or not path.is_file():
            raise IntegrityError("The checkpoint contains unregistered files.")
        if path.stat().st_nlink != 1:
            raise ConfigChanged("A checkpoint file is shared by a hard link. Its storage cannot be reclaimed here.")
        if file_digest(path) != expected[name]:
            raise IntegrityError("A weight package file failed its SHA-256 check.")
        files.append(path)
    if not resume and len(files) != len(expected):
        raise IntegrityError("Checkpoint files differ from the sealed manifest; inspect the package before deleting.")
    return files


def _vla_card_raw(folder):
    from .vla_runs import read
    path = folder / "checkpoint-card.json"
    return read(path) if path.exists() else default_card()


def _finish_purge(folder, card):
    from . import vla_runs
    # The journal was fsynced after confirmation, integrity and dependency checks.
    # Replaying it only removes files that still match the original artifact manifest.
    job = vla_runs.read(folder / "job.json")
    manifest = vla_runs.artifact_manifest(folder, job)
    for path in _vla_weight_files(folder, manifest, resume=True):
        path.unlink()
    package = folder / "checkpoint"
    if package.exists():
        for child in sorted((p for p in package.rglob("*") if p.is_dir()), key=lambda p: -len(p.parts)):
            child.rmdir()
        package.rmdir()
    updated = dict(card)
    del updated["purge_pending"]
    vla_runs.write(folder / "checkpoint-card.json", updated)
    return updated


@contextmanager
def vla_guard(folder):
    """The same lock serializes purge/restore with publication of a new benchmark dependency."""
    with (folder / "checkpoint-card.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        card = _vla_card_raw(folder)
        if card.get("purge_pending"):
            card = _finish_purge(folder, card)
        yield card


def vla_card(folder):
    card = _vla_card_raw(folder)
    if card.get("purge_pending"):
        with vla_guard(folder) as recovered:
            return recovered
    return card


def dependency_message(identity):
    return f"Run {identity} references this checkpoint. Its weights are required for reproducibility."


def _scene_dependencies(root, include=None, *, project=None):
    from dozo.scenes.policy_registry import dependencies
    from dozo.scenes.worlds import matrix_checkpoints
    # Matrix receipts can belong to a different workspace. Do not expose their identity.
    blocked = {key: "A preregistered evaluation matrix requires this checkpoint." for key in matrix_checkpoints(root)}
    blocked.update({key: dependency_message(run) for key, run in dependencies(root, include, project=project).items()})
    return blocked


def update(root, config, identity, body):
    from . import vla_runs
    from .queue import TrainingQueue
    if re.fullmatch(r"train-[a-f0-9]{32}", identity):
        return TrainingQueue(root, config).edit_checkpoint(identity, body)
    folder = vla_runs.run_path(root, identity)
    if not (folder / "job.json").is_file():
        raise KeyError(identity)
    with vla_guard(folder) as current:
        config.require_current()
        record = vla_runs.record(folder)
        if "checkpoint_card" not in record:
            raise KeyError(identity)
        if body.get("action") == "purge":
            children = (vla_runs.read(p/"job.json") for p in folder.parent.glob("vla-*") if
                        vla_runs.RUN_ID.fullmatch(p.name) and not p.is_symlink() and (p/"job.json").is_file())
            child = next((c["id"] for c in children if c.get("parent_id") == identity), None)
            blocked = dependency_message(child) if child else _scene_dependencies(root).get(identity)
            if blocked:
                raise ConfigChanged(blocked)
            if current.get("purged"):
                return purge_receipt(identity, body, current, record["artifact_digest"], 0, 0, None)
            files = _vla_weight_files(folder, vla_runs.artifact_manifest(folder, record))
            size = sum(path.stat().st_size for path in files)
            card = purge_receipt(identity, body, current, record["artifact_digest"], size, len(files), None)
            card["purge_pending"] = True
            vla_runs.write(folder / "checkpoint-card.json", card)
            return _finish_purge(folder, card)
        card = edit_card(current, body, record["artifact_digest"], record["state"], config.dataset.max_name_length)
        vla_runs.write(folder / "checkpoint-card.json", card)
        return card


def _scalar_metrics(values):
    return {k: v for k, v in (values or {}).items() if type(v) in (int, float) or v is None}


def _evidence(project, folder, job, name, parent=None):
    from . import vla_runs
    revision = (job["artifact_digest"], registry_index.stamp(folder / "artifacts.json"),
                registry_index.stamp(folder / name))

    if name == "benchmark.json":
        # The same suite can use different validation data or normalization.
        source = folder.parent / parent["id"]
        revision += ("protocol-v1", job.get("config_digest"), job.get("suite"), parent["artifact_digest"],
                     registry_index.stamp(folder / "config.json"), registry_index.stamp(folder / "actions.jsonl"),
                     registry_index.stamp(source / "artifacts.json"), registry_index.stamp(source / "dataset.json"))

    def build():
        manifest = vla_runs.artifact_manifest(folder, job)
        with open_native(folder / name) as stream:
            raw = stream.read()
        if hashlib.sha256(raw).hexdigest() != manifest.get(name):
            raise IntegrityError("VLA artifact failed verification")
        report = json.loads(raw)
        if name == "benchmark.json":
            from dozo.model_arena import lab
            try:
                protocol, _ = lab.protocol_identity(folder, job, parent, report, manifest[name])
            except lab.READ_ERRORS:
                # A readable score can still be shown without claiming it is comparable.
                protocol = None
            return {"protocol_id": protocol, "kind": report.get("kind"), "episodes": report.get("episodes"), "samples": report.get("samples"),
                    **{key: report[key] for key in ("headline_metric", "config_revision") if isinstance(report.get(key), str)},
                    "metrics": _scalar_metrics(report.get("metrics"))}
        return {"base_model": report.get("model", job.get("policy_id")), "dataset": report.get("dataset_id", report.get("dataset_sha256")),
                "metrics": _scalar_metrics(report.get("metrics") if job["kind"] == "foundation" or job.get("policy_id", "openvla") != "openvla" else
                                           (report.get("evaluation") or {}).get("adapted")),
                "weights": {k: v for k, v in sorted(manifest.items()) if k.startswith("checkpoint/")}}
    return project(name, folder.name, (revision, job["kind"]), build)


def _weight_list(folder, job, weights):
    valid_dirs = {folder: True}

    def contained(directory):
        if directory not in valid_dirs:
            valid_dirs[directory] = contained(directory.parent) and plain_directory(directory)
        return valid_dirs[directory]

    files, blocked = [], None
    for name, sha in weights.items():
        parts = name.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise IntegrityError("Invalid sealed weight file path.")
        path = folder.joinpath(*parts)
        st = None
        if contained(path.parent):
            try:
                st = path.lstat()
            except FileNotFoundError:
                pass
        available = st is not None and stat.S_ISREG(st.st_mode)
        if not blocked:
            if not available:
                blocked = "A sealed weight file is unavailable."
            elif st.st_nlink > 1:
                blocked = "A weight file has external hard links."
        files.append({"name": name.removeprefix("checkpoint/"), "sha256": sha,
                      "bytes": st.st_size if available else None,
                      "url": f"/api/training/vla/runs/{job['id']}/files/{name}" if available and job["has_checkpoint"] else None})
    return files, blocked


def _vla_rows(root, project, visible):
    from . import vla_runs
    records = vla_runs.listed_runs(root, project, (lambda key: visible("vla", key)) if visible else None)
    saved = [r for r in records if "checkpoint_card" in r]
    if not saved:
        return []
    dependencies = _scene_dependencies(root, (lambda key: visible("scene-run", key)) if visible else None, project=project)
    benchmarks = {}
    for job in records:
        if job.get("parent_id"):
            dependencies[job["parent_id"]] = dependency_message(job["id"])
        if job["kind"] == "benchmark" and job["state"] == "completed":
            benchmarks.setdefault(job["parent_id"], []).append(job)
    suites = vla_runs.catalog()[0]["suites"]
    suite_labels = {suite["id"]: suite.get("label", suite["id"]) for suite in suites}
    rows = []
    for job in saved:
        identity = job["id"]
        folder = vla_runs.run_path(root, identity)
        # Serialize retention, file availability and the state's download links with purge/restore.
        with vla_guard(folder) as card:
            job = {**job, "checkpoint_card": card, "has_checkpoint": not card["trashed"]}
            evidence = _evidence(project, folder, job, "report.json")
            purged = card.get("purged", False)
            files, blocked = _weight_list(folder, job, {} if purged else evidence["weights"])
        evaluations = []
        unverified = 0
        for child in benchmarks.get(identity, []):
            # Older records identified their parent by run ID alone. Keep these
            # accessible in Benchmarks without attributing a score to specific weights.
            if not child.get("parent_artifact_digest"):
                unverified += 1
                continue
            if child["parent_artifact_digest"] != job["artifact_digest"]:
                raise IntegrityError("A benchmark refers to a different checkpoint digest.")
            archive = vla_runs.run_path(root, child["id"])
            evaluations.append({"id": child["id"], "suite": child["suite"], "label": child["label"],
                                "suite_label": suite_labels.get(child["suite"], child["suite"]),
                                "created_at": child["created_at"], "saved_at": child["updated_at"],
                                **_evidence(project, archive, child, "benchmark.json", job)})
        foundation = job["kind"] == "foundation"
        rows.append({"id": identity, "kind": "foundation" if foundation else "adapter", "recipe": job["recipe"], "label": job["label"],
                     "state": job["state"], "created_at": job["created_at"], "saved_at": job["updated_at"],
                     # A VLA run starts from published weights, never from scratch: the recorded model,
                     # else the foundation model or policy the run was launched for.
                     "parent_id": None, "base_model": evidence["base_model"] or (job.get("model_id") if foundation else job.get("policy_id", "openvla")),
                     "dataset": evidence["dataset"] or job.get("dataset_id"),
                     **({"model_id": job["model_id"], "stage": job["stage"]} if foundation else {"policy_id": job.get("policy_id", "openvla")}),
                     "benchmark_suites": vla_runs.benchmark_suites(job, suites) if job["has_checkpoint"] else [],
                     "scene_input": job.get("scene_input"), "digest": job["artifact_digest"], "files": files,
                     "bytes": 0 if purged else (sum(f["bytes"] for f in files) if files and all(f["bytes"] is not None for f in files) else None),
                     "purge_blocked": dependencies.get(identity, blocked),
                     "card": card, "metrics": evidence["metrics"],
                     **({"unverified_benchmarks": unverified} if unverified else {}),
                     # Newest attempt first. Every listed evaluation names its parent weights, so this is
                     # the vla_runs.newest_first order that Compare and Training use for "latest".
                     "benchmarks": sorted(evaluations, key=lambda e: (e["created_at"], e["id"]), reverse=True)})
    return rows


def index(root, config, visible=None):
    from dozo.scenes import policy_registry
    from .queue import TrainingQueue
    rows = TrainingQueue(root, config).checkpoint_rows((lambda key: visible("training", key)) if visible else None)
    with registry_index.open_index(root) as project:
        rows.extend(_vla_rows(root, project, visible))
    for row in rows:
        row["scene_policy"] = policy_registry.eligibility(row)
    return sorted(rows, key=lambda row: (row["saved_at"], row["id"]), reverse=True)


def warm_registry(root):
    """Prime historical records outside the first signed-in request on gateway startup."""
    from . import vla_runs
    skipped = 0
    with registry_index.open_index(root) as project:
        for folder in (root / "var/dozo/vla/runs").glob("vla-*"):
            try:
                vla_runs.listed_run(folder, project, historical=True)
            except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError):
                skipped += 1
    if skipped:
        logging.warning("Skipped %d unreadable native records while warming the registry", skipped)
