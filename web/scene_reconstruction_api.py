"""Workspace-scoped observation bundles, reconstruction receipts and editable meshes."""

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
from scene_api import public_scene
from workbench_http import send_file
from workspace_scope import record_created

BASE = '/api/scenes/reconstructions'
workers = BoundedSemaphore(1)


def example():
    return json.loads((EXAMPLES_DIR / 'reconstruction/tabletop-capture.json').read_text())


def mesh_bytes(path, data):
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
    if not isinstance(upload, dict) or not {'settings', 'files'} <= upload.keys() <= {'settings','files','video_stride','holdout_every'}:
        raise ValueError("Expected camera settings and an ordered list of photos or videos.")
    files, settings = upload['files'], upload['settings']
    if not isinstance(settings,dict) or not isinstance(files,list) or not 1 <= len(files) <= cfg['max_views']:
        raise ValueError("Supply board settings and up to the configured number of media files.")
    stride, holdout = upload.get('video_stride', 20), upload.get('holdout_every', 4)
    if type(stride) is not int or not 1 <= stride <= 1000 or type(holdout) is not int or not 2 <= holdout < cfg['max_views']:
        raise ValueError("Invalid video stride or holdout interval.")
    interpreter = scenes.root / scenes.config['inspector_python']
    if not interpreter.is_file():
        raise RuntimeError("The observation camera preparation environment is not installed on this host.")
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
        if not workers.acquire(blocking=False):
            return handler.json_reply(429, {'error':'A reconstruction is in progress. Try again when it finishes.'})
        try:
            cfg = profile()
            bundle = read_body(handler, cfg['max_request_bytes'])
            original = {}
            if set(bundle) == {'camera_capture'}:
                bundle, original = camera_bundle(bundle['camera_capture'], scenes, cfg)
            if bundle.get('example') is True and set(bundle) <= {'example', 'name'}:
                override = bundle.get('name')
                bundle = example()
                if override is not None:
                    bundle['name'] = text_value(override, 74, 'reconstruction name')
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
            scene, file = scenes.library.save(draft, workspace=scope.workspace if not scope.legacy else None, reconstructed=pins,
                on_create=lambda identity: record_created(handler, 'scene', identity))
            scope.require('scene', file['id'])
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
