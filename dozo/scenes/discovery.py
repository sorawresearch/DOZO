"""Browse top-level folders in public HF datasets. A resolved commit feeds both browsing and import."""
import json
import os
from tempfile import TemporaryDirectory
from pathlib import Path, PurePosixPath
import re
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

from .assets import digest, fetch_blob, locked, material_url, package_key, relative, tree
from .store import publish
from .mesh_preview import layer_files, material_cached


def repository_name(value):
    value = value.strip().removeprefix('https://huggingface.co/datasets/').strip('/')
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', value, flags=re.ASCII):
        raise ValueError("Enter a Hugging Face dataset URL or owner/name.")
    return relative(value)


def read_json(url, timeout, limit):
    with urlopen(Request(url, headers={'User-Agent': 'DOZO-Scene-Studio/1'}), timeout=timeout) as stream:
        body = stream.read(limit + 1)
        if len(body) > limit:
            raise ValueError("Asset source metadata exceeds the supported size.")
        return json.loads(body), stream.headers


def identity(repository, revision, timeout):
    if revision and not re.fullmatch('[0-9a-f]{40}', revision):
        raise ValueError("Leave the revision empty for the current release, or pin its full Git commit.")
    url = f'https://huggingface.co/api/datasets/{repository}/revision/{revision or "main"}?expand%5B%5D=sha&expand%5B%5D=cardData'
    info, _ = read_json(url, timeout, 1024 * 1024)
    resolved = info.get('sha', '')
    if not re.fullmatch('[0-9a-f]{40}', resolved) or (revision and resolved != revision):
        raise ValueError("Could not resolve this dataset version.")
    license_name = (info.get('cardData') or {}).get('license', '')
    return resolved, license_name if isinstance(license_name, str) else ''


def discover(store, repository, revision='', q='', offset=0):
    repo = repository_name(repository)
    if offset < 0 or len(q) > 256:
        raise ValueError("Invalid search or page offset.")
    timeout = store.limits['network_timeout_s']
    commit, license_name = identity(repo, revision, timeout)
    cache = store.base / 'discovery' / (digest([repo, commit]) + '.json')
    with locked(cache.with_suffix('.lock')):
        if cache.is_file():
            names = json.loads(cache.read_text())
        else:
            base = f'https://huggingface.co/api/datasets/{repo}/tree/{commit}'
            page = base + '?recursive=false&limit=1000'
            names, seen = [], set()
            while page:
                if not page.startswith(base + '?') or page in seen:
                    raise ValueError("Unexpected dataset pagination link.")
                seen.add(page)
                rows, headers = read_json(page, timeout, 4 * 1024 * 1024)
                names.extend(relative(r['path']) for r in rows if r.get('type') == 'directory')
                if len(names) > store.limits['max_source_packages'] or len(seen) * 1000 > store.limits['max_source_packages'] + 1000:
                    raise ValueError("Dataset index exceeds the configured package limit.")
                match = re.search(r'<([^>]+)>;\s*rel="next"', headers.get('Link', ''))
                page = match[1] if match else None
            names.sort()
            publish(cache, names)
    words = q.lower().split()
    hits = [name for name in names if all(word in name.lower() for word in words)]
    end = offset + store.limits['source_page_size']
    return dict(repository=repo, revision=commit, license=license_name, total=len(names), matches=len(hits),
                offset=offset, packages=hits[offset:end], next_offset=end if end < len(hits) else None)


def _describe(store, repo, commit, license_name, package):
    timeout = store.limits['network_timeout_s']
    source = dict(repository=repo, revision=commit, package=relative(package))
    files = tree(source, store.limits, check_entry=False)
    base = f'https://huggingface.co/datasets/{repo}/resolve/{commit}/{quote(package)}/'

    def metadata(name):
        return read_json(base + quote(name), timeout, 65536)[0] if name in files else {}

    metadata_roots = metadata('.metadata/com.nvidia.simready.root_usds.json').get('entries', [])
    roots = [p for p in metadata_roots if isinstance(p, str) and p in files and p.lower().endswith(('.usd','.usda','.usdc'))]
    if len(roots) != 1:
        candidates = [p for p in files if p.lower().endswith(('.usd', '.usda', '.usdc'))]
        shallow = min((p.count('/') for p in candidates), default=None)
        roots = [p for p in candidates if p.count('/') == shallow]
    if len(roots) != 1:
        raise ValueError("No unique root USD found. Use the manual source form to select its entry point.")
    declared_license = metadata('com.nvidia.simready.packaging.json').get('license')
    if isinstance(declared_license, str) and declared_license:
        license_name = declared_license
    root_file = PurePosixPath(roots[0]).name.lower()
    thumbs = []
    for name in files:
        path = PurePosixPath(name)
        if path.suffix.lower() in ('.png', '.jpg', '.jpeg') and path.stem.lower() in (
                root_file, root_file.rsplit('.', 1)[0], 'thumbnail', 'preview'):
            thumbs.append(name)
    label = PurePosixPath(package).name.replace('_', ' ').replace('-', ' ')
    slug = re.sub('[^a-z0-9-]+', '-', label.lower()).strip('-')[:42]
    result = dict(id='hf-' + slug + '-' + digest([repo, commit, package, roots[0]])[:10],
                  label=label[:store.limits['max_name_length']], repository=repo, revision=commit,
                  package=package, entrypoint=roots[0], license=license_name, size_m=store.config['uninstalled_bounds_m'])
    if thumbs:
        result['thumbnail'] = min(thumbs, key=lambda p: (PurePosixPath(p).stem.lower() != root_file, '256x256' not in p, len(p), p))
    return dict(source=result, package_files=len(files), package_bytes=sum(row[0] for row in files.values()),
                thumbnail_blob=files[result['thumbnail']] if thumbs else None, usd_layers=layer_files(files))

def package_card(store, repository, revision, package):
    """Cache immutable publisher metadata separately from installed model bytes."""
    repo = repository_name(repository)
    package = relative(package)
    if not re.fullmatch('[a-f0-9]{40}', revision):
        raise ValueError("Open a package from a resolved dataset revision.")
    card_dir = store.base / 'discovery' / 'cards'
    cache = card_dir / (digest([repo, revision, package]) + '.json')
    with locked(cache.with_suffix('.lock')):
        if cache.is_file():
            return json.loads(cache.read_text())
        commit, license_name = identity(repo, revision, store.limits['network_timeout_s'])
        card = _describe(store, repo, commit, license_name, package)
        publish(cache, card)
        return card


def package_defaults(store, repository, revision, package):
    return package_card(store, repository, revision, package)['source']


def poster_available(limits):
    return all(key in limits for key in ('thumbnail_poster_edge', 'thumbnail_poster_max_bytes', 'thumbnail_poster_quality'))


def library_preview(store, repository, revision, package):
    card = package_card(store, repository, revision, package)
    source = card['source']
    query = urlencode({key: source[key] for key in ('repository', 'revision', 'package')})
    catalog = store.catalog()
    matches = [a for a in catalog['assets'] if a.get('source') and
               package_key(a['source']) == package_key(source)]
    local = next((a for a in matches if a['installed']), next(iter(matches), None))
    installed = bool(local and local['installed'])
    thumb = card['thumbnail_blob']
    within_limit = card['package_bytes'] <= store.limits['max_package_bytes']
    image = '/api/scenes/asset-thumbnail?' + query if thumb and thumb[0] <= store.limits['max_thumbnail_bytes'] else None
    poster = None
    if image and poster_available(store.limits):
        poster = image + '&poster=1'
    elif image and 'thumbnail_tile_edge' in store.limits:
        poster = image + '&tile=1'
    return dict(source=source, catalog_revision=catalog['revision'], package_bytes=card['package_bytes'], package_files=card['package_files'],
                thumbnail_url=image, poster_url=poster,
                mesh_url='/api/scenes/asset-mesh?' + query, material_url=material_url(source, store.limits),
                geometry_first=not installed and not material_cached(store, source),
                publisher_url=f"https://huggingface.co/datasets/{source['repository']}/tree/{revision}/{quote(package)}",
                asset_id=local['id'] if local else None, installed=installed,
                installable=within_limit and bool(source['license']))


def publisher_thumbnail(store, repository, revision, package):
    card = package_card(store, repository, revision, package)
    return _thumbnail_file(store, card['source'], card['thumbnail_blob'])


def registered_thumbnail(store, source):
    # A manually registered package can name a different image or USD root from
    # automatic discovery. Resolve its declared image at the pinned revision.
    name = source.get('thumbnail')
    if not name:
        raise FileNotFoundError("This source has no publisher thumbnail.")
    key = digest([source['repository'], source['revision'], source['package'], name])
    spec = store.base / 'discovery' / 'thumbnail-specs' / (key + '.json')
    with locked(spec.with_suffix('.lock')):
        if spec.is_file():
            blob = json.loads(spec.read_text())
        else:
            blob = tree(source, store.limits, check_entry=False).get(name)
            publish(spec, blob)
    return _thumbnail_file(store, source, blob)


def _thumbnail_file(store, source, blob):
    if not blob or blob[0] > store.limits['max_thumbnail_bytes']:
        raise FileNotFoundError("Publisher thumbnail unavailable.")
    png = PurePosixPath(source['thumbnail']).suffix.lower() == '.png'
    cache = store.base / 'discovery' / 'thumbnails' / (blob[1] + ('.png' if png else '.jpg'))
    with locked(cache.with_suffix('.lock')):
        if not cache.is_file():
            with TemporaryDirectory(dir=cache.parent) as tmp:
                folder = Path(tmp)
                fetch_blob(source, source['thumbnail'], blob, folder, store.limits['network_timeout_s'])
                image = folder / source['thumbnail']
                with image.open('rb') as stream:
                    magic = bytes.fromhex('89504e470d0a1a0a' if png else 'ffd8ff')
                    if stream.read(len(magic)) != magic:
                        raise ValueError("Publisher thumbnail format differs from its filename.")
                os.replace(image, cache)
    return cache


def download_selection(store, body, revision):
    if not isinstance(body, dict) or set(body) != {'repository', 'revision', 'package'}:
        raise ValueError("Choose a package from an online library preview.")
    preview = library_preview(store, **body)
    if not preview['installable']:
        raise ValueError("Check the package license and configured download limit.")
    if not preview['asset_id']:
        registered = store.register(preview['source'], revision)
        asset_id = registered['id']
    else:
        asset_id = preview['asset_id']
    return store.install(asset_id)
