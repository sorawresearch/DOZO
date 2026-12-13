"""HTTP interface to the shared, revisioned scene studio on the research node."""
import os
import re
import select
import socket
from subprocess import TimeoutExpired
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit

from dozo.core.workspace_settings import WorkspaceSettings
from dozo.core.research_config import ConfigChanged
from dozo.data.integrity import IntegrityError
from dozo.scenes.library import FileConflict
from dozo.scenes import SceneStore
from dozo.scenes.assets import material_url, validate_identity
from dozo.scenes.discovery import discover, download_selection, library_preview, package_card, package_defaults, poster_available, publisher_thumbnail, registered_thumbnail
from dozo.scenes.mesh_preview import open_mesh, PreviewAbandoned
from dozo.scenes.store import ASSET, SCENE, CatalogChanged
from access_gateway import research_can_edit
from research_api import read_body
from workspace_scope import ScopeDenied, dependencies, native_publication, ownership_write
from workbench_http import PRIVATE_REVALIDATE, send_file

BASE = '/api/scenes'


def preview_disconnected(connection):
    # A non-blocking peek observes EOF without consuming pipelined HTTP bytes.
    try:
        return bool(select.select([connection], [], [], 0)[0]) and not connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
    except BlockingIOError:
        return False
    except (OSError, ValueError):
        return True


def save_scene(handler, store, body, *, reconstructed=None):
    scope = getattr(handler, "resource_scope", None)
    workspace = scope.workspace if scope and not scope.legacy else None
    with native_publication(handler, "scene") as reserve:
        record, file = store.library.save(body, workspace=workspace, reconstructed=reconstructed, on_create=reserve)
    if scope:
        scope.require("scene", file["id"])
    return record, file


def public_scene(row, limits):
    # View URLs are derived from this revision. The worker's native manifest
    # remains content-addressed and independent of the current catalog.
    assets = {}
    for name, pin in row['assets'].items():
        asset = dict(pin, installed=True)
        if pin.get('cache_key'):
            prefix = f"{BASE}/{row['id']}/assets/{name}/"
            asset['preview_url'] = prefix + 'preview.obj'
            asset['material_url'] = material_url(pin['source'], limits)
            if pin['source'].get('thumbnail'):
                asset['thumbnail_url'] = prefix + 'thumbnail'
        assets[name] = asset
    public = {k:v for k,v in row.items() if k != 'reconstructed'}
    if optics := row.get('reconstructed'):
        public['reconstructed_meshes'] = {
            oid:{'url':f'{BASE}/reconstructions/{row["id"]}/objects/{oid}.obj','color':pin['color'],
                 'collision':'cuboid','sha256':pin['sha256'],'asset_id':pin['asset_id']} for oid,pin in optics.items()}
    return dict(public, assets=assets, object_count=len(row['objects']))


def serve_cached_preview(handler, path, stream, mime=None, tag=None):
    # Authorization has completed. Even a known representation must revalidate on every future read.
    if tag is None:
        stat = os.fstat(stream.fileno())
        tag = f'W/"{stat.st_ino:x}-{stat.st_ctime_ns:x}-{stat.st_size:x}"'
    if handler.headers.get("If-None-Match") == tag:
        stream.close()
        handler.send_response(304)
        handler.send_header("ETag", tag)
        handler.send_header("Cache-Control", PRIVATE_REVALIDATE)
        return handler.end_headers()
    return send_file(handler, path, mime, verified_stream=stream, etag=tag, cache_control=PRIVATE_REVALIDATE)


def serve_thumbnail(handler, store, image):
    query = parse_qs(urlsplit(handler.path).query, max_num_fields=8)
    if query.get("poster") == ["1"] or query.get("tile") == ["1"]:
        from dozo.scenes.thumbnail import open_tile
        wants_poster = query.get("poster") == ["1"]
        poster = wants_poster and poster_available(store.limits)
        if not poster and "thumbnail_tile_edge" not in store.limits:
            if wants_poster:
                raise FileNotFoundError("This configuration has no publisher poster.")
            return send_file(handler, image)  # Existing registries can predate list renditions.
        tile, stream = open_tile(store, image, poster=poster)
        return serve_cached_preview(handler, tile, stream)
    return send_file(handler, image)


def serve_scenes(handler, path, writing=False):
    try:
        store = SceneStore(handler.server.launch_root)
        if path == BASE + '/reconstructions' or path.startswith(BASE + '/reconstructions/'):
            from scene_reconstruction_api import serve
            return serve(handler, path, store, writing)
        if path == BASE + '/worlds' or path.startswith(BASE + '/worlds/'):
            from world_transfer_api import serve_worlds
            return serve_worlds(handler, path, store, writing)
        body = None
        if writing:
            if not handler.operator_request('scene'):
                return handler.json_reply(403, {'error': 'Scene changes require workspace editor access and a same-origin request.'})
            revision = handler.headers.get('X-Dozo-Config')
            store.check_revision(revision)
            body = read_body(handler, store.limits['request_bytes'])
            dependencies(handler, path, body)
        template_detail = re.fullmatch(BASE + r"/templates/([0-9a-f]{64})", path)
        if (template_detail and not writing) or path == BASE + '/templates' or (writing and path == BASE + '/runs' and 'template_revision' in body):
            from dozo.scenes.templates import compose
            scope = getattr(handler, "resource_scope", None)
            versions = WorkspaceSettings(handler.server.launch_root, scope.workspace if scope else "legacy")
            if template_detail:
                try:
                    saved = versions.get("simulation", template_detail[1])
                except KeyError:
                    return handler.json_reply(404, {"error": "Unknown workspace template."})
                if "example" in saved:
                    return handler.json_reply(200, {"example": saved["example"]})
                dependencies(handler, BASE + "/runs", saved["inputs"])
                return handler.json_reply(200, {"inputs": saved["inputs"], "goal": saved["goal"]})
            if path.endswith("/templates"):
                if not writing:
                    return handler.json_reply(200, {"templates": versions.heads("simulation")})
                if set(body) == {"name", "expected", "example", "catalog_revision"}:
                    from simulation_catalog import compose_example, get_catalog
                    if body["catalog_revision"] != get_catalog()["revision"]:
                        raise ConfigChanged("The example catalog changed. Review the available choices.")
                    value = compose_example(body["example"])
                elif set(body) != {"name", "expected", "inputs", "goal"} or not isinstance(body["inputs"], dict):
                    raise ValueError("Supply a template name, previous revision, run inputs and optional position goal.")
                else:
                    dependencies(handler, BASE + "/runs", body["inputs"])
                    value = compose(handler.server.launch_root, body["inputs"], body["goal"], workspace=versions.workspace)
                with ownership_write(handler):
                    revision = versions.save("simulation", body["name"], value, body["expected"])
                return handler.json_reply(201, {"revision": revision})
            if body.keys() - {"template_revision", "request_id"}:
                raise ValueError("A saved template already binds the complete scene run.")
            revision = body["template_revision"]
            if not isinstance(revision, str) or not re.fullmatch("[0-9a-f]{64}", revision):
                raise ValueError("Choose a saved template revision.")
            try:
                saved = versions.get("simulation", revision)
            except KeyError:
                return handler.json_reply(404, {"error": "Unknown workspace template."})
            if "example" in saved:
                raise ValueError("Launch a built-in example through the Simulation launcher.")
            body = {**saved["inputs"], **{k:v for k,v in body.items() if k == "request_id"}}
            dependencies(handler, BASE + "/runs", body)
            from scene_run_api import serve_scene_runs
            return serve_scene_runs(handler, path, writing=True, body=body, template=(revision, saved))
        if path == BASE + '/runs' or path.startswith(BASE + '/runs/'):
            from scene_run_api import serve_scene_runs
            return serve_scene_runs(handler, path, writing=writing, body=body)
        if writing:
            if path == BASE:
                record, file = save_scene(handler, store, body)
                return handler.json_reply(201, dict(public_scene(record, store.limits), file=file))
            match = re.fullmatch(rf'{BASE}/files/({SCENE})', path)
            if match:
                return handler.json_reply(200, store.library.update(match[1], body))
            if path == BASE + '/assets/download':
                return handler.json_reply(200, download_selection(store, body, revision))
            if path == BASE + '/assets/register':
                return handler.json_reply(201, store.register(body, revision))
            match = re.fullmatch(rf'{BASE}/assets/({ASSET})/install', path)
            if match and body == {}:
                return handler.json_reply(200, store.install(match[1]))
        else:
            if path in (BASE + '/discover', BASE + '/package', BASE + '/asset-preview', BASE + '/asset-thumbnail', BASE + '/asset-mesh', BASE + '/asset-material'):
                args = parse_qs(urlsplit(handler.path).query, max_num_fields=8)
                def value(key):
                    return args.get(key, [''])[0]
                if path.endswith('/asset-material'):
                    source = {key: value(key) for key in ('repository', 'revision', 'package', 'entrypoint')}
                    validate_identity(source)
                    variant = value('variant')
                    if not re.fullmatch(r'(?:pbr1-[1-9][0-9]{0,4}|pbr2-[1-9][0-9]{0,4}-[1-9][0-9]{0,18})', variant):
                        raise ValueError("Unknown material representation.")
                    mesh, stream, tag = open_mesh(store, {'source': source}, lambda: preview_disconnected(handler.connection),
                                             materials=True, variant=variant)
                    return serve_cached_preview(handler, mesh, stream, 'model/gltf-binary', tag)
                if path.endswith('/asset-mesh'):
                    card = package_card(store, value('repository'), value('revision'), value('package'))
                    mesh, stream, tag = open_mesh(store, card, lambda: preview_disconnected(handler.connection))
                    return serve_cached_preview(handler, mesh, stream, 'model/gltf-binary', tag)
                if path.endswith('/asset-thumbnail'):
                    image = publisher_thumbnail(store, value('repository'), value('revision'), value('package'))
                    return serve_thumbnail(handler, store, image)
                if path.endswith('/asset-preview'):
                    return handler.json_reply(200, library_preview(store, value('repository'), value('revision'), value('package')))
                if path.endswith('/discover'):
                    result = discover(store, value('repository'), value('revision'), value('q'), int(value('offset') or 0))
                else:
                    result = package_defaults(store, value('repository'), value('revision'), value('package'))
                return handler.json_reply(200, result)
            if path == BASE + '/files':
                return handler.json_reply(200, {'files': store.library.list()})
            match = re.fullmatch(rf'{BASE}/files/({SCENE})(/status)?', path)
            if match:
                return handler.json_reply(200, store.library.file(match[1], history=not match[2]))
            if path == BASE + '/catalog':
                operator = research_can_edit(handler)
                return handler.json_reply(200, {**store.catalog(operator),
                                                "can_manage_assets": research_can_edit(handler, admin_only=True)})
            if path == BASE:
                return handler.json_reply(200, {'scenes': store.list()})
            match = re.fullmatch(rf'{BASE}/({SCENE})/definition\.json', path)
            if match:
                store.library.for_revision(match[1])
                _, data = store.definition(match[1])
                handler.send_response(200)
                handler.send_header('Content-Type', 'application/json')
                handler.send_header('Content-Disposition', f'attachment; filename="{match[1]}.json"')
                handler.send_header('Content-Length', str(len(data)))
                handler.send_header('Cache-Control', 'private, max-age=31536000, immutable')
                handler.end_headers()
                if handler.command != "HEAD":
                    handler.wfile.write(data)
                return
            match = re.fullmatch(rf'{BASE}/({SCENE})', path)
            if match:
                return handler.json_reply(200, dict(public_scene(store.get(match[1]), store.limits), file=store.library.for_revision(match[1])))
            match = re.fullmatch(rf'{BASE}/({SCENE})/assets/({ASSET})/(preview\.obj|thumbnail)', path)
            if match:
                pin = store.get(match[1])['assets'].get(match[2])
                if not pin:
                    raise FileNotFoundError('Asset is absent from this scene.')
                preview = match[3] == 'preview.obj'
                media = store.media(pin, preview)
                if preview:
                    return send_file(handler, media, 'text/plain', immutable=True)
                return serve_thumbnail(handler, store, media)
            match = re.fullmatch(rf'{BASE}/assets/({ASSET})/(preview\.obj|thumbnail)', path)
            if match:
                preview = match[2] == 'preview.obj'
                asset = store.asset(match[1])
                if preview:
                    return send_file(handler, store.media(asset, True), 'text/plain')
                image = store.media(asset, False) if asset['installed'] else registered_thumbnail(store, asset['source'])
                return serve_thumbnail(handler, store, image)
        return handler.json_reply(404, {'error': 'Unknown scene route.'})
    except ScopeDenied:
        return handler.json_reply(404, {"error":"Resource unavailable in the selected workspace."})
    except PreviewAbandoned:
        return
    except (FileConflict, ConfigChanged, IntegrityError) as exc:
        return handler.json_reply(409, {'error': str(exc)})
    except CatalogChanged as exc:
        return handler.json_reply(428, {'error': str(exc)})
    except FileNotFoundError as exc:
        return handler.json_reply(404, {'error': str(exc)})
    except PermissionError:
        return handler.json_reply(403, {'error': 'Active workspace editor access is required.'})
    except (ValueError, TypeError, KeyError) as exc:
        return handler.json_reply(400, {'error': str(exc)})
    except (HTTPError, URLError, TimeoutError, TimeoutExpired, OSError, RuntimeError) as exc:
        return handler.json_reply(503, {'error': str(exc)})
