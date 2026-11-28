"""Checkpoint eligibility and immutable lineage for authored-scene policy rollouts."""

from dozo.data.integrity import IntegrityError
from dozo.robot_learning.registry import methods, policy_spec
from dozo.core.research_config import ConfigChanged
from dozo.training import vla_runs

from .action_schema import ACTION_SCHEMA
from .tasks import recorded_task


def eligibility(row):
    reason = None
    if row.get("kind") != "adapter" or not row.get("scene_input"):
        reason = "Requires a policy trained on Scene Studio world-frame actions."
    elif (
        row.get("state") != "completed"
        or row["card"].get("trashed")
        or row["card"].get("purged")
    ):
        reason = "Requires a completed, active checkpoint."
    elif not row.get("files") or any(file["bytes"] is None for file in row["files"]):
        reason = "The weight package is incomplete."
    else:
        spec = methods().get(row.get("policy_id", "openvla"))
        if not spec or "decide" not in spec["capabilities"]:
            reason = "The registered policy cannot run scene inference."
    return {
        "compatible": reason is None,
        "reason": reason,
        "action_schema": ACTION_SCHEMA if not reason else None,
    }


def pin(root, identity, expected):
    """Caller owns vla_guard while publishing the job dependency."""
    folder = vla_runs.run_path(root, identity)
    job = vla_runs.checkpoint(folder)
    if expected != job["artifact_digest"]:
        raise ConfigChanged("The selected checkpoint changed. Reload the model list.")
    config = vla_runs.snapshot(folder, job)
    spec = policy_spec(config, "decide")
    source = config.get("scene_input")
    if (
        not source
        or config.get("input") != "scene_demonstrations"
        or source != job.get("scene_input")
    ):
        raise ValueError(
            "Choose a policy checkpoint trained on Scene Studio demonstrations."
        )
    path = folder / "inputs" / "demonstrations.json"
    if (
        path.is_symlink()
        or not path.resolve().is_relative_to(folder.resolve())
        or vla_runs.file_digest(path) != source["manifest_sha256"]
    ):
        raise IntegrityError("The training demonstration manifest changed.")
    manifest = vla_runs.read(path)
    stats = vla_runs.read(folder / "checkpoint" / "normalization.json")
    task = recorded_task(manifest)
    if (
        source.get("task_id", task.id) != task.id
        or stats.get("action_schema") != ACTION_SCHEMA
        or manifest.get("action_schema") != ACTION_SCHEMA
        or manifest.get("scene_id") != source["scene_id"]
        or manifest.get("scene_revision") != source["scene_revision"]
    ):
        raise IntegrityError(
            "Incompatible task instruction or checkpoint action coordinates."
        )
    return {
        "id": identity,
        "digest": expected,
        "instruction": task.instruction,
        "task_id": task.id,
        "source": source,
        "base_revision": config["base_revision"],
        "robot_policy": spec,
        "action_schema": ACTION_SCHEMA,
    }


def dependencies(root, include=None, *, project=None):
    base = root / "var/dozo/scenes/runs"
    result = {}
    for job_path in base.glob("scene-run-*/job.json"):
        if include is not None and not include(job_path.parent.name):
            continue
        if job_path.is_symlink() or job_path.parent.is_symlink():
            raise IntegrityError("Invalid scene-run dependency path.")
        def dependency():
            job = vla_runs.read(job_path)
            return [job["checkpoint_id"], job["id"]] if job.get("mode") == "policy" else None

        if project is None:
            pair = dependency()
        else:
            from dozo.training import registry_index
            pair = project("scene-dependency", job_path.parent.name, registry_index.stamp(job_path), dependency)
        if pair:
            result[pair[0]] = pair[1]
    return result
