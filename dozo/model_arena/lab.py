"""Build the workspace's Arena view from the VLA supervisor's durable native receipts."""
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import re

from dozo.data.integrity import IntegrityError, digest_json
from dozo.data.native import open_native, plain_directory
from dozo.training import vla_runs

SHA = re.compile(r"[0-9a-f]{64}")
READ_ERRORS = (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, IntegrityError)


@lru_cache(maxsize=256)
def _document(path, signature):
    # The supervisor publishes by rename. Inode and ctime also invalidate replaced evidence.
    with open_native(path) as stream:
        data = stream.read()
    return json.loads(data), hashlib.sha256(data).hexdigest()


def signature(path):
    stat = path.lstat()
    return stat.st_ino, stat.st_ctime_ns, stat.st_size


def document(path, expected=dict):
    data, sha = _document(path, signature(path))
    if not isinstance(data, expected):
        raise ValueError(f"Unexpected JSON structure in {path.name}.")
    return data, sha


def inventory(folder, job):
    manifest, _ = document(folder / "artifacts.json")
    if digest_json(manifest) != job["artifact_digest"]:
        raise IntegrityError("The recorded artifact inventory no longer matches its digest.")
    return manifest


def count(value):
    return value if type(value) is int and value >= 0 else None


def measurements(report, key):
    values = report.get(key) or {}
    if not isinstance(values, dict):
        return {}
    return {k: v for k, v in values.items() if type(v) in (int, float) and math.isfinite(v)}


@lru_cache(maxsize=128)
def action_summary(path, signature, continuous):
    # Stream the sealed trace once; only frame IDs and headline totals survive across reads.
    hasher = hashlib.sha256()
    frames = {"base": {}, "adapted": {}}
    totals = {"base": 0.0, "adapted": 0.0}
    with open_native(path) as stream:
        for line in stream:
            hasher.update(line)
            row = json.loads(line)
            stage = "adapted" if continuous else row["stage"]
            key = (None if continuous else row["task"], row["episode"], row["frame"])
            if key in frames[stage] or count(row["frame"]) is None:
                raise ValueError("The action trace contains a repeated or invalid frame.")
            if continuous:
                pred, target = row["prediction"], row["target"]
                if len(pred) != 7 or len(target) != 7 or not all(math.isfinite(v) for v in (*pred, *target)):
                    raise ValueError("Invalid continuous-action pair.")
                totals[stage] += sum((x - y) ** 2 for x, y in zip(pred[:3], target[:3]))
                frames[stage][key] = None
            else:
                target, prediction = row["target_tokens"], row["predicted_tokens"]
                if (not isinstance(target, list) or len(target) != 7 or not isinstance(prediction, list)
                        or not all(type(token) is int for token in (*target, *prediction))):
                    raise ValueError("Invalid action tokens in held-out trace.")
                totals[stage] += sum(x == y for x, y in zip(target, prediction))
                frames[stage][key] = tuple(target)
    n = len(frames["adapted"])
    if not n or (not continuous and frames["adapted"] != frames["base"]):
        raise ValueError("Paired checkpoint predictions must cover identical frames and target tokens.")
    value = math.sqrt(totals["adapted"] / (3 * n)) if continuous else totals["adapted"] / (7 * n)
    return hasher.hexdigest(), set(frames["adapted"]), value, totals["base"] / (7 * n)


def offline_components(run, folder, parent_files, manifest, protocol, report):
    continuous = protocol.get("headline_metric") == "translation_rmse"
    archive = run / "actions.jsonl"
    if not manifest.get(archive.name):
        return None, "This historical evaluation has no sealed per-frame predictions."
    sha, observed, value, base_value = action_summary(archive, signature(archive), continuous)
    if sha != manifest[archive.name]:
        raise IntegrityError("The action trace differs from its sealed digest.")
    if continuous:
        source = report["data_source"]
        frames, episode = protocol["frames"], protocol["episode"]
        if (source["frames"] != frames or source["sha256"] != episode["sha256"]
                or not frames or len(frames) != len(set(frames))):
            raise IntegrityError("The recorded frame identities differ from the pinned protocol.")
        expected = {(None, episode["id"], frame) for frame in frames}
        components = [source["sha256"], frames]
        metric = "translation_rmse"
    else:
        dataset, digest = document(folder / "dataset.json", list)
        norm = parent_files.get("normalization.json")
        if digest != parent_files.get("dataset.json") or not isinstance(norm, str) or not SHA.fullmatch(norm):
            raise IntegrityError("The checkpoint's held-out dataset or normalization cannot be verified.")
        expected = {(task["task"], ep["episode"], frame) for task in dataset
                    for ep in task.get("episodes", [task]) if ep["split"] == "validation" for frame in ep["frames"]}
        components, metric = [digest, norm], "token_accuracy"
    if (observed != expected or len(observed) != count(report.get("samples"))
            or len({(t, e) for t, e, _ in observed}) != count(report.get("episodes"))):
        return None, "The predictions do not cover every pinned held-out frame and episode."
    baseline = report.get("base_metrics", {}).get(metric)
    if not continuous and baseline is not None and not math.isclose(baseline, base_value, rel_tol=1e-8, abs_tol=1e-12):
        raise IntegrityError("The reported base score differs from the sealed predictions.")
    if not math.isclose(report["metrics"][metric], value, rel_tol=1e-8, abs_tol=1e-12):
        raise IntegrityError("The reported score differs from the sealed predictions.")
    return components, None


def protocol_identity(run, job, parent, report, report_sha):
    """Group only identical evaluation conditions. A held-out split also depends on its data and bins."""
    if not job.get("artifact_digest"):
        return None, "This historical run has no sealed artifact inventory."
    manifest = inventory(run, job)
    if manifest.get("benchmark.json") != report_sha:
        raise IntegrityError("The benchmark report no longer matches its sealed digest.")
    config = job.get("config_digest")
    if (not isinstance(config, str) or not SHA.fullmatch(config)
            or config != report.get("config_revision") or report.get("status") != "completed"):
        return None, "The archived report does not identify a completed, pinned evaluation protocol."
    folder = run.parent / parent["id"]
    if not parent.get("artifact_digest") or parent["artifact_digest"] != job.get("parent_artifact_digest"):
        return None, "The archived parent checkpoint identity could not be confirmed."
    parent_files = inventory(folder, parent)
    checkpoint = report.get("checkpoint") or {}
    if (not parent_files.get("report.json") or checkpoint.get("report_sha256") != parent_files["report.json"]
            or checkpoint.get("run_id") != parent["id"]):
        raise IntegrityError("The evaluator's checkpoint does not match the recorded parent.")
    planned, episodes = count(report.get("planned_episodes")), count(report.get("episodes"))
    if not planned or episodes != planned:
        return None, "The evaluation did not score every planned episode."
    if not manifest.get("config.json"):
        return None, "This historical evaluation has no sealed protocol file."
    protocol, protocol_sha = document(run / "config.json")
    if (protocol_sha != manifest["config.json"] or digest_json(protocol) != config
            or protocol.get("suite") != job.get("suite") or protocol["kind"] != report["kind"]
            or protocol.get("headline_metric") != report.get("headline_metric")):
        raise IntegrityError("The reported protocol differs from its sealed configuration.")
    if report["kind"] == "offline":
        components, reason = offline_components(run, folder, parent_files, manifest, protocol, report)
        if reason:
            return None, reason
    else:
        # Seed and maximum steps are covered by config. Native hashes identify the actual tasks and starts.
        trials = [trial for task in report.get("tasks", []) for trial in task.get("trials", [])]
        if (len(trials) != episodes or any(t.get("status") != "scored" or type(t.get("success")) is not bool for t in trials)
                or sum(t["success"] for t in trials) != count(report.get("successes"))):
            return None, "Complete native episode verdicts are required for ranking."
        components = []
        for t in trials:
            definition, start = t.get("bddl_sha256"), t.get("initial_state_sha256")
            if not all(isinstance(x, str) and SHA.fullmatch(x) for x in (definition, start)):
                return None, "A task definition or initial-state digest is missing."
            components.append((t["task_id"], t["initial_state"], definition, start))
        expected = {(task["id"], init) for task in protocol["tasks"] for init in protocol["initial_states"]}
        observed = {(task_id, init) for task_id, init, _, _ in components}
        if observed != expected or len(components) != len(expected):
            return None, "The evaluation did not cover every distinct planned task and initial state."
        components.sort()
        if not math.isclose(report["metrics"]["success_rate"], report["successes"] / episodes):
            raise IntegrityError("The reported success rate disagrees with the native verdicts.")
    return digest_json([config, components]), None


def checkpoint_card(folder, job, bases, suites):
    available = bool(job.get("has_checkpoint")) and plain_directory(folder / "checkpoint")
    if available:
        try:
            card, _ = document(folder / "checkpoint-card.json")
            available = not any(card.get(key) for key in ("trashed", "purged", "purge_pending"))
        except FileNotFoundError:
            pass
        except READ_ERRORS:
            available = False
    openvla = job["kind"] == "finetune" and job.get("recipe") in ("openvla-lora", "openvla-scene-lora")
    if available and job.get("kind") == "foundation" and "dataset_sha256" not in job:
        try:
            job = {**job, "dataset_sha256": vla_runs.snapshot(folder, job)["binding"]["digest"]}
        except READ_ERRORS:
            available = False
    compatible = vla_runs.benchmark_suites(job, suites) if available else []
    return dict(id=job["id"], label=job.get("label") or job["id"], available=available, compatible_suites=compatible,
                base_model=bases.get(job.get("model_id")) or ("openvla" if openvla else None), created_at=job.get("created_at"))


def task_scores(report):
    tasks = []
    for task in report.get("tasks") or []:
        if not isinstance(task, dict):
            continue
        label = task.get("label") or task.get("id") or task.get("task")
        if not isinstance(label, str):
            continue
        metrics = measurements(task, "metrics")
        # Simulation reports record success_rate directly on each task.
        if type(task.get("success_rate")) in (int, float) and 0 <= task["success_rate"] <= 1:
            metrics["success_rate"] = task["success_rate"]
        tasks.append(dict(label=label, metrics=metrics, base_metrics=measurements(task, "base_metrics"), **{k: count(task.get(k)) for k in
            ("successes", "episodes", "samples", "errors", "planned_episodes")}))
    return tasks


def overview(root, models, include=None):
    runs = Path(root) / "var/dozo/vla/runs"
    bases = {m["foundation_id"]: m["id"] for m in models if m.get("foundation_id")}
    suites = vla_runs.catalog()[0]["suites"]
    jobs = {}
    for folder in runs.glob("vla-*"):
        if not vla_runs.RUN_ID.fullmatch(folder.name) or (include and not include(folder.name)) or not plain_directory(folder):
            continue
        try:
            job, _ = document(folder / "job.json")
            if (job.get("id") != folder.name or any(job.get(k) is not None and not isinstance(job[k], str)
                    for k in ("kind", "state", "model_id", "parent_id", "suite", "label", "error"))
                    or any(job.get(k) is not None and (type(job[k]) not in (int, float) or not math.isfinite(job[k]))
                           for k in ("created_at", "updated_at"))):
                continue
            # The supervisor detects a lost worker lease on read, including after host restart.
            if job.get("state") in vla_runs.ACTIVE:
                job = vla_runs.record(folder)
            jobs[folder.name] = job
        except READ_ERRORS:
            continue
    checkpoints = [checkpoint_card(runs / key, job, bases, suites) for key, job in jobs.items()
                   if job.get("kind") in ("finetune", "foundation") and job.get("state") == "completed"]
    results, attempts = [], []
    for key, job in jobs.items():
        parent = jobs.get(job.get("parent_id"))
        if job.get("kind") != "benchmark" or not parent or parent.get("kind") not in ("foundation", "finetune"):
            continue
        base = dict(run_id=key, checkpoint=parent["id"], suite=job.get("suite"), at=job.get("updated_at"))
        if job.get("state") != "completed":
            attempts.append(dict(**base, state=job.get("state"), reason=job.get("error")))
            continue
        try:
            report, report_sha = document(runs / key / "benchmark.json")
            if report.get("suite", base["suite"]) != base["suite"]:
                raise IntegrityError("The benchmark report identifies another suite.")
            kind = {"simulation": "simulation", "native": "simulation", "offline": "offline"}.get(report.get("kind"))
            if not kind:
                raise ValueError("The benchmark report has no recognized evaluator.")
            continuous = kind == "offline" and report.get("headline_metric") == "translation_rmse"
            metric = "translation_rmse" if continuous else "success_rate" if kind == "simulation" else "token_accuracy"
            metrics = measurements(report, "metrics")
            rate = metrics.get(metric)
            if rate is None or rate < 0 or (not continuous and rate > 1):
                raise ValueError("The evaluator did not record a finite headline score.")
            group, reason = protocol_identity(runs / key, job, parent, report, report_sha)
            results.append(dict(**base, suite_kind=kind, metric=metric, value=rate if continuous else rate * 100, metrics=metrics,
                                unit="controller units" if continuous else "%", higher_is_better=not continuous,
                                tasks=task_scores(report), base_metrics=measurements(report, "base_metrics"), protocol_id=group,
                                comparable=group is not None, reason=reason,
                                **{k: count(report.get(k)) for k in ("planned_episodes", "episodes", "successes", "samples", "errors")},
                                evidence_url=f"/api/training/vla/runs/{key}/files/benchmark" if job.get("artifact_digest") else None))
        except READ_ERRORS as exc:
            attempts.append(dict(**base, state="unverified", reason=str(exc) if isinstance(exc, (IntegrityError, ValueError)) else "The native report could not be verified."))
    for rows in (results, attempts):
        rows.sort(key=lambda r: (r["at"] or 0, r["run_id"]), reverse=True)
    checkpoints.sort(key=lambda c: (c["created_at"] or 0, c["id"]), reverse=True)
    return dict(lab=results, checkpoints=checkpoints, lab_suites=suites, lab_attempts=attempts)
