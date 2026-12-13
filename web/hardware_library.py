"""The hardware library: registered models with their descriptions, packages and linked sources.

Members who can view the workcell read the library. Platform administrators change it. A library
entry extends a registered hardware model, so devices, participation and Spatial keep one model ID.
"""

import json
import logging
import shutil
import re
import sqlite3
import tempfile
import time
import threading
from urllib.parse import parse_qs, unquote, urlsplit

from access_capabilities import effective_access
from auth_routes import session_token
from dozo.hardware import packages, sources
from dozo.scenes.assets import digest
from hardware_registry import CATEGORIES, InventoryConflict, _change
from json_request import request_body
from workbench_http import PRIVATE_REVALIDATE, serve_revalidated_file


BASE = "/api/hardware/library"
PACKAGE = re.compile(BASE + r"/packages/([a-f0-9]{64})(?:/files/(.+))?\Z")
SOURCE = re.compile(BASE + r"/sources/([a-z0-9][a-z0-9-]{0,63})(?:/(catalog|image))?\Z")
ACTION = "hardware-library"
TAG = re.compile(r"[a-z0-9][a-z0-9 .+_-]{0,39}\Z")


def kinds():
    configured = packages.limits()["kinds"]
    if set(configured) != set(CATEGORIES):
        raise ValueError("The hardware library kinds must list every hardware category.")
    return configured


def catalog_profile():
    """Profile maps from a public catalog's sections to a category and type, and from folder prefixes to makers."""
    settings, groups = packages.limits(), kinds()
    sections, makers = settings.get("catalog_sections", {}), settings.get("makers", {})
    for name, pair in sections.items():
        if not (isinstance(pair, list) and len(pair) == 2 and pair[0] in groups and (pair[1] is None or pair[1] in groups[pair[0]])):
            raise ValueError(f"The catalog section {name!r} must map to a hardware category and one of its types or null.")
    for prefix, maker in makers.items():
        if not (isinstance(maker, str) and 0 < len(maker) <= 80 and maker.isprintable()):
            raise ValueError(f"The maker for {prefix!r} must be single-line text up to 80 characters.")
    return sections, makers


def catalog_entries(root, source):
    """Catalog rows with the category, type and maker the profile assigns. The longest folder prefix names the maker."""
    sections, makers = catalog_profile()
    entries = []
    for row in sources.catalog(root, source):
        category, kind = sections.get(row["section"], (None, None))
        prefix = max((p for p in makers if row["folder"] == p or row["folder"].startswith(p + "_")), key=len, default=None)
        entries.append({**row, "category": category, "kind": kind, "maker": makers.get(prefix)})
    return entries


def _actor(authority, db, handler, write):
    actor = authority._principal(db, session_token(handler), touch=False)
    if not actor or not effective_access(actor)["workcell_view"]:
        raise PermissionError("Workcell access is required to read the hardware library.")
    if write and not actor["admin"]:
        raise PermissionError("Platform administrator access is required to change the hardware library.")
    return actor


def _summary(root, package):
    if not package:
        return None
    try:
        return packages.read_summary(root, package)
    except (KeyError, OSError, ValueError, TypeError, AttributeError):
        return {"id": package, "missing": True}


def counts(db):
    """How many models, devices and linked sources the library holds, for the tab labels of any part."""
    return {key: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for key, table in (("entries", "hardware_models"), ("devices", "hardware_devices"), ("sources", "hardware_sources"))}


def _devices(db, admin):
    devices = [dict(row) for row in db.execute(
        "SELECT id,name,model_id,role,interface,identifier,observation,revision FROM hardware_devices ORDER BY name,id")]
    if not admin:
        for device in devices:
            device["identifier"] = ""
    return devices


def _linked(db):
    return [{"id": r["id"], "kind": r["kind"], "repository": r["repository"], "group": r["grp"],
             "revision": r["revision"], "commit": r["commit_sha"], "label": r["label"],
             "added_by": r["added_by"], "added": r["added"]}
            for r in db.execute("SELECT * FROM hardware_sources ORDER BY added")]


def snapshot_part(db, admin, part):
    """The Devices and Sources tabs read only their own rows: neither reads a package manifest."""
    if part == "devices":
        return {"can_edit": admin, "counts": counts(db), "devices": _devices(db, admin),
                "models": [dict(row) for row in db.execute("SELECT id,name FROM hardware_models ORDER BY manufacturer,name,id")]}
    if part == "sources":
        settings = packages.limits()
        uploads = db.execute("""SELECT COUNT(*) FROM hardware_models m LEFT JOIN hardware_library l ON l.model_id=m.id
                                WHERE l.source IS NULL OR l.source=''""").fetchone()[0]
        return {"can_edit": admin, "counts": counts(db), "sources": _linked(db), "uploads": uploads,
                "suggested_sources": settings["suggested_sources"]}
    raise ValueError("Read part=devices, part=sources or the whole library.")


def snapshot(db, root, admin):
    details = {row["model_id"]: dict(row) for row in db.execute(
        """SELECT l.*,EXISTS(SELECT 1 FROM hardware_package_imports i
                   WHERE i.package=l.package AND i.provenance=l.source) AS verified FROM hardware_library l""")}
    devices = _devices(db, admin)
    devices_by_model = {}
    for device in devices:
        devices_by_model.setdefault(device["model_id"], []).append(device["id"])
    entries = []
    for row in db.execute("SELECT * FROM hardware_models ORDER BY manufacturer,name,id"):
        extra = details.get(row["id"], {})
        entries.append({
            **dict(row),
            "kind": extra.get("kind", ""),
            "tags": json.loads(extra.get("tags") or "[]"),
            "description": extra.get("description", ""),
            "license": extra.get("license", ""),
            "version": extra.get("version", ""),
            "package": _summary(root, extra.get("package")),
            "source": json.loads(extra["source"]) if extra.get("source") else None,
            "source_verified": bool(extra.get("verified")) if extra.get("source") else None,
            "devices": devices_by_model.get(row["id"], []),
        })
    settings = packages.limits()
    return {"can_edit": admin, "categories": CATEGORIES, "kinds": kinds(), "entries": entries, "devices": devices,
            "sources": _linked(db), "counts": counts(db), "suggested_sources": settings["suggested_sources"],
            "upload_bytes": settings["upload_bytes"]}


def _text(body, key, cap, lines=False):
    value = body.get(key, "")
    if not isinstance(value, str) or len(value) > cap or any(not (c.isprintable() or (lines and c == "\n")) for c in value):
        raise ValueError(f"{key.capitalize()} must be {'text' if lines else 'single-line text'} up to {cap} characters.")
    return value.strip()


def _source_row(db, key):
    row = db.execute("SELECT * FROM hardware_sources WHERE id=?", (key,)).fetchone()
    if not row:
        raise InventoryConflict("This source is no longer linked. Refresh the library.")
    return {"id": row["id"], "kind": row["kind"], "repository": row["repository"], "group": row["grp"],
            "commit": row["commit_sha"]}


def save_entry(db, root, body):
    allowed = {"action", "id", "revision", "name", "manufacturer", "category", "kind", "tags",
               "description", "license", "version", "package", "source"}
    if set(body) - allowed or not {"action", "id", "revision", "name", "manufacturer", "category"} <= set(body):
        raise ValueError("Unexpected library fields.")
    _change(db, {"action": "save_model", **{k: body[k] for k in ("id", "revision", "name", "manufacturer", "category")}})
    kind = _text(body, "kind", 40)
    if kind and kind not in kinds()[body["category"]]:
        raise ValueError("Choose a type listed for this category.")
    tags = body.get("tags", [])
    if not isinstance(tags, list) or len(tags) > 16 or any(not isinstance(t, str) for t in tags):
        raise ValueError("Add at most 16 text tags.")
    tags = list(dict.fromkeys(t.strip().lower() for t in tags))
    if any(not TAG.fullmatch(t) for t in tags):
        raise ValueError("Tags use up to 40 lowercase letters, digits, spaces or . + _ -.")
    # Fields left out keep their saved values, so an edit does not need the original source link.
    saved = db.execute("SELECT package,source FROM hardware_library WHERE model_id=?", (body["id"],)).fetchone()
    package = body["package"] if "package" in body else saved and saved["package"]
    if package is not None and "package" in body:
        try:
            packages.read_manifest(root, package)
        except KeyError:
            raise InventoryConflict("This model package is unavailable. Upload or import it again.") from None
    provenance = body.get("source")
    if "source" not in body:
        provenance = json.loads(saved["source"]) if saved and package == saved["package"] and saved["source"] else None
    elif provenance is not None:
        if not isinstance(provenance, dict) or set(provenance) - {"id", "path"} or "id" not in provenance:
            raise ValueError("Name a linked source and folder.")
        folder = provenance.get("path") or ""
        source = _source_row(db, provenance["id"])
        receipt = db.execute("""SELECT provenance FROM hardware_package_imports
                                WHERE package=? AND source_id=? AND folder=?""", (package, source["id"], folder)).fetchone()
        if not receipt or json.loads(receipt["provenance"]) != sources.describe(source, folder):
            raise InventoryConflict("The selected package does not match this pinned import. Import it again or use Lab upload.")
        provenance = json.loads(receipt["provenance"])
    db.execute("""INSERT INTO hardware_library(model_id,kind,tags,description,license,version,package,source)
                  VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(model_id) DO UPDATE SET kind=excluded.kind,tags=excluded.tags,
                  description=excluded.description,license=excluded.license,version=excluded.version,
                  package=excluded.package,source=excluded.source""",
               (body["id"], kind, json.dumps(tags), _text(body, "description", 2000, lines=True), _text(body, "license", 80),
                _text(body, "version", 40), package or None, json.dumps(provenance) if provenance else None))


def remember_draft(db, identity):
    db.execute("""INSERT INTO hardware_package_drafts VALUES(?,?)
                  ON CONFLICT(package) DO UPDATE SET touched=excluded.touched""", (identity, time.time()))


def collect_drafts(db, root, now=None):
    """Only never-published drafts expire. Version pins protect every committed model and its history."""
    cutoff = (time.time() if now is None else now) - packages.limits()["draft_retention_s"]
    rows = db.execute("""SELECT package FROM hardware_package_drafts WHERE touched < ?
                        AND package NOT IN (SELECT package FROM hardware_package_versions)
                        ORDER BY touched LIMIT 64""", (cutoff,)).fetchall()
    if not rows:
        return
    with packages.package_lock(root):
        for row in rows:
            identity = row["package"]
            folder = packages.store_root(root) / identity
            # An identical reupload may have just been published while its DB receipt waits on this transaction.
            if folder.is_dir():
                if folder.stat().st_mtime > cutoff:
                    continue
                shutil.rmtree(folder)
            db.execute("DELETE FROM hardware_package_imports WHERE package=?", (identity,))
            db.execute("DELETE FROM hardware_package_drafts WHERE package=?", (identity,))


def start_package_maintenance(authority, root):
    stop = threading.Event()

    def maintain():
        while not stop.is_set():
            try:
                with authority.transaction() as db:
                    collect_drafts(db, root)
            except (OSError, sqlite3.Error) as error:
                logging.warning("Hardware draft cleanup deferred (%s)", type(error).__name__)
            stop.wait(packages.limits()["draft_sweep_s"])

    threading.Thread(target=maintain, name="hardware-package-retention", daemon=True).start()
    return stop


def _query(handler, *keys):
    query = parse_qs(urlsplit(handler.path).query, keep_blank_values=True, max_num_fields=len(keys))
    if set(query) - set(keys) or any(len(v) != 1 for v in query.values()):
        raise ValueError("Invalid query.")
    return {k: v[0] for k, v in query.items()}


def serve(handler, path):
    authority, root = handler.server.accounts, handler.server.launch_root
    read = handler.command in ("GET", "HEAD")
    package_match, source_match = PACKAGE.fullmatch(path), SOURCE.fullmatch(path)
    upload = path == BASE + "/packages"
    if not (path == BASE or package_match or source_match or upload):
        return handler.json_reply(404, {"error": "Unknown hardware library route."})
    if not read and (handler.command != "POST" or not (path == BASE or upload)):
        return handler.json_reply(405, {"error": "Unsupported hardware library operation."})
    if not read and handler.headers.get("X-Workcell-Action") != ACTION:
        return handler.json_reply(403, {"error": "Use the hardware library form."})
    try:
        if read:
            with authority.transaction(write=False) as db:
                actor = _actor(authority, db, handler, False)
                if upload:
                    if not actor["admin"]:
                        raise PermissionError("Platform administrator access is required to review package storage.")
                    drafts = [dict(row) for row in db.execute("""SELECT package,touched FROM hardware_package_drafts
                              WHERE package NOT IN (SELECT package FROM hardware_package_versions) ORDER BY touched""")]
                    revisions = [dict(row) for row in db.execute("""SELECT v.model_id,v.revision,v.package,v.provenance,
                                 l.package=v.package AS current_bytes FROM hardware_package_versions v
                                 LEFT JOIN hardware_library l ON v.model_id=l.model_id ORDER BY v.model_id,v.revision""")]
                    for row in revisions:
                        row["provenance"] = json.loads(row["provenance"]) if row["provenance"] else None
                    tracked = {row["package"] for row in drafts + revisions}
                    store = packages.store_root(root)
                    unclassified = sorted(p.name for p in store.iterdir() if p.name not in tracked and
                                          packages.PACKAGE.fullmatch(p.name) and p.is_dir()) if store.is_dir() else []
                    return handler.json_reply(200, {"drafts": drafts, "versions": revisions, "unclassified": unclassified,
                                              "draft_retention_s": packages.limits()["draft_retention_s"]})
                if path == BASE:
                    part = parse_qs(urlsplit(handler.path).query).get("part", [""])[0]
                    return handler.json_reply(200, snapshot_part(db, actor["admin"], part) if part else snapshot(db, root, actor["admin"]))
                if source_match:
                    source = _source_row(db, source_match.group(1))
            if package_match:
                identity, name = package_match.groups()
                if name is None:
                    return handler.json_reply(200, packages.read_manifest(root, identity))
                return serve_revalidated_file(handler, packages.package_file(root, identity, unquote(name)), PRIVATE_REVALIDATE)
            if source_match.group(2) == "catalog":
                _query(handler)
                return handler.json_reply(200, {"entries": catalog_entries(root, source)})
            if source_match.group(2) == "image":
                # Pinned images revalidate like package files, so every visit still checks access.
                image = sources.source_image(root, source, _query(handler, "path").get("path", ""))
                return serve_revalidated_file(handler, image, PRIVATE_REVALIDATE)
            folder = _query(handler, "path").get("path", "")
            return handler.json_reply(200, {"source": source, "path": folder, "entries": sources.list_folder(root, source, folder)})
        # Check the session before any network or disk work, then again in the write transaction.
        with authority.transaction(write=False) as db:
            actor = _actor(authority, db, handler, True)
        if upload:
            if handler.headers.get_content_type() not in ("application/zip", "application/x-zip-compressed"):
                raise ValueError("Upload a .zip archive.")
            length = int(handler.headers.get("Content-Length", "0"))
            if not 0 < length <= packages.limits()["upload_bytes"]:
                return handler.json_reply(413, {"error": "The archive exceeds the upload limit."})
            with tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024) as spool:
                remaining = length
                while remaining:
                    block = handler.rfile.read(min(remaining, 1024 * 1024))
                    if not block:
                        raise ValueError("The upload ended early.")
                    spool.write(block)
                    remaining -= len(block)
                spool.seek(0)
                manifest = packages.store_archive(root, spool)
            with authority.transaction() as db:
                _actor(authority, db, handler, True)
                remember_draft(db, manifest["id"])
                collect_drafts(db, root)
                authority._audit(db, actor["user"], "hardware_package_upload", manifest["id"])
            return handler.json_reply(200, manifest)
        body = request_body(handler, 65536)
        action = body.get("action")
        result = None
        if action == "link_source":
            if set(body) - {"action", "kind", "repository", "revision", "label"}:
                raise ValueError("Unexpected source fields.")
            source = sources.parse(body)
            source["commit"] = sources.resolve(source)
            label = _text(body, "label", 80) or source["repository"].split("/")[-1]
            prefix = re.sub(r"[^a-z0-9]+", "-", source["repository"].lower())[:44]
            key = f"{source['kind'][:2]}-{prefix}-{digest([source['group'], source['repository'], source['commit']])[:16]}"
        elif action == "import":
            if set(body) != {"action", "source", "path"} or not isinstance(body["source"], str) or not isinstance(body["path"], str):
                raise ValueError("Choose a linked source and a folder.")
            with authority.transaction(write=False) as db:
                source = _source_row(db, body["source"])
            folder = body["path"].strip("/")
            result = {"package": sources.import_folder(root, source, folder)}
        elif action not in ("save_entry", "remove_entry", "remove_source"):
            raise ValueError("Unknown hardware library action.")
        with authority.transaction() as db:
            actor = _actor(authority, db, handler, True)
            target = body.get("id") or body.get("source") or ""
            if action == "save_entry":
                save_entry(db, root, body)
            elif action == "remove_entry":
                _change(db, {**body, "action": "remove_model"})
            elif action == "link_source":
                if db.execute("""SELECT 1 FROM hardware_sources WHERE id=? OR
                           (kind=? AND repository=? AND grp=? AND commit_sha=?)""",
                           (key, source["kind"], source["repository"], source["group"], source["commit"])).fetchone():
                    raise InventoryConflict("This repository is already linked at this commit.")
                db.execute("INSERT INTO hardware_sources VALUES(?,?,?,?,?,?,?,?,?)",
                           (key, source["kind"], source["repository"], source["group"], source["revision"],
                            source["commit"], label, actor["user"], time.time()))
                target = key
            elif action == "remove_source":
                if set(body) != {"action", "id"} or not db.execute("DELETE FROM hardware_sources WHERE id=?", (body["id"],)).rowcount:
                    raise InventoryConflict("This source is no longer linked. Refresh the library.")
            else:
                target = result["package"]["id"]
                if _source_row(db, source["id"]) != source:
                    raise InventoryConflict("The source changed during import.")
                remember_draft(db, target)
                db.execute("INSERT OR REPLACE INTO hardware_package_imports VALUES(?,?,?,?)",
                           (target, source["id"], folder, json.dumps(sources.describe(source, folder))))
            collect_drafts(db, root)
            authority._audit(db, actor["user"], "hardware_library_" + action, str(target))
            state = snapshot(db, root, True)
        return handler.json_reply(200, {**state, **(result or {})})
    except KeyError:
        return handler.json_reply(404, {"error": "This package or file is unavailable."})
    except PermissionError as error:
        return handler.json_reply(403, {"error": str(error)})
    except InventoryConflict as error:
        return handler.json_reply(409, {"error": str(error)})
    except sqlite3.IntegrityError:
        return handler.json_reply(409, {"error": "The model name is already registered."})
    except (ValueError, TypeError) as error:
        return handler.json_reply(400, {"error": str(error)})
    except (OSError, sqlite3.Error):
        return handler.json_reply(503, {"error": "The hardware library is unavailable."})
