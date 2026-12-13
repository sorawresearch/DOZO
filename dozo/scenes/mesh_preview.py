"""Build pinned USD geometry and textured previews without installing a simulation asset."""
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time

from .assets import (blob_hash, cache_source_blob, digest, fetch_blob, locked, material_variant,
                     package_key, read_install, relative, reserve_cache, reuse_source_blob, stream_hash, tree)

USD_LAYERS = ('.usd', '.usda', '.usdc')


def layer_files(files):
    return {name: spec for name, spec in files.items() if name.lower().endswith(USD_LAYERS)}


class PreviewAbandoned(Exception):
    """The originating browser released this preview before conversion."""


def check_reader(abandoned):
    if abandoned and abandoned():
        raise PreviewAbandoned()


def run_inspector(command, timeout, abandoned):
    if not abandoned:
        return subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    # A browser can disappear during texture decoding or packing. Kill and reap its
    # subprocess before removing the temporary workspace or serving another cold build.
    deadline = time.monotonic() + timeout
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as process:
        try:
            while True:
                check_reader(abandoned)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(command, timeout)
                try:
                    stdout, stderr = process.communicate(timeout=min(.25, remaining))
                    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate()


def build(store, card, directory, output, abandoned=None, materials=False):
    python = store.inspector_python
    source, limits = card['source'], store.limits
    installed = store.cache / package_key(source)
    manifest = read_install(installed)
    if manifest:
        specs = {row['path']: (row['size'], row['sha256']) for row in manifest['files']}
    elif materials or card.get('usd_layers') is None:
        specs = tree(source, limits, check_entry=False)
    else:
        specs = card['usd_layers']
    layers = layer_files(specs)
    if source['entrypoint'] not in layers or sum(s[0] for s in layers.values()) > limits['max_preview_usd_bytes']:
        raise ValueError("USD layers exceed the preview limit or the root layer is missing.")
    if not python.is_file():
        raise RuntimeError("The OpenUSD preview environment is unavailable.")
    package = directory / 'package'
    blobs = store.base / 'discovery' / 'blobs'

    def acquire(name):
        check_reader(abandoned)
        size, identity = specs[name]
        if not manifest:
            if reuse_source_blob(blobs, name, (size, identity), package):
                return
            fetch_blob(source, name, (size, identity), package, limits['network_timeout_s'],
                       check_active=(lambda: check_reader(abandoned)) if abandoned else None)
            cache_source_blob(blobs, package / name, (size, identity), limits['max_preview_source_cache_bytes'])
            return
        # Legacy installs have only an OBJ derivative but retain verified native USD and images.
        original = installed / 'package' / name
        if original.stat().st_size != size:
            raise ValueError("Installed preview source size differs from its manifest.")
        target = package / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original, target)
        if blob_hash(target) != identity:
            raise ValueError("Installed preview source failed verification.")

    def acquire_files(names, workers):
        if manifest:
            list(workers.map(acquire, names))
            return
        # A publisher may use identical layers or images at several paths. Materialize the
        # alternate paths after verifying one transfer per distinct source blob.
        groups = {}
        for name in names:
            groups.setdefault(tuple(specs[name]), []).append(name)
        def acquire_group(group):
            first = group[0]
            acquire(first)
            for name in group[1:]:
                target = package / name
                target.parent.mkdir(parents=True, exist_ok=True)
                os.link(package / first, target)
        list(workers.map(acquire_group, groups.values()))

    metadata = directory / 'preview.json'
    command = [str(python), str(Path(__file__).with_name('inspect_usd.py')),
               str(package), source['entrypoint'], str(output), str(metadata),
               str(limits['max_preview_vertices']), '--preview-triangles', str(limits['max_preview_triangles'])]
    def inspect(*flags):
        check_reader(abandoned)
        proc = run_inspector([*command, *flags], limits['inspection_timeout_s'], abandoned)
        if proc.returncode:
            details = proc.stderr.strip().splitlines()
            raise ValueError("USD preview unavailable. " + (details[-1][:300] if details else "Inspector exited."))

    with ThreadPoolExecutor(max_workers=limits['download_workers']) as workers:
        acquire_files(layers, workers)
        if not materials:
            inspect()
            return
        # Resolve actual material bindings before allocating texture bandwidth. The
        # plan is intersected with the pinned provider file list, never arbitrary URLs.
        inspect('--material-plan')
        plan = json.loads(metadata.read_text())
        if not isinstance(plan, dict) or not isinstance(plan.get('textures'), list):
            raise ValueError("Invalid material texture plan.")
        textures = dict.fromkeys(relative(name) for name in plan['textures'])
        if any(name not in specs or name in layers for name in textures):
            raise ValueError("A required material image is absent from the verified package.")
        # The inspector orders maps by shader channel. Skip oversized files and
        # keep looking for maps that fit, even when the first one is too large.
        remaining = limits['max_preview_texture_bytes']
        selected, omitted = [], []
        for name in textures:
            size = specs[name][0]
            if size > remaining:
                omitted.append(name)
            else:
                selected.append(name)
                remaining -= size
        acquire_files(selected, workers)
    flags = ['--materials', '--max-texture-edge', str(limits['max_preview_texture_edge'])]
    if omitted:
        # Do not infer omissions from missing files. Unplanned failures must
        # still abort the build, and the publisher cannot supply this sidecar.
        omissions = directory / 'omitted-textures.json'
        omissions.write_text(json.dumps(omitted))
        flags.extend(['--omitted-textures', str(omissions)])
    inspect(*flags)


def _identity(stream):
    stat = os.fstat(stream.fileno())
    return stat.st_dev, stat.st_ino, stat.st_ctime_ns, stat.st_size


@lru_cache(maxsize=128)
def _verified_digest(path, identity):
    # Hash once per actual content inode/version, including after service start.
    # LRU reads only touch its sidecar. An edit or atomic replacement changes identity.
    with path.open('rb') as stream:
        if _identity(stream) != identity:
            raise FileNotFoundError("The preview was replaced during verification.")
        result = stream_hash(stream)
        if _identity(stream) != identity:
            raise FileNotFoundError("The preview changed during verification.")
        return result


def _last_used(path):
    try:
        return path.with_suffix('.sha256').stat().st_mtime_ns
    except FileNotFoundError:
        return path.stat().st_mtime_ns  # Geometry produced before it had a checksum sidecar.


def cached_stream(path):
    try:
        stream = path.open('rb')
    except FileNotFoundError:
        return None
    try:
        with path.with_suffix('.sha256').open('rb') as signature:
            expected = signature.read(65)
            if len(expected) == 64 and _verified_digest(path, _identity(stream)).encode('ascii') == expected:
                os.utime(signature.fileno())
                return path, stream, '"' + expected.decode('ascii') + '"'
    except FileNotFoundError:
        pass
    except Exception:
        stream.close()
        raise
    stream.close()
    return None


def _mesh_path(store, source, variant):
    key = digest([variant, package_key(source)])
    return store.base / 'discovery' / 'meshes' / (key + '.glb')


def material_cached(store, source):
    """Scheduling hint only. Leave digest verification and LRU updates to open_mesh."""
    path = _mesh_path(store, source, material_variant(store.limits))
    return path.is_file() and path.with_suffix('.sha256').is_file()


def mesh_file(store, card, abandoned=None, *, materials=False, variant=None):
    """Return the pinned path and an open GLB for non-HTTP callers."""
    path, stream, _ = open_mesh(store, card, abandoned, materials=materials, variant=variant)
    return path, stream


def open_mesh(store, card, abandoned=None, *, materials=False, variant=None):
    """Return an open GLB and the content validator for those exact bytes."""
    # This version is the output representation, independent of the USD source revision.
    current = material_variant(store.limits) if materials else 'glb-yup-1'
    variant = variant or current
    path = _mesh_path(store, card['source'], variant)
    cache = path.parent
    cached = cached_stream(path)
    if cached:
        return cached
    if variant != current:
        raise ValueError("Preview settings changed. Reopen the asset to load its current appearance.")
    # Cache hits bypass this cross-process conversion lock. Concurrent cold requests
    # share one bounded download/conversion workspace, then publish via atomic rename.
    with locked(cache / '.build.lock'):
        # Browsing quickly may abort a cold GET while it waited behind another package.
        # Skip its transfer/conversion once the browser has released the socket.
        check_reader(abandoned)
        signature = path.with_suffix('.sha256')
        if not materials and path.is_file() and not signature.exists():
            # Upgrade a pre-checksum geometry entry in place without repeating USD conversion.
            with TemporaryDirectory(dir=cache) as staging:
                legacy = Path(staging) / 'digest'
                legacy.write_text(blob_hash(path), encoding='ascii')
                os.replace(legacy, signature)
        cached = cached_stream(path)
        if cached:
            return cached
        # A hard service stop can leave hundreds of MiB of scratch data. Holding the
        # single builder lock proves every earlier scratch directory is abandoned.
        for orphan in cache.glob('.build-*'):
            if orphan.is_dir() and not orphan.is_symlink():
                shutil.rmtree(orphan)
        with TemporaryDirectory(prefix='.build-', dir=cache) as tmp:
            directory = Path(tmp)
            output = directory / 'preview.glb'
            if materials:
                build(store, card, directory, output, abandoned, materials=True)
            else:
                build(store, card, directory, output, abandoned)
            budget = store.limits['max_preview_cache_bytes']
            size = output.stat().st_size
            if size > budget:
                raise ValueError("This model exceeds the preview cache budget.")
            evicted = reserve_cache(cache, '*.glb', size, budget, replacing=path, last_used=_last_used)
            for old in evicted:
                old.with_suffix('.sha256').unlink(missing_ok=True)
            checksum = blob_hash(output)
            staged_signature = directory / 'digest'
            staged_signature.write_text(checksum, encoding='ascii')
            os.replace(staged_signature, signature)
            os.replace(output, path)
        return path, path.open('rb'), '"' + checksum + '"'
