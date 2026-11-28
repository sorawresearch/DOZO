"""Verify the frozen Assets subset offline using HF LFS SHA-256 or Git blob SHA-1."""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile


def verify(root, manifest):
    root = Path(root).resolve()
    failures = []
    matched = 0
    total_bytes = 0
    expected_paths = set()
    for entry in manifest['files']:
        relative = Path(entry['path'])
        if relative.is_absolute() or '..' in relative.parts or relative.parts[0] != 'Assets':
            raise ValueError(f'Unsafe asset path: {relative}')
        path = root / relative
        if not path.resolve().is_relative_to(root):
            raise ValueError(f'Asset escapes the root: {relative}')
        expected_paths.add(relative.as_posix())
        total_bytes += entry['size']
        if not path.is_file():
            failures.append(dict(path=str(relative), reason='missing'))
            continue
        size = path.stat().st_size
        if size != entry['size']:
            failures.append(dict(path=str(relative), reason='size', actual=size, expected=entry['size']))
            continue
        expected = entry.get('sha256') or entry['git_blob']
        digest = hashlib.sha256() if entry.get('sha256') else hashlib.sha1()
        if not entry.get('sha256'):
            digest.update(f'blob {size}\0'.encode())
        with path.open('rb') as stream:
            for block in iter(lambda: stream.read(4 * 1024 * 1024), b''):
                digest.update(block)
        actual = digest.hexdigest()
        if actual != expected:
            failures.append(dict(path=str(relative), reason='digest', actual=actual, expected=expected))
        else:
            matched += 1
    extras = sorted(p.relative_to(root).as_posix() for p in (root / 'Assets').rglob('*')
                    if p.is_file() and p.relative_to(root).as_posix() not in expected_paths)
    return dict(repo=manifest.get('repo'), revision=manifest.get('revision'),
                verified=not failures and matched == len(manifest['files']),
                expected_files=len(manifest['files']), matched_files=matched,
                expected_bytes=total_bytes, failures=failures, local_extras=extras)


def self_test():
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / 'Assets').mkdir()
        (root / 'Assets/lfs.bin').write_bytes(b'abc')
        (root / 'Assets/git.txt').write_bytes(b'def')
        manifest = dict(files=[
            dict(path='Assets/lfs.bin', size=3, sha256=hashlib.sha256(b'abc').hexdigest()),
            dict(path='Assets/git.txt', size=3, git_blob=hashlib.sha1(b'blob 3\0def').hexdigest()),
        ])
        assert verify(root, manifest)['verified']
        (root / 'Assets/git.txt').write_bytes(b'bad')
        failed = verify(root, manifest)
        assert not failed['verified'] and failed['failures'][0]['reason'] == 'digest'
        (root / 'Assets/lfs.bin').unlink()
        assert {f['reason'] for f in verify(root, manifest)['failures']} == {'missing', 'digest'}
    print('Asset verifier self-test passed')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        self_test()
    else:
        if not all((args.root, args.manifest, args.output)):
            parser.error('--root, --manifest and --output are required')
        result = verify(args.root, json.loads(args.manifest.read_text()))
        args.output.write_text(json.dumps(result, indent=2) + '\n')
        print(json.dumps({k: v for k, v in result.items() if k != 'local_extras'}))
        raise SystemExit(0 if result['verified'] else 1)
