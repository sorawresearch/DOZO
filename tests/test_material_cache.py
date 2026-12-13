"""A material preview and later native installation share only verified source bytes."""
import hashlib
import io
import json
import os
from pathlib import Path
from subprocess import CompletedProcess
import tempfile
import subprocess
import sys
import unittest
from unittest.mock import patch
from urllib.parse import unquote, urlsplit

from dozo.scenes import assets, mesh_preview, SceneStore
from dozo.scenes.discovery import library_preview


class MaterialCacheTest(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        self.store = SceneStore(sandbox.name)
        self.python = self.store.root / self.store.config['inspector_python']
        self.python.parent.mkdir(parents=True)
        self.python.touch()
        form = dict(repository='publisher/kit', revision='c' * 40, package='lamp', entrypoint='lamp.usda',
                    id='lamp', label='Lamp', size_m=[1,1,1], license='CC0-1.0')
        self.source = self.store.register(form, self.store.revision())['source']
        self.card = {'source': self.source, 'thumbnail_blob': None, 'package_bytes': 40, 'package_files': 4}
        self.files = {'lamp.usda': b'layer', 'Images/color.png': b'pixels', 'unbound.png': b'unused',
                      'alias.png': b'pixels'}
        self.specs = {n:(len(b), hashlib.sha256(b).hexdigest()) for n,b in self.files.items()}
        self.specs['lamp.usda'] = (5, hashlib.sha1(b'blob 5\0layer').hexdigest())
        self.bound = ['Images/color.png']
        self.omitted = []
        self.network = []
        self.calls = []

    def fetch(self, request, **kwargs):
        name = unquote(urlsplit(request.full_url).path).split('/lamp/', 1)[1]
        self.network.append(name)
        return io.BytesIO(self.files[name])

    def inspect(self, args, **kwargs):
        folder, output, meta = Path(args[2]), Path(args[4]), Path(args[5])
        if '--material-plan' in args:
            self.calls.append('plan')
            meta.write_text(json.dumps({'textures':self.bound}))
        elif '--materials' in args:
            self.calls.append('material')
            self.assertFalse((folder/'unbound.png').exists())
            if '--omitted-textures' in args:
                sidecar = Path(args[args.index('--omitted-textures')+1])
                self.assertFalse(sidecar.is_relative_to(folder))
                self.omitted = json.loads(sidecar.read_text())
                self.assertFalse(any((folder/name).exists() for name in self.omitted))
            output.write_bytes(b'glTF' + b''.join((folder/name).read_bytes() for name in dict.fromkeys(self.bound)
                                                   if name not in self.omitted))
        elif '--preview-triangles' in args:
            self.calls.append('geometry')
            self.assertEqual((folder / 'lamp.usda').read_bytes(), b'layer')
            output.write_bytes(b'glTFgeometry')
        else:
            self.calls.append('install')
            self.assertEqual({str(f.relative_to(folder)) for f in folder.rglob('*') if f.is_file()}, set(self.files))
            output.write_text('o lamp\n')
            meta.write_text(json.dumps({'size_m':[1,1,1]}))
        return CompletedProcess(args, 0)

    def test_geometry_first_reuses_verified_layers_until_current_material_is_cached(self):
        self.specs['copy.usda'] = self.specs['lamp.usda']
        self.files['copy.usda'] = self.files['lamp.usda']
        self.card['usd_layers'] = {name: list(spec) for name, spec in mesh_preview.layer_files(self.specs).items()}

        def preview():
            return library_preview(self.store, self.source['repository'], self.source['revision'], 'lamp')

        with patch('dozo.scenes.discovery.package_card', return_value=self.card), \
             patch.object(mesh_preview, 'tree', return_value=self.specs) as tree, \
             patch.object(assets, 'urlopen', side_effect=self.fetch), \
             patch.object(mesh_preview.subprocess, 'run', side_effect=self.inspect):
            self.assertIs(preview()['geometry_first'], True)
            _, stream = mesh_preview.mesh_file(self.store, self.card)
            stream.close()
            tree.assert_not_called()
            self.assertEqual(self.network, ['lamp.usda'])
            self.assertIs(preview()['geometry_first'], True)
            path, stream = mesh_preview.mesh_file(self.store, {'source': self.source}, materials=True)
            with stream:
                self.assertEqual(stream.read(), b'glTFpixels')
            self.assertEqual(self.network, ['lamp.usda', 'Images/color.png'])
            self.assertEqual(self.calls, ['geometry', 'plan', 'material'])
            with patch.object(mesh_preview, 'stream_hash', side_effect=AssertionError('Metadata read the GLB')):
                self.assertIs(preview()['geometry_first'], False)
            limit = self.store.limits['max_preview_texture_edge']
            self.store.limits['max_preview_texture_edge'] = limit // 2
            self.assertIs(preview()['geometry_first'], True)
            self.store.limits['max_preview_texture_edge'] = limit
            path.with_suffix('.sha256').unlink()
            self.assertIs(preview()['geometry_first'], True)

    def test_geometry_never_retains_invalid_or_over_budget_source_bytes(self):
        self.card['usd_layers'] = {'lamp.usda': self.specs['lamp.usda']}
        cache = self.store.base / 'discovery' / 'blobs'
        with patch.object(assets, 'urlopen', side_effect=self.fetch), \
             patch.object(mesh_preview.subprocess, 'run', side_effect=self.inspect):
            self.files['lamp.usda'] = b'wrong'
            with self.assertRaisesRegex(ValueError, 'verification'):
                mesh_preview.mesh_file(self.store, self.card)
            self.assertFalse(list(cache.glob('*.blob')))
            self.store.limits['max_preview_source_cache_bytes'] = 4
            self.files['lamp.usda'] = b'layer'
            _, stream = mesh_preview.mesh_file(self.store, self.card)
            stream.close()
            self.assertFalse(list(cache.glob('*.blob')))
            self.assertEqual(self.calls, ['geometry'])

    def test_online_to_native_install_then_offline_saved_scene(self):
        store = self.store
        with patch.object(mesh_preview,'tree',return_value=self.specs), patch.object(assets,'tree',return_value=self.specs), \
             patch.object(assets,'urlopen',side_effect=self.fetch), patch.object(mesh_preview.subprocess,'run',side_effect=self.inspect), \
             patch('dozo.scenes.discovery.package_card',return_value=self.card):
            online_url = library_preview(store, self.source['repository'], self.source['revision'], 'lamp')['material_url']
            path, stream = mesh_preview.mesh_file(store, self.card, materials=True)
            with stream:
                first = stream.read()
            self.assertCountEqual(self.network, ['lamp.usda','Images/color.png'])
            self.assertEqual(self.calls, ['plan','material'])
            self.assertFalse(store.asset('lamp')['installed'])
            installed = store.install('lamp')
            self.assertEqual(self.calls[-1], 'install')
            # The duplicate path inside the complete package uses its original content hash.
            self.assertCountEqual(self.network, ['lamp.usda','Images/color.png','unbound.png'])
            self.assertEqual(installed['material_url'], online_url)
            item = dict(id='fixture',asset_id='lamp',position_m=[0,0,0],rotation_deg=[0,0,0],scale=[1,1,1])
            record = store.save(dict(name='material fixture',objects=[item]))
            self.assertNotIn('material_url', record['assets']['lamp'])
            pin = store.get(record['id'])['assets']['lamp']
            self.assertEqual(assets.material_url(pin['source'], store.limits), online_url)
            path.unlink()  # Evicted derivatives rebuild from the installed native package offline.
            preview = library_preview(store, self.source['repository'], self.source['revision'], 'lamp')
            self.assertIs(preview['geometry_first'], False)
            with patch.object(mesh_preview,'tree',side_effect=AssertionError), patch.object(assets,'urlopen',side_effect=AssertionError):
                _, stream = mesh_preview.mesh_file(store, {'source':pin['source']}, materials=True)
                with stream:
                    self.assertEqual(stream.read(), first)
            self.assertEqual(self.calls, ['plan','material','install','plan','material'])

    def test_plan_validation_precedes_texture_download(self):
        self.store.limits['max_preview_texture_bytes'] = 6
        with patch.object(mesh_preview,'tree',return_value=self.specs), patch.object(assets,'urlopen',side_effect=self.fetch), \
             patch.object(mesh_preview.subprocess,'run',side_effect=self.inspect):
            cases = [('Images/color.png','plan'), (['Images/color.png','../private.png'],'relative'),
                     (['Images/color.png','absent.png'],'absent'), (['lamp.usda'],'absent')]
            for bound, message in cases:
                self.bound = bound
                with self.assertRaisesRegex(ValueError, message):
                    mesh_preview.mesh_file(self.store, self.card, materials=True)
            self.assertEqual(self.network, ['lamp.usda'])
            self.assertEqual(self.calls, ['plan'] * len(cases))

    def test_ordered_plan_skips_oversize_maps_and_budget_changes_cache_identity(self):
        for name, pixels in [('oversize.png', b'012345678'), ('a.png', b'normal'), ('tiny.png', b't')]:
            self.files[name] = pixels
            self.specs[name] = (len(pixels), hashlib.sha256(pixels).hexdigest())
        self.bound = ['oversize.png', 'Images/color.png', 'Images/color.png', 'a.png', 'tiny.png']
        self.store.limits['max_preview_texture_bytes'] = 7
        with patch.object(mesh_preview,'tree',return_value=self.specs), patch.object(assets,'urlopen',side_effect=self.fetch), \
             patch.object(mesh_preview.subprocess,'run',side_effect=self.inspect):
            path, stream = mesh_preview.mesh_file(self.store, self.card, materials=True)
            with stream:
                self.assertEqual(stream.read(), b'glTFpixelst')
            self.assertEqual(self.omitted, ['oversize.png', 'a.png'])
            self.assertCountEqual(self.network, ['lamp.usda', 'Images/color.png', 'tiny.png'])
            self.store.limits['max_preview_texture_bytes'] = 1
            reduced, stream = mesh_preview.mesh_file(self.store, self.card, materials=True)
            with stream:
                self.assertEqual(stream.read(), b'glTFt')
            self.assertNotEqual(path, reduced)
            self.assertEqual(self.omitted, ['oversize.png', 'Images/color.png', 'a.png'])
            self.assertEqual(self.calls, ['plan','material'] * 2)

    def test_legacy_material_variant_only_reads_verified_cached_bytes(self):
        legacy = 'pbr1-' + str(self.store.limits['max_preview_texture_edge'])
        root = self.store.base / 'discovery' / 'meshes'
        root.mkdir(parents=True,exist_ok=True)
        path = root / (assets.digest([legacy, assets.package_key(self.source)]) + '.glb')
        path.write_bytes(b'legacy material')
        path.with_suffix('.sha256').write_text(assets.blob_hash(path))
        with patch.object(mesh_preview, 'build', side_effect=AssertionError('Unexpected legacy conversion')):
            _, stream = mesh_preview.mesh_file(self.store, self.card, materials=True, variant=legacy)
            with stream:
                self.assertEqual(stream.read(), b'legacy material')
            path.unlink()
            with self.assertRaisesRegex(ValueError, 'settings changed'):
                mesh_preview.mesh_file(self.store, self.card, materials=True, variant=legacy)

    def test_old_resolution_can_only_read_already_cached_bytes(self):
        with patch.object(mesh_preview,'build',side_effect=lambda store, card, directory, output, abandoned, materials:
                          output.write_bytes(b'old render')) as exporter:
            _, stream = mesh_preview.mesh_file(self.store, self.card, materials=True)
            stream.close()
            old = assets.material_variant(self.store.limits)
            self.store.limits['max_preview_texture_edge'] //= 2
            path, stream = mesh_preview.mesh_file(self.store, self.card, materials=True, variant=old)
            with stream:
                self.assertEqual(stream.read(), b'old render')
            path.unlink()
            with self.assertRaisesRegex(ValueError, 'settings changed'):
                mesh_preview.mesh_file(self.store, self.card, materials=True, variant=old)
            self.assertEqual(exporter.call_count, 1)

    def test_lru_does_not_change_validator_or_hide_same_size_replacement(self):
        body = b'glTF-one'
        def generate(store, card, directory, output, *args, **kwargs):
            output.write_bytes(body)
        with patch.object(mesh_preview, "build", side_effect=generate) as exporter:
            path, first, tag = mesh_preview.open_mesh(self.store,self.card,materials=True)
            self.addCleanup(first.close)
            signature = path.with_suffix(".sha256")
            os.utime(signature,ns=(1,1))
            original_ctime = path.stat().st_ctime_ns
            _, warm, same = mesh_preview.open_mesh(self.store,self.card,materials=True)
            warm.close()
            self.assertEqual(tag,same)
            self.assertGreater(signature.stat().st_mtime_ns,1)
            self.assertEqual(path.stat().st_ctime_ns,original_ctime)
            with patch.object(mesh_preview,"stream_hash", side_effect=AssertionError("Repeated full GLB read")):
                _, another, same = mesh_preview.open_mesh(self.store,self.card,materials=True)
                another.close()
            self.assertEqual(tag,same)
            body = b'glTF-two'
            path.unlink()
            _, replacement, next_tag = mesh_preview.open_mesh(self.store,self.card,materials=True)
            with replacement:
                self.assertEqual(replacement.read(),body)
            self.assertEqual(first.read(),b'glTF-one')
            self.assertNotEqual(tag,next_tag)
            self.assertEqual(exporter.call_count,2)

    def test_legacy_unsigned_geometry_upgrades_without_conversion(self):
        root = self.store.base / 'discovery' / 'meshes'
        root.mkdir(parents=True,exist_ok=True)
        key = assets.digest(['glb-yup-1',assets.package_key(self.source)])
        path = root / (key + '.glb')
        path.write_bytes(b'old preview')
        with patch.object(mesh_preview,"build",side_effect=AssertionError("Unexpected legacy conversion")):
            _, stream, tag = mesh_preview.open_mesh(self.store,self.card)
            with stream:
                self.assertEqual(stream.read(),b'old preview')
            self.assertEqual(tag,'"' + hashlib.sha256(b'old preview').hexdigest() + '"')
            self.assertTrue(path.with_suffix('.sha256').is_file())

    def test_material_glb_corruption_is_repaired_and_crash_scratch_reclaimed(self):
        with patch.object(mesh_preview,'build',side_effect=lambda store, card, directory, output, abandoned, materials:
                          output.write_bytes(b'glTFverified')) as exporter:
            path, stream = mesh_preview.mesh_file(self.store, self.card, materials=True)
            stream.close()
            path.write_bytes(b'glTFbad-data')  # Same file length as the verified output.
            scratch = path.parent / '.build-abnormal-exit'
            scratch.mkdir()
            (scratch / 'unfinished').touch()
            _, stream = mesh_preview.mesh_file(self.store, self.card, materials=True)
            with stream:
                self.assertEqual(stream.read(), b'glTFverified')
            self.assertEqual(exporter.call_count, 2)
            self.assertFalse(scratch.exists())
            self.store.limits['max_preview_cache_bytes'] = 12
            new = {'source':dict(self.source, revision='e'*40)}
            _, stream = mesh_preview.mesh_file(self.store, new, materials=True)
            stream.close()
            self.assertFalse(path.exists())
            self.assertFalse(path.with_suffix('.sha256').exists())

    def test_disconnected_or_timed_out_conversion_reaps_process(self):
        # The child announces startup before we simulate disconnect. Returning from
        # the inspector must mean that CPU/Pillow cannot continue in the background.
        marker = self.store.root / 'pid'
        script = 'import os,sys,time; open(sys.argv[1],"w").write(str(os.getpid())); time.sleep(30)'
        command = [sys.executable, '-c', script, str(marker)]
        for abandoned, timeout, expected in [(marker.exists, 5, mesh_preview.PreviewAbandoned),
                                             (lambda: False, .5, subprocess.TimeoutExpired)]:
            marker.unlink(missing_ok=True)
            with self.assertRaises(expected):
                mesh_preview.run_inspector(command, timeout, abandoned)
            with self.assertRaises(ProcessLookupError):
                os.kill(int(marker.read_text()), 0)

    def test_source_lru_and_local_corruption_recovery(self):
        cache = self.store.base / 'discovery' / 'blobs'
        package = self.store.root / 'stage'
        package.mkdir()
        def retain(filename, value):
            spec = (len(value), hashlib.sha256(value).hexdigest())
            path = self.store.root / filename
            path.write_bytes(value)
            assets.cache_source_blob(cache,path,spec,5)
            return spec
        first = retain('first', b'aaa')
        second = retain('second', b'bb')
        os.utime(cache / (first[1]+'.blob'), (1,1))
        retain('third', b'cc')
        self.assertIsNone(assets.reuse_source_blob(cache, 'first', first, package))
        corrupt = cache / (second[1]+'.blob')
        corrupt.write_bytes(b'xx')
        self.assertIsNone(assets.reuse_source_blob(cache, 'second', second, package))
        self.assertFalse((package/'second').exists())
