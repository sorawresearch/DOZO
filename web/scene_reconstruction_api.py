"""Workspace-scoped observation bundles, reconstruction receipts and editable meshes.

``web/scene_api.serve_scenes`` dispatches every ``/api/scenes/reconstructions`` request here after
``workspace_scope.authorize`` has admitted GET, HEAD and POST for a viewer or editor of the active
workspace (writes already need editor access there). Routes:

- ``GET .../example``: the bundled tabletop example bundle.
- ``POST /api/scenes/reconstructions``: reconstruct a photo bundle, a camera upload
  (``{"camera_capture": ...}``) or the example, save the result as a scene in the active workspace,
  and answer 201 with the scene, the receipt and artifact URLs.
- ``GET .../<scene>``: that scene's receipt; ``.../<scene>/bundle.json``, ``mesh.usda``,
  ``mesh.obj`` and ``source/<sha256>`` serve the stored inputs and outputs.
- ``GET .../<scene>/objects/<object>.obj``: one object's measured surface in local asset coordinates.

Inputs and outputs live under ``var/dozo/scenes/reconstructions/<workspace digest>/<receipt
digest>/``, with ``scenes/<scene>.json`` mapping a scene to its receipt folder, so a scene only
shows a reconstruction made in the same workspace. Per-object meshes are content-addressed in
``var/dozo/scenes/reconstruction-meshes/``. Errors propagate to ``serve_scenes``, which maps a
hidden scene or missing file to 404, invalid input to 400, a stale catalog to 428 and a missing
runtime to 503.
"""

import base64
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import os
import re
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import BoundedSemaphore

from dozo.core.paths import EXAMPLES_DIR, PACKAGE_ROOT
from dozo.scenes.assets import digest
import numpy as np
from dozo.scenes.reconstruction import profile, reconstruct
from dozo.scenes.reconstruction_mesh import geometry, obj_bytes
from dozo.scenes.store import SCENE, publish, text_value
from research_api import read_body
from scene_api import public_scene, save_scene
from workbench_http import send_file

BASE = '/api/scenes/reconstructions'
workers = BoundedSemaphore(1)


def example():
    """Return the bundled tabletop example from ``examples/reconstruction/tabletop-capture.json``."""
    return json.loads((EXAMPLES_DIR / 'reconstruction/tabletop-capture.json').read_text())


def mesh_bytes(path, data):
    """Install ``data`` at ``path`` once through an fsynced temporary file and a hard link.

    An existing file is kept, so a retried reconstruction reuses its content-addressed artifacts.
    """
    with NamedTemporaryFile(dir=path.parent, prefix='.mesh-', delete=False) as out:
        temp = out.name
        try:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
            try:
                os.link(temp, path)
            except FileExistsError:
                pass
        finally:
            os.unlink(temp)


def camera_bundle(upload, scenes, cfg):
    """Estimate camera poses for uploaded board photos or videos and return a photo bundle.

    ``upload`` holds the board ``settings``, ordered ``files`` of ``{"name", "data_base64"}``
    (PNG/JPEG photos or MP4/MOV/AVI/MKV/WebM video), an optional ``video_stride`` in frames
    (default 20) and an optional ``holdout_every`` interval (default 4). ``python -m
    dozo.scenes.reconstruct_cli prepare`` runs in the observation camera interpreter with the
    profile's ``camera_prepare_deadline_s``. Returns the bundle, with digests of the original media
    in ``camera_estimation.raw_sources``, and the original bytes by file name.

    Raises ValueError for an invalid upload or a failed estimation (the tool's last ValueError
    message is passed on), RuntimeError when the environment is missing, and
    ``subprocess.TimeoutExpired`` past the deadline.
    """
    if not isinstance(upload, dict) or not {'settings', 'files'} <= upload.keys() <= {'settings','files','video_stride','holdout_every'}:
        raise ValueError("Expected camera settings and an ordered list of photos or videos.")
    files, settings = upload['files'], upload['settings']
    if not isinstance(settings,dict) or not isinstance(files,list) or not 1 <= len(files) <= cfg['max_views']:
        raise ValueError("Supply board settings and up to the configured number of media files.")
    stride, holdout = upload.get('video_stride', 20), upload.get('holdout_every', 4)
    if type(stride) is not int or not 1 <= stride <= 1000 or type(holdout) is not int or not 2 <= holdout < cfg['max_views']:
        raise ValueError("Invalid video stride or holdout interval.")
    interpreter = scenes.inspector_python
    if not interpreter.is_file():
        raise RuntimeError("The observation camera preparation environment is not installed on this Simulation Computer.")
    with TemporaryDirectory() as tmp:
        directory = Path(tmp)
        inputs = []
        for entry in files:
            if not isinstance(entry,dict) or set(entry) != {'name','data_base64'}:
                raise ValueError("Each media file needs its name and base64 bytes.")
            name = entry['name']
            if not isinstance(name,str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._ -]{0,72}',name):
                raise ValueError("Use short alphanumeric media names without directories.")
            if Path(name).suffix.lower() not in {'.png','.jpg','.jpeg','.mp4','.mov','.avi','.mkv','.webm'} or name in {p.name for p in inputs}:
                raise ValueError("Supply uniquely named PNG/JPEG photos or MP4/MOV/AVI/MKV/WebM video.")
            inputs.append(directory/name)
            inputs[-1].write_bytes(base64.b64decode(entry['data_base64'],validate=True))
        settings_path, bundle_path = directory/'settings.json', directory/'bundle.json'
        settings_path.write_text(json.dumps(settings,allow_nan=False))
        proc = subprocess.run([str(interpreter),'-m','dozo.scenes.reconstruct_cli','prepare',str(settings_path),str(bundle_path),
            *map(str,inputs),'--video-stride',str(stride),'--holdout-every',str(holdout)], cwd=PACKAGE_ROOT,
            capture_output=True,text=True,timeout=cfg['camera_prepare_deadline_s'])
        if proc.returncode:
            detail = next((s.removeprefix('ValueError: ') for s in reversed(proc.stderr.splitlines()) if s.startswith('ValueError: ')), '')
            raise ValueError(detail or "Camera estimation failed. Check the board dimensions, image format and fit views.")
        result = json.loads(bundle_path.read_text())
        original = {p.name:p.read_bytes() for p in inputs}
        result['camera_estimation']['raw_sources'] = [
            {'name':name, 'sha256':sha256(data).hexdigest(),'bytes':len(data)} for name,data in original.items()]
        return result, original


def serve(handler, path, scenes, writing):
    """Serve one reconstruction request for the active workspace (see the module routes).

    ``scenes`` is the request's ``SceneStore``; ``writing`` is true for POST. Without a resolved
    workspace scope the request is refused with 403. A reconstruction also needs workspace editor
    access, a same-origin request with ``X-Workcell-Action: scene`` and the current scene catalog
    revision in ``X-Dozo-Config``. Reads require the scene to be visible in the active workspace.
    """
    scope = getattr(handler, 'resource_scope', None)
    if not scope:
        return handler.json_reply(403, {'error':'Select a workspace for reconstructing observations.'})
    base = scenes.base / 'reconstructions' / digest(scope.workspace)
    if path == BASE + '/example' and not writing:
        return handler.json_reply(200, example())
    if path == BASE and writing:
        if handler.command != 'POST' or not scope.editor or not handler.operator_request('scene'):
            return handler.json_reply(403, {'error':'Reconstruction requires same-origin workspace editor access.'})
        scenes.check_revision(handler.headers.get('X-Dozo-Config'))
        # One reconstruction at a time on this gateway; another request is refused, not queued.
        if not workers.acquire(blocking=False):
            return handler.json_reply(429, {'error':'A reconstruction is in progress. Try again when it finishes.'})
        try:
            cfg = profile()
            bundle = read_body(handler, cfg['max_request_bytes'])
            original = {}
            # A camera upload becomes a photo bundle first; its original media is kept with the receipt.
            if set(bundle) == {'camera_capture'}:
                bundle, original = camera_bundle(bundle['camera_capture'], scenes, cfg)
            # The bundled example can be renamed but not otherwise changed.
            if bundle.get('example') is True and set(bundle) <= {'example', 'name'}:
                override = bundle.get('name')
                bundle = example()
                if override is not None:
                    bundle['name'] = text_value(override, 74, 'reconstruction name')
            # Only configured primitives and robots qualify; registered USD sources cannot anchor or proxy.
            assets = {a['id']:a for a in scenes.config['assets'] if not a.get('source')}
            if not isinstance(bundle.get('anchors', []), list) or any(
                    not isinstance(o, dict) or o.get('asset_id') not in assets for o in bundle.get('anchors', [])):
                raise ValueError("Only registered primitive or robot anchors can be supplied.")
            pieces = {}
            draft, receipt, mesh = reconstruct(bundle, assets, cfg, meshes=pieces)
            # A deterministic receipt ID also pins the fitting algorithm settings.
            # Complete bytes are installed before writing the scene-file head. Retrying repairs its read index.
            key = digest(receipt)
            draft['name'] = bundle['name'].strip() + ' · ' + key[:10]
            folder = base / key
            folder.mkdir(parents=True, exist_ok=True)
            for name,raw in original.items():
                mesh_bytes(folder/('source-'+sha256(raw).hexdigest()),raw)
            publish(folder/'bundle.json', bundle, immutable=True)
            mesh_bytes(folder/'mesh.usda', mesh)
            # The scene pins each object's mesh digest. mesh.obj places every piece in scene
            # coordinates with the draft's scale and position.
            pins, objects = {}, []
            for obj in draft['objects']:
                oid = obj['id']
                if oid not in pieces:
                    continue
                piece = pieces[oid]
                sha = digest(piece)
                publish(scenes.base/'reconstruction-meshes'/(sha+'.json'), piece, immutable=True)
                pins[oid] = {'sha256':sha, 'asset_id':piece['asset_id'], 'color':piece['color']}
                points = np.asarray(piece['vertices']) * obj['scale'] + obj['position_m']
                objects.append((oid,points,piece['faces']))
            mesh_bytes(folder/'mesh.obj', obj_bytes(objects))
            publish(folder/'receipt.json', receipt, immutable=True)
            scene, file = save_scene(handler, scenes, draft, reconstructed=pins)
            # The per-workspace index from scene to receipt folder is written last.
            publish(base/'scenes'/(scene['id']+'.json'), {'key':key}, immutable=True)
            prefix = BASE+'/'+scene['id']
            return handler.json_reply(201, {'scene':dict(public_scene(scene, scenes.limits),file=file), 'reconstruction':receipt,
                'mesh_url':prefix+'/mesh.usda','obj_url':prefix+'/mesh.obj','bundle_url':prefix+'/bundle.json'})
        finally:
            workers.release()
    part = re.fullmatch(re.escape(BASE)+rf'/({SCENE})/objects/([a-zA-Z][a-zA-Z0-9_-]{{0,63}})\.obj', path)
    if not writing and part:
        scope.require('scene',part[1])
        shape = geometry(scenes, scenes.get(part[1]), part[2])
        content = obj_bytes([(part[2],shape['vertices'],shape['faces'])])
        from tempfile import TemporaryFile
        with TemporaryFile() as stream:
            stream.write(content)
            stream.seek(0)
            # The path only names the response; the bytes come from the temporary stream.
            return send_file(handler,scenes.base/'shape.obj','text/plain',verified_stream=stream)
    match = re.fullmatch(re.escape(BASE)+rf'/({SCENE})(?:/(bundle\.json|mesh\.usda|mesh\.obj|source/[a-f0-9]{{64}}))?', path)
    if not writing and match:
        scene_id, artifact = match.groups()
        scope.require('scene',scene_id)
        index = base/'scenes'/(scene_id+'.json')
        if not index.is_file():
            raise FileNotFoundError('No reconstruction is attached to this scene in this workspace.')
        folder = base / json.loads(index.read_text())['key']
        if artifact and artifact.startswith('source/'):
            sha = artifact.split('/')[1]
            source = folder/('source-'+sha)
            if not source.is_file():
                raise FileNotFoundError('Original media is unavailable in this capture.')
            return send_file(handler, source, 'application/octet-stream')
        if artifact:
            return send_file(handler, folder/artifact, 'application/json' if artifact == 'bundle.json' else 'text/plain')
        receipt = json.loads((folder/'receipt.json').read_text())
        prefix = BASE+'/'+scene_id
        return handler.json_reply(200, {'scene':dict(public_scene(scenes.get(scene_id), scenes.limits),
            file=scenes.library.for_revision(scene_id)), 'reconstruction':receipt,
            'mesh_url':prefix+'/mesh.usda','obj_url':prefix+'/mesh.obj','bundle_url':prefix+'/bundle.json'})
    return handler.json_reply(404, {'error':'Unknown reconstruction route.'})
