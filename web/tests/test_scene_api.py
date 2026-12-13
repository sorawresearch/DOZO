"""Exercise the same scene revision and operator checks as the mounted workbench."""
from functools import partial
from http.client import HTTPConnection
import hashlib
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from preview_server import Handler
from dozo.scenes import runtime
from dozo.scenes.assets import material_url


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class SceneHttpTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=root.name))
        self.server.allow_unauthenticated_fixture = True
        self.server.launch_root = Path(root.name)
        self.server.operators = {'127.0.0.1'}
        threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval':.01}, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, path, body=None, revision=''):
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        try:
            headers = {'Origin':f'http://127.0.0.1:{self.server.server_port}', 'Content-Type':'application/json'}
            if revision:
                headers.update({'X-Workcell-Action':'scene','X-Dozo-Config':revision})
            conn.request('POST' if body is not None else 'GET', path, json.dumps(body) if body is not None else None, headers)
            resp=conn.getresponse()
            return resp.status, json.loads(resp.read())
        finally:
            conn.close()

    def test_scene_thumbnail_variants_preserve_the_original_and_bound_poster_transfers(self):
        from contextlib import closing
        from io import BytesIO
        from PIL import Image, features
        from dozo.scenes import SceneStore
        import random

        self.server.operators.clear()
        image = self.server.launch_root / "var/dozo/scenes/discovery/source.png"
        image.parent.mkdir(parents=True)
        limits = SceneStore(self.server.launch_root).limits
        def get(path, etag=None):
            with closing(HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)) as conn:
                conn.request("GET", path, headers={"If-None-Match":etag} if etag else {})
                with conn.getresponse() as res:
                    return res.status, res.getheader("Content-Type"), res.getheader("ETag"), res.read()
        source = Image.frombytes("RGB", (1024,512), random.Random(5).randbytes(1024*512*3))
        public = "/api/scenes/asset-thumbnail?repository=owner%2Fprops&package=chair&revision=" + "a"*40
        registered = "/api/scenes/assets/nvidia-box/thumbnail"
        for fmt, path in [("PNG",public), ("JPEG",registered)]:
            image = image.with_suffix(".png" if fmt=="PNG" else ".jpg")
            source.save(image, format=fmt)
            sep = "&" if "?" in path else "?"
            with self.subTest(fmt=fmt), patch("scene_api.registered_thumbnail", return_value=image), patch("scene_api.publisher_thumbnail", return_value=image):
                original = image.read_bytes()
                self.assertEqual(get(path)[3], original)
                for query, edge in [("tile=1",128), ("poster=1",512)]:
                    status, mime, tag, body = get(path + sep + query)
                    self.assertEqual(status,200)
                    with Image.open(BytesIO(body)) as resized:
                        if query=="tile=1" or features.check("webp"):
                            self.assertEqual(resized.size, (edge, edge//2))
                        self.assertEqual(resized.width, resized.height*2)
                        self.assertLessEqual(resized.width,edge)
                        self.assertEqual(mime,Image.MIME[resized.format])
                    if query=="poster=1":
                        self.assertLessEqual(len(body), limits["thumbnail_poster_max_bytes"])
                        self.assertLess(len(body),len(original))
                    status, _, same, cached = get(path + sep + query, tag)
                    self.assertEqual((status,same,cached),(304,tag,b""))
                self.assertEqual(get(path)[3],original)
        legacy = SceneStore(self.server.launch_root)
        del legacy.limits["thumbnail_poster_quality"]
        with patch("scene_api.SceneStore", return_value=legacy), patch("scene_api.registered_thumbnail", return_value=image):
            with Image.open(BytesIO(get(registered + "?poster=1")[3])) as tile:
                self.assertEqual(tile.size, (128,64))
            del legacy.limits["thumbnail_tile_edge"]
            self.assertEqual(get(registered + "?tile=1")[3],image.read_bytes())
            self.assertEqual(get(registered + "?poster=1")[0],404)
            self.assertEqual(get(registered)[3],image.read_bytes())

    def test_mesh_viewer_serves_pinned_glb_without_operator_access(self):
        self.server.operators.clear()
        url = '/api/scenes/asset-mesh?repository=owner%2Fprops&package=chair&revision=' + 'a'*40
        self.assertEqual(self.request(url.replace('a'*40, 'main'))[0], 400)
        path = self.server.launch_root/'model.glb'
        path.write_bytes(b'glTF-fixture')
        def cached(store, card, abandoned):
            self.assertFalse(abandoned())
            return path, path.open('rb'), '"fixture-glb"'
        with patch('scene_api.package_card', return_value={}) as card, patch('scene_api.open_mesh', side_effect=cached):
            conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
            try:
                conn.request('GET', url)
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Content-Type'), 'model/gltf-binary')
                self.assertIn('must-revalidate', response.getheader('Cache-Control'))
                self.assertEqual(response.read(), path.read_bytes())
                self.assertEqual(card.call_args.args[1:], ('owner/props', 'a'*40, 'chair'))
            finally:
                conn.close()

    def test_signed_in_gateway_revalidates_scene_media_and_rejects_reused_validators_after_logout(self):
        from accounts import Accounts
        from contextlib import closing
        from PIL import Image
        from dozo.scenes import SceneStore
        from workbench_http import PRIVATE_REVALIDATE

        server = self.server
        server.gateway_role = "research"
        server.allow_unauthenticated_fixture = False
        server.accounts = Accounts(server.launch_root)
        password = "temporary media fixture password"
        server.accounts.bootstrap("admin", password)
        root = server.launch_root / "var/dozo/scenes/discovery"
        root.mkdir(parents=True)
        photo = root / "publisher.png"
        Image.new("RGB", (1024,512), "navy").save(photo)
        def get(url, cookie="", etag=""):
            with closing(HTTPConnection("127.0.0.1", server.server_port, timeout=4)) as conn:
                conn.request("GET", url, headers={"Cookie":cookie,"If-None-Match":etag})
                with conn.getresponse() as res:
                    return res.status, res.getheader("Cache-Control"), res.getheader("ETag"), res.read()
        def post(url, data, cookie=""):
            with closing(HTTPConnection("127.0.0.1", server.server_port, timeout=4)) as conn:
                conn.request("POST", url, json.dumps(data), {"Origin":f"http://127.0.0.1:{server.server_port}",
                             "Content-Type":"application/json","Cookie":cookie})
                with conn.getresponse() as res:
                    self.assertEqual(res.status,200)
                    return (res.getheader("Set-Cookie") or "").split(";")[0]
        pin = 'repository=test%2Fprops&revision=' + 'a'*40 + '&package=box'
        source = dict(repository="test/props",revision="a"*40,package="box",entrypoint="box.usd")
        urls = [material_url(source, SceneStore(server.launch_root).limits),
                "/api/scenes/asset-mesh?" + pin, "/api/scenes/asset-thumbnail?" + pin + "&poster=1",
                "/api/scenes/assets/nvidia-box/thumbnail?tile=1"]
        tags = {}
        cookie = post("/api/auth/login", {"user":"admin","password":password})
        self.assertTrue(cookie)
        with patch("dozo.scenes.mesh_preview.build",side_effect=lambda store, card, directory, output, *args, **kwargs: output.write_bytes(b"glTF fixture")), \
             patch("scene_api.package_card",return_value={"source":source}), patch("scene_api.publisher_thumbnail",return_value=photo), \
             patch("scene_api.registered_thumbnail",return_value=photo):
            for url in urls:
                with self.subTest(url=url):
                    status, cache, tag, body = get(url,cookie)
                    self.assertEqual((status,cache),(200,PRIVATE_REVALIDATE))
                    self.assertTrue(tag and body)
                    self.assertEqual(get(url,cookie,tag),(304,PRIVATE_REVALIDATE,tag,b""))
                    if url in urls[:2]:
                        self.assertEqual(tag, '"' + hashlib.sha256(body).hexdigest() + '"')
                        with patch("dozo.scenes.mesh_preview.stream_hash",side_effect=AssertionError("Repeated full GLB read")):
                            self.assertEqual(get(url,cookie,tag),(304,PRIVATE_REVALIDATE,tag,b""))
                    tags[url] = tag
            self.assertEqual(get("/api/scenes/asset-thumbnail?" + pin,cookie)[1], "private, no-store")
            self.assertEqual(get("/api/scenes/catalog",cookie)[1], "private, no-store")
            post("/api/auth/logout",{},cookie)
            server.accounts.manage("admin",{"action":"create_account","user":"unassigned","password":password})
            unassigned = post("/api/auth/login",{"user":"unassigned","password":password})
            for url,tag in tags.items():
                self.assertEqual(get(url,cookie,tag)[:3],(401,"private, no-store",None))
                self.assertEqual(get(url,unassigned,tag)[:3],(403,"private, no-store",None))

    def test_material_url_requires_a_versioned_package_and_preserves_manual_root(self):
        self.server.operators.clear()
        limits = self.request('/api/scenes/catalog')[1]['limits']
        source = dict(repository='owner/props', revision='b'*40, package='set', entrypoint='part/alternative.usdc')
        url = material_url(source, limits)
        self.assertEqual(self.request(url.replace('part%2F','..%2F'))[0], 400)
        self.assertIn('variant=pbr2-', url)
        self.assertEqual(self.request(url.replace('pbr2-', 'old-'))[0], 400)
        self.assertEqual(self.request(url.split('variant=')[0] + 'variant=pbr2-1024')[0], 400)
        path = self.server.launch_root/'appearance.glb'
        path.write_bytes(b'glTF-material')
        def cached(store, card, abandoned, materials, variant):
            self.assertEqual(card['source'], source)
            self.assertTrue(materials)
            self.assertFalse(abandoned())
            return path, path.open('rb'), '"fixture-glb"'
        with patch('scene_api.open_mesh', side_effect=cached):
            conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
            try:
                conn.request('GET', url)
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Content-Type'), 'model/gltf-binary')
                self.assertIn('must-revalidate', response.getheader('Cache-Control'))
                self.assertEqual(response.read(), path.read_bytes())
                conn.request('GET', url.split('variant=')[0] + 'variant=pbr1-1024')
                legacy = conn.getresponse()
                self.assertEqual(legacy.status, 200)
                self.assertEqual(legacy.read(), path.read_bytes())
            finally:
                conn.close()

    def test_create_select_reopen_and_reject_unsafe_writes(self):
        base = '/api/scenes'
        status, cat = self.request(base+'/catalog')
        self.assertEqual(status,200)
        self.assertTrue(cat['operator'])
        self.assertIn('roarm-m3',[r['id'] for r in cat['assets']])
        draft = {'name':'Empty workbench','objects':[]}
        self.assertEqual(self.request(base,draft)[0],403)
        self.assertEqual(self.request(base,draft,'outdated')[0],428)
        code,saved=self.request(base,draft,cat['revision'])
        self.assertEqual((code,saved['object_count']),(201,0))
        self.assertEqual(self.request(base+'/'+saved['id']),(200,saved))
        self.assertEqual(self.request(base)[1]['scenes'][0]['id'],saved['id'])
        self.assertEqual(self.request(base+'/'+saved['id']+'/assets/missing/preview.obj')[0],404)
        self.assertEqual(self.request(base+'/assets/nvidia-box/preview.obj')[0],404)
        self.assertEqual(self.request(base+'/discover?repository=file:///etc/passwd')[0],400)
        self.server.operators.clear()
        self.assertFalse(self.request(base+'/catalog')[1]['operator'])
        self.assertEqual(self.request(base,draft,cat['revision'])[0],403)


    def test_file_management_over_http(self):
        base='/api/scenes'
        revision=self.request(base+'/catalog')[1]['revision']
        _, made=self.request(base, {'name':'Archive this','objects':[]}, revision)
        file=made['file']
        endpoint=base+'/files/'+file['id']
        self.assertEqual(self.request(base+'/files')[1]['files'], [file])
        self.assertEqual(self.request(endpoint+'/status'),(200,file))
        snapshot = self.request(endpoint)[1]['revisions'][0]
        self.assertEqual(snapshot['id'], made['id'])
        disk = self.server.launch_root / 'var/dozo/scenes/definitions' / (made['id']+'.json')
        self.assertEqual(snapshot['size_bytes'], disk.stat().st_size)
        self.assertEqual(self.request(base+'/'+made['id']+'/definition.json'), (200,json.loads(disk.read_bytes())))
        trash={'action':'trash','version':file['version']}
        self.assertEqual(self.request(endpoint,trash)[0],403)
        code, removed=self.request(endpoint,trash,revision)
        self.assertEqual((code, removed['trashed']),(200,True))
        self.assertEqual(self.request(endpoint,trash,revision)[0],409)
        self.assertEqual(self.request(base)[1]['scenes'],[])
        self.assertTrue(self.request(base+'/'+made['id'])[1]['file']['trashed'])
        self.assertFalse(self.request(endpoint,{'action':'restore','version':removed['version']},revision)[1]['trashed'])

    def test_recorded_files_resume_and_reject_changes(self):
        identity = 'scene-run-' + '1' * 32
        scene = 'scene-' + '2' * 64
        base = '/api/scenes/runs/' + identity + '/files/'
        folder = runtime.run_folder(self.server.launch_root, identity)
        (folder/'episodes').mkdir(parents=True)
        sample = b'one complete episode'
        episode = folder/'episodes/episode_000.npz'
        episode.write_bytes(sample)
        manifest = {'scene_id':scene, 'scene_revision':scene[6:], 'episodes':[{
            'id':'episode_000', 'file':'episodes/episode_000.npz', 'frames':2, 'split':'train',
            'sha256':hashlib.sha256(sample).hexdigest()}]}
        runtime.write(folder/'demonstrations.json', manifest)
        runtime.write(folder/'plan.json', {'engine':'mujoco'})
        for name in ('replay.mp4', 'frame.jpg', 'scene.xml', 'trace.jsonl', 'report.json'):
            (folder/name).write_bytes(name.encode())
        sealed = runtime.sealed_outputs(folder, 'mujoco')
        job = dict(id=identity, scene_id=scene, scene_revision=scene[6:], engine='mujoco', mode='demonstrate',
                   state='completed', updated_at=1, artifact_sha256=sealed, demonstrations_sha256=sealed['demonstrations'],
                   plan_digest=runtime.digest({'engine':'mujoco'}))
        runtime.write(folder/'job.json', job)

        def fetch(name, method='GET', headers=None):
            conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
            try:
                conn.request(method, base + name, headers=headers or {})
                response = conn.getresponse()
                return response.status, response.getheader('Content-Length'), response.read()
            finally:
                conn.close()

        self.assertEqual(fetch('episodes/episode_000.npz', 'HEAD'), (200, str(len(sample)), b''))
        self.assertEqual(fetch('episodes/episode_000.npz', headers={'Range':'bytes=1-3'}), (206, '3', sample[1:4]))
        self.assertEqual(fetch('replay.mp4', headers={'Range':'bytes=0-2'}), (206, '3', b'rep'))
        (folder/'replay.mp4').write_bytes(b'replaced')
        self.assertEqual(fetch('replay.mp4', 'HEAD')[0], 409)
        (folder/'scene.xml').unlink()
        self.assertEqual(fetch('scene.xml')[0], 409)
        (folder/'frame.jpg').unlink()
        self.assertEqual(self.request('/api/scenes/runs/' + identity)[0], 200)
        self.assertEqual(fetch('frame.jpg')[0], 409)

        # Older runs have a canonical plan digest and no per-file map. Preserve
        # those recordings and still reject an edited plan.
        del job['artifact_sha256']
        runtime.write(folder/'job.json', job)
        self.assertEqual(fetch('plan.json')[0], 200)
        runtime.write(folder/'plan.json', {'engine':'isaac'})
        self.assertEqual(fetch('plan.json')[0], 409)
        (folder/'plan.json').write_bytes(b'{')
        self.assertEqual(fetch('plan.json')[0], 409)
        (folder/'plan.json').unlink()
        self.assertEqual(fetch('plan.json')[0], 409)
        (folder/'demonstrations.json').unlink()
        self.assertEqual(self.request('/api/scenes/runs/' + identity)[0], 409)
