"""Workspace authorization for the Simulation Computer's native records, their derivatives and attached files.

``access_gateway.allow`` calls ``authorize`` after it has verified the live session, the Origin of a write and the
request framing, for every research route it does not dispatch itself, and ``serve_management`` for
``/api/access/...``. The default is denial.

The native stores (the run archive, ``SceneStore``, ``DatasetStore``, ``TrainingQueue``, VLA run folders) know
nothing about workspaces. ``resource_catalog.ResourceCatalog`` keeps one grant per record: kind, ID, workspace,
owner and an archived flag. A record without a grant predates workspaces and is visible only to a platform
administrator who selected the ``legacy`` workspace ("Existing lab resources").

The rules, matching ``access_capabilities.effective_access``:

- A read needs the viewer or editor role in the selected workspace and a write needs editor. A platform
  administrator is an editor of every workspace.
- List routes (``LISTS``) pass and ``response`` filters their rows to the workspace. ``preview_server`` applies it
  to every JSON reply of an authenticated request.
- A detail, file or download route of one record (``DETAILS``) answers 404 unless the record's grant belongs to
  the selected workspace and is not archived, so another workspace's record looks the same as a missing one.
- A dependent object (a dataset version of runs, a training run of a dataset version, a scene recording of a
  scene and checkpoint, a VLA run of its parent and recordings) is created only when every input is granted to
  the same workspace (``dependencies``). An administrator moves a derived record only after its inputs
  (``assignment_inputs``).
- A new native record is published through ``native_publication``, which reserves its grant before the native
  store writes and hides the record until it exists.
- Site settings, node reclamation and installed scene assets are administrator-only.

Route modules import ``visible_rows``, ``dependencies``, ``ownership_write``, ``native_publication``,
``check_launch`` and the ``ScopeDenied`` and ``Conflict`` errors from here.
"""

from contextlib import ExitStack, contextmanager, nullcontext
from datetime import date
from functools import lru_cache
import json
import logging
import re
import sqlite3
from threading import BoundedSemaphore
from urllib.parse import parse_qs, quote, urlsplit

import audit_log
from resource_catalog import (
    Conflict,
    ResourceCatalog,
    ScopeDenied,
    display_name,
    limits,
    native_inventory,
    sql_inventory_page,
)

# Kinds of record the catalog grants and /api/access/resources lists.
KINDS = {"run", "scene", "scene-run", "dataset", "training", "vla", "file"}
# List route -> (kind, response key of the rows) that ``response`` filters to the workspace.
LISTS = {
    "/api/runs/library": ("run", "records"),
    "/api/data/sources": ("run", "sources"),
    "/api/scenes": ("scene", "scenes"),
    "/api/scenes/files": ("scene", "files"),
    "/api/scenes/runs": ("scene-run", "runs"),
    "/api/data/versions": ("dataset", "versions"),
    "/api/training/jobs": ("training", "jobs"),
    "/api/training/vla": ("vla", "runs"),
}
# Job lists name who started each visible row. The grant records the owner; the native stores do not.
OWNED_LISTS = {"/api/runs/library", "/api/scenes/runs", "/api/training/jobs", "/api/training/vla"}
# Routes of one record and its sub-resources, as (pattern, kind). Group 1 is the ID whose grant ``authorize``
# checks. A scene revision ID resolves to its scene file through ``Scope.canonical``.
DETAILS = (
    (r"/api/runs/([^/]+)/(?:[^/]+)", "run"),
    (r"/api/scenes/(?:files/)?(scene-[0-9a-f]{64})(?:/.*)?", "scene"),
    (r"/api/scenes/runs/(scene-run-[0-9a-f]{32})(?:/.*)?", "scene-run"),
    (r"/api/data/versions/(ds-[0-9a-f]{32})(?:/.*)?", "dataset"),
    (r"/api/training/jobs/(train-[0-9a-f]{32})(?:/.*)?", "training"),
    (r"/api/training/vla/runs/(vla-[0-9a-f]{32})(?:/.*)?", "vla"),
    (r"/api/training/checkpoints/(train-[0-9a-f]{32})", "training"),
    (r"/api/training/checkpoints/(vla-[0-9a-f]{32})", "vla"),
)
# Reads that are not records of one workspace: site settings and catalogs, the leaderboard, the launch status,
# the foundation preflight and installed scene assets. Any workspace member may read them.
SHARED_READS = {
    "/api/arena",  # Published results are lab-wide; lab rows are filtered to the workspace below.
    "/api/training/foundation/preflight",
    "/mujoco.html",  # The static bookmark redirects to the authenticated Simulation page.
    "/api/research/config",
    "/api/research/settings",
    "/api/sim/catalog",
    "/api/launch",
    "/api/scenes/catalog",
    "/api/scenes/discover",
    "/api/scenes/package",
    "/api/scenes/asset-thumbnail",
    "/api/scenes/asset-preview",
    "/api/scenes/asset-mesh",
    "/api/scenes/asset-material",
}
# Editor writes that create a record in the selected workspace. ``dependencies`` checks their inputs and
# ``native_publication`` reserves the new record's grant.
CREATE = {
    "/api/arena/pull",
    "/api/arena/stop",
    "/api/arena/review",
    "/api/scenes",
    "/api/scenes/runs",
    "/api/data/versions",
    "/api/training/jobs",
    "/api/training/vla/runs",
    # Bindings are stored per workspace and resolve only that workspace's Hugging Face imports.
    "/api/training/foundation/datasets",
    "/api/launch",
}


class Scope:
    """One principal's access to the selected workspace, resolved once per request.

    ``workspace`` is the selected workspace ID, ``user`` the account, ``admin`` whether it is a platform
    administrator, ``role`` its "viewer" or "editor" grant in the workspace (None without one), ``editor``
    whether it may write (administrators edit every workspace) and ``legacy`` whether an administrator selected
    the ``legacy`` workspace of records without a grant. Grants are cached per kind for the request.
    ``authorize`` stores the instance on ``handler.resource_scope`` and sets ``path`` on it for ``response``.
    """

    def __init__(self, handler, principal, workspace):
        self.catalog = ResourceCatalog(handler.server.launch_root, handler.server.accounts)
        self.workspace = workspace
        self.user = principal["user"]
        self.admin = principal.get("admin") is True
        self.role = next(
            (w["role"] for w in principal.get("workspaces", []) if w["id"] == workspace), None
        )
        self.editor = bool(workspace and (self.admin or self.role == "editor"))
        self.legacy = self.admin and workspace == "legacy"
        self._scenes = None
        self._grants = {}

    def canonical(self, kind, identity):
        """Return the ID that carries the grant of ``identity``.

        Scenes are granted per scene file, so a scene revision ID maps to its file ID. The revision index is
        read once per request. Other kinds and unknown scene IDs are returned unchanged.
        """
        if kind == "scene":
            if self._scenes is None:
                from dozo.scenes import SceneStore

                self._scenes = {
                    rev["id"]: f["id"]
                    for f in SceneStore(self.catalog.root).library.read().values()
                    for rev in f["revisions"]
                }
            return self._scenes.get(identity, identity)
        return identity

    def allowed(self, kind, identity, entries=None):
        """Whether the selected workspace may use the record ``identity`` of ``kind``.

        True when its grant belongs to the selected workspace and is not archived. A grant whose publication is
        still in progress or failed counts as archived. A record without a grant is allowed only to a legacy
        administrator. ``entries`` is a grant map from ``grants``; without it the catalog is queried for this
        record. A non-string ID is never allowed.
        """
        if not isinstance(identity, str):
            return False
        key = self.canonical(kind, identity)
        row = self.catalog.entry(kind, key) if entries is None else entries.get((kind, key))
        if row is None:
            return self.legacy
        return not row["archived"] and row["workspace"] == self.workspace

    def grants(self, kind):
        """The grant map ``{(kind, id): row}`` of ``kind``, cached for the request.

        It holds this workspace's grants, or every workspace's for a legacy administrator, who must tell
        records of other workspaces apart from records without a grant.
        """
        if kind not in self._grants:
            self._grants[kind] = self.catalog.entries(
                workspace=None if self.legacy else self.workspace, kind=kind
            )
        return self._grants[kind]

    def visible(self, kind, identity):
        """``allowed`` against the cached grant map, for checking many IDs of one kind."""
        return self.allowed(kind, identity, self.grants(kind))

    def selection(self, kind):
        """The workspace filter for a store that pages in SQL, as ``(inclusive, ids)``.

        For a workspace member ``inclusive`` is True and ``ids`` are the records it may see. For a legacy
        administrator ``inclusive`` is False and ``ids`` are the granted records to leave out (other
        workspaces' or archived), so records without a grant remain. ``TrainingQueue.overview`` applies it as
        ``IN`` or ``NOT IN``.
        """
        entries = self.grants(kind)
        # Historical rows have no grant. A legacy administrator excludes grants to other workspaces.
        return not self.legacy, [
            key
            for (category, key), row in entries.items()
            if category == kind and (self.allowed(kind, key, entries) != self.legacy)
        ]

    def require(self, kind, identity):
        """Raise ``ScopeDenied`` unless ``allowed``.

        The research, scene and world transfer routes answer it with 404 and resource management with 403.
        """
        if not self.allowed(kind, identity):
            raise ScopeDenied("Resource unavailable in the selected workspace.")


def authorize(handler, path, principal, workspace_id):
    """Called after live session verification on GET, HEAD and every write; default is denial.

    Returns True when the request may reach its domain handler. Otherwise it has sent the JSON error and returns
    False: 403 without a selected workspace or a viewer/editor role in it, 403 for a write without editor access,
    404 for a record route (``DETAILS``) whose record is not granted to the selected workspace or is archived,
    and 403 "This operation requires administrator access." for any other route not admitted here. An
    administrator passes that last rule for site settings, node reclamation and installed scene assets, and a
    legacy administrator for every such route.

    Routes whose store is partitioned by workspace (the assistant, leaderboard, reconstructions, world transfer,
    templates, studies, RSI, workspace defaults) pass with an allowed method and their handlers recheck every
    record. Lists and shared reads pass and ``response`` filters them. Creates in ``CREATE`` pass and
    ``dependencies`` checks their inputs. ``access_gateway.allow`` is the only caller; this sets
    ``handler.resource_scope`` for the handlers that follow.
    """
    ctx = Scope(handler, principal, workspace_id)
    handler.resource_scope = ctx
    ctx.path = path
    write = handler.command not in ("GET", "HEAD")
    if not workspace_id or not (ctx.admin or ctx.role in ("viewer", "editor")):
        handler.json_reply(403, {"error": "Select an authorized workspace."})
        return False
    if path.startswith("/api/ra/"):
        # Conversations are partitioned by account and workspace in the store; editor-only actions check the role there.
        return True
    if path.startswith("/api/arena/"):
        # Leaderboard: members read results and snapshots and save their own preferences; exchange writes and
        # imports need an editor. Any other leaderboard path falls through to the rules below.
        from arena_api import IMPORT_ACTIONS, PREFERENCES, SNAPSHOT
        from arena_exchange import READ, WRITE
        if not write and READ.fullmatch(path):
            return True
        if handler.command == "POST" and path in WRITE and ctx.editor:
            return True
        if path == PREFERENCES and handler.command == "POST":
            return True
        if not write and SNAPSHOT.fullmatch(path):
            return True
        if path in IMPORT_ACTIONS and handler.command == "POST" and ctx.editor:
            return True
    if write and not ctx.editor:
        handler.json_reply(403, {"error": "Workspace editor access is required."})
        return False
    if path.startswith("/api/access/"):
        # Resource management applies its own rules in ``serve_management``.
        return True
    if not write and (
        path in LISTS
        or path in SHARED_READS
        or path in {"/api/runs", "/api/runs/insights", "/api/training/checkpoints"}
        or re.fullmatch(r"/api/research/config/[a-f0-9]{64}", path)
        or re.fullmatch(r"/api/scenes/assets/[a-z0-9_-]+/(preview\.obj|thumbnail)", path)
    ):
        return True
    if path == "/api/scenes/reconstructions" or path.startswith("/api/scenes/reconstructions/"):
        # Receipts and source bytes are workspace-partitioned and checked against their scene in the handler.
        return handler.command in ("GET", "HEAD", "POST")
    if path == "/api/scenes/worlds" or path.startswith("/api/scenes/worlds/"):
        # WorldStore partitions families by workspace. The handler rechecks all native dependencies.
        return handler.command in ("GET", "HEAD", "POST")
    if path == "/api/research/workspace-defaults":
        return handler.command in ("GET", "HEAD", "PUT")
    if not write and re.fullmatch(r"/api/scenes/templates/[0-9a-f]{64}", path):
        return True
    if path == "/api/scenes/templates":
        return handler.command in ("GET", "HEAD", "POST")
    if path.startswith("/api/studies/"):
        # The study store partitions runs by workspace. The handler rechecks every parent run.
        return handler.command in ("GET", "HEAD", "POST")
    if path.startswith("/api/rsi/"):
        # The RSI store partitions lines by workspace. The handler resolves every line and revision in it.
        return handler.command in ("GET", "HEAD", "POST")
    if write and path in CREATE:
        return True
    if path == "/api/sim/telemetry":
        # Live telemetry reads the physical workcell, which belongs to the workcell workspace.
        allowed = not write and (ctx.admin or workspace_id == "workcell")
    else:
        # The configured asset catalog and the publisher's public files are common lab infrastructure.
        # Changes to installed packages and project settings are restricted to administrators.
        allowed = ctx.admin and (
            ctx.legacy or path in ("/api/research/config", "/api/research/node-reclamation") or path.startswith("/api/scenes/assets/")
        )
        for pattern, kind in DETAILS:
            found = re.fullmatch(pattern, path)
            if found:
                visible = ctx.allowed(kind, found[1])
                if visible and kind == "vla":
                    # An evaluation (benchmark run) is visible only while the run it evaluates is visible too.
                    # An unreadable job record denies.
                    from dozo.data.native import open_native, plain_directory
                    run = ctx.catalog.root / "var/dozo/vla/runs" / found[1]
                    if plain_directory(run):
                        try:
                            with open_native(run / "job.json") as stream:
                                job = json.load(stream)
                            if job.get("kind") == "benchmark":
                                visible = ctx.visible("vla", job.get("parent_id"))
                        except (OSError, ValueError, AttributeError):
                            visible = False
                if visible:
                    return True
                # 404, not 403: another workspace's record must look the same as a missing one.
                handler.json_reply(404, {"error": "Resource unavailable in the selected workspace."})
                return False
    if not allowed:
        handler.json_reply(403, {"error": "This operation requires administrator access."})
    return allowed


def can_publish_observations(handler):
    """Whether this request may record physical observations from the workcell.

    Needs editor access in the ``workcell`` workspace (administrators included) or an administrator in the
    legacy workspace. A request without a resource scope, the unauthenticated loopback fixture, may.
    """
    ctx = getattr(handler, "resource_scope", None)
    return ctx is None or (ctx.editor and (ctx.legacy or ctx.workspace == "workcell"))


def workcell_capture_enabled(handler):
    """Whether saved device participation enables both the Onboard Computer and its camera.

    Reads the policy from the account database (``hardware_registry.admission_enabled``). A database error
    reads as disabled. Without an account directory only the unauthenticated test fixture counts as enabled.
    """
    from hardware_registry import admission_enabled
    accounts = getattr(handler.server, "accounts", None)
    if accounts is None:
        return bool(getattr(handler.server, "allow_unauthenticated_fixture", False))
    try:
        return admission_enabled(accounts, "camera")
    except sqlite3.Error:
        return False


def check_launch(handler, preset):
    """Gate a simulation launch of ``preset``; True lets ``preview_server`` start the run.

    Only the ``workcell`` preset records physical observations. It answers 403 unless
    ``can_publish_observations`` and 409 while device participation disables the Onboard Computer or camera,
    then returns False. Every other preset passes.
    """
    if preset != "workcell":
        return True
    if not can_publish_observations(handler):
        handler.json_reply(403, {"error": "The workcell workspace is required for physical observations."})
        return False
    if not workcell_capture_enabled(handler):
        handler.json_reply(409, {"error": "Enable the Onboard Computer and camera to record workcell observations."})
        return False
    return True


def visible_rows(handler, kind, rows):
    """Keep the rows of ``kind`` that the selected workspace may see, in their order.

    ``rows`` holds record IDs or dicts with an ``id``. Without a resource scope (the unauthenticated fixture)
    the rows are returned unchanged.
    """
    ctx = getattr(handler, "resource_scope", None)
    if not ctx:
        return rows
    entries = ctx.grants(kind)
    return [r for r in rows if ctx.allowed(kind, r if isinstance(r, str) else r["id"], entries)]


def ownership_write(handler):
    """Serialize a workspace store's first publication with retirement, after reading the request.

    Returns a context manager that holds the account authority's writer lock and rechecks that the user is
    still an active editor of the selected workspace (``AccountDirectory.ownership_write``). It raises
    ``PermissionError`` without an ``errno`` when access was revoked while the request was being read. Workspace
    deletion takes the same lock before it checks for remaining records, so nothing is written into a workspace
    being retired. Callers enter it after validating and hashing their input, so the lock covers only the
    write. Without a resource scope the unauthenticated fixture gets a no-op and anything else raises
    ``PermissionError``.
    """
    ctx = getattr(handler, "resource_scope", None)
    if ctx is None and getattr(handler.server, "allow_unauthenticated_fixture", False):
        return nullcontext()
    if ctx is None:
        raise PermissionError("Select an authorized workspace.")
    return handler.server.accounts.ownership_write(ctx.workspace, ctx.user, ctx.user)


@contextmanager
def native_publication(handler, kind):
    """Yield ``reserve(identity)`` for a native store that creates a record of ``kind``.

    The store calls ``reserve`` with the new ID before it writes. Each call takes the catalog's lock for that
    record and saves a grant for the selected workspace and user in the preparing state, rechecking editor
    access (``ScopeDenied`` when it is gone or the ID is granted elsewhere). Until the block exits the grant
    counts as archived, so lists and record routes hide the half-written record. On exit, also after an error,
    each grant is published if the native record exists and marked failed otherwise. Without a resource scope
    ``reserve`` does nothing.
    """
    ctx = getattr(handler, "resource_scope", None)
    with ExitStack() as stack:
        def reserve(identity):
            if ctx:
                stack.enter_context(ctx.catalog.publishing(kind, identity, ctx.workspace, ctx.user))
        yield reserve


def response(handler, status, data):
    """Filter native list APIs; detail and byte-stream routes are checked before opening the object.

    ``preview_server.Handler.json_reply`` calls this for every authenticated reply outside the account, admin and
    resource-management routes and sends what it returns. Only a 200 reply to GET or HEAD changes: list routes
    keep the workspace's rows, and job lists gain each row's ``owner`` from its grant; training worker health
    hides job IDs of other workspaces; a VLA runtime that is not ready reports only known issue codes;
    ``/api/runs`` and the checkpoint index keep visible records, and the index marks purge administrator-only;
    the launch status hides a run of another workspace. A filtered reply is a new object.
    """
    ctx = getattr(handler, "resource_scope", None)
    if not ctx or status != 200 or handler.command not in ("HEAD", "GET"):
        return data
    path = ctx.path
    if path in LISTS and isinstance(data, dict):
        kind, key = LISTS[path]
        data = {**data, key: visible_rows(handler, kind, data[key])}
        if path in OWNED_LISTS:
            # ponytail: /api/runs/library keeps its history ETag, so a reassigned owner shows after the next run change.
            grants = ctx.grants(kind)
            data[key] = [{**r, "owner": (grants.get((kind, r["id"])) or {}).get("owner")} if isinstance(r, dict) else r
                         for r in data[key]]
        if path == "/api/training/jobs" and "health" in data:
            health = dict(data["health"])
            health["workers"] = [
                {
                    **w,
                    "job_id": w["job_id"]
                    if w.get("job_id") and ctx.allowed("training", w["job_id"])
                    else None,
                }
                for w in health["workers"]
            ]
            data["health"] = health
        if path == "/api/training/vla" and "readiness" in data and not data["readiness"].get("ready"):
            # Readiness detail can name worker paths and probe output, which stay on the host.
            from dozo.training.vla_runs import unavailable
            data["readiness"] = unavailable(data["readiness"].get("issues", ()))
    elif path == "/api/runs":
        return visible_rows(handler, "run", data)
    elif path == "/api/launch" and data.get("run") and not ctx.allowed("run", data["run"].get("id")):
        data = {**data, "run": {}}
    elif path == "/api/training/checkpoints":
        # The index mixes training and VLA checkpoints; the ID prefix names the grant kind.
        rows = []
        for row in data["checkpoints"]:
            if not ctx.visible("vla" if row["id"].startswith("vla-") else "training", row["id"]):
                continue
            filtered = {**row, "benchmarks": visible_rows(handler, "vla", row.get("benchmarks", []))}
            if not ctx.admin:
                filtered["purge_blocked"] = "Permanent removal requires administrator access."
            rows.append(filtered)
        data = {**data, "checkpoints": rows}
    return data


def dependencies(handler, path, body):
    """Validate every native input before reading it, queueing work, or pinning its bytes.

    ``path`` is a create route and ``body`` its parsed JSON. Each input must be granted to the selected
    workspace: the source runs and label or split versions of a dataset version, the physical demonstrations
    and world recordings of a VLA run, the base or copied scene of a new scene, the scene and checkpoint of a
    scene recording, the dataset version and parent of a training run, and the scene recording and parent of a
    VLA run. Raises ``ScopeDenied`` (answered 404) for an input outside the workspace or a checkpoint purge by
    a non-administrator, and ``ValueError`` (400) for a malformed selection. Without a resource scope
    nothing is checked. Called by ``research_api`` and ``scene_api`` after the body is read.
    """
    ctx = getattr(handler, "resource_scope", None)
    if not ctx:
        return
    if path == "/api/data/versions":
        runs = body.get("run_ids")
        if not isinstance(runs, list):
            raise ValueError("Select the source runs.")
        for identity in runs:
            ctx.require("run", identity)
        for field in ("labels_from", "split_from"):
            if body.get(field) is not None:
                ctx.require("dataset", body[field])
    if path == "/api/training/vla/runs" and "physical_sources" in body:
        from dozo.scenes.worlds import WorldStore
        from dozo.scenes.world_trials import development_export
        from world_transfer_api import require_inputs
        store = WorldStore(ctx.catalog.root, ctx.workspace)
        rows = body["physical_sources"]
        if not isinstance(rows, list) or not 2 <= len(rows) <= store.profile["limits"]["max_worlds"]:
            raise ValueError("Select training and validation physical demonstrations.")
        for row in rows:
            if not isinstance(row, dict):
                raise ValueError("Select a physical demonstration.")
            # Every input of the world family, and a released development episode of the trial. A family of
            # another workspace is missing from this workspace's store and answers like any denied input.
            try:
                family = store.get(row.get("family_id"))
                require_inputs(ctx, family)
                development_export(family, row.get("trial_id"))
            except FileNotFoundError as exc:
                raise ScopeDenied("No accessible released physical episode.") from exc
    if path == "/api/training/vla/runs" and "world_sources" in body:
        if not isinstance(body["world_sources"], list):
            raise ValueError("Invalid world training selection.")
        from dozo.scenes.worlds import WorldStore, selected_scene
        families = WorldStore(ctx.catalog.root, ctx.workspace)
        if not 2 <= len(body["world_sources"]) <= families.profile["limits"]["max_worlds"]:
            raise ValueError("Select a supported number of training and validation worlds.")
        seen_families = {}
        for row in body["world_sources"]:
            if not isinstance(row, dict):
                raise ValueError("Invalid world training recording.")
            # The recording, the family's reference scene and the scene of the selected world. Each family is
            # read once per request.
            ctx.require("scene-run", row.get("run_id"))
            key = row.get("family_id")
            if not isinstance(key, str):
                raise ValueError("Select a registered world family.")
            if key not in seen_families:
                seen_families[key] = families.get(key)
            family = seen_families[key]
            ctx.require("scene", family["scene_id"])
            ctx.require("scene", selected_scene(family, row.get("world_id")))
    # Body fields that name one native input, per create route.
    keys = {
        "/api/scenes": (("base_scene", "scene"), ("copy_from", "scene")),
        "/api/scenes/runs": (("scene_id", "scene"), ("checkpoint_id", "vla")),
        "/api/training/jobs": (("version_id", "dataset"), ("parent_job_id", "training")),
        "/api/training/vla/runs": (("scene_run_id", "scene-run"), ("parent_id", "vla")),
    }
    for key, kind in keys.get(path, ()):
        if body.get(key) is not None:
            ctx.require(kind, body[key])
    if path == "/api/training/jobs" and "request_id" in body:
        key = body["request_id"]
        if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,96}", key):
            raise ValueError("Invalid request identifier.")
    if path.startswith("/api/training/checkpoints/") and body.get("action") == "purge" and not ctx.admin:
        raise ScopeDenied("Permanent checkpoint removal requires administrator access.")


def assignment_inputs(ctx, kind, identity, target):
    """Moving a derived record gives access to its pinned inputs. Require those grants first.

    Before an administrator assigns ``identity`` to the workspace ``target``, every input it pins must already
    be granted to ``target`` and not be archived: the source runs and label version of a dataset version, the
    dataset version and parent of a training run, the parent and scene recordings of a VLA run, the scene and
    checkpoint of a scene recording, and the scenes each revision of a scene was copied from. A physical
    (``workcell`` preset) run may only move to the ``workcell`` workspace. Raises ``Conflict`` (409) otherwise.
    Called by ``serve_management``.
    """
    root = ctx.catalog.root
    parents = []
    if kind == "run":
        from workbench_runs import current_job, record

        row = record(root, identity, current_job(root))
        if row and row.get("preset") == "workcell" and target != "workcell":
            raise Conflict("Assign physical observations to the workcell workspace.")
    if kind == "dataset":
        from dozo.data import DatasetStore

        row = DatasetStore(root).get(identity)
        parents.extend(("run", source["run_id"]) for source in row["sources"])
        if row.get("annotations"):
            parents.append(("dataset", row["annotations"]["from_version"]))
    if kind == "training":
        from dozo.training import TrainingQueue

        job = TrainingQueue(root).get(identity)
        parents.append(("dataset", job["version_id"]))
        if job.get("parent_job_id"):
            parents.append(("training", job["parent_job_id"]))
    if kind == "vla":
        from dozo.training import vla_runs

        row = vla_runs.record(vla_runs.run_path(root, identity))
        if row.get("parent_id"):
            parents.append(("vla", row["parent_id"]))
        if row.get("scene_input"):
            parents.append(("scene-run", row["scene_input"]["run_id"]))
            parents.extend(("scene-run", item["run_id"]) for item in row["scene_input"].get("sources", []))
    if kind == "scene-run":
        from dozo.scenes import runtime

        row = runtime.status(runtime.run_folder(root, identity))
        parents.append(("scene", ctx.canonical("scene", row["scene_id"])))
        if row.get("checkpoint_id"):
            parents.append(("vla", row["checkpoint_id"]))
    if kind == "scene":
        from dozo.scenes import SceneStore

        store = SceneStore(root)
        file = store.library.file(identity)
        for rev in file["revisions"]:
            row = store.get(rev["id"])
            if row.get("copied_from"):
                parents.append(("scene", ctx.canonical("scene", row["copied_from"])))
    for key in set(parents):
        row = ctx.catalog.entry(*key)
        if not row or row["workspace"] != target or row["archived"]:
            raise Conflict("Assign this record's input resources to the target workspace first.")


def managed_rows(ctx, kinds, workspace=None, owner=None, search=""):
    """Yield the resource-management rows of ``kinds`` that the caller may see, unsorted.

    Non-administrators see only the selected workspace. An administrator sees every workspace, or the one
    named by ``workspace``, where ``"legacy"`` selects the existing lab resources (no grant, or assigned to
    legacy). ``owner`` keeps one owner's records and ``search``, already case-folded, is a substring of the ID
    and name. Records whose grant is still being published, or whose publication failed, are left out. Rows are
    shaped by ``managed_item``.
    """
    entries = ctx.catalog.entries(
        workspace=(workspace if workspace != "legacy" else None) if ctx.admin else ctx.workspace
    )
    selected = None
    # Limit the native scan to granted IDs unless an administrator needs records without a grant too.
    if not ctx.admin or (workspace and workspace != "legacy"):
        selected = {}
        for (kind, key), grant in entries.items():
            if kind in kinds and (not owner or grant["owner"] == owner):
                selected.setdefault(kind, []).append(key)
    # Administrators manage assignments across workspaces, including archived dependencies.
    visible_parent = None if ctx.admin else lambda identity: ctx.visible("vla", identity)
    for row in native_inventory(ctx.catalog, kinds, selected, visible_vla_parent=visible_parent):
        grant = entries.get((row["kind"], row["id"]))
        current = grant["workspace"] if grant else "legacy"
        actor = grant["owner"] if grant else None
        if (
            not ctx.admin
            and current != ctx.workspace
            or workspace
            and current != workspace
            or owner
            and owner != actor
            or search
            and search not in (row["id"] + " " + row["name"]).casefold()
        ):
            continue
        archived = bool(grant and grant["archived"])
        if not (grant and grant.get("publication")):
            yield managed_item(ctx, row, current, actor, archived)


def managed_item(ctx, row, current, actor, archived):
    """Shape one management row and list the actions the caller may take on it.

    ``current`` is the record's workspace (``"legacy"`` without a grant), ``actor`` its owner and ``archived``
    the catalog's flag. Administrators and editors may archive or restore a file and rename an active one.
    Administrators may also archive or restore any other record, assign any record and purge an archived file.
    Viewers get no actions. ``serve_management`` accepts only an action listed here.
    """
    actions = []
    if ctx.admin or ctx.editor and row["kind"] == "file":
        actions.append("restore" if archived else "archive")
        if row["kind"] == "file" and not archived:
            actions.append("rename")
    if ctx.admin:
        actions.append("assign")
        if row["kind"] == "file" and archived:
            actions.append("purge")
    return {
        **row,
        "owner": actor,
        "workspace": None if current == "legacy" else current,
        # Archiving in the catalog wins; otherwise the native store's own state, such as a scene in its trash.
        "state": "archived" if archived else row.get("state", "active"),
        "actions": actions,
    }


def managed_page(ctx, kinds, workspace, owner, search, offset, limit):
    """Return ``(rows, total)`` for one page of the resource inventory across ``kinds``.

    Kinds are concatenated in sorted order and ``offset`` and ``limit`` count rows across them. Dataset
    versions, training runs and files are counted and paged in SQL after pending publications are settled.
    Runs, scenes, scene recordings and VLA runs are listed and sorted by name in memory. Non-administrators are
    limited to the selected workspace.
    """
    page, total = [], 0
    for kind in sorted(kinds):
        start = max(0, offset - total)
        remaining = limit - len(page)
        if kind in ("dataset", "training", "file"):
            ctx.catalog.reconcile_publications(kind, workspace=workspace if ctx.admin else ctx.workspace)
            count, native = sql_inventory_page(ctx.catalog, kind, workspace if ctx.admin else ctx.workspace,
                                               owner, search, start, remaining)
            page.extend(managed_item(ctx, *row) for row in native)
        else:
            # File-backed native stores have no sortable name index.
            rows = sorted(managed_rows(ctx, {kind}, workspace, owner, search),
                          key=lambda r: (r["name"].casefold(), r["id"]))
            count = len(rows)
            page.extend(rows[start:start + remaining])
        total += count
    return page, total


@lru_cache(maxsize=1)
def upload_slots():
    """The process-wide semaphore of ``max_parallel_uploads`` concurrent file uploads."""
    return BoundedSemaphore(limits()["max_parallel_uploads"])


def serve_management(handler, path, principal, workspace_id):
    """Use only after session verification and origin/CSRF validation for writes.

    Serves resource management under ``/api/access/`` for ``access_gateway.allow``. Viewers and editors of the
    selected workspace, and platform administrators, may read. Writes need editor access.

    - GET/HEAD ``/api/access/audit`` (administrators): one JSON page of the audit log, or ``?format=csv`` as a
      CSV attachment.
    - GET/HEAD ``/api/access/resources?kind&workspace&owner&q&offset``: one page ``{"resources", "total",
      "truncated", "next_offset"}``. Only an administrator may name another workspace.
    - GET/HEAD ``/api/access/files/<file id>``: the file as an attachment. Archived files cannot be downloaded,
      and non-administrators download only from the selected workspace.
    - POST ``/api/access/files?name[&workspace&owner]``: store the raw request body as a file; 201 ``{"file"}``,
      413 over ``max_upload_bytes`` or without a length, 429 while every upload slot is busy. Only an
      administrator may choose another workspace or owner.
    - POST ``/api/access/resources`` ``{"kind", "id", "action", ...}``: archive, restore, rename (``name``),
      purge, or assign (``workspace``, ``owner``), only when the caller's inventory row lists the action; 200
      ``{"ok": true}``.

    Errors: 400 invalid input, 403 access, 404 unknown route or record, 409 conflicting state or a full quota,
    503 storage. The catalog rechecks the role under the account writer lock for every change.
    """
    ctx = Scope(handler, principal, workspace_id)
    if not (ctx.admin or ctx.role in ("viewer", "editor")):
        return handler.json_reply(403, {"error": "Select an authorized workspace."})
    try:
        # Each parameter may appear once; strict parsing rejects a malformed query string.
        parsed = parse_qs(
            urlsplit(handler.path).query, keep_blank_values=True, max_num_fields=8, strict_parsing=True
        )
        if any(len(v) != 1 for v in parsed.values()):
            raise ValueError("Repeated query parameter.")
        args = {k: v[0] for k, v in parsed.items()}
        read = handler.command in ("GET", "HEAD")
        if path == "/api/access/audit" and read and ctx.admin:
            query = audit_log.parse(args)
            if args.get("format") == "csv":
                data = audit_log.export(ctx.catalog.file, query)
                handler.send_response(200)
                handler.send_header("Content-Type", "text/csv; charset=utf-8")
                handler.send_header("Content-Length", str(len(data)))
                handler.send_header("Cache-Control", "no-store")
                handler.send_header("Content-Disposition", f'attachment; filename="dozo-audit-{date.today().isoformat()}.csv"')
                handler.end_headers()
                if handler.command != "HEAD":
                    handler.wfile.write(data)
                return None
            return handler.json_reply(200, audit_log.page(ctx.catalog.file, query, limits()["inventory_page_size"]))
        if path == "/api/access/resources" and read:
            if set(args) - {"owner", "workspace", "q", "kind", "offset"}:
                raise ValueError("Unknown resource filter.")
            kinds = {args["kind"]} if args.get("kind") else KINDS
            offset = int(args.get("offset", 0))
            if not kinds <= KINDS or offset < 0:
                raise ValueError("Invalid resource filter.")
            if args.get("workspace") and not ctx.admin and args["workspace"] != ctx.workspace:
                raise ScopeDenied("Workspace unavailable.")
            size = limits()["inventory_page_size"]
            rows, total = managed_page(ctx, kinds, args.get("workspace"), args.get("owner"),
                                       args.get("q", "").casefold(), offset, size)
            stop = offset + size
            return handler.json_reply(200, {"resources": rows, "total": total, "truncated": stop < total,
                                            "next_offset": stop if stop < total else None})
        file = re.fullmatch(r"/api/access/files/(file-[a-f0-9]{32})", path)
        if file and read:
            name, size, content = ctx.catalog.download(
                file[1], None if ctx.admin else ctx.workspace, include_content=handler.command != "HEAD"
            )
            handler.send_response(200)
            handler.send_header("Content-Type", "application/octet-stream")
            handler.send_header(
                "Content-Disposition", "attachment; filename*=UTF-8''" + quote(name, safe="")
            )
            handler.send_header("Content-Length", str(size))
            handler.send_header("Cache-Control", "private, no-store")
            handler.send_header("X-Content-Type-Options", "nosniff")
            handler.end_headers()
            if handler.command != "HEAD":
                handler.wfile.write(content)
            return
        if read or handler.command != "POST":
            return handler.json_reply(404, {"error": "Unknown resource endpoint."})
        if not ctx.editor and not ctx.admin:
            raise ScopeDenied("Workspace editor access is required.")
        if path == "/api/access/files":
            if set(args) - {"name", "workspace", "owner"}:
                raise ValueError("Unknown upload option.")
            name = display_name(args.get("name"))
            target = args.get("workspace", workspace_id)
            owner = args.get("owner", ctx.user)
            if not target or (not ctx.admin and (target != workspace_id or owner != ctx.user)):
                raise ScopeDenied("Workspace unavailable.")
            if not handler.server.accounts.valid_owner(target, owner):
                raise ValueError("Choose an active workspace member as owner.")
            # The file is the raw body, so its declared length must be a plain decimal within the limit.
            raw = handler.headers.get("Content-Length", "")
            if (
                handler.headers.get("Transfer-Encoding")
                or len(raw) > 12
                or not raw.isascii()
                or not raw.isdigit()
                or int(raw) > limits()["max_upload_bytes"]
            ):
                return handler.json_reply(
                    413, {"error": "The file exceeds the upload limit or its length is missing."}
                )
            # Refuse rather than queue when every slot is busy, so slow uploads cannot hold more threads.
            slots = upload_slots()
            if not slots.acquire(blocking=False):
                return handler.json_reply(429, {"error": "Uploads are busy. Try again shortly."})
            try:
                content = handler.rfile.read(int(raw))
                if len(content) != int(raw):
                    raise ValueError("The file upload was interrupted.")
                row = ctx.catalog.upload(name, content, target, owner, actor=ctx.user)
            finally:
                slots.release()
            return handler.json_reply(201, {"file": row})
        if path != "/api/access/resources" or args:
            return handler.json_reply(404, {"error": "Unknown resource endpoint."})
        from research_api import read_body
        from dozo.core.research_config import research_config

        body = read_body(handler, research_config().api.max_body_bytes)
        kind, identity, action = body.get("kind"), body.get("id"), body.get("action")
        extra = {
            "assign": {"workspace", "owner"},
            "archive": set(),
            "restore": set(),
            "rename": {"name"},
            "purge": set(),
        }
        if (
            not isinstance(kind, str)
            or kind not in KINDS
            or not isinstance(identity, str)
            or not isinstance(action, str)
            or action not in extra
            or set(body) != {"kind", "id", "action"} | extra[action]
        ):
            raise ValueError("Invalid resource operation.")
        # Resolve the record through the caller's own inventory, so the listing's workspace and role rules
        # decide which actions are possible.
        row = next((r for r in managed_rows(ctx, {kind}) if r["id"] == identity), None)
        if row is None or action not in row["actions"]:
            raise ScopeDenied("Resource or action unavailable.")
        if action == "assign":
            target, owner = body["workspace"], body["owner"]
            if (
                not isinstance(target, str)
                or not isinstance(owner, str)
                or not handler.server.accounts.valid_owner(target, owner)
            ):
                raise ValueError("Choose an active owner with access to the target workspace.")
            if target != "legacy" and row["workspace"] != target:
                assignment_inputs(ctx, kind, identity, target)
        # The catalog rechecks the role under the account writer lock and records the change in the audit log.
        ctx.catalog.change(
            kind,
            identity,
            action,
            workspace=ctx.workspace,
            user=body.get("owner", ctx.user),
            name=body.get("name"),
            target=body.get("workspace"),
            admin=ctx.admin,
            actor=ctx.user,
        )
        return handler.json_reply(200, {"ok": True})
    except PermissionError as exc:
        return handler.json_reply(403, {"error": str(exc)})
    except Conflict as exc:
        return handler.json_reply(409, {"error": str(exc)})
    except KeyError:
        return handler.json_reply(404, {"error": "Resource unavailable."})
    except (ValueError, TypeError) as exc:
        return handler.json_reply(400, {"error": str(exc)})
    except (OSError, sqlite3.Error):
        logging.exception("Workspace storage unavailable")
        return handler.json_reply(503, {"error": "Workspace storage is unavailable."})
