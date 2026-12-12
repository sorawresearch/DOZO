"""Authorization for the research host's native records, their derivatives, and attached files."""

from contextlib import ExitStack, contextmanager, nullcontext
from functools import lru_cache
import json
import logging
import re
import sqlite3
from threading import BoundedSemaphore
from urllib.parse import parse_qs, quote, urlsplit

from resource_catalog import (
    Conflict,
    ResourceCatalog,
    ScopeDenied,
    display_name,
    limits,
    native_inventory,
    sql_inventory_page,
)

KINDS = {"run", "scene", "scene-run", "dataset", "training", "vla", "file"}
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
CREATE = {
    "/api/arena/pull",
    "/api/arena/stop",
    "/api/arena/review",
    "/api/scenes",
    "/api/scenes/runs",
    "/api/data/versions",
    "/api/training/jobs",
    "/api/training/vla/runs",
    # Bindings are stored per workspace and resolve only that workspace's Hub imports.
    "/api/training/foundation/datasets",
    "/api/launch",
}


class Scope:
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
        if not isinstance(identity, str):
            return False
        key = self.canonical(kind, identity)
        row = self.catalog.entry(kind, key) if entries is None else entries.get((kind, key))
        if row is None:
            return self.legacy
        return not row["archived"] and row["workspace"] == self.workspace

    def grants(self, kind):
        if kind not in self._grants:
            self._grants[kind] = self.catalog.entries(
                workspace=None if self.legacy else self.workspace, kind=kind
            )
        return self._grants[kind]

    def visible(self, kind, identity):
        return self.allowed(kind, identity, self.grants(kind))

    def selection(self, kind):
        entries = self.grants(kind)
        # Historical rows have no grant. A legacy administrator excludes grants to other workspaces.
        return not self.legacy, [
            key
            for (category, key), row in entries.items()
            if category == kind and (self.allowed(kind, key, entries) != self.legacy)
        ]

    def require(self, kind, identity):
        if not self.allowed(kind, identity):
            raise ScopeDenied("Resource unavailable in the selected workspace.")


def authorize(handler, path, principal, workspace_id):
    """Called after live session verification on GET, HEAD and every write; default is denial."""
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
                handler.json_reply(404, {"error": "Resource unavailable in the selected workspace."})
                return False
    if not allowed:
        handler.json_reply(403, {"error": "This operation requires administrator access."})
    return allowed


def can_publish_observations(handler):
    ctx = getattr(handler, "resource_scope", None)
    return ctx is None or (ctx.editor and (ctx.legacy or ctx.workspace == "workcell"))


def workcell_capture_enabled(handler):
    from hardware_registry import admission_enabled
    accounts = getattr(handler.server, "accounts", None)
    if accounts is None:
        return bool(getattr(handler.server, "allow_unauthenticated_fixture", False))
    try:
        return admission_enabled(accounts, "camera")
    except sqlite3.Error:
        return False


def check_launch(handler, preset):
    if preset != "workcell":
        return True
    if not can_publish_observations(handler):
        handler.json_reply(403, {"error": "The workcell workspace is required for physical observations."})
        return False
    if not workcell_capture_enabled(handler):
        handler.json_reply(409, {"error": "Enable the onboard computer and camera to record workcell observations."})
        return False
    return True


def visible_rows(handler, kind, rows):
    ctx = getattr(handler, "resource_scope", None)
    if not ctx:
        return rows
    entries = ctx.grants(kind)
    return [r for r in rows if ctx.allowed(kind, r if isinstance(r, str) else r["id"], entries)]


def ownership_write(handler):
    """Serialize a workspace store's first publication with retirement, after reading the request."""
    ctx = getattr(handler, "resource_scope", None)
    if ctx is None and getattr(handler.server, "allow_unauthenticated_fixture", False):
        return nullcontext()
    if ctx is None:
        raise PermissionError("Select an authorized workspace.")
    return handler.server.accounts.ownership_write(ctx.workspace, ctx.user, ctx.user)


@contextmanager
def native_publication(handler, kind):
    ctx = getattr(handler, "resource_scope", None)
    with ExitStack() as stack:
        def reserve(identity):
            if ctx:
                stack.enter_context(ctx.catalog.publishing(kind, identity, ctx.workspace, ctx.user))
        yield reserve


def response(handler, status, data):
    """Filter native list APIs; detail and byte-stream routes are checked before opening the object."""
    ctx = getattr(handler, "resource_scope", None)
    if not ctx or status != 200 or handler.command not in ("HEAD", "GET"):
        return data
    path = ctx.path
    if path in LISTS and isinstance(data, dict):
        kind, key = LISTS[path]
        data = {**data, key: visible_rows(handler, kind, data[key])}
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
            from dozo.training.vla_runs import unavailable
            data["readiness"] = unavailable(data["readiness"].get("issues", ()))
    elif path == "/api/runs":
        return visible_rows(handler, "run", data)
    elif path == "/api/launch" and data.get("run") and not ctx.allowed("run", data["run"].get("id")):
        data = {**data, "run": {}}
    elif path == "/api/training/checkpoints":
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
    """Validate every native input before reading it, queueing work, or pinning its bytes."""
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
            ctx.require("scene-run", row.get("run_id"))
            key = row.get("family_id")
            if not isinstance(key, str):
                raise ValueError("Select a registered world family.")
            if key not in seen_families:
                seen_families[key] = families.get(key)
            family = seen_families[key]
            ctx.require("scene", family["scene_id"])
            ctx.require("scene", selected_scene(family, row.get("world_id")))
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
    """Moving a derived record gives access to its pinned inputs. Require those grants first."""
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
    entries = ctx.catalog.entries(
        workspace=(workspace if workspace != "legacy" else None) if ctx.admin else ctx.workspace
    )
    selected = None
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
        "state": "archived" if archived else "active",
        "actions": actions,
    }


def managed_page(ctx, kinds, workspace, owner, search, offset, limit):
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
    return BoundedSemaphore(limits()["max_parallel_uploads"])


def serve_management(handler, path, principal, workspace_id):
    """Use only after session verification and origin/CSRF validation for writes."""
    ctx = Scope(handler, principal, workspace_id)
    if not (ctx.admin or ctx.role in ("viewer", "editor")):
        return handler.json_reply(403, {"error": "Select an authorized workspace."})
    try:
        parsed = parse_qs(
            urlsplit(handler.path).query, keep_blank_values=True, max_num_fields=8, strict_parsing=True
        )
        if any(len(v) != 1 for v in parsed.values()):
            raise ValueError("Repeated query parameter.")
        args = {k: v[0] for k, v in parsed.items()}
        read = handler.command in ("GET", "HEAD")
        if path == "/api/access/audit" and read and ctx.admin:
            return handler.json_reply(200, {"events": ctx.catalog.audit()})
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
