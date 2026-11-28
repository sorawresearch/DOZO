"""Online mesh previews are disposable, content-pinned and independent of installation."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.scenes import SceneStore
from dozo.scenes.mesh_preview import PreviewAbandoned, build, layer_files, mesh_file


class MeshCacheTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = SceneStore(self.tmp.name)
        self.source = dict(repository='publisher/props', revision='a'*40, package='chair', entrypoint='chair.usd')
        self.card = {'source':self.source, 'usd_layers':{'chair.usd':(100, 'a'*64)}}

    def test_filter_and_limits_precede_any_model_download(self):
        entries = {'chair.usd': (100,'a'*64), 'geometry.usdc': (8,'b'*64), 'diffuse.png': (5000,'c'*64)}
        self.assertEqual(set(layer_files(entries)), {'chair.usd','geometry.usdc'})
        self.store.limits['max_preview_usd_bytes'] = 99
        with patch('dozo.scenes.mesh_preview.fetch_blob') as fetch, self.assertRaisesRegex(ValueError, 'limit'):
            build(self.store, self.card, Path(self.tmp.name), Path(self.tmp.name)/'output.glb')
        fetch.assert_not_called()

    def test_abandoned_cold_request_never_fetches_or_converts(self):
        with patch('dozo.scenes.mesh_preview.build') as generate, self.assertRaises(PreviewAbandoned):
            mesh_file(self.store, self.card, lambda: True)
        generate.assert_not_called()

    def test_deduplicate_concurrent_requests_and_evict_without_interrupting_readers(self):
        self.store.limits['max_preview_cache_bytes'] = 4
        def generate(store, card, directory, output, abandoned):
            output.write_bytes(card['source']['revision'][:4].encode())
        with patch('dozo.scenes.mesh_preview.build', side_effect=generate) as generate_mock:
            with ThreadPoolExecutor(4) as pool:
                readers = list(pool.map(lambda _: mesh_file(self.store,self.card), range(4)))
            self.addCleanup(lambda: [f.close() for _,f in readers])
            self.assertEqual(generate_mock.call_count, 1)
            other = {'source':dict(self.source,revision='b'*40)}
            path, stream = mesh_file(self.store,other)
            with stream:
                self.assertEqual(stream.read(),b'bbbb')
            self.assertEqual(list(path.parent.glob('*.glb')), [path])
            for old, reader in readers:
                self.assertFalse(old.exists())
                self.assertEqual(reader.read(),b'aaaa')
        self.assertFalse(self.store.sources_file.exists())
        self.assertFalse(self.store.cache.exists())


try:
    from pxr import Usd, UsdGeom
    from dozo.scenes.inspect_usd import inspect
except ImportError:
    Usd = None


@unittest.skipUnless(Usd, 'Requires the OpenUSD inspector interpreter')
class GlbConversionTest(unittest.TestCase):
    def test_indexed_y_up_mesh_is_centered_and_budgeted(self):
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            stage=Usd.Stage.CreateNew(str(root/'shape.usda'))
            mesh=UsdGeom.Mesh.Define(stage,'/Shape')
            stage.SetDefaultPrim(mesh.GetPrim())
            UsdGeom.SetStageMetersPerUnit(stage,1)
            UsdGeom.SetStageUpAxis(stage,UsdGeom.Tokens.z)
            mesh.CreatePointsAttr([(0,0,0),(2,0,0),(2,0,3),(0,0,3)])
            mesh.CreateFaceVertexCountsAttr([4])
            mesh.CreateFaceVertexIndicesAttr([0,1,2,3])
            stage.GetRootLayer().Save()
            target=root/'shape.glb'
            with self.assertRaisesRegex(ValueError,'triangle budget'):
                inspect(root,'shape.usda',target,4,1)
            inspect(root,'shape.usda',target,4,2)
            raw=target.read_bytes()
            self.assertEqual(struct.unpack_from('<4sII',raw),(b'glTF',2,len(raw)))
            count,kind=struct.unpack_from('<I4s',raw,12)
            self.assertEqual(kind,b'JSON')
            doc=json.loads(raw[20:20+count])
            pos,indices=doc['accessors']
            self.assertEqual((pos['count'],indices['count'],indices['componentType']),(4,6,5123))
            self.assertEqual((pos['min'],pos['max']),([-1,0,0],[1,3,0]))
            self.assertNotIn('uri',doc['buffers'][0])
            faces=struct.unpack_from('<6H',raw,28+count+doc['bufferViews'][1]['byteOffset'])
            self.assertEqual(faces,(0,1,2,0,2,3))

    def test_reject_composition_outside_geometry_subset(self):
        with TemporaryDirectory() as tmp:
            folder=Path(tmp)
            (folder/'unsafe.usda').write_text('#usda 1.0\n(\n    subLayers = [@../other.usda@]\n)\n')
            with self.assertRaisesRegex(ValueError,'outside the verified'):
                inspect(folder,'unsafe.usda',folder/'shape.glb',8,8)
