"""Editable file names and history, independent of immutable simulator inputs."""
import json
import re
import time

from .assets import digest, locked
from .store import SCENE, publish, text_value


class FileConflict(ValueError):
    pass


def revision_info(row):
    return dict(id=row['id'], name=row['name'], created_at=row['created_at'], object_count=len(row['objects']))


def new_file(row):
    return dict(id=row['id'], name=row['name'], folder='', favorite=False, trashed=False,
                version=1, updated_at=row['created_at'], revisions=[revision_info(row)])


def public_file(file, history=False):
    revisions = file['revisions']
    summary = {k: v for k, v in file.items() if k != 'revisions'}
    summary.update(head=revisions[-1]['id'], object_count=revisions[-1]['object_count'],
                   revision_count=len(revisions), revision_ids=[r['id'] for r in revisions], created_at=revisions[0]['created_at'])
    if history:
        summary['revisions'] = list(reversed(revisions))
    return summary


class SceneLibrary:
    def __init__(self, store):
        self.store = store
        self.path = store.base / 'files.json'
        self.lock = store.base / '.files.lock'

    def _read(self):
        return json.loads(self.path.read_text())

    def _under_lock(self):
        if self.path.exists():
            return self._read()
        # Old snapshots contain no parent pointer. Preserve each as a separate file
        # rather than inferring a link from a potentially reused display name.
        records = [self.store.get(p.stem) for p in self.store.definitions.glob('scene-*.json')]
        files = {row['id']: new_file(row) for row in records}
        publish(self.path, files)
        return files

    def read(self):
        if self.path.exists():
            return self._read()
        with locked(self.lock):
            return self._under_lock()

    def list(self):
        return sorted((public_file(f) for f in self.read().values()),
                      key=lambda f: (-f['updated_at'], f['id']))

    @staticmethod
    def _owner(files, revision):
        if not isinstance(revision, str) or not re.fullmatch(SCENE, revision):
            raise FileNotFoundError('Unknown scene version.')
        if revision in files:
            return files[revision]
        for file in files.values():
            if any(row['id'] == revision for row in file['revisions']):
                return file
        raise FileNotFoundError('Unknown scene version.')

    def for_revision(self, revision):
        return public_file(self._owner(self.read(), revision))

    def _detail(self, file):
        detail = public_file(file, history=True)
        detail['revisions'] = [
            {**rev, 'size_bytes': (self.store.definitions / (rev['id'] + '.json')).stat().st_size}
            for rev in detail['revisions']
        ]
        return detail

    def file(self, identity, history=True):
        file = self.read().get(identity)
        if file is None:
            raise FileNotFoundError('Unknown scene file.')
        return self._detail(file) if history else public_file(file)

    @staticmethod
    def _check(file, expected):
        if type(expected) is not int or file['version'] != expected:
            raise FileConflict('This scene file changed. Reopen its latest version or save your edits as a copy.')

    def save(self, body, *, workspace=None, on_create=None, reconstructed=None):
        if not isinstance(body, dict) or not {'name', 'objects'} <= body.keys() <= {
                'name', 'objects', 'base_scene', 'file_version', 'copy_from', 'environment'}:
            raise ValueError('A scene requires a name and an object list.')
        for key in ('base_scene', 'copy_from'):
            if key in body and (not isinstance(body[key], str) or not re.fullmatch(SCENE, body[key])):
                raise ValueError('Invalid scene revision.')
        base, fork = body.get('base_scene'), body.get('copy_from')
        if (base and fork) or ('file_version' in body and not base):
            raise ValueError('Choose either a new file, an edit, or a copy.')
        with locked(self.lock):
            files = self._under_lock()
            parent = self._owner(files, base or fork) if base or fork else None
            if base:
                if parent['trashed'] or parent['revisions'][-1]['id'] != base:
                    raise FileConflict('This revision is archived or a newer revision exists. Open the current file or save a copy.')
                if 'file_version' in body:
                    self._check(parent, body['file_version'])
            payload = {k:body[k] for k in ('name', 'objects', 'environment') if k in body}
            if base or fork:
                payload['base_scene'] = base or fork
            content = self.store.snapshot_content(payload)
            # Bind optics through the trusted importer. Untrusted client edits can only inherit
            # a previously owned mesh while the same object ID and asset remain in this revision.
            if reconstructed:
                content['reconstructed'] = reconstructed
            if workspace:
                # Identical new scenes in different workspaces must have independent file histories.
                content["workspace"] = workspace
            if base:
                previous = self.store.get(base)
                if all(previous.get(k) == value for k, value in content.items()):
                    return previous, public_file(parent)
                content['parent_scene'] = base
            if fork:
                content['copied_from'] = fork
            identity = 'scene-' + digest(content)
            if identity in files:
                existing = files[identity]
                if existing['trashed'] or existing['revisions'][-1]['id'] != identity:
                    raise FileConflict('This saved version already exists in another file. Choose a different scene name.')
                return self.store.get(identity), public_file(existing)
            if on_create is not None and not base:
                on_create(identity)
            row = dict(content, id=identity, created_at=time.time())
            # Publish bytes before atomically exposing their file head. An interrupted
            # writer leaves at most an unlisted snapshot; retry reuses its original timestamp.
            publish(self.store.definitions / (identity + '.json'), row, immutable=True)
            row = self.store.get(identity)
            if base:
                parent['revisions'].append(revision_info(row))
                # Legacy callers may submit the old snapshot name after a file rename.
                if 'file_version' in body or previous['name'] != row['name']:
                    parent['name'] = row['name']
                parent.update(version=parent['version'] + 1, updated_at=time.time())
                file = parent
            else:
                file = files[identity] = new_file(row)
            publish(self.path, files)
            return row, public_file(file)

    def update(self, identity, body):
        with locked(self.lock):
            files = self._under_lock()
            if identity not in files:
                raise FileNotFoundError('Unknown scene file.')
            row = files[identity]
            self._check(row, body.get('version'))
            action = body.get('action')
            if action in ('trash', 'restore') and set(body) == {'action', 'version'}:
                changes = {'trashed': action == 'trash'}
            elif action == 'edit' and set(body) == {'action', 'version', 'name', 'folder', 'favorite'}:
                if row['trashed']:
                    raise FileConflict('Restore this file before editing it.')
                limit = self.store.limits['max_name_length']
                name = text_value(body['name'], limit, 'file name')
                folder = text_value(body['folder'], limit, 'folder') if body['folder'] != '' else ''
                if type(body['favorite']) is not bool:
                    raise ValueError('Favorite must be true or false.')
                changes = dict(name=name, folder=folder, favorite=body['favorite'])
            else:
                raise ValueError('Invalid scene file operation.')
            if any(row[k] != v for k, v in changes.items()):
                row.update(changes, version=row['version'] + 1, updated_at=time.time())
                publish(self.path, files)
            return self._detail(row)
