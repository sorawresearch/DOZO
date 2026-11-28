"""Persistence, source identity, and import failure boundaries of the interactive scene editor."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from dozo.scenes import SceneStore
from dozo.scenes import assets
from dozo.scenes.discovery import discover, package_defaults
from dozo.scenes.store import CatalogChanged


def placed(asset='cube', **changes):
    return dict({'id': 'target', 'asset_id': asset, 'position_m': [.12, .03, 0], 'rotation_deg': [0, 0, 0],
                 'scale': [1, 1, 1]}, **changes)


class SceneStoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = SceneStore(tmp.name)
        self.form = dict(id='crate', label='Test crate', repository='example/props', revision='a' * 40,
                         package='crate', entrypoint='models/crate.usd', license='CC-BY-4.0', size_m=[.2,.2,.5])

    def test_immutable_empty_and_duplicate_concurrent_saves(self):
        scene = dict(name='Workbench', objects=[])
        blank = self.store.save(scene)
        with ThreadPoolExecutor(8) as workers:
            rows = list(workers.map(lambda _: self.store.save(scene), range(16)))
        self.assertTrue(all(r == blank for r in rows))
        scene['objects'] = [placed()]
        edited = self.store.save(scene)
        self.assertNotEqual(edited['id'], blank['id'])
        self.assertEqual(self.store.get(blank['id'])['objects'], [])
        self.assertEqual([r['object_count'] for r in self.store.list()], [1, 0])
        path = self.store.definitions / (edited['id'] + '.json')
        path.write_text(path.read_text().replace('Workbench', 'Changed'))
        with self.assertRaisesRegex(ValueError, 'digest'):
            self.store.get(edited['id'])

    def test_reject_invalid_placement_and_missing_assets(self):
        bad = (placed(position_m=[float('nan'),0,0]), placed(position_m=[0,0,-1]),
               placed(scale=[1,False,1]), placed(scale=[1,1,0]), placed('roarm-m3', scale=[2,2,2]),
               placed('nvidia-box'), placed(id='../x'), placed(unused=4))
        for item in bad:
            with self.subTest(item=item), self.assertRaises(ValueError):
                self.store.save(dict(name='trial', objects=[item]))
        with self.assertRaisesRegex(ValueError, 'unique'):
            self.store.save(dict(name='trial', objects=[placed(),placed()]))

    def test_registration_changes_catalog_atomically(self):
        previous = self.store.revision()
        asset = self.store.register(self.form, previous)
        self.assertFalse(asset['installed'])
        self.assertNotEqual(previous, self.store.revision())
        self.assertEqual(self.store.register(self.form, self.store.revision()), asset)
        with self.assertRaises(CatalogChanged):
            self.store.register(dict(self.form, id='other'), previous)
        with self.assertRaisesRegex(ValueError, 'already'):
            self.store.register(dict(self.form, revision='b'*40), self.store.revision())
        for changes in ({'id':'../escape'}, {'revision':'main'}, {'entrypoint':'../../model.usda'},
                        {'repository':'https://localhost/secret'}, {'package':'../../sys'}, {'entrypoint':'model.py'}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.store.register(dict(self.form, **changes), self.store.revision())

    def test_fetch_checks_both_git_and_lfs_content_even_at_same_size(self):
        payload = b'USD payload'
        git = hashlib.sha1(b'blob 11\0' + payload).hexdigest()
        lfs = hashlib.sha256(payload).hexdigest()
        for oid in (git,lfs):
            with tempfile.TemporaryDirectory() as root:
                with patch.object(assets, 'urlopen', return_value=BytesIO(payload)):
                    got = assets.fetch_blob(self.form, 'crate.usda', (len(payload),oid),Path(root),3)
                self.assertEqual(got['sha256'], lfs)
                with patch.object(assets, 'urlopen', return_value=BytesIO(b'bad payload')), self.assertRaisesRegex(ValueError, 'verification'):
                    assets.fetch_blob(self.form, 'bad.usd', (len(payload),oid),Path(root),3)

    def test_incomplete_package_is_hidden_and_next_attempt_can_succeed(self):
        self.store.register(self.form, self.store.revision())
        source = self.store.asset('crate')['source']
        data = b'fixture'
        tree = {'models/crate.usd':(len(data), hashlib.sha256(data).hexdigest())}
        def inspection(args, **kwargs):
            Path(args[4]).write_text('o crate\n')
            Path(args[5]).write_text(json.dumps({'size_m':[.22,.31,.48]}))
            from subprocess import CompletedProcess
            return CompletedProcess(args,0)
        with patch.object(assets,'tree',return_value=tree):
            with patch.object(assets,'urlopen',return_value=BytesIO(b'partial')), self.assertRaises(ValueError):
                assets.install(self.store.cache, source, self.store.limits, Path(sys.executable))
            self.assertFalse(self.store.asset('crate')['installed'])
            with patch.object(assets,'urlopen',return_value=BytesIO(data)), patch.object(assets.subprocess,'run',side_effect=inspection):
                manifest = assets.install(self.store.cache,source,self.store.limits,Path(sys.executable))
            record = self.store.save(dict(name='Named crate',objects=[placed('crate')]))
            pinned = record['assets']['crate']
            path = self.store.usd_path(pinned)
            self.assertEqual(pinned['size_m'], [.22,.31,.48])
            self.assertEqual(pinned['package_digest'],manifest['package_digest'])
            self.assertEqual(path.read_bytes(),data)
            path.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError,'verification'):
                self.store.usd_path(pinned)

    def test_source_search_pages_and_autodetects_author_root(self):
        sha = 'a'*40
        stop = f'https://huggingface.co/api/datasets/example/props/tree/{sha}?cursor=end'
        def response(url,*_):
            if '/revision/' in url:
                return {'id':'example/props','sha':sha,'cardData':{'license':'cc0-1.0'}}, {}
            if url == stop:
                return [{'type':'directory','path':'crate_blue'}], {}
            if '/tree/' in url:
                return [{'type':'directory','path':'crate_white'}], {'Link':f'<{stop}>; rel="next"'}
            if url.endswith('root_usds.json'):
                return {'entries':['models/selected.usd']}, {}
            return {'license':'CC-BY-4.0'}, {}
        with patch('dozo.scenes.discovery.read_json',side_effect=response):
            catalog = discover(self.store,'https://huggingface.co/datasets/example/props',q='crate blue')
            self.assertEqual((catalog['total'],catalog['matches'],catalog['packages']), (2,1,['crate_blue']))
            paths = {p:(0,'a'*40) for p in ('.metadata/com.nvidia.simready.root_usds.json',
                     'com.nvidia.simready.packaging.json','models/a.usd','models/selected.usd',
                     'models/.thumbs/256x256/selected.usd.png')}
            with patch('dozo.scenes.discovery.tree',return_value=paths):
                form = package_defaults(self.store,'example/props',sha,'crate_blue')
            self.assertEqual((form['entrypoint'],form['license']),('models/selected.usd','CC-BY-4.0'))
            self.assertEqual(form['thumbnail'],'models/.thumbs/256x256/selected.usd.png')
            self.store.register(form,self.store.revision())
        with self.assertRaises(ValueError):
            discover(self.store,'file:///etc/passwd')
