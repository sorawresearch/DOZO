"""A scene revision is the exact placement list plus the assets it references."""
import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile

from dozo.simulation.grasp_settings import load_grasp_settings
from . import assets as packages

from dozo.core.paths import CONFIG_DIR

CONFIG = CONFIG_DIR / "simulation/scene-studio.json"
SCENE = r'scene-[0-9a-f]{64}'
ASSET = r'[a-z][a-z0-9_-]{0,63}'
OBJECT = r'[A-Za-z][A-Za-z0-9_-]{0,63}'


class CatalogChanged(ValueError):
    pass


def text_value(value, limit, label):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit or any(ord(c) < 32 for c in value):
        raise ValueError(f"Invalid {label}.")
    return value.strip()


def vector(value, low, high, label):
    if (not isinstance(value, list) or len(value) != 3 or
            any(type(n) not in (float, int) or not low <= n <= high for n in value)):
        raise ValueError(f"{label} requires three finite values between {low} and {high}.")
    return [float(n) if n else 0.0 for n in value]


def publish(path, value, immutable=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode='w', dir=path.parent, prefix='.staging-', delete=False) as out:
        tmp = Path(out.name)
        try:
            json.dump(value, out, sort_keys=True, allow_nan=False)
            out.flush()
            os.fsync(out.fileno())
            if immutable:
                try:
                    os.link(tmp, path)
                except FileExistsError:
                    pass
            else:
                os.replace(tmp, path)
            # The immutable entry must reach disk before a separate file index can
            # point to it, including across a host restart between the two publications.
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            tmp.unlink(missing_ok=True)


class SceneStore:
    def __init__(self, root, config_path=CONFIG):
        self.root = Path(root)
        self.base = self.root / 'var/dozo/scenes'
        self.cache = self.base / 'assets'
        self.definitions = self.base / 'definitions'
        self.config = json.loads(Path(config_path).read_text())
        self.limits = self.config['limits']
        self.sources_file = self.base / 'registered.json'
        if self.config['schema_version'] != 1:
            raise ValueError("Unsupported scene studio settings.")
        for row in self.config['assets']:
            if row['kind'] == 'robot':
                # Baseline six-joint pose uses the same physical recipe as both engines.
                grasp = load_grasp_settings()
                row['home_joints_rad'] = [*grasp['scene']['home_arm_rad'], grasp['motion']['open_jaw_rad']]
            if 'source' in row:
                packages.validate_source(row['source'])

    def _registered(self):
        return json.loads(self.sources_file.read_text()) if self.sources_file.exists() else []

    def _configured(self):
        rows = self.config['assets'] + self._registered()
        return {row['id']: row for row in rows}

    def revision(self):
        return packages.digest([self.config, self._registered()])

    def check_revision(self, revision):
        if revision != self.revision():
            raise CatalogChanged("Scene settings changed. Reload the catalog and try again.")

    def _asset(self, definition):
        asset = {**definition, 'default_scale': definition.get('default_scale', [1, 1, 1]), 'installed': True}
        source = asset.get('source')
        if not source:
            return asset
        key = packages.package_key(source)
        manifest = packages.read_install(self.cache / key)
        asset['installed'] = manifest is not None
        if manifest:
            geometry = manifest['geometry']
            asset.update(cache_key=key, package_digest=manifest['package_digest'], inspection_digest=manifest['inspection_digest'],
                         geometry=geometry, size_m=geometry['size_m'], entrypoint=source['entrypoint'],
                         package_bytes=sum(f['size'] for f in manifest['files']), package_files=len(manifest['files']),
                         material_url=packages.material_url(source, self.limits),
                         preview_url=f"/api/scenes/assets/{asset['id']}/preview.obj")
        if source.get('thumbnail'):
            asset['thumbnail_url'] = f"/api/scenes/assets/{asset['id']}/thumbnail"
        return asset

    def catalog(self, operator=False):
        # Snapshot the registrations once so a concurrent writer cannot mix a
        # set of selectable sources with the revision for the next set.
        registered = self._registered()
        rows = [self._asset(row) for row in self.config['assets'] + registered]
        return dict(revision=packages.digest([self.config, registered]), operator=operator, assets=rows,
                    sources=[a['source'] for a in rows if 'source' in a], limits=self.limits)

    def register(self, body, revision):
        keys = {'id', 'label', 'repository', 'revision', 'package', 'entrypoint', 'license', 'size_m', 'thumbnail'}
        if set(body) - keys or not isinstance(body.get('id'), str) or not re.fullmatch(ASSET, body['id']):
            raise ValueError("Use a unique lowercase asset ID, up to 64 characters.")
        label = text_value(body.get('label'), self.limits['max_name_length'], 'asset name')
        source = {k: body[k] for k in ('repository', 'revision', 'package', 'entrypoint', 'license') if k in body}
        source.update(id=body['id'], label=label)
        if body.get('thumbnail'):
            source['thumbnail'] = body['thumbnail']
        packages.validate_source(source)
        size = vector(body.get('size_m'), 0, 10000, 'Initial bounding dimensions')
        if min(size) <= 0:
            raise ValueError("Enter positive initial dimensions in metres.")
        row = dict(id=body['id'], label=label, kind='usd', color='#9ca9ad', engines=['isaac'], source=source, size_m=size)
        with packages.locked(self.base / '.catalog.lock'):
            self.check_revision(revision)
            current = self._configured().get(row['id'])
            if current and current != row:
                raise ValueError("This asset ID is already in use. Assign this source a new ID.")
            if not current:
                publish(self.sources_file, self._registered() + [row])
        return self._asset(row)

    def asset(self, asset_id):
        row = self._configured().get(asset_id)
        if row is None:
            raise FileNotFoundError("Asset not registered.")
        return self._asset(row)

    @property
    def inspector_python(self):
        from dozo.core.research_components import installed
        if "usd" not in installed(self.root):
            raise ValueError("The USD/OpenCV runtime is disabled on this research host.")
        return self.root / self.config['inspector_python']

    def install(self, asset_id):
        row = self.asset(asset_id)
        if 'source' in row:
            interpreter = self.inspector_python
            packages.install(self.cache, row['source'], self.limits, interpreter, self.base / 'discovery' / 'blobs')
        return self.asset(asset_id)

    def usd_path(self, pinned):
        """Resolve an immutable scene's native stage, verifying original bytes before simulation."""
        key = packages.package_key(pinned['source'])
        if key != pinned.get('cache_key'):
            raise ValueError("The saved scene's asset identity is invalid.")
        directory = self.cache / key
        manifest = packages.read_install(directory)
        if (manifest is None or manifest['package_digest'] != pinned['package_digest'] or
                manifest['inspection_digest'] != pinned['inspection_digest']):
            raise ValueError("The saved asset version is missing or has changed.")
        packages.verify_files(directory, manifest)
        return directory / 'package' / packages.relative(pinned['source']['entrypoint'])

    def media(self, row, preview):
        key = row.get('cache_key')
        if not key or packages.package_key(row['source']) != key:
            raise FileNotFoundError("Install the source package first.")
        folder = self.cache / key
        manifest = packages.read_install(folder)
        if (not manifest or manifest['package_digest'] != row['package_digest'] or
                manifest['inspection_digest'] != row['inspection_digest']):
            raise ValueError("Cached asset version does not match this scene.")
        if preview:
            path, expected = folder / 'preview.obj', manifest['preview_sha256']
        else:
            thumb = row['source'].get('thumbnail')
            expected = next((f['sha256'] for f in manifest['files'] if f['path'] == thumb), None)
            if not expected:
                raise FileNotFoundError("No thumbnail registered.")
            path = folder / 'package' / packages.relative(thumb)
        if packages.blob_hash(path) != expected:
            raise ValueError("Asset media failed its integrity check.")
        return path

    @property
    def library(self):
        from .library import SceneLibrary
        return SceneLibrary(self)

    def save(self, body):
        record, _ = self.library.save(body)
        return record

    def snapshot_content(self, body):
        if not {'name', 'objects'} <= set(body) <= {'name', 'objects', 'base_scene', 'environment'}:
            raise ValueError("A scene requires a name and an object list.")
        parent = self.get(body['base_scene']) if 'base_scene' in body else {}
        base = parent.get('assets', {})
        limits = self.limits
        name = text_value(body['name'], limits['max_name_length'], 'scene name')
        items = body['objects']
        if not isinstance(items, list) or len(items) > limits['max_objects']:
            raise ValueError("Invalid scene object count.")
        pins, used, objects = {}, set(), []
        for item in items:
            keys = {'id', 'asset_id', 'position_m', 'rotation_deg', 'scale'}
            if not isinstance(item, dict) or not keys <= item.keys() <= keys | {'color'}:
                raise ValueError("Each object requires ID, asset ID, position, rotation and scale.")
            identifier = item['id']
            if not isinstance(identifier, str) or not re.fullmatch(OBJECT, identifier) or identifier in used:
                raise ValueError("Scene object IDs must be unique and start with a letter.")
            used.add(identifier)
            asset_id = item['asset_id']
            if not isinstance(asset_id, str) or not re.fullmatch(ASSET, asset_id):
                raise ValueError("Invalid asset ID.")
            if asset_id in base:
                pins[asset_id] = base[asset_id]
            elif asset_id not in pins:
                asset = self.asset(asset_id)
                if not asset['installed']:
                    raise ValueError(f"Install {asset_id} before saving a scene that references it.")
                pins[asset_id] = {k: v for k, v in asset.items() if k not in ('installed', 'preview_url', 'thumbnail_url', 'material_url')}
            xyz = vector(item['position_m'], -limits['max_position_m'], limits['max_position_m'], 'Position')
            if xyz[2] < 0:
                raise ValueError("The position anchor must be on or above the ground.")
            rpy = vector(item['rotation_deg'], -limits['max_rotation_deg'], limits['max_rotation_deg'], 'Rotation')
            scale = vector(item['scale'], limits['min_scale'], limits['max_scale'], 'Scale')
            if pins[asset_id]['kind'] == 'robot' and scale != [1, 1, 1]:
                raise ValueError("Use the robot's native scale [1, 1, 1] to preserve joint geometry.")
            objects.append(dict(id=identifier, asset_id=asset_id, position_m=xyz, rotation_deg=rpy, scale=scale))
            if 'color' in item:
                color = item['color']
                if (pins[asset_id]['kind'] not in ('box', 'table') or not isinstance(color, str)
                        or not re.fullmatch(r'#[a-fA-F0-9]{6}', color)):
                    raise ValueError("Use an RGB hex color on a primitive box or support.")
                objects[-1]['color'] = color.lower()
        snapshot = dict(schema_version=1, name=name, objects=objects, assets=pins)
        optics = parent.get('reconstructed', {})
        inherited = {obj['id']:optics[obj['id']] for obj in objects if obj['id'] in optics
                     and optics[obj['id']]['asset_id'] == obj['asset_id']}
        if inherited:
            snapshot['reconstructed'] = inherited
        environment = body.get('environment', parent.get('environment'))
        if environment is not None:
            if not isinstance(environment, dict) or not environment.keys() <= {'ground_color', 'light_gain', 'support_contact'}:
                raise ValueError("Unsupported scene environment setting.")
            from copy import deepcopy
            environment = deepcopy(environment)
            if 'ground_color' in environment and (not isinstance(environment['ground_color'], str)
                    or not re.fullmatch(r'#[a-fA-F0-9]{6}', environment['ground_color'])):
                raise ValueError("Use an RGB hex color for the ground.")
            gain = environment.get('light_gain', 1)
            if type(gain) not in (int, float) or not 0.05 <= gain <= 8:
                raise ValueError("Set a finite light gain between 0.05 and 8.")
            if 'support_contact' in environment:
                contact = environment['support_contact']
                if not isinstance(contact, dict) or not {'target_id','support_id','sliding_friction'} <= contact.keys() <= {
                        'target_id','support_id','sliding_friction','restitution','mujoco_solref'}:
                    raise ValueError("Invalid support contact definition.")
                target, support, friction = (contact[k] for k in ('target_id', 'support_id', 'sliding_friction'))
                if not all(isinstance(key, str) for key in (target, support)) or type(friction) not in (float, int) or not 0 < friction <= 5:
                    raise ValueError("Invalid support pair or friction coefficient.")
                if 'restitution' in contact or 'mujoco_solref' in contact:
                    restitution, solref = contact.get('restitution'), contact.get('mujoco_solref')
                    if (type(restitution) not in (int,float) or not 0 <= restitution <= 1
                            or not isinstance(solref,list) or len(solref) != 2
                            or not all(type(v) in (float,int) and 0 < v <= 2 for v in solref)):
                        raise ValueError("A rebound contact requires a restitution and positive MuJoCo contact time and damping ratio.")
                kinds = {o['id']: pins[o['asset_id']]['kind'] for o in objects}
                if kinds.get(target) != 'box' or (support != '@ground' and kinds.get(support) != 'table'):
                    if 'environment' in body:
                        raise ValueError("Select an existing target and its support for the contact material.")
                    del environment['support_contact']
            snapshot['environment'] = environment
        return snapshot

    def definition(self, scene_id):
        if not isinstance(scene_id, str) or not re.fullmatch(SCENE, scene_id):
            raise FileNotFoundError("Invalid scene ID.")
        path = self.definitions / (scene_id + '.json')
        if not path.is_file():
            raise FileNotFoundError("Scene revision not found.")
        data = path.read_bytes()
        row = json.loads(data)
        content = {k: v for k, v in row.items() if k not in ('id', 'created_at')}
        if row.get('id') != scene_id or scene_id != 'scene-' + packages.digest(content):
            raise ValueError("The saved scene failed its content digest check.")
        return row, data

    def get(self, scene_id):
        return self.definition(scene_id)[0]

    def list(self):
        versions = [rev for file in self.library.read().values() if not file['trashed'] for rev in file['revisions']]
        return sorted(versions, key=lambda row: row['created_at'], reverse=True)
