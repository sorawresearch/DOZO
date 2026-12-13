"""GPU fine-tune and evaluation runs. The web service and CLI worker share this registry.

The folder is the run identity. job.json stores the last atomic state transition,
config.json is pinned at admission, and the worker inherits the owner and device leases.
The CPU queue and GPU simulator remain independent consumers of their own protocols.

A run lives in ``var/dozo/vla/runs/vla-<32 hex>``. Its kind is ``finetune`` (a policy training run),
``foundation`` (a native foundation-model stage) or ``benchmark`` (an evaluation of a completed
checkpoint). State moves from ``starting`` to ``running`` and ends ``completed``, ``failed`` or
``cancelled``; a reader reports ``interrupted`` for an active run whose worker no longer holds
``owner.lock``. The catalog seen at launch is pinned under ``var/dozo/config/vla/<revision>.json``
and a completed run seals its outputs in ``artifacts.json``. Times are seconds since the epoch.

Callers: ``web/research_api.py`` serves ``/api/training/vla`` and ``/api/training/vla/runs/...`` (the
Training page's runs and evaluations); the gateway's resource scope authorizes each run ID and passes
``include`` to filter lists to the workspace, so this module applies no workspace rule of its own beyond
binding launch inputs to ``workspace``. The checkpoint catalog, Compute's Jobs list, notifications,
the model arena, scene policy inference and world transfer read runs through it. Run as a module,
it is the detached worker that executes one admitted run (see ``execute``).
"""
import argparse
import errno
from contextlib import ExitStack
from functools import lru_cache
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import selectors
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
import uuid

from dozo.robot_learning import registry as learning
from dozo.core.records import write_json as write
from dozo.data.integrity import IntegrityError
from dozo.data.native import open_native
from dozo.core.child_process import signal_child_group
from dozo.training import gpu_devices, registry_index
from dozo.robot_learning.training.publisher import registry as foundation
from dozo.core.research_config import ConfigChanged, ConfigError, recorded_settings
from dozo.simulation.protocols import digest

from dozo.core.paths import CONFIG_DIR as CONFIG, PACKAGE_ROOT as PACKAGE
RUN_ID = re.compile(r"vla-[a-f0-9]{32}")
ACTIVE = {"starting", "running"}
# Public artifact names, as used in /files/<name> links, mapped to their file in the run folder.
FILES = {"configuration": "config.json", "metrics": "metrics.jsonl", "report": "report.json",
         "benchmark": "benchmark.json", "episodes": "episodes.jsonl", "actions": "actions.jsonl",
         "predictions": "predictions.jsonl", "dataset": "dataset.json", "normalization": "normalization.json",
         "training-log": "native.log", "baseline": "baseline.json", "profile": "profile.json", "manifest": "artifacts.json"}
# The module the worker runs for each run kind.
MODULE = {"foundation": "dozo.robot_learning.training.publisher.runner", "finetune": "dozo.robot_learning.training.finetune", "benchmark": "dozo.robot_learning.evaluation.robot_benchmark"}


def read(path):
    """Parse a JSON file. Raises OSError or ValueError when it is missing or malformed."""
    return json.loads(path.read_bytes())


def file_digest(path):
    """The hex SHA-256 of a file, read in 1 MiB blocks."""
    with path.open("rb") as stream:
        h = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
        return h.hexdigest()


def catalog(source=CONFIG):
    """The revision covers each selectable protocol, including the evaluator.

    Reads ``research/vla-monitor.json`` and the files it names under ``source``, plus the simulation GPU
    index, the robot-learning extensions and the published foundation models. Returns
    ``(profile, configs, revision)``: ``profile`` is the public catalog (recipes, suites, metrics,
    execution limits in seconds), ``configs`` maps each recipe, foundation stage and suite ID to its full
    protocol, and ``revision`` is the digest of both, which a client sends back as ``X-Dozo-VLA-Config``.
    Raises ConfigError when any file is missing or inconsistent.
    """
    try:
        profile = read(source / "research/vla-monitor.json")
        profile["gpu_index"] = read(source / "simulation/workbench.json")["execution"]["gpu_index"]
        limits = profile["execution"]
        if (set(limits) != {"default_wall_time_s", "max_wall_time_s", "inventory_cache_s"}
                or any(type(n) is not int for n in limits.values())
                or not 1 <= limits["inventory_cache_s"] <= 60
                or not 1 <= limits["default_wall_time_s"] <= limits["max_wall_time_s"]):
            raise ValueError("Invalid VLA execution deadlines")
        configs = {}
        methods, extensions = learning.catalog(source)
        profile["recipes"].extend(recipe for recipe, _ in extensions.values())
        for item in profile["recipes"]:
            if item["id"] in configs:
                raise ValueError("Duplicate VLA recipe ID")
            protocol = extensions[item["id"]][1] if item["id"] in extensions else read(source / item["config"])
            if item.get("input") == "scene_demonstrations":
                # Share model identity and optimizer defaults. LIBERO paths, episode IDs
                # and hashes belong exclusively to the LIBERO embodiment.
                for field in ("dataset_root", "dataset_sha256", "dataset_revision", "train_episodes", "validation_episodes"):
                    protocol.pop(field, None)
                if item.get("scene_profile"):
                    protocol.update(read(source / item["scene_profile"]))
                if protocol.get("input") != item["input"]:
                    raise ValueError("Inconsistent scene recipe input")
            policy_id = item.get("policy_id", "openvla")
            if policy_id not in methods:
                raise ValueError(f"Unknown robot policy in training recipe: {policy_id}")
            spec = methods[policy_id]
            if spec["interface"] != learning.RGB_POLICY or "finetune" not in spec["capabilities"]:
                raise ValueError(f"No managed RGB trainer for {policy_id}")
            if policy_id != "openvla" and (protocol.get("input") != "scene_demonstrations" or not protocol.get("base_revision")):
                raise ValueError("External RGB policies require scene demonstrations and a base revision")
            configs[item["id"]] = {**protocol, "robot_policy": spec}
        foundation_models = foundation.models(source)
        profile["foundation_models"] = [foundation.public_model(m) for m in foundation_models.values()]
        for model in foundation_models.values():
            for stage in model["stages"]:
                key = model["id"] + "." + stage
                if key in configs:
                    raise ValueError("Duplicate foundation recipe")
                configs[key] = {"model": model, "stage": stage, "home": read(source / "research/foundation-runtime.json")["home"]}
        suites = []
        for filename in profile["suites"]:
            suite = read(source / filename)
            identifier = suite["suite"]
            if identifier in configs or suite["kind"] not in ("offline", "simulation"):
                raise ValueError("Duplicate or unknown evaluation protocol")
            configs[identifier] = suite
            suites.append(dict(id=identifier, **{k: suite[k] for k in ("label", "description", "kind", "input", "foundation_model", "headline_metric", "eligible_training_dataset_sha256") if k in suite}))
        profile["suites"] = suites
        if profile["schema_version"] != 1 or not configs:
            raise ValueError("Unsupported VLA monitor catalog")
        return profile, configs, digest([profile, configs])
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ConfigError(f"VLA configuration unavailable: {exc}") from exc


def pin_catalog(root, profile, configs, revision):
    """A content-addressed copy also preserves the metric definitions seen at launch.

    Writes ``[profile, configs]`` once under ``var/dozo/config/vla/<revision>.json`` and returns its path.
    Raises IntegrityError when an existing copy does not hash to ``revision``.
    """
    path = root / "var/dozo/config/vla" / (revision + ".json")
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        write(path, [profile, configs])
    if digest(read(path)) != revision:
        raise IntegrityError("Published VLA catalog differs from its revision")
    return path


def recorded_catalog(folder, job):
    """The catalog pinned when the run was admitted: ``(path, profile)``.

    Verifies the catalog file against its revision and the run's protocol (with its foundation dataset
    binding, parameters and scene input) against ``config_digest``. Raises IntegrityError when either
    check fails or the pinned file is missing or a symbolic link.
    """
    revision = job["config_revision"]
    if not re.fullmatch(r"[a-f0-9]{64}", revision):
        raise IntegrityError("Invalid VLA catalog revision")
    path = folder.parents[2] / "config/vla" / (revision + ".json")
    if not path.is_file() or path.is_symlink():
        raise IntegrityError("The pinned VLA catalog is missing")
    content = read(path)
    key = job["recipe"] or job["suite"]
    protocol = content[1][key]
    if job.get("kind") == "foundation":
        binding = read(folder / "config.json")["binding"]
        if digest(binding) != job["binding_digest"]:
            raise IntegrityError("The recorded workspace dataset binding has changed")
        protocol = {**protocol, "binding": binding}
        if job.get("parameters"):
            protocol["parameters"] = job["parameters"]
    if job.get("scene_input"):
        protocol = {**protocol, "scene_input": job["scene_input"]}
    if digest(content) != revision or digest(protocol) != job["config_digest"]:
        raise IntegrityError("VLA protocol or catalog revision failed verification")
    return path, content[0]


@lru_cache(maxsize=32)
def _installed_policy(python, distribution, version, key, interval):
    """True when ``python`` can load the external policy entry point within 5 s.

    ``interval`` is only part of the cache key: callers pass the current inventory-cache window, so a
    result is reused for at most ``inventory_cache_s`` seconds.
    """
    # Query metadata in the selected worker interpreter; the gateway does not load the ML runtime.
    probe = ("from dozo.robot_learning.registry import external_entry; import sys; "
             "external_entry(dict(zip(('distribution', 'version', 'id'), sys.argv[1:])))")
    try:
        return subprocess.run([python, "-c", probe, distribution, version, key], cwd=PACKAGE,
                              env={**os.environ, "PYTHONPATH": str(PACKAGE)}, timeout=5,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


# Readiness codes and the only operator messages a gateway reply may carry for them, in display order.
_READINESS_ISSUES = {
    "gpu_undetected": "No CUDA GPU detected on the Simulation Computer.",
    "gpu_busy": "All CUDA GPUs are busy or reserved. Wait for a free GPU.",
    "interpreter": "Training interpreter missing or not executable.",
    "trainer": "OpenVLA trainer missing.",
    "weights_manifest": "OpenVLA base weight manifest missing.",
    "libero_demos": "One or more configured LIBERO demonstrations are missing.",
    "runtime": "No policy runtime is ready. Check the recipe catalog.",
}


def unavailable(issues):
    """Only publish known conditions. Worker paths and probe output stay on the Simulation Computer.

    Returns ``{"ready": False, "issues", "messages", "message"}`` for the known codes in ``issues``, or the
    generic ``runtime`` code when none is known. The resource scope also uses it to redact readiness.
    """
    codes =[code for code in _READINESS_ISSUES if code in issues] or ["runtime"]
    messages = [_READINESS_ISSUES[code] for code in codes]
    return {"ready": False, "issues": codes, "messages": messages, "message": " ".join(messages)}


def readiness(profile, config):
    """Whether a recipe's trainer can run on the Simulation Computer: ``{"ready", "message", ...}``.

    Checks the training interpreter, and for OpenVLA the trainer, base weight manifest and (for LIBERO
    recipes) the configured demonstrations; an external policy is probed in the worker interpreter.
    """
    spec = learning.policy_spec(config, "finetune")
    interpreter = Path(profile["python"])
    issues = []
    if not interpreter.is_file() or not os.access(interpreter, os.X_OK):
        issues.append("interpreter")
    if spec["id"] == "openvla":
        if not (PACKAGE / "dozo/robot_learning/policies/vla/openvla/openvla_finetune.py").is_file():
            issues.append("trainer")
        if not (Path(config["checkpoint"]) / "dozo-source.json").is_file():
            issues.append("weights_manifest")
        if config.get("input") != "scene_demonstrations":
            root = Path(config["dataset_root"])
            if not all((root / (task + "_demo.hdf5")).is_file() for task in config["tasks"]):
                issues.append("libero_demos")
        return unavailable(issues) if issues else {"ready": True, "message": "OpenVLA runtime files are present."}
    if issues:
        return unavailable(issues)
    if "distribution" in spec:
        ready = _installed_policy(profile["python"], spec["distribution"], spec["version"], spec["id"],
                                  int(time.monotonic() // profile["execution"]["inventory_cache_s"]))
        return {"ready": ready, "message": "Policy runtime installed" if ready else
                f"Install {spec['distribution']}=={spec['version']} in the selected training interpreter"}
    return {"ready": True, "message": "Bundled policy trainer available"}


def run_path(root, identity):
    """The folder of run ``identity``, which need not exist.

    Raises KeyError for a value that is not a run ID and IntegrityError when the folder is a symbolic link.
    Applies no workspace rule.
    """
    if not isinstance(identity, str) or not RUN_ID.fullmatch(identity):
        raise KeyError("Unknown VLA run")
    folder = root / "var/dozo/vla/runs" / identity
    if folder.is_symlink():
        raise IntegrityError("Invalid VLA run directory")
    return folder


def locked(file):
    """True when another process holds an exclusive lock on ``file``.

    Otherwise the probe itself takes the lock, which lasts until the caller closes the file.
    """
    try:
        fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True


def record(folder, *, historical=False):
    """The run's ``job.json`` as readers see it, without writing anything back.

    An active run whose worker no longer holds ``owner.lock`` reads as ``interrupted``. A run with a
    checkpoint gains its ``checkpoint_card`` and ``has_checkpoint`` turns false while it is in the trash;
    ``cancel_requested`` says whether an operator asked an active run to stop. With ``historical`` (a
    registry warm-up) an active run or a checkpoint with a pending purge returns None and no lock or
    purge recovery is attempted. Raises KeyError when there is no record and IntegrityError when it names
    another run.
    """
    path = folder / "job.json"
    if not path.is_file():
        raise KeyError("Unknown VLA run")
    item = read(path)
    if item["id"] != folder.name:
        raise IntegrityError("VLA run identity differs from the stored job")
    if item["state"] in ACTIVE:
        if historical:
            return None
        with (folder / "owner.lock").open("a") as lease:
            if not locked(lease):
                # Check again after acquiring the lease: the worker may just have finished.
                item = read(path)
                if item["state"] in ACTIVE:
                    item.update(state="interrupted", error="The worker stopped before finalizing this run.")
    if item.get("kind") == "foundation" and "dataset_sha256" not in item and item.get("artifact_digest"):
        # Older jobs only kept dataset identity in the sealed launch configuration.
        try:
            item["dataset_sha256"] = snapshot(folder, item)["binding"]["digest"]
        except (OSError, KeyError, ValueError, IntegrityError):
            item["dataset_sha256"] = None
    if item["has_checkpoint"]:
        from .checkpoints import _vla_card_raw, vla_card
        item["checkpoint_card"] = _vla_card_raw(folder) if historical else vla_card(folder)
        if historical and item["checkpoint_card"].get("purge_pending"):
            return None
        item["has_checkpoint"] = not item["checkpoint_card"]["trashed"]
    item["cancel_requested"] = (folder / "cancel.requested").exists() and item["state"] in ACTIVE
    return item


def benchmark_suites(job, suites):
    """IDs of the evaluation suites that can evaluate this run's checkpoint.

    A foundation-model suite needs a completed fine-tune of that model on its eligible dataset; any other
    suite needs an OpenVLA fine-tune whose input (scene demonstrations or LIBERO) matches the suite's.
    """
    available = []
    for suite in suites:
        if suite.get("foundation_model"):
            if (job.get("kind") == "foundation" and job.get("model_id") == suite["foundation_model"]
                    and job.get("stage") == "finetune" and job.get("dataset_sha256") == suite["eligible_training_dataset_sha256"]):
                available.append(suite["id"])
        elif job.get("kind") == "finetune" and job.get("policy_id", "openvla") == "openvla" and bool(job.get("scene_input")) == (suite.get("input") == "scene_demonstrations"):
            available.append(suite["id"])
    return available


def listed_run(folder, project, *, historical=False):
    """One run's record through the registry index ``project``, or None when the folder is not a run.

    The cached projection is keyed by the stamps of ``job.json``, the checkpoint card and ``config.json``;
    only ended, non-interrupted records are cached.
    """
    if not RUN_ID.fullmatch(folder.name) or folder.is_symlink():
        return None
    job = registry_index.stamp(folder / "job.json")
    if job is None:
        return None
    revision = (job, registry_index.stamp(folder / "checkpoint-card.json"), registry_index.stamp(folder / "config.json"))
    return project("run", folder.name, revision, lambda: record(folder, historical=historical),
                   # Active records require the live worker lease and cancellation marker.
                   lambda value: value is not None and value["state"] not in ACTIVE and value["state"] != "interrupted")


def newest_first(job):
    """Sort key for "latest attempt", shared by the registry and the checkpoint catalog.

    Equal creation times prefer a record that names the exact parent weights, then the run ID,
    so every reader picks the same record whatever order the file system lists folders in.
    """
    return job["created_at"], bool(job.get("parent_artifact_digest")), job["id"]


def listed_runs(root, project, include=None):
    """Every readable run, newest first (see ``newest_first``).

    ``include(run_id)`` is the workspace filter from the resource scope; an evaluation is listed only when
    its parent checkpoint's run is visible too. None lists every run.
    """
    runs = []
    for folder in (root / "var/dozo/vla/runs").glob("vla-*"):
        if include and not include(folder.name):
            continue
        item = listed_run(folder, project)
        if item is not None and (not include or item.get("kind") != "benchmark" or include(item.get("parent_id"))):
            runs.append(item)
    return sorted(runs, key=newest_first, reverse=True)


def _notice_receipt(folder):
    """The few fields a training notification needs, read without following links. Raises IntegrityError if malformed."""
    with open_native(folder / "job.json") as stream:
        item = json.load(stream)
    if not isinstance(item, dict) or item.get("id") != folder.name or not isinstance(item.get("state"), str):
        raise IntegrityError("Invalid training notice receipt")
    if item.get("kind") == "benchmark" and not RUN_ID.fullmatch(str(item.get("parent_id"))):
        raise IntegrityError("Invalid benchmark parent in training notice")
    return {k: item.get(k) for k in ("id", "kind", "parent_id", "state", "label", "has_checkpoint", "suite")}


class NoticeRegistry:
    """Keep compact notification receipts for one server. A terminal run has no new training events.

    The gateway keeps one instance per server for ``GET /api/training/vla?view=notices``.
    """
    def __init__(self):
        self.lock = threading.Lock()
        self.rows = {}
        self.pending = set()
        self.directory_stamp = None
        self.reconcile_at = 0

    def read(self, root, include, reconcile_seconds):
        """Return ``{"runs": [receipt, ...]}`` for the runs ``include`` allows.

        Folders are rescanned when the runs directory changes, and every receipt is reread each
        ``reconcile_seconds``; between scans only new or still-active runs are reread. An active run whose
        worker lease is free is reported as ``interrupted``. Damaged receipts are left out until a
        reconcile pass finds them repaired.
        """
        base = root / "var/dozo/vla/runs"
        with self.lock:
            now = time.monotonic()
            stamp = registry_index.stamp(base)
            reconcile = now >= self.reconcile_at
            if reconcile or stamp != self.directory_stamp:
                names = {p.name for p in base.glob("vla-*") if RUN_ID.fullmatch(p.name) and not p.is_symlink()}
                self.rows = {k: row for k, row in self.rows.items() if k in names}
                self.pending.intersection_update(names)
                self.pending.update(names if reconcile else names - self.rows.keys())
                self.directory_stamp = stamp
                if reconcile:
                    self.reconcile_at = now + reconcile_seconds
            for key in self.pending.copy():
                try:
                    folder = run_path(root, key)
                    row = _notice_receipt(folder)
                    # A lease can be acquired just after the initial job is published.
                    recheck = row["state"] in ACTIVE
                    if recheck:
                        # The producer owns this lease for the complete run. Never create a lease just to poll.
                        try:
                            with open_native(folder / "owner.lock") as owner:
                                held = locked(owner)
                        except FileNotFoundError:
                            held = False
                        if not held:
                            row = _notice_receipt(folder)
                            recheck = row["state"] in ACTIVE
                            if recheck:
                                row["state"] = "interrupted"
                except FileNotFoundError:
                    self.rows.pop(key, None)
                    continue  # A launch reserves the directory before publishing its first job receipt.
                except (OSError, ValueError, IntegrityError):
                    # Isolate damaged receipts. The next reconciliation retries repaired records.
                    self.rows.pop(key, None)
                    self.pending.discard(key)
                    continue
                if not recheck:
                    self.pending.discard(key)
                self.rows[key] = row
            return {"runs": [row for key, row in self.rows.items()
                             if not include or (include(key) and (row["kind"] != "benchmark" or include(row["parent_id"])))]}


def registry_view(root, include=None):
    """Runs, suites and metric definitions for ``GET /api/training/vla?view=registry``, filtered by ``include``."""
    with registry_index.open_index(root) as project:
        profile = catalog()[0]
        return {"runs": listed_runs(root, project, include), "suites": profile["suites"], "metrics": profile["metrics"]}


def overview(root, operator, gpu_status=None, *, include=None):
    """The Training page's VLA view for ``GET /api/training/vla``.

    Returns the catalog revision, public recipes (each with its policy, multi-GPU support and readiness)
    and suites, foundation models, metric definitions, execution limits with the available GPUs, an
    overall ``readiness`` and the runs ``include`` allows. ``operator`` tells the workbench whether the
    caller may edit. ``gpu_status`` is accepted for the handler's signature and not read here.
    """
    profile, configs, rev = catalog()
    with registry_index.open_index(root) as project:
        runs = listed_runs(root, project, include)
    public = {key: [{k: v for k, v in item.items() if k not in ("config", "scene_profile")} for item in profile[key]]
              for key in ("recipes", "suites")}
    for recipe in public["recipes"]:
        protocol = configs[recipe["id"]]
        spec = learning.policy_spec(protocol, "finetune")
        recipe.update(policy_id=spec["id"], multi_gpu="multi_gpu" in spec["capabilities"],
                      readiness=readiness(profile, protocol))
    checks = [recipe["readiness"] for recipe in public["recipes"]]
    status = next((check for check in checks if check["ready"]), None)
    devices = gpu_devices.available(root, gpu_devices.inventory())
    issues = []
    if not any(d["ready"] for d in devices):
        issues.append("gpu_busy" if devices else "gpu_undetected")
    if status is None:
        # A LIBERO-only prerequisite must never become a scene or world blocker.
        blockers = [set(check.get("issues", ())) for check in checks]
        common = set.intersection(*blockers) if blockers else set()
        issues.extend(common or ["runtime"])
    if issues:
        status = unavailable(issues)
    return dict(operator=operator, revision=rev, foundation_models=profile.get("foundation_models", []), metrics=profile["metrics"], **public,
                execution={**profile["execution"], "default_gpu_index": profile["gpu_index"], "devices": devices,
                           "ddp_available": len(devices) > 1 and gpu_devices.supports_ddp(profile["python"])},
                readiness=status,
                runs=runs)


def snapshot(folder, job):
    """The run's pinned ``config.json``; raises IntegrityError when it no longer matches ``config_digest``."""
    config = read(folder / "config.json")
    if digest(config) != job["config_digest"]:
        raise IntegrityError("VLA run configuration failed its digest check")
    return config


def inventory(folder):
    """Hash finalized artifacts once; compare checkpoint bytes before each reuse.

    Returns ``{relative POSIX path: sha256}`` for the known output files and every regular file under
    ``checkpoint/`` and ``replays/``, skipping links and anything that resolves outside the run folder.
    """
    candidates =[folder / name for name in FILES.values() if name != "artifacts.json"]
    for name in ("checkpoint", "replays"):
        candidates.extend((folder / name).rglob("*"))
    return {p.relative_to(folder).as_posix(): file_digest(p) for p in sorted(candidates)
            if p.is_file() and not p.is_symlink() and p.resolve().is_relative_to(folder.resolve())}


def artifact_manifest(folder, job):
    """The sealed ``artifacts.json``; raises IntegrityError when it no longer matches ``artifact_digest``."""
    manifest = read(folder / "artifacts.json")
    if digest(manifest) != job.get("artifact_digest"):
        raise IntegrityError("VLA artifact inventory failed its digest check")
    return manifest


def checkpoint(folder, expected=None, *, foundation_model=None, verify_weights=True):
    """Validate the parent metadata at admission and hash native weights before consumption.

    ``folder`` is a completed training run whose checkpoint an evaluation or scene policy will load.
    ``expected`` is the artifact digest the consumer recorded at admission; it also allows a checkpoint
    that was trashed after admission. ``foundation_model`` requires a native π0.5 fine-tune instead of a
    policy fine-tune. ``verify_weights`` False skips rehashing the weight files (admission does this on
    the HTTP thread; the worker verifies them fully). Returns the run record. Raises ValueError for a run
    that cannot serve as a parent and IntegrityError when the lineage or any sealed file differs.
    """
    job = record(folder)
    if foundation_model is not None:
        if (foundation_model != "pi05" or job["kind"] != "foundation" or job.get("model_id") != foundation_model
                or job.get("stage") != "finetune" or job["state"] != "completed" or "checkpoint_card" not in job):
            raise ValueError("This evaluator requires a completed native π0.5 fine-tuning checkpoint.")
    elif job["kind"] != "finetune" or job["state"] != "completed" or "checkpoint_card" not in job:
        raise ValueError("Select a completed policy fine-tune with a saved checkpoint")
    if job["checkpoint_card"].get("purged"):
        raise ValueError("This checkpoint was permanently deleted")
    if expected is None and not job["has_checkpoint"]:
        raise ValueError("Restore this checkpoint before launching a benchmark")
    manifest = artifact_manifest(folder, job)
    if expected is not None and expected != job["artifact_digest"]:
        raise IntegrityError("Parent checkpoint lineage changed")
    if foundation_model:
        sealed = {name for name in manifest if name.startswith("checkpoint/")}
        package = folder / "checkpoint"
        files = list(package.rglob("*"))
        if (package.is_symlink() or any(path.is_symlink() for path in files) or
                {p.relative_to(folder).as_posix() for p in files if p.is_file()} != sealed or
                not any(name.startswith("checkpoint/checkpoints/pi05_libero/run/") and "/params/" in name for name in sealed)):
            raise IntegrityError("The native π0.5 checkpoint package differs from its inventory.")
    if not foundation_model:
        pin = snapshot(folder, job) if job.get("policy_id", "openvla") != "openvla" else {}
        weight = pin.get("robot_policy", {}).get("checkpoint_file", "adapter_model.safetensors")
        if job.get("policy_id", "openvla") != "openvla":
            package = folder / "checkpoint"
            files = list(package.rglob("*"))
            if (package.is_symlink() or any(path.is_symlink() for path in files)
                    or {path.relative_to(folder).as_posix() for path in files if path.is_file()}
                    != {name for name in manifest if name.startswith("checkpoint/")}):
                raise IntegrityError("The policy checkpoint differs from its sealed inventory")
        if "checkpoint/" + weight not in manifest:
            raise IntegrityError("Checkpoint weights are missing from the inventory")
    for name, sha in manifest.items():
        if name.startswith("checkpoint/") or name in ("config.json", "profile.json", "dataset.json", "report.json"):
            path = folder / name
            if not path.is_file() or path.is_symlink() or (
                    (verify_weights or not name.startswith("checkpoint/")) and file_digest(path) != sha):
                raise IntegrityError(f"Parent artifact failed verification: {name}")
    return job


def resource(folder, job, name, *, verify=True):
    """The path of a downloadable artifact of the run, for ``/api/training/vla/runs/<id>/files/<name>``.

    ``name`` is a key of FILES, ``catalog``, a sealed ``checkpoint/...`` file or ``replays/<name>.mp4``.
    For a completed run the file must be in the sealed manifest and, with ``verify``, still match its
    digest. Raises KeyError for an unknown or unavailable name and IntegrityError for a changed file.
    """
    if name == "catalog":
        return recorded_catalog(folder, job)[0]
    if name in FILES:
        filename = FILES[name]
    elif (job["has_checkpoint"] and name.startswith("checkpoint/") and
          name in artifact_manifest(folder, job) and all(p not in ("", ".", "..") for p in name.split("/"))):
        filename = name
    elif re.fullmatch(r"replays/[A-Za-z0-9_.-]+\.mp4", name):
        filename = name
    else:
        raise KeyError("Unknown VLA artifact")
    path = folder / filename
    if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(folder.resolve()):
        raise KeyError("Unavailable VLA artifact")
    if name == "configuration":
        snapshot(folder, job)
    if job["state"] == "completed":
        manifest = artifact_manifest(folder, job)
        if name != "manifest" and (filename not in manifest or (verify and file_digest(path) != manifest[filename])):
            raise IntegrityError("VLA artifact failed verification")
    return path


def metric_rows(path, *, finalized=False):
    """Yield the metric rows of a ``metrics.jsonl`` file in order.

    Each row is a JSON object with an integer ``step`` greater than the previous one and only finite
    numbers. Until ``finalized`` an unterminated last line is skipped. Raises IntegrityError for a
    malformed or out-of-order row.
    """
    # jsonl writers flush complete observations. A partial last line may still
    # belong to a running update; sample order is never inferred from the clock.
    def finite(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("Metric values must be finite")
        return number

    previous_step = -1
    with path.open("rb") as stream:
        for line in stream:
            if not finalized and not line.endswith(b"\n"):
                break
            try:
                row = json.loads(line, parse_float=finite, parse_constant=finite)
            except (UnicodeError, ValueError) as exc:
                raise IntegrityError("Invalid JSON in a recorded training metric row") from exc
            if not isinstance(row, dict):
                raise IntegrityError("Training metric rows must be JSON objects")
            step = row.get("step")
            if type(step) is not int or step <= previous_step:
                raise IntegrityError("Invalid or unordered training metric row")
            previous_step = step
            yield row


def metric_history(path, *, finalized=False):
    """All rows ``metric_rows`` yields, as a list."""
    return list(metric_rows(path, finalized=finalized))


def live_frame_url(job, protocol, report):
    """Identify one observation of the currently running native trial.

    Returns the ``live-frame`` URL naming the task, initial state, step and frame SHA-256 that the running
    LIBERO-spatial evaluation's report points at, or None when any field is missing or outside the pinned
    protocol. The HTTP handler serves a frame only when its path equals this URL, so a superseded frame
    is never served.
    """
    if (job["state"] != "running" or job["kind"] != "benchmark" or not report or
            protocol.get("native_suite") != "libero_spatial" or protocol.get("kind") != "simulation" or
            job["suite"] != protocol["suite"] or report.get("suite") != job["suite"] or
            report.get("kind") != "simulation" or report.get("status") != "running"):
        return None
    episode = report.get("active_episode") or {}
    task, initial, step = (episode.get(k) for k in ("task_id", "initial_state", "step"))
    sha = episode.get("frame_sha256")
    if (not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha) or
            not isinstance(task, str) or not re.fullmatch(r"[a-zA-Z0-9_]+", task) or
            not any(t["id"] == task for t in protocol["tasks"]) or
            type(initial) is not int or initial not in protocol["initial_states"] or
            type(step) is not int or not 0 <= step <= protocol["max_steps"]):
        return None
    return f"/api/training/vla/runs/{job['id']}/live-frame/{task}/{initial}/{step}/{sha}.png"


def _detail_evidence(folder, item, links):
    """Report, benchmark, metric history and definitions, and weight names for ``detail``.

    For a completed run a damaged report or metric file raises IntegrityError; for an active or failed run
    it becomes a warning so the readable part still shows.
    """
    protocol = snapshot(folder, item)
    _, pinned_catalog = recorded_catalog(folder, item)
    payload = {}
    output_warnings = []
    for name in ("report", "benchmark"):
        payload[name] = None
        if name in links:
            try:
                value = read(resource(folder, item, name))
                if not isinstance(value, dict):
                    raise ValueError("expected a JSON object")
                payload[name] = value
            except (ValueError, UnicodeError, OSError) as exc:
                if item["state"] == "completed":
                    raise IntegrityError(f"Invalid saved {name}") from exc
                output_warnings.append(f"The {name} file is incomplete.")
    benchmark = payload["benchmark"]
    if benchmark and benchmark.get("active_episode"):
        if item["state"] not in ACTIVE:
            benchmark.pop("active_episode")
        else:
            url = live_frame_url(item, protocol, benchmark)
            if url:
                benchmark["active_episode"]["frame_url"] = url
    history, metrics_warning = [], None
    if "metrics" in links:
        try:
            history.extend(metric_rows(resource(folder, item, "metrics"), finalized=item["state"] not in ACTIVE))
        except IntegrityError as exc:
            if item["state"] == "completed":
                raise
            # Keep earlier committed observations and the worker error available together.
            metrics_warning = str(exc)
    definitions = (protocol["model"]["stages"][protocol["stage"]].get("metrics", [])
                   if item["kind"] == "foundation" else protocol.get("metrics", pinned_catalog["metrics"]))
    weights = ([key for key in artifact_manifest(folder, item) if key.startswith("checkpoint/")]
               if item.get("artifact_digest") and item["has_checkpoint"] else [])
    return {**payload, "history": history, "metrics_warning": metrics_warning, "output_warnings": output_warnings,
            "metrics": definitions, "weights": weights}


def detail(root, identity):
    """One run for ``GET /api/training/vla/runs/<id>``: the record, its evidence and ``artifact_links``.

    A completed run's evidence is cached in the registry index, keyed by the record and the stamps of its
    source files. Raises KeyError for an unknown run; the gateway has already authorized the run ID.
    """
    folder = run_path(root, identity)
    item = record(folder)
    links = {"catalog": f"/api/training/vla/runs/{identity}/files/catalog"}
    for name, filename in FILES.items():
        if (folder / filename).is_file():
            links[name] = f"/api/training/vla/runs/{identity}/files/{name}"
    if item["state"] == "completed":
        revision = item["config_revision"]
        if not re.fullmatch(r"[a-f0-9]{64}", revision):
            raise IntegrityError("Invalid VLA catalog revision")
        sources = [folder / name for name in ("job.json", "artifacts.json", "config.json", "report.json", "benchmark.json", "metrics.jsonl")]
        sources.append(folder.parents[2] / "config/vla" / (revision + ".json"))
        signature = (digest(item), sorted(links.keys() & {"report", "metrics", "benchmark"}),
                     [registry_index.stamp(path) for path in sources])
        with registry_index.open_index(root) as project:
            evidence = project("detail", identity, signature, lambda: _detail_evidence(folder, item, links))
    else:
        evidence = _detail_evidence(folder, item, links)
    # Older sealed benchmarks published aggregate metrics without per-task rows.
    benchmark = evidence.get("benchmark")
    if benchmark is not None and benchmark.get("tasks") is None:
        benchmark["tasks"] = []
    weights = evidence.pop("weights")
    if item["has_checkpoint"]:
        for name in weights:
            if (folder / name).is_file():
                links[name] = f"/api/training/vla/runs/{identity}/files/{name}"
    for replay in sorted((folder / "replays").glob("*.mp4")):
        if re.fullmatch(r"[A-Za-z0-9_.-]+\.mp4", replay.name) and not replay.is_symlink():
            key = "replays/" + replay.name
            links[key] = f"/api/training/vla/runs/{identity}/files/{key}"
    return {**item, **evidence, "artifact_links": links}


def _require_staging_space(directory, required_bytes):
    """Raise ConfigChanged unless the volume has ``required_bytes`` free and a free file entry."""
    space = os.statvfs(directory)
    available = space.f_bavail * space.f_frsize
    if available < required_bytes or (space.f_files > 0 and space.f_favail == 0):
        raise ConfigChanged(f"Insufficient VLA run storage: the next write needs {required_bytes} bytes "
                            f"and an available file entry ({available} bytes free). Check the run volume and quota.")


def pin_scene_recording(root, run_id, target):
    """Snapshot manifested bytes into the training run before admitting the worker.

    Copies the completed demonstration run's ``demonstrations.json`` and every episode file into
    ``target``, checking each against its recorded SHA-256. Returns the scene input record (scene ID and
    revision, run ID, manifest digest and task ID). Raises ValueError for a run that is not a completed
    demonstration or lacks separate train and validation episodes, and IntegrityError for a missing,
    linked or changed file.
    """
    from dozo.scenes.tasks import recorded_task
    if not isinstance(run_id, str) or not re.fullmatch(r"scene-run-[a-f0-9]{32}", run_id):
        raise ValueError("Select a saved scene demonstration run")
    directory = root / "var/dozo/scenes/runs" / run_id
    if directory.is_symlink() or not (directory / "job.json").is_file():
        raise ValueError("Scene recording is unavailable")
    status = read(directory / "job.json")
    scene_id = status.get("scene_id", "")
    if (status.get("state") != "completed" or status.get("mode") != "demonstrate" or status.get("id") != run_id or
            not re.fullmatch(r"scene-[a-f0-9]{64}", scene_id) or status.get("scene_revision") != scene_id[6:]):
        raise ValueError("Select a completed scene demonstration")
    def copy(name, expected):
        source = directory / name
        dest = target / name
        if (source.is_symlink() or not source.resolve().is_relative_to(directory.resolve()) or
                not source.is_file() or not isinstance(expected, str) or not re.fullmatch(r"[a-f0-9]{64}", expected)):
            raise IntegrityError("Missing or invalid pinned scene input: " + name)
        _require_staging_space(target, source.stat().st_size)
        shutil.copyfile(source, dest)
        if file_digest(dest) != expected:
            raise IntegrityError("Scene input differs from the finalized recording: " + name)
    copy("demonstrations.json", status.get("demonstrations_sha256"))
    manifest = read(target / "demonstrations.json")
    if (manifest.get("scene_id") != scene_id or manifest.get("scene_revision") != scene_id[6:] or
            not isinstance(manifest.get("episodes"), list)):
        raise IntegrityError("Recording belongs to a different scene or action schema")
    task = recorded_task(manifest)
    (target / "episodes").mkdir()
    names, splits = set(), set()
    for item in manifest["episodes"]:
        identity = item.get("id")
        if (not isinstance(identity, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", identity) or identity in names or
                item.get("file") != "episodes/" + identity + ".npz"):
            raise IntegrityError("Invalid or duplicate episode in the scene recording")
        names.add(identity)
        splits.add(item.get("split"))
        copy(item["file"], item.get("sha256"))
    if splits != {"train", "validation"}:
        raise ValueError("Separate training and validation episodes are required")
    return {"scene_id":scene_id, "scene_revision":scene_id[6:], "run_id":run_id,
            "manifest_sha256":status["demonstrations_sha256"], "task_id":task.id}


def launch(root, body, vla_revision, config, gpu_status, *, on_create=None, workspace="legacy", actor=None):
    """Admit a training run or evaluation for ``POST /api/training/vla/runs``. Returns the new record.

    ``body`` names ``kind`` and its recipe or suite, plus its inputs (``parent_id``, ``dataset_id``,
    ``parameters``, one demonstration source), optional ``gpu_indices``, ``wall_time_s`` (whole seconds)
    and ``request_id``. ``vla_revision`` is the catalog revision the operator reviewed and ``config`` the
    research settings; either changing raises ConfigChanged. A repeated ``request_id`` from the same
    workspace and actor with the same request returns the run it admitted. ``on_create`` reserves the
    new run ID's workspace grant before the folder exists. Storage quota errors become ConfigChanged.
    The gateway has checked editor access and every input the body names.
    """
    from dozo.core.submissions import submit
    body = dict(body)
    key = body.pop("request_id", None)
    try:
        return submit(root, "vla-", workspace, actor, key, [body, vla_revision, config.revision],
                      lambda i: run_path(root, i), record,
                      lambda i: _launch(root, body, vla_revision, config, gpu_status, on_create, workspace, i))
    except OSError as error:
        # Filesystem and project quotas can reject writes even with spare blocks on the volume.
        if error.errno in (errno.EDQUOT, errno.ENOSPC):
            raise ConfigChanged("Insufficient VLA run storage. Free space or increase the run volume quota.") from error
        raise


def _launch(root, body, vla_revision, config, gpu_status, on_create, workspace, identity):
    """Validate, pin inputs, reserve GPUs and start the detached worker for one run.

    Order matters: catalog and settings revisions are checked first, then the parent checkpoint (held
    by its guard against purge), runtime readiness and GPU allocation, then scene inputs are staged on
    the run volume. The GPUs are reserved and rechecked, and both revisions checked again, before the
    run folder is created and ``owner.lock`` taken. The worker inherits the GPU and owner leases.
    """
    kind = body.get("kind")
    if kind not in MODULE:
        raise ValueError("Select a registered training or benchmark operation")
    key, group = ("recipe", "recipes") if kind != "benchmark" else ("suite", "suites")
    fields = {"kind", key} | ({"parent_id"} if kind == "benchmark" else set())
    if kind == "foundation":
        fields.add("dataset_id")
        if "parameters" in body:
            fields.add("parameters")
    if kind == "finetune":
        selection = {"scene_run_id", "world_sources", "physical_sources"} & body.keys()
        if len(selection) > 1:
            raise ValueError("Choose one source collection for training.")
        fields.update(selection)
    if set(body) - {"gpu_indices", "wall_time_s"} != fields or not isinstance(body.get(key), str):
        raise ValueError("Choose a registered protocol and compatible checkpoint")
    with ExitStack() as stack:
        (root / "logs").mkdir(parents=True, exist_ok=True)
        profile, configs, rev = catalog()
        if rev != vla_revision:
            raise ConfigChanged("Training and evaluation settings changed. Reload and review the selected protocol.")
        config.require_current()
        target = next((o for o in profile[group] if o["id"] == body[key]), None)
        if kind == "foundation":
            spec = configs.get(body[key], {})
            if not spec.get("model") or not spec.get("stage"):
                raise ValueError("Choose a published foundation-model stage")
            model, stage = spec["model"], spec["stage"]
            target = {"label": model["label"] + (" · Pre-training" if stage == "pretrain" else " · Fine-tuning")}
        if target is None:
            raise ValueError("Unknown VLA protocol")
        protocol = configs[body[key]]
        scene_recipe = protocol.get("input") == "scene_demonstrations"
        if kind == "finetune" and scene_recipe != bool({"scene_run_id", "world_sources", "physical_sources"} & body.keys()):
            raise ValueError("RGB-action recipes require an eligible demonstration source")
        parent = None
        if kind == "benchmark":
            from .checkpoints import vla_guard
            parent_folder = run_path(root, body["parent_id"])
            if not (parent_folder / "job.json").is_file():
                raise KeyError("Parent checkpoint not found")
            stack.enter_context(vla_guard(parent_folder))
            # The worker fully verifies weights immediately before inference. Keep multi-GB reads off the HTTP thread.
            parent = checkpoint(parent_folder, foundation_model=protocol.get("foundation_model"),
                                verify_weights=not protocol.get("foundation_model"))
        if parent and kind == "benchmark" and not protocol.get("foundation_model") and parent.get("policy_id", "openvla") != "openvla":
            raise ValueError("This benchmark requires an OpenVLA checkpoint")
        if parent and bool(parent.get("scene_input")) != scene_recipe:
            raise ValueError("The benchmark uses a different robot action space than this checkpoint")
        native = snapshot(run_path(root, parent["id"]), parent) if parent else protocol
        devices = gpu_devices.inventory(refresh=True)
        worker_python = profile["python"]
        if kind == "benchmark" and protocol.get("foundation_model"):
            from dozo.robot_learning.evaluation.pi05_heldout import worker_context
            ctx, _, _ = worker_context(protocol, native, parent_folder)
            worker_python = str(ctx.python)
            cards = gpu_devices.allocation(devices, body.get("gpu_indices"), profile["gpu_index"], distributed=False)
            if cards[0]["memory_mib"] * 2**20 <= protocol["publisher_min_memory_gb_exclusive"] * 10**9:
                raise ConfigChanged("The selected GPU lacks memory for the native π0.5 evaluator.")
        elif kind == "foundation":
            worker_python = sys.executable
            current = foundation.preflight(root, workspace, model, stage, body["dataset_id"],
                                           devices=devices, home=protocol["home"], parameters=body.get("parameters"))
            if not current["ready"]:
                raise ConfigChanged(current["message"])
            cards = gpu_devices.allocation(devices, body.get("gpu_indices"), profile["gpu_index"],
                                           distributed=current["max_gpus"] != 1)
            if (len(cards) < current["min_gpus"] or
                current["max_gpus"] is not None and len(cards) > current["max_gpus"] or
                sum(c["memory_mib"] for c in cards) < current["min_total_memory_gib"] * 1024 or
                any(c["memory_mib"] < current["min_memory_gib"] * 1024 for c in cards)):
                raise ConfigChanged("The selected cards do not meet the native recipe requirements")
            binding = foundation.read_binding(root, workspace, model["id"], stage, body["dataset_id"])
            selected = foundation.with_parameters(model["stages"][stage], binding, body.get("parameters", {}))
            context = foundation.context(Path(protocol["home"]), model, stage, selected, root, len(cards))
            foundation.adapter(model).validate(context)
            protocol = {**protocol, "binding": binding}
            if body.get("parameters"):
                protocol["parameters"] = body["parameters"]
        else:
            ready = readiness(profile, native)
            if not ready["ready"]:
                raise ConfigChanged(ready["message"])
            cards = gpu_devices.allocation(devices, body.get("gpu_indices"), profile["gpu_index"],
                                           distributed=kind == "finetune" and "multi_gpu" in learning.policy_spec(protocol, "finetune")["capabilities"])
            if len(cards) > 1 and not gpu_devices.supports_ddp(profile["python"]):
                raise ConfigChanged("The installed OpenVLA runtime requires NCCL for multi-GPU training.")
        limits = profile["execution"]
        wall_time = body.get("wall_time_s", limits["default_wall_time_s"])
        if type(wall_time) is not int or not 1 <= wall_time <= limits["max_wall_time_s"]:
            raise ValueError(f"The wall time must be 1 to {limits['max_wall_time_s']} whole seconds.")
        run_directory = root / "var/dozo/vla/runs"
        run_directory.mkdir(parents=True, exist_ok=True)
        inputs = None
        if kind == "finetune" and scene_recipe:
            _require_staging_space(run_directory, len(json.dumps(protocol, indent=2).encode()) + 1)
            # Atomic rename and filesystem/project quota accounting both require the destination volume.
            staging = Path(stack.enter_context(TemporaryDirectory(prefix=".prepare-", dir=run_directory)))
            inputs = staging / "inputs"
            inputs.mkdir()
            if "physical_sources" in body:
                from dozo.scenes.physical_training import pin_recordings
                source = pin_recordings(root, workspace, body["physical_sources"], inputs)
            elif "world_sources" in body:
                from dozo.scenes.world_training import pin_recordings
                source = pin_recordings(root, workspace, body["world_sources"], inputs)
            else:
                source = pin_scene_recording(root, body["scene_run_id"], inputs)
            protocol = {**protocol, "scene_input": source}
        if inputs and file_digest(inputs / "demonstrations.json") != source["manifest_sha256"]:
            raise IntegrityError("Prepared scene manifest changed before device admission.")
        config.pin(root)
        pin_catalog(root, profile, configs, rev)
        _require_staging_space(run_directory, len(json.dumps(protocol, indent=2).encode()) + 1)
        if inputs:
            # The actual write also enforces user/project quotas that statvfs may not expose.
            write(staging / "config.json", protocol)
        gpu_fds = stack.enter_context(gpu_devices.reservation(root, [card["uuid"] for card in cards]))
        fresh = gpu_devices.allocation(gpu_devices.inventory(refresh=True), [card["index"] for card in cards],
                                       profile["gpu_index"], distributed=True)
        if [c["uuid"] for c in fresh] != [c["uuid"] for c in cards]:
            raise ConfigChanged("GPU topology changed while preparing inputs. Refresh the device selection.")
        config.require_current()
        if catalog()[2] != rev:
            raise ConfigChanged("Training and evaluation settings changed while preparing inputs.")
        now = time.time()
        identity = identity or "vla-" + uuid.uuid4().hex
        if on_create is not None:
            on_create(identity)
        folder = run_path(root, identity)
        folder.mkdir(parents=True, exist_ok=False)
        lease = stack.enter_context((folder / "owner.lock").open("a"))
        fcntl.flock(lease, fcntl.LOCK_EX)
        if inputs:
            inputs.rename(folder / "inputs")
            (staging / "config.json").rename(folder / "config.json")
        else:
            write(folder / "config.json", protocol)
        distributed_mode = "native" if kind == "foundation" else "ddp"
        job = dict(id=identity, kind=kind, state="starting", created_at=now, updated_at=now,
                   recipe=body.get("recipe"), suite=body.get("suite"), parent_id=body.get("parent_id"),
                   parent_artifact_digest=parent["artifact_digest"] if parent else None,
                   has_checkpoint=False, error=None, label=target["label"], config_revision=rev,
                   research_revision=config.revision, config_digest=digest(protocol), gpu_index=cards[0]["index"],
                   gpu_indices=[c["index"] for c in cards], gpu_uuids=[c["uuid"] for c in cards],
                   wall_time_s=wall_time, parallelism=distributed_mode if len(cards) > 1 else "single")
        if kind == "foundation":
            if protocol.get("parameters"):
                job["parameters"] = protocol["parameters"]
            settings = {**model["stages"][stage].get("sample_settings", {}), **selected["settings"]}
            job["requested_steps"] = settings.get("steps", settings.get("max_steps"))
            job.update(binding_digest=digest(binding), dataset_sha256=binding["digest"], model_id=model["id"], stage=stage, dataset_id=binding["id"])
        if kind == "finetune":
            job["policy_id"] = learning.policy_spec(protocol, "finetune")["id"]
        if inputs:
            job["scene_input"] = source
        write(folder / "job.json", job)
        log = stack.enter_context((folder / "worker.log").open("ab"))
        fds = (*gpu_fds, lease.fileno())
        try:
            child = subprocess.Popen([sys.executable, "-m", "dozo.training.vla_runs", "--root", str(root), "--run", identity,
                                      "--python", worker_python, "--leases", *map(str, fds)],
                                     cwd=PACKAGE, env={**os.environ, "PYTHONPATH": str(PACKAGE)},
                                     pass_fds=fds, stdout=log, stderr=subprocess.STDOUT,
                                     stdin=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            write(folder / "job.json", {**job, "state":"failed", "updated_at":time.time(), "error":"The GPU worker could not start."})
            raise
        threading.Thread(target=child.wait, daemon=True).start()
    return job


def cancel(root, identity, vla_revision):
    """Ask an active run to stop and return its current record.

    ``vla_revision`` is the catalog revision the client last read (``X-Dozo-VLA-Config``); a stale
    revision raises ConfigChanged so the operator reloads before acting. Cancelling only touches
    ``cancel.requested`` in the run folder: the worker's ``run_command`` loop sees the marker within a
    quarter second, stops the native process group and records ``cancelled``. A run that already
    finished is returned unchanged, so a repeated or late request is harmless. The caller authorizes
    the run ID against the workspace before calling.
    """
    if catalog()[2] != vla_revision:
        raise ConfigChanged("Training and evaluation settings changed. Reload the workspace.")
    folder = run_path(root, identity)
    current = record(folder)
    if current["state"] in ACTIVE:
        (folder / "cancel.requested").touch(exist_ok=True)
    return record(folder)


class RunDeadline(TimeoutError):
    """The native workload exhausted the admitted wall-clock budget."""


def run_command(args, folder, env, leases, grace, wall_time_s):
    """Run the native trainer or evaluator under a guard process and wait for its result.

    ``args`` is the native command line, ``env`` its environment, ``leases`` the inherited owner and
    GPU lease file descriptors, ``grace`` the seconds between SIGTERM and SIGKILL, and
    ``wall_time_s`` the admitted wall-clock budget in seconds. The guard
    (``dozo.training.worker_processes``) reports the exit status through a pipe.

    Returns True when the command exits with status 0 and False when the operator cancelled through
    ``cancel.requested``. Raises CalledProcessError for a nonzero exit, RunDeadline when the budget
    runs out, and RuntimeError when the guard exits without reporting. The process group is always
    killed and reaped on the way out.
    """
    # The guard owns the native process tree and inherited leases if this supervisor
    # disappears. An unreaped guard also lets this supervisor clean up a broken guard.
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, "rb", buffering=0) as status, os.fdopen(write_fd, "wb") as sender, selectors.DefaultSelector() as ready:
        ready.register(status, selectors.EVENT_READ)
        guard = [sys.executable, "-m", "dozo.training.worker_processes", str(os.getpid()), str(write_fd),
                 *map(str, leases), "--", *args]
        with subprocess.Popen(guard, env=env, cwd=PACKAGE, pass_fds=(*leases, write_fd), start_new_session=True) as child:
            sender.close()
            deadline = time.monotonic() + wall_time_s
            try:
                while True:
                    remaining = deadline - time.monotonic()
                    if ready.select(max(0, min(.25, remaining))):
                        result = status.read(32)
                        if not result:
                            raise RuntimeError("The native trainer guard exited before reporting a result. See worker.log.")
                        code = int(result)
                        if code:
                            raise subprocess.CalledProcessError(code, args)
                        return True
                    cancelled = (folder / "cancel.requested").exists()
                    if cancelled or time.monotonic() >= deadline:
                        signal_child_group(child.pid, signal.SIGTERM)
                        time.sleep(grace)
                        if cancelled:
                            return False
                        raise RunDeadline(f"The run exceeded its {wall_time_s} s wall time. Its process group was stopped.")
            finally:
                signal_child_group(child.pid, signal.SIGKILL)
                child.wait()


def execute(root, identity, python, leases):
    """Execute one admitted run in the detached worker and seal its outputs.

    Called by ``python -m dozo.training.vla_runs`` that ``launch`` starts. ``python`` is the native
    interpreter for the method, and ``leases`` are the inherited lease file descriptors. The worker
    re-verifies the pinned protocol and, for an evaluation, the parent checkpoint's artifact digest,
    then records ``running`` with ``started_at`` and ``deadline_at`` (seconds since the epoch) before
    the native command starts.

    A completed run must leave a nonempty report. A fine-tune must also leave a nonempty optimizer
    history that agrees with the step count and ``metrics_sha256`` the report states, a nonempty
    checkpoint and, for policies other than OpenVLA, the scene action schema in
    ``checkpoint/normalization.json``. Only then is
    ``artifacts.json`` written and the run marked ``completed``. Any failure, including a missed
    deadline (``termination_reason`` ``wall_time_exceeded``), is recorded as ``failed`` with an
    operator-readable error rather than raised. Returns True only for ``completed``.
    """
    folder = run_path(root, identity)
    job = read(folder / "job.json")
    try:
        protocol = snapshot(folder, job)
        _, profile = recorded_catalog(folder, job)
        args = [python, "-m", MODULE[job["kind"]], "--config", str(folder / "config.json"), "--output", str(folder)]
        if job["kind"] == "benchmark":
            parent = run_path(root, job["parent_id"])
            if protocol.get("foundation_model") == "pi05":
                checkpoint(parent, job["parent_artifact_digest"], foundation_model="pi05")
                args[2] = "dozo.robot_learning.evaluation.pi05_heldout"
            else:
                checkpoint(parent, job["parent_artifact_digest"])
            args += ["--checkpoint", str(parent)]
        # A worker accepted by a previous release may predate allocation metadata.
        wall_time = job.get("wall_time_s") or (profile.get("execution") or catalog()[0]["execution"])["default_wall_time_s"]
        started = time.time()
        job.update(state="running", started_at=started, updated_at=started, wall_time_s=wall_time,
                   deadline_at=started + wall_time)
        write(folder / "job.json", job)
        env = {**os.environ, "CUDA_VISIBLE_DEVICES":",".join(job.get("gpu_uuids") or [str(job["gpu_index"])]),
               "DOZO_TRAINING_TIMEOUT_S":str(wall_time),
               "DOZO_TRAINING_WORLD_SIZE":str(len(job.get("gpu_indices") or [job["gpu_index"]])), "PYTHONUNBUFFERED":"1",
               "HF_HOME":str(root / "cache/huggingface-openvla"), "HF_HUB_OFFLINE":"1",
               "TRANSFORMERS_OFFLINE":"1", "TOKENIZERS_PARALLELISM":"false"}
        if job["kind"] == "benchmark" and protocol.get("foundation_model") == "pi05":
            env.update(JAX_PLATFORMS="cuda", XLA_PYTHON_CLIENT_MEM_FRACTION=str(protocol["jax_memory_fraction"]), PYTHONNOUSERSITE="1")
        settings = recorded_settings(root, job["research_revision"])["training"]
        if not run_command(args, folder, env, leases, settings["shutdown_grace_seconds"], wall_time):
            job.update(state="cancelled", termination_reason="operator_cancelled", updated_at=time.time())
            write(folder / "job.json", job)
            return False
        expected = "benchmark.json" if job["kind"] == "benchmark" else "report.json"
        output = read(folder / expected)
        if not isinstance(output, dict) or not output:
            raise IntegrityError("The worker did not produce an evaluation or training report")
        if job["kind"] == "finetune":
            history = metric_history(folder / "metrics.jsonl", finalized=True)
            if not history:
                raise IntegrityError("Training did not record an optimizer update")
            if "steps" in output and (len(history) != output["steps"] or
                                      any(row["step"] != i for i, row in enumerate(history, 1))):
                raise IntegrityError("The optimizer history differs from the reported training steps")
        files = inventory(folder)
        if job["kind"] == "finetune" and "metrics_sha256" in output and output["metrics_sha256"] != files.get("metrics.jsonl"):
            raise IntegrityError("The optimizer history differs from the training report digest")
        if job["kind"] == "finetune":
            spec = learning.policy_spec(protocol, "finetune")
            weight = "checkpoint/" + spec["checkpoint_file"]
            if weight not in files or (folder / weight).stat().st_size == 0:
                raise IntegrityError("Training exited without a nonempty policy checkpoint")
            if spec["id"] != "openvla":
                from dozo.scenes.action_schema import ACTION_SCHEMA
                if ("checkpoint/normalization.json" not in files or
                        read(folder / "checkpoint/normalization.json").get("action_schema") != ACTION_SCHEMA):
                    raise IntegrityError("The trained policy is missing its action schema")
        write(folder / "artifacts.json", files)
        job.update(state="completed", artifact_digest=digest(files), has_checkpoint=job["kind"] != "benchmark")
    except RunDeadline as exc:
        job.update(state="failed", termination_reason="wall_time_exceeded", error=str(exc))
    except Exception as exc:
        job.update(state="failed", error=str(exc) if not isinstance(exc, subprocess.CalledProcessError)
                   else f"Worker exited with status {exc.returncode}. See worker.log in the run folder.")
    job["updated_at"] = time.time()
    write(folder / "job.json", job)
    return job["state"] == "completed"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--run", required=True)
    parser.add_argument("--python", required=True)
    parser.add_argument("--leases", type=int, nargs="+", required=True)
    options = parser.parse_args()
    from dozo.training.worker_processes import own_native_workers
    with own_native_workers():
        success = execute(options.root, options.run, options.python, options.leases)
    sys.exit(0 if success else 1)
