"""Publisher metadata, preview bytes and the installed library have separate lifecycles."""
import hashlib
import io
import tempfile
import unittest
from unittest.mock import patch

from dozo.scenes import SceneStore
from dozo.scenes.discovery import download_selection, library_preview, publisher_thumbnail, registered_thumbnail


class OnlineAssetsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = SceneStore(tmp.name)
        self.pin = dict(repository='publisher/workshop', revision='a' * 40, package='prop')
        self.image = bytes.fromhex('ffd8ffe00010')
        self.fetch = self.enter_patch('dozo.scenes.assets.urlopen', side_effect=lambda *a, **kw: io.BytesIO(self.image))
        self.enter_patch('dozo.scenes.discovery.identity', return_value=('a' * 40, 'CC0-1.0'))
        self.tree = self.enter_patch('dozo.scenes.discovery.tree', return_value={
            'prop.usd': (4000, 'a' * 64),
            'preview.jpg': (len(self.image), hashlib.sha256(self.image).hexdigest()),
        })

    def enter_patch(self, name, **options):
        context = patch(name, **options)
        self.addCleanup(context.stop)
        return context.start()

    def test_visible_tile_reuses_a_bounded_image_and_preserves_the_original(self):
        from PIL import Image
        from dozo.scenes.thumbnail import open_tile

        source = self.store.base / 'discovery' / 'original.png'
        source.parent.mkdir(parents=True, exist_ok=True)
        Image.new('RGBA', (512, 256), (10, 25, 70, 100)).save(source)
        original = source.read_bytes()
        tile, stream = open_tile(self.store, source)
        with stream, Image.open(stream) as image:
            self.assertEqual(image.size, (128, 64))
            self.assertEqual(image.getpixel((1, 1))[-1], 100)
        with patch('dozo.scenes.thumbnail.Image.open', side_effect=AssertionError('Repeated decode')):
            reopened, stream = open_tile(SceneStore(self.store.root), source)
            with stream:
                self.assertEqual(reopened, tile)
        self.assertEqual(source.read_bytes(), original)
        Image.new('RGB', (64, 64), 'blue').save(source)
        changed, stream = open_tile(self.store, source)
        with stream, Image.open(stream) as image:
            self.assertNotEqual(changed, tile)
            self.assertEqual(image.size, (64, 64))

    def test_preview_never_installs_and_only_downloads_verified_thumbnail(self):
        preview = library_preview(self.store, **self.pin)
        self.assertFalse(preview['installed'])
        self.assertEqual(preview['package_bytes'], 4000 + len(self.image))
        self.assertEqual(preview['package_files'], 2)
        self.fetch.assert_not_called()
        first = publisher_thumbnail(self.store, **self.pin)
        self.assertEqual((first.suffix, first.read_bytes()), ('.jpg', self.image))
        self.assertEqual(publisher_thumbnail(self.store, **self.pin), first)
        self.tree.assert_called_once()
        self.fetch.assert_called_once()
        self.assertFalse(self.store.sources_file.exists())
        self.assertFalse(self.store.cache.exists())

    def test_legacy_configs_keep_an_intentional_original_and_use_a_tile_when_available(self):
        del self.store.limits["thumbnail_poster_quality"]
        preview = library_preview(self.store, **self.pin)
        self.assertEqual(preview["poster_url"], preview["thumbnail_url"] + "&tile=1")
        del self.store.limits["thumbnail_tile_edge"]
        preview = library_preview(self.store, **self.pin)
        self.assertIsNone(preview["poster_url"])
        self.assertIsNotNone(preview["thumbnail_url"])

    def test_transparent_poster_falls_back_to_bounded_png_and_reuses_disk_cache(self):
        from PIL import Image
        from dozo.scenes.thumbnail import open_tile
        import random

        source = self.store.base / "discovery/source.png"
        source.parent.mkdir(parents=True)
        Image.frombytes("RGBA",(512,256),random.Random(3).randbytes(512*256*4)).save(source)
        self.store.limits["thumbnail_poster_max_bytes"] = 8192
        with patch("dozo.scenes.thumbnail.features.check", return_value=False):
            path, stream = open_tile(self.store, source, poster=True)
            with stream, Image.open(stream) as frame:
                self.assertEqual((frame.format, frame.mode), ("PNG","RGBA"))
                self.assertLess(max(frame.size),512)
                self.assertLessEqual(path.stat().st_size,8192)
                self.assertGreater(frame.getchannel("A").getextrema()[1],frame.getchannel("A").getextrema()[0])
            with patch("dozo.scenes.thumbnail.Image.open", side_effect=AssertionError("Repeated poster decode")):
                same, stream = open_tile(self.store, source, poster=True)
                stream.close()
                self.assertEqual(path,same)

    def test_rejects_corrupt_thumbnail_and_oversize_install(self):
        self.image = b'broken'
        with self.assertRaisesRegex(ValueError, 'verification'):
            publisher_thumbnail(self.store, **self.pin)
        self.assertFalse(list((self.store.base/'discovery'/'thumbnails').glob('*.jpg')))
        self.store.limits['max_package_bytes'] = 100
        self.assertFalse(library_preview(self.store, **self.pin)['installable'])
        with self.assertRaisesRegex(ValueError, 'limit'):
            download_selection(self.store, self.pin, self.store.revision())
        self.assertFalse(self.store.sources_file.exists())

    def test_registered_image_before_install_and_distinct_revisions(self):
        source = dict(self.pin, thumbnail='custom.jpg', entrypoint='prop.usd')
        row = {'id':'registered', 'kind':'usd', 'source':source}
        self.assertEqual(self.store._asset(row)['thumbnail_url'], '/api/scenes/assets/registered/thumbnail')
        for version, image in [('a' * 40, self.image), ('b' * 40, self.image + b'v2')]:
            self.image = image
            source['revision'] = version
            self.tree.return_value = {'custom.jpg': (len(image), hashlib.sha256(image).hexdigest())}
            self.assertEqual(registered_thumbnail(self.store, source).read_bytes(), image)
            self.assertEqual(registered_thumbnail(self.store, source).read_bytes(), image)
        self.assertEqual(self.fetch.call_count, 2)
        self.assertEqual(self.tree.call_count, 2)
        self.assertFalse(self.store.cache.exists())
        with self.assertRaises(FileNotFoundError):
            registered_thumbnail(self.store, dict(source, thumbnail='absent.jpg'))

    def test_retry_reuses_registration_and_version(self):
        before = self.store.revision()
        with patch.object(self.store, 'install', side_effect=OSError('unavailable')):
            with self.assertRaises(OSError):
                download_selection(self.store, self.pin, before)
        registered = library_preview(self.store, **self.pin)
        self.assertFalse(registered['installed'])
        with patch.object(self.store, 'install', return_value={'installed':True}) as install:
            self.assertEqual(download_selection(self.store, self.pin, self.store.revision()), {'installed':True})
            install.assert_called_once_with(registered['asset_id'])
        self.assertEqual(len(self.store._registered()), 1)
