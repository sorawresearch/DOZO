"""Acquire one complete, commit-pinned Hugging Face dataset package at a time."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def relative(value):
    if (not isinstance(value, str) or not value or len(value) > 1024 or
            any(ord(c) < 32 or c in '\\:' for c in value) or
            any(part in ('', '.', '..') for part in value.split('/')) or PurePosixPath(value).is_absolute()):
        raise ValueError("Expected a relative, package-local path.")
    return value


def validate_identity(source):
    if not isinstance(source.get('repository'), str) or not re.fullmatch(r'[\w.-]+/[\w.-]+', source['repository'], flags=re.ASCII):
        raise ValueError("Use a Hugging Face dataset repository in owner/name form.")
    relative(source['repository'])
    if not isinstance(source.get('revision'), str) or not re.fullmatch('[a-f0-9]{40}', source['revision']):
        raise ValueError("Pin the source to its full 40-character Git commit.")
    relative(source.get('package'))
    if not relative(source.get('entrypoint')).lower().endswith(('.usd', '.usda', '.usdc')):
        raise ValueError("The entry point must be a USD stage.")


def validate_source(source):
    validate_identity(source)
    if source.get('thumbnail') and not relative(source['thumbnail']).lower().endswith(('.png', '.jpg', '.jpeg')):
        raise ValueError("Use a PNG or JPEG thumbnail inside the package.")
    if not isinstance(source.get('license'), str) or not 1 <= len(source['license'].strip()) <= 120:
        raise ValueError("Record the license specified by the asset's publisher.")


@contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as fp:
        fcntl.flock(fp, fcntl.LOCK_EX)
        yield


def stream_hash(stream):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        sha.update(chunk)
    return sha.hexdigest()


def blob_hash(path):
    with path.open('rb') as stream:
        return stream_hash(stream)


def tree(source, limits, check_entry=True):
    folder = source['package'] + '/'
    base = f"https://huggingface.co/api/datasets/{source['repository']}/tree/{source['revision']}/{quote(source['package'])}"
    page = base + '?recursive=true&limit=1000'
    found, seen_pages, total = {}, set(), 0
    while page:
        if page in seen_pages or not page.startswith(base + '?'):
            raise ValueError("Unexpected pagination from the dataset service.")
        seen_pages.add(page)
        with urlopen(Request(page, headers={'User-Agent': 'DOZO-Scene-Studio/1'}), timeout=limits['network_timeout_s']) as response:
            rows = json.load(response)
            link = response.headers.get('Link', '')
        for row in rows:
            if row['type'] != 'file':
                continue
            if not row['path'].startswith(folder):
                raise ValueError("The source returned a file outside the selected package.")
            name = relative(row['path'][len(folder):])
            size = row['size']
            if type(size) is not int or size < 0 or name in found:
                raise ValueError("Invalid dataset tree.")
            total += size
            if len(found) >= limits['max_package_files'] or (check_entry and total > limits['max_package_bytes']):
                raise ValueError("Selected package exceeds the configured file or byte limit.")
            oid = row.get('lfs', {}).get('oid') or row['oid']
            if not re.fullmatch(r'[a-f\d]{40}|[a-f\d]{64}', oid):
                raise ValueError("The dataset service did not provide a verifiable file identity.")
            found[name] = (size, oid)
        nxt = re.search(r'<([^>]+)>;\s*rel="next"', link)
        page = nxt.group(1) if nxt else None
    if check_entry and (source['entrypoint'] not in found or (source.get('thumbnail') and source['thumbnail'] not in found)):
        raise ValueError("Source entry point or thumbnail is missing at this commit.")
    return found


def fetch_blob(source, name, spec, package, timeout, check_active=None):
    size, oid = spec
    path = package / name
    path.parent.mkdir(parents=True, exist_ok=True)
    url = (f"https://huggingface.co/datasets/{source['repository']}/resolve/{source['revision']}/"
           + quote(source['package'] + '/' + name))
    with urlopen(Request(url, headers={'User-Agent': 'DOZO-Scene-Studio/1'}), timeout=timeout) as response:
        return copy_verified(response, path, name, size, oid, check_active)


def copy_verified(stream, path, name, size, oid, check_active=None):
    # Git blobs include their header in SHA-1. LFS objects use SHA-256 over the original bytes.
    sha = hashlib.sha256()
    git = hashlib.sha1(f'blob {size}\0'.encode()) if len(oid) == 40 else None
    count = 0
    with path.open('xb') as out:
        while chunk := stream.read(1024 * 1024):
            if check_active:
                check_active()
            count += len(chunk)
            if count > size:
                raise ValueError(f"{name} exceeds its pinned byte count.")
            out.write(chunk)
            sha.update(chunk)
            if git:
                git.update(chunk)
    if count != size or (git or sha).hexdigest() != oid:
        raise ValueError(f"Source verification failed for {name}.")
    return {"path": name, "size": count, "sha256": sha.hexdigest()}


def reuse_source_blob(cache, name, spec, package):
    """Pin an open file across eviction. A copied install has its own independent bytes."""
    size, oid = spec
    try:
        stream = (cache / (oid + '.blob')).open('rb')
    except FileNotFoundError:
        return None
    path = package / name
    path.parent.mkdir(parents=True, exist_ok=True)
    with stream:
        os.utime(stream.fileno())
        try:
            return copy_verified(stream, path, name, size, oid)
        except ValueError:
            # The caller will fetch and verify a replacement before publication.
            path.unlink(missing_ok=True)
            return None


def reserve_cache(directory, pattern, new_size, limit, replacing=None, last_used=None):
    """Called with the cache's writer lock held. Existing reader handles remain valid."""
    entries = sorted((p for p in directory.glob(pattern) if p != replacing),
                     key=last_used or (lambda p: p.stat().st_mtime_ns))
    total = new_size + sum(p.stat().st_size for p in entries)
    evicted = []
    for oldest in entries:
        if total <= limit:
            break
        total -= oldest.stat().st_size
        oldest.unlink()
        evicted.append(oldest)
    return evicted


def cache_source_blob(cache, verified_file, spec, limit):
    size, oid = spec
    if size > limit:
        return
    target = cache / (oid + '.blob')
    with locked(cache / '.write.lock'):
        reserve_cache(cache, '*.blob', size, limit, replacing=target)
        # Previews stage and cache under the same discovery filesystem. A hardlink
        # retains the completed download after its temporary workspace is discarded.
        staging = cache / '.incoming'
        staging.unlink(missing_ok=True)
        os.link(verified_file, staging)
        os.replace(staging, target)


def material_variant(limits):
    # Both the selected maps and their encoded resolution affect the GLB bytes.
    return f"pbr2-{limits['max_preview_texture_edge']}-{limits['max_preview_texture_bytes']}"


def material_url(source, limits):
    query = {k: source[k] for k in ('repository', 'revision', 'package', 'entrypoint')}
    return '/api/scenes/asset-material?' + urlencode(dict(query, variant=material_variant(limits)))


def package_key(source):
    return digest({k: source[k] for k in ('repository', 'revision', 'package', 'entrypoint')})


def read_install(directory):
    path = directory / 'manifest.json'
    if not path.exists():
        return None
    manifest = json.loads(path.read_text())
    if (manifest.get('cache_key') != directory.name or package_key(manifest['source']) != directory.name or
            manifest.get('package_digest') != digest(manifest['files']) or
            manifest.get('inspection_digest') != digest([manifest['geometry'], manifest['preview_sha256']])):
        raise ValueError("Cached package manifest failed its integrity check.")
    return manifest


def install(cache, source, limits, interpreter, source_cache=None):
    key = package_key(source)
    target = cache / key
    cache.mkdir(parents=True, exist_ok=True)
    with locked(cache / '.locks' / key):
        existing = read_install(target)
        if existing:
            verify_files(target, existing)
            return existing
        if not interpreter.is_file():
            raise RuntimeError(f"The configured OpenUSD inspector interpreter is missing: {interpreter}")
        upstream = tree(source, limits)
        with TemporaryDirectory(prefix='.download-', dir=cache) as tmp:
            staging = Path(tmp) / 'bundle'
            package = staging / 'package'
            def download(name):
                if source_cache:
                    cached = reuse_source_blob(source_cache, name, upstream[name], package)
                    if cached:
                        return cached
                return fetch_blob(source, name, upstream[name], package, limits['network_timeout_s'])
            with ThreadPoolExecutor(max_workers=limits['download_workers']) as executor:
                files = list(executor.map(download, sorted(upstream)))
            mesh = staging / 'preview.obj'
            meta = staging / 'geometry.json'
            proc = subprocess.run([str(interpreter), str(Path(__file__).with_name('inspect_usd.py')),
                                   str(package), source['entrypoint'], str(mesh), str(meta), str(limits['max_preview_vertices'])],
                                  capture_output=True, text=True, timeout=limits['inspection_timeout_s'])
            if proc.returncode:
                last = proc.stderr.strip().splitlines()
                raise ValueError("USD inspection failed. " + (last[-1][:500] if last else "Inspector process exited."))
            geometry = json.loads(meta.read_text())
            preview_sha = blob_hash(mesh)
            manifest = dict(source=source, cache_key=key, package_digest=digest(files), files=files,
                            preview_sha256=preview_sha, inspection_digest=digest([geometry, preview_sha]), geometry=geometry)
            (staging / 'manifest.json').write_text(json.dumps(manifest, sort_keys=True, allow_nan=False))
            staging.rename(target)
            return manifest


def verify_files(directory, manifest):
    for row in manifest['files']:
        path = directory / 'package' / relative(row['path'])
        if not path.is_file() or path.stat().st_size != row['size'] or blob_hash(path) != row['sha256']:
            raise ValueError("Cached asset file failed verification: " + row['path'])
    if blob_hash(directory / 'preview.obj') != manifest['preview_sha256']:
        raise ValueError("Cached asset preview failed verification.")
