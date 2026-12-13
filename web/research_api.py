"""HTTP adapters for DOZO's dataset registry and training queue on the Simulation Computer.

``preview_server.Handler`` calls ``serve_research`` for GET and HEAD under ``/api/research/``, ``/api/data/`` and
``/api/training/``, and for a POST or PUT whose ``write_action`` names an action. Before that,
``access_gateway.allow`` and ``workspace_scope.authorize`` checked the session, the workspace role and the grant of
the record in the path, and ``Handler.operator_request`` checked a same-origin request whose ``X-Workcell-Action``
equals the action, from an editor (a platform administrator for ``settings``). Here ``workspace_scope.dependencies``
checks every input a request names, lists keep the workspace's records and new records are published with a
grant in the selected workspace. ``operator`` in a reply tells the workbench whether the caller may edit.

Reads:
  /api/research/config, /api/research/settings, /api/research/config/<sha256>   site settings, current or archived
  /api/research/node-reclamation, /api/research/workspace-defaults
  /api/data/sources                    archived runs with a recording that can become a dataset version
  /api/data/versions[/<id>[/manifest|/samples|/preview|/episodes|/augmentation|/pinned-labels.json]]
  /api/data/versions/<id>/annotations[/export|/<run>], .../sources/<run>/native|result|frames/<step>/<camera>
  /api/training/jobs[/<id>[/checkpoint|/prediction]], /api/training/checkpoints
  /api/training/vla[?view=notices|registry], /api/training/vla/runs/<id>[/files/<name>|/live-frame/...]
  /api/training/foundation/preflight?model&stage[&dataset&parameters]
Writes, all with ``X-Dozo-Config`` set to the research settings revision (missing 428, stale 409):
  PUT  /api/research/config, /api/research/node-reclamation          administrators only
  PUT  /api/research/workspace-defaults {"expected", "overrides"}
  PUT  /api/training/checkpoints/<id>
  PUT  /api/data/versions/<id>/annotations/<run> {"label", "status", "revision"}
  PUT  /api/data/versions/<id>/augmentation {"recipe", "revision"}
  POST /api/data/versions                                             201 the new version
  POST /api/training/jobs                                             202 the queued training run
  POST /api/training/jobs/<id>/cancel|retry {}                        200
  POST /api/training/vla/runs[/<id>/cancel], also ``X-Dozo-VLA-Config``  202 the run, 200 on cancel
  POST /api/training/foundation/datasets                              201 the dataset binding
Errors are ``{"error": message}`` (see ``serve_research``).

Stores: ``DatasetStore`` over the run archive under ``var/runs``, ``TrainingQueue``, VLA run folders and the
checkpoint index, ``WorkspaceSettings``, the research settings and node policy, the foundation dataset registry
and Hugging Face imports (``dozo.hub.imports``). ``read_body`` and ``send_snapshot`` are shared by the scene,
study, world transfer, RSI and resource-management modules.
"""

from contextlib import contextmanager
import hashlib
import io
import itertools
import json
import logging
import re
import sqlite3
import shutil
from tempfile import SpooledTemporaryFile
from urllib.parse import parse_qs, urlsplit

from access_gateway import research_can_edit
from dozo.data import DatasetStore
from dozo.data.annotations import MAX_PARAPHRASES, TRANSFORMS, annotation_schema, unavailable
from dozo.data.native import open_native
from dozo.data.store import StaleWrite
from dozo.core.research_config import ArchivedConfigError, ConfigChanged, ConfigError, archived_config, research_config, save_research_defaults
from dozo.core.workspace_settings import WorkspaceSettings
from dozo.core.research_config import WORKSPACE_TRAINING, checked_defaults, workspace_training
from dozo.training import gpu_devices, numerical_cuda
from dozo.training import RECIPES, TrainingQueue
from dozo.training import checkpoints, vla_runs
from site_config import site
from workbench_http import send_file
from dozo.data.integrity import IntegrityError, verified_copy
from workspace_scope import ScopeDenied, dependencies, native_publication, ownership_write, visible_rows
from workbench_native import cli_folder, directory, regular
from workbench_runs import RECORD_ID, current_job, library, record, trash_ids

DATA = "/api/data/versions"
NODE_POLICY = "/api/research/node-reclamation"
DEFAULTS = "/api/research/workspace-defaults"
JOBS = "/api/training/jobs"
FOUNDATION_DATASETS = "/api/training/foundation/datasets"
ID = r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}"
CAMERAS = ("cam_high", "cam_left_wrist", "cam_right_wrist")
TRAINING_NOTE = ("CPU dynamics training reads the version's original numeric transitions and records the saved "
                 "recipe in the job metadata. OpenVLA reads pinned LIBERO demonstrations or scene editor "
                 "RGB/action episodes. Neither loader applies these image transforms.")
VERSION_NOTE = ("Previews render in your browser. Saving a recipe stores its settings; it does not export images "
                "or create a dataset version.")


def write_action(path, method="POST"):
    """Return the ``X-Workcell-Action`` a ``method`` write to ``path`` must carry, or None for no such route.

    ``train`` covers training runs, VLA runs, foundation dataset bindings, checkpoints and workspace training
    defaults. ``dataset`` covers dataset versions, labels and augmentation recipes. ``settings`` covers the site
    research settings and node reclamation, which ``preview_server`` limits to platform administrators. The
    server answers 404 when this returns None.
    """
    if method == "PUT":
        if path == DEFAULTS:
            return "train"
        if re.fullmatch(rf"/api/training/checkpoints/{ID}", path):
            return "train"
        if path in ("/api/research/config", NODE_POLICY):
            return "settings"
        if re.fullmatch(rf"{DATA}/{ID}/(annotations/{RECORD_ID}|augmentation)", path):
            return "dataset"
        return None
    if path == DATA:
        return "dataset"
    if path == "/api/training/vla/runs" or re.fullmatch(r"/api/training/vla/runs/vla-[a-f0-9]{32}/cancel", path):
        return "train"
    if path == FOUNDATION_DATASETS:
        return "train"
    if path == JOBS or re.fullmatch(rf"{JOBS}/{ID}/(cancel|retry)", path):
        return "train"
    return None


def source_folder(root, run_id):
    """Folder of an archived run under ``var/runs``.

    A ``cli~`` ID is resolved through its validated ancestry and may yield None.
    """
    archive = root / "var/runs"
    return cli_folder(archive, run_id) if run_id.startswith("cli~") else archive / run_id


def selected_sources(root, ids, store):
    """Validate the run IDs of a new dataset version and return ``[(run record, folder)]`` in request order.

    ``ids`` must be 1 to ``dataset.max_sources`` distinct run IDs, each archived, out of Trash and holding a
    finalized recording the store accepts. Raises ``ValueError`` (400) otherwise. Workspace grants were already
    checked by ``workspace_scope.dependencies``.
    """
    if (not isinstance(ids, list) or not 1 <= len(ids) <= store.config.dataset.max_sources or
            any(not isinstance(i, str) or not re.fullmatch(RECORD_ID, i) for i in ids) or
            len(set(ids)) != len(ids)):
        raise ValueError(f"Select 1 to {store.config.dataset.max_sources} distinct archived runs.")
    current, trashed = current_job(root), trash_ids(root)
    selected = []
    for run_id in ids:
        row = record(root, run_id, current)
        folder = source_folder(root, run_id)
        if row is None or run_id in trashed or folder is None or not store.eligible(row, folder):
            raise ValueError(f"Run {run_id} has no eligible finalized recording.")
        selected.append((row, folder))
    return selected


def source_media(root, source, trashed, scope=None):
    """Which recordings of a pinned source are still in the archive. Frames are not part of the version.

    Returns ``{"cameras", "step_frames", "replay", "still", "reason"}``: the cameras with a first step frame,
    whether per-step frames, a replay video and an observation still exist, and a reason to show when nothing
    does. A run outside the workspace (``scope``), in Trash or gone from the archive reports no media.
    """
    run_id = source["run_id"]
    none = dict(cameras=[], step_frames=False, replay=False, still=False)
    if scope and not scope.allowed("run", run_id):
        return dict(none, reason="The source recording is unavailable in this workspace.")
    folder = source_folder(root, run_id)
    if run_id in trashed:
        return dict(none, reason="This run is in Trash, so its recordings are hidden.")
    if folder is None or not directory(folder):
        return dict(none, reason="The run folder is no longer in the archive.")
    first = folder / "sim/observations/000000"
    cameras = [c for c in CAMERAS if regular(first / (c + ".png"))]
    movie = folder / ("sim/cam_high.mp4" if source["simulator"] == "robodojo" else "replay.mp4")
    media = dict(cameras=cameras, step_frames=bool(cameras), replay=bool(regular(movie)),
                 still=bool(regular(folder / "observation.png")))
    return dict(media, reason=None if any(media.values()) else "No recorded frames for this run.")


def step_frame(root, store, version_id, run_id, step, camera):
    """Path of one recorded PNG frame of a version's source run, checked before it is opened.

    ``step`` is the zero-based observation index, at most the source's ``sample_count``, and ``camera`` one of
    ``CAMERAS``. Every folder on the way must be a real directory and the frame a regular file, never a symbolic
    link. Raises ``KeyError`` (404) for a source the version does not pin, an unknown camera or step, a run in
    Trash or a missing frame.
    """
    manifest = store.get(version_id)
    source = next((s for s in manifest["sources"] if s["run_id"] == run_id), None)
    if source is None or camera not in CAMERAS or not 0 <= step <= source["sample_count"] or run_id in trash_ids(root):
        raise KeyError(run_id)
    folder = source_folder(root, run_id)
    parts = [folder, folder / "sim", folder / "sim/observations", folder / f"sim/observations/{step:06d}"] if folder else []
    path = folder / f"sim/observations/{step:06d}/{camera}.png" if folder else None
    if not parts or not all(directory(p) for p in parts) or not regular(path):
        raise KeyError(run_id)
    return path


def read_body(handler, max_bytes):
    """Read the request body as a JSON object of 1 to ``max_bytes`` bytes.

    Requires a decimal ``Content-Length`` and no ``Transfer-Encoding``. Raises ``ValueError`` (400) for a
    missing, empty or oversized body, invalid JSON or a value that is not an object.
    """
    length = handler.headers.get("Content-Length", "")
    if (handler.headers.get("Transfer-Encoding") or not length.isdecimal() or
            not 0 < int(length) <= max_bytes):
        raise ValueError("Invalid request size.")
    try:
        data = json.loads(handler.rfile.read(int(length)))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ValueError("Enter a JSON object.") from exc
    if not isinstance(data, dict):
        raise ValueError("Enter a JSON object.")
    return data


def send_snapshot(handler, stream, mime, chunk_bytes, filename=None):
    """All bytes have been verified before the HTTP status or data is sent.

    Sends the seekable ``stream`` as a 200 reply of type ``mime`` with its exact ``Content-Length`` and
    ``no-store``, so a damaged record never yields a partial 200. ``filename`` makes it an attachment.
    ``chunk_bytes`` is the copy buffer size. HEAD sends the headers only.
    """
    size = stream.seek(0, 2)
    stream.seek(0)
    handler.send_response(200)
    handler.send_header("Content-Type", mime)
    handler.send_header("Content-Length", str(size))
    handler.send_header("Cache-Control", "no-store")
    if filename:
        handler.send_header("Content-Disposition", f'attachment; filename="{filename}"')
    handler.end_headers()
    if handler.command != "HEAD":
        shutil.copyfileobj(stream, handler.wfile, chunk_bytes)


def workspace_versions(handler):
    """The ``WorkspaceSettings`` store of the selected workspace, or of ``legacy`` without a resource scope."""
    ctx = getattr(handler, "resource_scope", None)
    return WorkspaceSettings(handler.server.launch_root, ctx.workspace if ctx else "legacy")


def workspace_view(handler, config):
    """The workspace training defaults view: the saved overrides, if any, over the site defaults."""
    versions = workspace_versions(handler)
    revision = versions.heads("training").get("defaults")
    values = versions.get("training", revision) if revision else {}
    return workspace_receipt(handler, config, values, revision)


def workspace_receipt(handler, config, values, revision):
    """Build the workspace defaults reply.

    It is the public research settings with ``values`` applied to ``training``, plus ``workspace_revision``
    (the saved revision, None before the first save), ``overrides``, ``site_defaults`` of the keys a workspace
    may override and ``operator``, whether the caller may edit.
    """
    view = config.public()
    site_defaults = {k: view["training"][k] for k in WORKSPACE_TRAINING}
    view["training"].update(values)
    return dict(view, workspace_revision=revision, overrides=values, site_defaults=site_defaults,
                operator=research_can_edit(handler))


def get_research(handler, path, config):
    """Answer a GET or HEAD under ``/api/research/``, ``/api/data/`` or ``/api/training/``.

    ``config`` is the current research settings. Lists of dataset versions, sources, training runs, VLA runs and
    checkpoints keep the selected workspace's records. Record routes were authorized by
    ``workspace_scope.authorize``; a dataset frame and a checkpoint prediction also check the run or dataset
    version they read. Store errors propagate to ``serve_research``. An unknown path answers 404.
    """
    if path == NODE_POLICY:
        from dozo.core.node_policy import read_policy
        return handler.json_reply(200, read_policy(handler.server.launch_root))
    if path == DEFAULTS:
        return handler.json_reply(200, workspace_view(handler, config))
    if path == "/api/research/config":
        return handler.json_reply(200, config.public())
    if path == "/api/research/settings":
        return handler.json_reply(200, {"config": config.public(), "recipes": RECIPES,
                                        "operator": research_can_edit(handler, admin_only=True)})
    root = handler.server.launch_root
    scope = getattr(handler, "resource_scope", None)
    archived = re.fullmatch(r"/api/research/config/([a-f0-9]{64})", path)
    if archived:
        return handler.json_reply(200, archived_config(root, archived[1]))
    operator = research_can_edit(handler)
    if path == "/api/training/checkpoints":
        return handler.json_reply(200, {"operator": operator, "revision": config.revision,
                                        "checkpoints": checkpoints.index(root, config, scope.visible if scope else None)})
    if path == "/api/training/foundation/preflight":
        from dozo.robot_learning.training.publisher import registry
        query = parse_qs(urlsplit(handler.path).query, strict_parsing=True, max_num_fields=4)
        if not {"model", "stage"} <= set(query) <= {"model", "stage", "dataset", "parameters"} or any(len(v) != 1 for v in query.values()):
            raise ValueError("Choose one model, stage and optional dataset")
        raw = query.get("parameters", [None])[0]
        if raw is not None and len(raw) > 1024:
            raise ValueError("Training parameters exceed the recipe size limit")
        parameters = json.loads(raw) if raw is not None else None
        model = registry.models()[query["model"][0]]
        return handler.json_reply(200, registry.preflight(root, scope.workspace if scope else "legacy", model,
            query["stage"][0], query.get("dataset", [None])[0], devices=gpu_devices.available(root, gpu_devices.inventory()), parameters=parameters))
    if path == "/api/training/vla":
        include = (lambda key: scope.visible("vla", key)) if scope else None
        view = parse_qs(urlsplit(handler.path).query).get("view")
        if view == ["notices"]:
            # One notice index per server, created on first use and shared by later requests.
            index = getattr(handler.server, "vla_notices", None)
            if index is None:
                index = vars(handler.server).setdefault("vla_notices", vla_runs.NoticeRegistry())
            return handler.json_reply(200, index.read(root, include, site()["ui"]["history_reconcile_s"]))
        if view == ["registry"]:
            return handler.json_reply(200, {"operator":operator, **vla_runs.registry_view(root, include)})
        return handler.json_reply(200, vla_runs.overview(root, operator, handler.gpu_status, include=include))
    frame = re.fullmatch(r"/api/training/vla/runs/(vla-[a-f0-9]{32})/live-frame/[a-zA-Z0-9_]+/[0-9]+/[0-9]+/([a-f0-9]{64})\.png", path)
    if frame:
        # A live frame exists only while its evaluation runs, and only at the URL the current report names; the
        # SHA-256 in the URL is checked against the bytes before they are sent.
        folder = vla_runs.run_path(root, frame[1])
        job = vla_runs.record(folder)
        if job["kind"] != "benchmark" or job["state"] != "running":
            raise KeyError("Inactive benchmark")
        protocol = vla_runs.snapshot(folder, job)
        report = vla_runs.read(vla_runs.resource(folder, job, "benchmark"))
        if vla_runs.live_frame_url(job, protocol, report) != path:
            raise KeyError("Superseded observation")
        file = folder / (".live-policy-" + frame[2] + ".png")
        try:
            with verified_copy(file, frame[2], config.api) as stream:
                return send_snapshot(handler, stream, "image/png", config.api.stream_chunk_bytes)
        except IntegrityError as exc:
            # The writer retires the previous frame after switching the report.
            if not regular(file):
                raise KeyError("Unavailable observation") from None
            raise IntegrityError("Live observation failed SHA-256 verification.") from exc
    vla = re.fullmatch(r"/api/training/vla/runs/(vla-[a-f0-9]{32})(?:/files/(.+))?", path)
    if vla:
        if not vla[2]:
            return handler.json_reply(200, vla_runs.detail(root, vla[1]))
        folder = vla_runs.run_path(root, vla[1])
        job = vla_runs.record(folder)
        name = vla[2]
        if name == "manifest":
            if job["state"] != "completed":
                raise KeyError(name)
            return handler.json_reply(200, vla_runs.artifact_manifest(folder, job))
        if name == "catalog":
            _, profile = vla_runs.recorded_catalog(folder, job)
            return handler.json_reply(200, {"revision":job["config_revision"], "catalog":profile,
                                            "protocol":vla_runs.snapshot(folder, job)})
        file = vla_runs.resource(folder, job, name, verify=False)
        mime = "application/x-ndjson" if file.suffix == ".jsonl" else None
        # A completed run's files are sealed by its artifact manifest and sent only after they match it. A run
        # still in progress is writing them, so they are sent as they are.
        if job["state"] == "completed":
            sha = vla_runs.artifact_manifest(folder, job)[file.relative_to(folder).as_posix()]
            with verified_copy(file, sha, config.api) as stream:
                return send_file(handler, file, mime=mime, verified_stream=stream)
        return send_file(handler, file, mime=mime)
    if path == "/api/data/sources":
        store = DatasetStore(root, config)
        # A run counts as versioned when a dataset version the workspace can see pins it.
        if scope:
            versions = store.list(lambda key: scope.visible("dataset", key))
            versioned = {s["run_id"] for version in versions
                         for s in store.get(version["id"])["sources"]}
        else:
            versioned = store.versioned_runs()
        rows = []
        for row in visible_rows(handler, "run", library(root, current_job(root), operator=False)):
            if row["trashed"]:
                continue
            folder = source_folder(root, row["id"])
            channel = store.channel_for(row, folder) if folder is not None else None
            if channel:
                rows.append({**row, "channel": channel, "versioned": row["id"] in versioned})
        return handler.json_reply(200, {"operator": operator, "sources": rows})
    if path == DATA:
        store = DatasetStore(root, config)
        counts = store.annotation_counts()
        versions = store.list((lambda key: scope.visible("dataset", key)) if scope else None)
        return handler.json_reply(200, {"operator": operator, "versions": [
            {**v, "labels": counts.get(v["id"], {"labeled": 0, "review": 0})} for v in versions]})
    frame = re.fullmatch(rf"{DATA}/({ID})/sources/({RECORD_ID})/frames/(?P<step>[0-9]{{1,7}})/(?P<camera>[a-z_]+)", path)
    if frame:
        # The route authorized the version; the run whose frame is opened must be visible too.
        if scope:
            scope.require("run", frame[2])
        file = step_frame(root, DatasetStore(root, config), frame[1], frame[2], int(frame["step"]), frame["camera"])
        return send_file(handler, file, mime="image/png", immutable=True, verified_stream=open_native(file))
    episodes = re.fullmatch(rf"{DATA}/({ID})/episodes", path)
    if episodes:
        store = DatasetStore(root, config)
        # ``?view=registry`` returns episode summaries only; ``?run_id=`` returns one source's episode.
        query = parse_qs(urlsplit(handler.path).query, strict_parsing=True, max_num_fields=1)
        if query and query != {"view":["registry"]} and not (set(query) == {"run_id"} and len(query["run_id"]) == 1):
            raise ValueError("Choose the episode registry or a single run ID.")
        manifest, rows = store.episodes(episodes[1], summaries_only="view" in query, run_id=query.get("run_id", [None])[0])
        labels = {a["run_id"]: a for a in store.annotations(episodes[1])}
        trashed = trash_ids(root)
        for row in rows:
            row["media"] = source_media(root, row, trashed, scope)
            label = labels.get(row["run_id"])
            row["annotation"] = {k: label[k] for k in ("status", "updated_at")} if label else None
        return handler.json_reply(200, {"operator": operator, "version_id": manifest["id"], "episodes": rows})
    pinned = re.fullmatch(rf"{DATA}/({ID})/pinned-labels\.json", path)
    if pinned:
        with DatasetStore(root, config).open_pinned_labels(pinned[1]) as stream:
            return send_snapshot(handler, stream, "application/json", config.api.stream_chunk_bytes,
                                 pinned[1] + "-pinned-labels.json")
    labels = re.fullmatch(rf"{DATA}/({ID})/annotations(?:/(export|{RECORD_ID}))?", path)
    if labels:
        store = DatasetStore(root, config)
        if labels[2] == "export":
            body = json.dumps(store.export_annotations(labels[1]), indent=2, allow_nan=False).encode()
            handler.send_response(200)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", str(len(body)))
            handler.send_header("Content-Disposition", f'attachment; filename="dozo-{labels[1]}-labels.json"')
            handler.end_headers()
            if handler.command != "HEAD":
                handler.wfile.write(body)
            return
        if labels[2]:
            return handler.json_reply(200, store.annotation(labels[1], labels[2]))
        store.get(labels[1])  # A missing version has no working annotation collection.
        items = store.annotations(labels[1], full=True)
        schema = annotation_schema(item["label"] for item in items)
        for item in items:
            del item["label"]
        return handler.json_reply(200, {"operator": operator, "schema": schema, "items": items})
    recipe = re.fullmatch(rf"{DATA}/({ID})/augmentation", path)
    if recipe:
        manifest, saved = DatasetStore(root, config).augmentation(recipe[1])
        limits = {g: {n: {k: list(v) for k, v in p.items()} for n, p in t.items()} for g, t in TRANSFORMS.items()}
        return handler.json_reply(200, {
            "operator": operator, "channel": manifest["channel"], "saved": saved, "limits": limits,
            "max_paraphrases": MAX_PARAPHRASES, "unavailable": unavailable(manifest["channel"]),
            "training": {"applied": False, "reason": TRAINING_NOTE},
            "save_as_version": {"available": False, "reason": VERSION_NOTE}})
    source = re.fullmatch(rf"{DATA}/({ID})/sources/({RECORD_ID})/(native|result)", path)
    if source:
        store = DatasetStore(root, config)
        version_id, run_id = source[1], source[2]
        kind = path.rsplit("/", 1)[1]
        with store.open_source(version_id, run_id, kind) as stream:
            return send_snapshot(handler, stream, "application/json" if kind == "result" else "application/x-ndjson", config.api.stream_chunk_bytes)
    preview = re.fullmatch(rf"{DATA}/({ID})/preview", path)
    if preview:
        params = parse_qs(urlsplit(handler.path).query, max_num_fields=3, strict_parsing=True)
        if set(params) - {"offset", "limit", "run_id"} or any(len(v) != 1 for v in params.values()):
            raise ValueError("Unknown or repeated preview parameter")
        offset = int(params.get("offset", ["0"])[0])
        limit = int(params.get("limit", [config.dataset.preview_page_size])[0])
        run_id = params["run_id"][0] if "run_id" in params else None
        return handler.json_reply(200, DatasetStore(root, config).preview(preview[1], run_id, offset=offset, limit=limit))
    version = re.fullmatch(rf"{DATA}/({ID})(/samples|/manifest)?", path)
    if version:
        store = DatasetStore(root, config)
        detail = store.get(version[1])
        if version[2] == "/manifest":
            return handler.json_reply(200, detail)
        rows = store.samples(version[1])
        if version[2] == "/samples":
            # A corrupt final shard must never turn a partial export into HTTP 200.
            # Bounded RAM; larger JSONL exports are spooled on the server's disk.
            with SpooledTemporaryFile(max_size=config.api.spool_memory_bytes) as export:
                for sample in rows:
                    export.write(json.dumps(sample, separators=(",", ":"), allow_nan=False).encode() + b"\n")
                return send_snapshot(handler, export, "application/x-ndjson", config.api.stream_chunk_bytes, f"dozo-{version[1]}.jsonl")
        return handler.json_reply(200, {**detail, "preview": list(itertools.islice(rows, config.dataset.preview_page_size))})
    if path == JOBS:
        queue = TrainingQueue(root, config)
        selection = scope.selection("training") if scope else None
        if parse_qs(urlsplit(handler.path).query).get("view") == ["registry"]:
            return handler.json_reply(200, {"recipes": RECIPES, **queue.overview(selection, with_health=False)})
        return handler.json_reply(200, {"operator": operator, "recipes": RECIPES, "finetune_gpu": numerical_cuda.readiness(lambda: {"ready": True, "message": "GPU available"}
            if any(c["ready"] for c in gpu_devices.available(root, gpu_devices.inventory())) else {"ready": False, "message": "No available CUDA GPU."}), **queue.overview(selection)})
    inference = re.fullmatch(rf"{JOBS}/({ID})/prediction", path)
    if inference:
        from dozo.training.recipes import REGISTERED
        params = parse_qs(urlsplit(handler.path).query, strict_parsing=True, keep_blank_values=True, max_num_fields=2)
        if set(params) != {"run_id", "offset"} or any(len(items) != 1 for items in params.values()):
            raise ValueError("Choose a source run and its zero-based transition index")
        queue = TrainingQueue(root, config)
        job = queue.get(inference[1])
        if scope:
            scope.require("dataset", job["version_id"])
        if job["state"] != "completed":
            raise ValueError("Complete training before testing a checkpoint")
        # Use the same verified bytes as Download checkpoint, including ancestry and availability checks.
        checkpoint_blob = queue.checkpoint_bytes(job["id"])
        checkpoint = json.loads(checkpoint_blob)
        store = DatasetStore(root, config)
        manifest = store.get(job["version_id"])
        offset = int(params["offset"][0])
        page = store.preview(manifest["id"], params["run_id"][0], offset=offset, limit=1)
        if not page["preview"]:
            raise ValueError("Transition index is outside this recorded source")
        sample = page["preview"][0]
        recipe = REGISTERED.get(job["recipe"])
        if not recipe or not recipe.predict:
            raise ValueError("This archived recipe does not provide numerical inference")
        predicted = recipe.predict(checkpoint, sample["state"], sample["dt_s"], sample.get("action"))
        return handler.json_reply(200, dict(job_id=job["id"], checkpoint_sha256=hashlib.sha256(checkpoint_blob).hexdigest(),
            version_id=manifest["id"], dataset_digest=manifest["digest"], recipe=job["recipe"], offset=offset,
            features=manifest["features"], units=manifest["schema"]["units"], sample=sample,
            prediction=predicted, error=[p-y for p,y in zip(predicted, sample["next_state"])]))
    job = re.fullmatch(rf"{JOBS}/({ID})(/checkpoint)?", path)
    if job:
        queue = TrainingQueue(root, config)
        if job[2]:
            return send_snapshot(handler, io.BytesIO(queue.checkpoint_bytes(job[1])), "application/json",
                                 config.api.stream_chunk_bytes, job[1] + ".json")
        return handler.json_reply(200, queue.detail(job[1]))
    handler.json_reply(404, {"error": "Unknown research resource."})


def register_foundation_dataset(handler, root, body):
    """Register a ready Hugging Face dataset import of this workspace for one foundation model stage."""
    from dozo.hub.imports import ImportConflict, Imports
    from dozo.robot_learning.training.publisher import registry
    required = {"model", "stage", "id", "label", "import_id", "settings"}
    if not required <= set(body) <= required | {"folder"} or not all(isinstance(body[k], str) for k in required - {"settings"}):
        raise ValueError("Supply the model, stage, dataset ID, label, Hugging Face import and settings.")
    scope = getattr(handler, "resource_scope", None)
    workspace = scope.workspace if scope else "legacy"
    model = registry.models().get(body["model"])
    if not model:
        raise ValueError("Choose a model from the foundation catalog.")
    try:
        folder, verify_files, publication = Imports(root).dataset_folder(workspace, body["import_id"], body.get("folder", ""))
    except KeyError:
        raise ValueError("Choose a Hugging Face dataset import from this workspace.") from None
    except FileNotFoundError:
        raise ValueError("The imported snapshot is missing. Import the dataset again.") from None
    @contextmanager
    def publish():
        # Acquire authority before the import lock, only after hashing and validation.
        with ownership_write(handler), publication:
            yield

    try:
        document = registry.register(root, workspace, model, body["stage"], body["id"], body["label"].strip(),
                                     folder, body["settings"], verify_files=verify_files, publication=publish())
    except (ImportConflict, registry.BindingConflict) as exc:
        raise IntegrityError(str(exc)) from None
    except FileNotFoundError:
        if folder.is_dir():
            raise
        raise IntegrityError("The imported snapshot is missing. Import the dataset again.") from None
    except (KeyError, TypeError) as exc:
        raise ValueError(f"The dataset does not match the {model['label']} recipe: {exc}") from None
    return {"id": document["id"], "label": document["label"], "digest": document["digest"]}


def post_research(handler, path, config):
    """Apply one research write (the POST and PUT routes in the module docstring) and send its reply.

    ``config`` is the current research settings. Every write must carry their revision in ``X-Dozo-Config``:
    a missing header replies 428 and a stale one raises ConfigChanged (409), so a form built from old
    settings never writes. ``dependencies`` then checks that every record the body names is granted to the
    selected workspace before anything is read or queued. Creates run inside ``native_publication`` so the
    new record's grant is reserved before the store writes and published only when the record exists;
    ``require`` afterwards confirms the caller can open what was created. Saves that carry a loaded
    ``revision`` or ``expected`` value raise StaleWrite or ConfigChanged on conflict. Raises ValueError for
    a malformed body and ScopeDenied for an input outside the workspace; ``serve_research`` maps both.
    """
    expected = handler.headers.get("X-Dozo-Config")
    if expected is None:
        return handler.json_reply(428, {"error": "Fetch the research settings and submit their revision in X-Dozo-Config."})
    if expected != config.revision:
        raise ConfigChanged("Research settings changed. Refresh and review your configuration.")
    root = handler.server.launch_root
    body = read_body(handler, config.api.max_body_bytes)
    dependencies(handler, path, body)
    if path == NODE_POLICY:
        from dozo.core.node_policy import save_policy
        if set(body) != {"expected", "values"}:
            raise ValueError("Supply node timings and the loaded revision.")
        return handler.json_reply(200, save_policy(root, body["expected"], body["values"]))
    if path == DEFAULTS:
        if set(body) != {"expected", "overrides"}:
            raise ValueError("Supply workspace overrides and the previously loaded revision.")
        values = body["overrides"]
        workspace_training(config, values)
        try:
            with checked_defaults(expected), ownership_write(handler):
                revision = workspace_versions(handler).save("training", "defaults", values, body["expected"])
        except PermissionError as exc:
            # An OS permission error (with errno) is a storage fault; one without errno is lost editor access.
            if exc.errno is not None:
                raise
            return handler.json_reply(403, {"error": "Workspace access changed. Refresh before saving."})
        return handler.json_reply(200, workspace_receipt(handler, config, values, revision))
    if path == "/api/research/config":
        return handler.json_reply(200, save_research_defaults(expected, body).public())
    checkpoint = re.fullmatch(rf"/api/training/checkpoints/({ID})", path)
    if checkpoint:
        return handler.json_reply(200, checkpoints.update(root, config, checkpoint[1], body))
    if path == FOUNDATION_DATASETS:
        try:
            binding = register_foundation_dataset(handler, root, body)
        except PermissionError as exc:
            if exc.errno is not None:
                raise
            return handler.json_reply(403, {"error": "Workspace access changed. Refresh before registering."})
        return handler.json_reply(201, binding)
    if path.startswith("/api/training/vla/runs"):
        # VLA runs carry their own catalog revision as well, so a launch matches the recipes the operator reviewed.
        revision = handler.headers.get("X-Dozo-VLA-Config")
        if not revision:
            return handler.json_reply(428, {"error": "Load and review the training settings before launching."})
        if path.endswith("/cancel"):
            if body:
                raise ValueError("Cancelling a job takes an empty object")
            return handler.json_reply(200, vla_runs.cancel(root, path.split("/")[-2], revision))
        scope = getattr(handler, "resource_scope", None)
        with native_publication(handler, "vla") as reserve:
            job = vla_runs.launch(root, body, revision, config, handler.gpu_status, actor=scope.user if scope else None,
                                  on_create=reserve,
                                  workspace=scope.workspace if scope else "legacy")
        if scope:
            scope.require("vla", job["id"])
        return handler.json_reply(202, job)
    if path == DATA:
        if not {"name", "run_ids"} <= set(body) <= {"name", "run_ids", "labels_from", "split_from", "split_groups", "split_seed"} or not isinstance(body["name"], str):
            raise ValueError("Supply a dataset name and the selected run IDs.")
        labels_from = body.get("labels_from")
        if labels_from is not None and (not isinstance(labels_from, str) or not re.fullmatch(ID, labels_from)):
            raise ValueError("labels_from must be a dataset version ID.")
        store = DatasetStore(root, config)
        ctx = getattr(handler, "resource_scope", None)
        with native_publication(handler, "dataset") as reserve:
            version = store.create(body["name"], selected_sources(root, body["run_ids"], store), labels_from,
                                   split_from=body.get("split_from"), split_groups=body.get("split_groups"), split_seed=body.get("split_seed"),
                                   on_create=reserve,
                                   workspace=ctx.workspace if ctx and not ctx.legacy else None)
        if ctx:
            ctx.require("dataset", version["id"])
        return handler.json_reply(201, version)
    label = re.fullmatch(rf"{DATA}/({ID})/annotations/({RECORD_ID})", path)
    if label:
        if set(body) != {"label", "status", "revision"} or not isinstance(body["revision"], (str, type(None))):
            raise ValueError("Send label, status and the revision you loaded (null for a new label).")
        store = DatasetStore(root, config)
        return handler.json_reply(200, store.save_annotation(label[1], label[2], body["label"], body["status"], body["revision"]))
    recipe = re.fullmatch(rf"{DATA}/({ID})/augmentation", path)
    if recipe:
        if set(body) != {"recipe", "revision"} or not isinstance(body["revision"], (str, type(None))):
            raise ValueError("Send the recipe and the revision you loaded (null for a new recipe).")
        return handler.json_reply(200, DatasetStore(root, config).save_augmentation(recipe[1], body["recipe"], body["revision"]))
    queue = TrainingQueue(root, config)
    if path == JOBS:
        allowed = {"workspace_revision", "version_id", "recipe", "epochs", "learning_rate", "parent_job_id", "request_id", "gpu_indices"}
        if not isinstance(body.get("version_id"), str) or set(body) - allowed:
            raise ValueError("Choose a dataset version and a registered training recipe.")
        ctx = getattr(handler, "resource_scope", None)

        # A request_id replay may name a run queued before workspaces existed; it is reused only when its
        # grant already belongs to this user in this workspace.
        def owns_legacy_job(identity):
            grant = ctx.catalog.entry("training", identity)
            if not grant or (grant["workspace"], grant["owner"]) != (ctx.workspace, ctx.user):
                return False
            if grant["archived"]:
                raise ScopeDenied("Resource unavailable in the selected workspace.")
            return True

        with native_publication(handler, "training") as reserve:
            job = queue.enqueue(**body, gpu_status=lambda: numerical_cuda.readiness(lambda: handler.gpu_status(refresh=True)),
                                request_scope=(ctx.workspace, ctx.user) if ctx else None, workspace=ctx.workspace if ctx else "legacy",
                                owns_legacy_job=owns_legacy_job if ctx else None, on_create=reserve)
        if ctx:
            # A concurrent replay may have read the native transaction just before its grant was finalized.
            ctx.catalog.reconcile_publications("training", job["id"], wait=True)
            ctx.require("training", job["id"])
        return handler.json_reply(202, job)
    job = re.fullmatch(rf"{JOBS}/({ID})/(cancel|retry)", path)
    if job is None or body:
        raise ValueError("A job action takes an empty JSON object.")
    if job[2] == "cancel":
        result = queue.cancel(job[1])
    else:
        scope = getattr(handler, "resource_scope", None)
        # A retry re-reads the saved inputs, so they must still be granted to this workspace.
        if scope:
            saved = queue.get(job[1])
            scope.require("dataset", saved["version_id"])
            if saved.get("parent_job_id"):
                scope.require("training", saved["parent_job_id"])
        result = queue.retry(job[1])
    handler.json_reply(200, result)


def serve_research(handler, path, *, writing=False):
    """Dispatch a research, data or training request and translate errors into JSON replies.

    ``writing`` selects ``post_research`` (POST or PUT after the operator checks) over ``get_research``.
    Errors map to statuses as follows: a changed or archived configuration, a stale revision or an
    integrity failure is 409; a record outside the selected workspace (ScopeDenied) and an unknown ID
    (KeyError) are both 404, the first without naming the record; an invalid configuration or storage fault is 503 and logged; a malformed request is 400.
    A client that disconnects mid-reply is recorded as ``disconnected`` without a reply.
    """
    try:
        (post_research if writing else get_research)(handler, path, research_config())
    except (ConfigChanged, ArchivedConfigError, StaleWrite) as exc:
        handler.json_reply(409, {"error": str(exc)})
    except ScopeDenied:
        handler.json_reply(404, {"error": "Resource unavailable in the selected workspace."})
    except ConfigError:
        logging.exception("Research configuration unavailable")
        handler.json_reply(503, {"error": "Research configuration is invalid or unavailable. See the service log."})
    except IntegrityError as exc:
        handler.json_reply(409, {"error": str(exc)})
    except KeyError:
        handler.json_reply(404, {"error": "The selected dataset version, job or artifact was not found."})
    except (ValueError, TypeError) as exc:
        handler.json_reply(400, {"error": str(exc)})
    except (BrokenPipeError, ConnectionResetError):
        handler.response_outcome = "disconnected"
    except (OSError, sqlite3.Error):
        logging.exception("Research storage access failed")
        handler.json_reply(503, {"error": "Research storage is unavailable. See the service log."})
