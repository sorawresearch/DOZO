"""Scene file transactions and compatibility with archived simulations."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.scenes import SceneStore, runtime
from dozo.scenes.library import FileConflict
from dozo.scenes.store import CONFIG, publish
from dozo.scenes.assets import digest


class SceneFilesTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = SceneStore(self.root)
        self.library = self.store.library

    def create(self, name='Bench'):
        return self.library.save({'name':name, 'objects':[]})

    def test_preview_limits_are_local_and_revisioned(self):
        profile = self.root / "scene-studio.json"
        profile.write_bytes(CONFIG.read_bytes())
        local = profile.with_suffix(".local.json")
        local.write_text(json.dumps({"limits": {"max_preview_triangles": 42}}))
        scoped = SceneStore(self.root, profile)
        self.assertEqual(scoped.limits["max_preview_triangles"], 42)
        self.assertEqual(scoped.limits["max_preview_usd_bytes"], self.store.limits["max_preview_usd_bytes"])
        self.assertNotEqual(scoped.revision(), self.store.revision())
        for invalid in ({"max_objects": 10}, {"max_preview_triangles": True}, {"max_preview_usd_bytes": 0}):
            local.write_text(json.dumps({"limits": invalid}))
            with self.assertRaisesRegex(ValueError, "Invalid preview limits"):
                SceneStore(self.root, profile)

    def test_history_copy_metadata_and_safe_trash(self):
        original, file = self.create()
        counter = file['version']
        changed, head = self.library.save(dict(name='Bench 2', objects=[], base_scene=original['id'], file_version=counter))
        self.assertNotEqual(changed['id'], file['id'])
        self.assertEqual(head['revision_count'], 2)
        self.assertEqual(self.library.file(file['id'])['revisions'][-1]['id'], original['id'])
        self.assertEqual(changed['parent_scene'], original['id'])
        self.assertEqual(self.store.get(original['id']), original)
        with self.assertRaises(FileConflict):
            self.library.save(dict(name='Out of date', objects=[], base_scene=original['id'], file_version=counter))
        fork, copied = self.library.save(dict(name='Copy', objects=[], copy_from=original['id']))
        self.assertEqual((fork['copied_from'], copied['revision_count']), (original['id'],1))
        edit = dict(action='edit', name='Pick-up table', folder='Grasping', favorite=True, version=head['version'])
        renamed = self.library.update(file['id'], edit)
        self.assertEqual(self.library.for_revision(original['id'])['name'],'Pick-up table')
        with self.assertRaises(FileConflict):
            self.library.update(file['id'], edit | {'name':'Stale'})
        with self.assertRaises(FileConflict):
            self.library.save(dict(name='Unsaved edit', objects=[], base_scene=changed['id'], file_version=head['version']))
        removed = self.library.update(file['id'], dict(action='trash',version=renamed['version']))
        self.assertTrue(removed['trashed'])
        self.assertEqual(self.store.get(changed['id']), changed)
        self.assertNotIn(original['id'], [s['id'] for s in self.store.list()])
        with self.assertRaisesRegex(ValueError, 'Restore'):
            runtime.plan_run(self.root, dict(scene_id=changed['id'], mode='preview', engine='mujoco'))
        restored = SceneStore(self.root).library.update(file['id'], dict(action='restore',version=removed['version']))
        self.assertFalse(restored['trashed'])
        self.assertEqual(restored['folder'], 'Grasping')
        self.assertTrue(restored['favorite'])
        self.assertEqual(restored['revisions'][0]['id'],changed['id'])

    def test_concurrent_edit_and_interrupted_publication(self):
        original, file = self.create()
        def store(i):
            try:
                return self.library.save(dict(name='Edit '+str(i), objects=[], base_scene=original['id'], file_version=1))
            except FileConflict:
                return None
        with ThreadPoolExecutor(5) as pool:
            results=list(pool.map(store, range(5)))
        self.assertEqual(sum(r is not None for r in results),1)
        self.assertEqual(self.library.file(file['id'])['revision_count'],2)
        def fail_index(path, value, immutable=False):
            if path == self.library.path:
                raise OSError('injected write failure')
            publish(path,value,immutable)
        with patch('dozo.scenes.library.publish',side_effect=fail_index), self.assertRaises(OSError):
            self.create('Interrupted')
        self.assertNotIn('Interrupted', [f['name'] for f in self.library.list()])
        self.assertEqual(self.create('Interrupted')[1]['name'],'Interrupted')

    def test_preexisting_snapshots_are_imported_without_guessing_history(self):
        old = dict(schema_version=1, name='Legacy', objects=[], assets={})
        row = dict(old, id='scene-'+digest(old), created_at=1.)
        publish(self.store.definitions / (row['id']+'.json'), row, immutable=True)
        self.assertEqual(self.library.list()[0]['head'],row['id'])
        self.assertEqual(self.store.get(row['id']),row)
        with self.assertRaises(ValueError):
            self.library.update(row['id'],dict(action='edit', name='x', favorite=1,folder='Lab', version=1))
        self.assertEqual(self.library.list()[0]['version'],1)
