"""Create, verify and restore a sealed offline DOZO research-state backup."""
import argparse
from contextlib import closing, contextmanager, nullcontext
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile
import time

try:
    from .deploy_project import POLICY_PROFILE, RETIRED_POLICY_PROFILE, check_runtime_layout, maintenance, release_lock
except ImportError:
    from deploy_project import POLICY_PROFILE, RETIRED_POLICY_PROFILE, check_runtime_layout, maintenance, release_lock


STATE = (
    "var/dozo", "var/node-reclamation.json", "var/telemetry", "logs", "var/runs", "configs/project/site.local.json",
    "datasets", "cache/scene-studio", "verification",
    "configs/project/listener.local.json", "configs/project/compute.local.json", "configs/assistant/plans.local.json",
    "configs/simulation/scene-studio.local.json", "configs/research/workbench.overrides.json", "configs/robot_learning/rsi.local.json",
    RETIRED_POLICY_PROFILE, POLICY_PROFILE, "configs/robot_learning/extensions",
)


def safe_path(value):
    path = Path(value)
    if not value or path.is_absolute() or ".." in path.parts or not path.parts or path.as_posix() != value:
        raise ValueError("Backup paths must name a relative file or directory inside the installation.")
    return path


def walk(base, names):
    """Visit symlinks as leaves, including historic links recorded in native experiment logs."""
    def visit(path):
        info = path.lstat()
        yield path, info
        if (path.relative_to(base).as_posix() in STATE and path.suffix == ".json" and path.relative_to(base).parts[0] == "configs"
                and not stat.S_ISREG(info.st_mode)):
            raise ValueError(f"Backup requires a regular private profile: {path.relative_to(base)}")
        if stat.S_ISDIR(info.st_mode):
            for child in sorted(path.iterdir()):
                yield from visit(child)
        elif not (stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
            raise ValueError(f"Stop writers and remove transient special files before backup: {path.relative_to(base)}")

    for name in names:
        path = base / safe_path(name)
        if not path.parent.resolve().is_relative_to(base) or path.parent.resolve() != path.parent:
            raise ValueError(f"Backup root has a symbolic-link ancestor: {name}")
        yield from visit(path)


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def inventory(base, names):
    result = {}
    for path, info in walk(base, names):
        name = path.relative_to(base).as_posix()
        row = {"mode": stat.S_IMODE(info.st_mode) & 0o777}
        if path.is_symlink():
            row["link"] = os.readlink(path)
        elif path.is_file():
            row.update(bytes=info.st_size, sha256=digest(path))
        result[name] = row
    return result


def identity(base, names):
    return {path.relative_to(base).as_posix(): (s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            for path, s in walk(base, names)}


def copy_state(source, target, names):
    for name in names:
        original, copied = source / safe_path(name), target / name
        copied.parent.mkdir(parents=True, exist_ok=True)
        if copied.parent.resolve() != copied.parent or copied.exists() or copied.is_symlink():
            raise ValueError("Refusing to overwrite or traverse an existing backup member.")
        if original.is_symlink():
            copied.symlink_to(os.readlink(original))
        elif original.is_dir():
            shutil.copytree(original, copied, symlinks=True)
        else:
            shutil.copy2(original, copied, follow_symlinks=False)


@contextmanager
def unpublished(destination):
    if destination.is_symlink() or destination.exists():
        raise FileExistsError("Choose a new destination. Existing installations and backups are never overwritten.")
    if destination.parent.resolve() != destination.parent:
        raise ValueError("Use the physical parent directory for the backup or restore destination.")
    target = Path(tempfile.mkdtemp(prefix=".dozo-recovery-", dir=destination.parent))
    try:
        yield target
        if destination.is_symlink() or destination.exists():
            raise FileExistsError("The destination was created concurrently.")
        target.rename(destination)
    finally:
        if target.exists():
            shutil.rmtree(target)


def verify(archive, expected=None):
    if archive.is_symlink() or not (archive / "data").is_dir() or (archive / "data").is_symlink():
        raise ValueError("Expected a local backup directory with a data tree.")
    index = archive / "manifest.json"
    if index.is_symlink() or not index.is_file():
        raise ValueError("Backup is missing its local manifest.")
    if expected is not None and digest(index) != expected:
        raise ValueError("Backup manifest differs from the recorded SHA-256.")
    manifest = json.loads(index.read_text())
    if manifest.get("schema_version") != 1 or not isinstance(manifest.get("roots"), list):
        raise ValueError("Unsupported backup manifest.")
    roots = [safe_path(item) for item in manifest["roots"]]
    if len(set(roots)) != len(roots) or any(parent in roots for item in roots for parent in item.parents):
        raise ValueError("Backup roots must be distinct and disjoint.")
    actual = inventory(archive / "data", manifest["roots"])
    if actual != manifest["files"]:
        raise ValueError("Backup bytes, file modes or paths differ from the sealed inventory.")
    return manifest


def backup(root, destination, additional=(), *, locked=False):
    root, destination = root.resolve(strict=True), destination.absolute()
    if destination.resolve().is_relative_to(root):
        raise ValueError("Choose a backup outside the installation directory.")
    check_runtime_layout(root)
    requested = list(STATE) + list(additional)
    names = []
    for name in sorted(set(requested)):
        path = root / safe_path(name)
        if not path.exists() and not path.is_symlink():
            if name in additional:
                raise FileNotFoundError(path)
            continue
        if not any(Path(name).is_relative_to(existing) for existing in names):
            names.append(name)
    if not (root / "var/dozo/auth/accounts.sqlite3").is_file():
        raise ValueError("No research identity database was found. Check the installation root.")
    with (nullcontext() if locked else release_lock(root, exclusive=False)), maintenance(root), unpublished(destination) as tmp:
        start = time.time()
        before = identity(root, names)
        data = tmp / "data"
        data.mkdir(mode=0o700)
        copy_state(root, data, names)
        original = inventory(root, names)
        if identity(root, names) != before:
            raise RuntimeError("Source files changed during backup. Drain the active writers and retry.")
        manifest = {"schema_version": 1, "captured_unix_s": start, "roots": names, "files": original}
        (tmp / "manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
        verify(tmp)
    return {"files_and_directories": len(original), "bytes": sum(row.get("bytes", 0) for row in original.values()),
            "elapsed_s": round(time.time() - start, 3), "captured_unix_s": start,
            "manifest_sha256": digest(destination / "manifest.json")}


def check_continuity(root, archive, managed, *, restored=None):
    """Compare the candidate to the frozen backup before making it visible."""
    manifest = json.loads((archive / "manifest.json").read_bytes())
    checked = 0
    identity = "var/dozo/auth/accounts.sqlite3"
    for rel, expected in manifest["files"].items():
        if rel in managed or rel.startswith("var/dozo/releases/") or rel in (
                identity, identity + "-wal", identity + "-shm", "var/dozo/private/pki/current"):
            continue
        # Recovery keeps the original filename. Promotion must prove the same private
        # bytes survived their one-time move into a mode-0600 site-owned file.
        moved_policy = RETIRED_POLICY_PROFILE in manifest["files"] and rel in (RETIRED_POLICY_PROFILE, POLICY_PROFILE)
        path = root / (POLICY_PROFILE if moved_policy else rel)
        mode = path.lstat().st_mode
        same = stat.S_IMODE(mode) & 0o777 == (0o600 if moved_policy else expected["mode"])
        if "link" in expected:
            same = same and path.is_symlink() and os.readlink(path) == expected["link"]
        elif "sha256" in expected:
            same = same and stat.S_ISREG(mode) and digest(path) == expected["sha256"]
        else:
            same = same and stat.S_ISDIR(mode)
        if not same:
            raise ValueError(f"Candidate changed protected state: {rel}")
        checked += 1
    # Compare the previous columns so a release can add a separate table or column.
    # EXCEPT in both directions also checks rows with NULL or BLOB values in SQLite.
    with closing(sqlite3.connect((root / identity).as_uri() + "?mode=ro", uri=True)) as db:
        reference = (restored if restored is not None else archive / "data") / identity
        db.execute("ATTACH DATABASE ? AS saved", (reference.as_uri() + "?mode=ro",))
        tables = [r[0] for r in db.execute("SELECT name FROM saved.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        for table in tables:
            quoted = '"' + table.replace('"', '""') + '"'
            cols = ",".join('"' + row[1].replace('"', '""') + '"' for row in db.execute(f"PRAGMA saved.table_info({quoted})"))
            # Including multiplicity covers tables without an explicit primary key.
            query = f"SELECT {cols}, count(*) FROM {{schema}}.{quoted} GROUP BY {cols}"
            live, saved = query.format(schema="main"), query.format(schema="saved")
            if any(db.execute(f"SELECT 1 FROM ({a} EXCEPT {b}) LIMIT 1").fetchone() for a, b in ((live, saved), (saved, live))):
                raise ValueError(f"Candidate changed protected identity table: {table}")
    return {"protected_entries": checked, "identity_tables": len(tables)}


def restore(archive, destination, expected=None):
    start = time.time()
    archive = archive.resolve(strict=True)
    if destination.resolve().is_relative_to(archive):
        raise ValueError("Choose a restore destination outside the backup.")
    manifest = verify(archive, expected)
    with unpublished(destination.absolute()) as stage:
        copy_state(archive / "data", stage, manifest["roots"])
        if inventory(stage, manifest["roots"]) != manifest["files"]:
            raise ValueError("Restored state differs from the backup inventory.")
    return {"files_and_directories": len(manifest["files"]), "backup_age_s": round(start - manifest["captured_unix_s"], 3),
            "recovery_elapsed_s": round(time.time() - start, 3)}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    jobs = cli.add_subparsers(dest="command", required=True)
    create = jobs.add_parser("create")
    create.add_argument("root", type=Path)
    create.add_argument("archive", type=Path)
    create.add_argument("--include", action="append", default=[], help="Additional installation-relative data root")
    check = jobs.add_parser("verify")
    check.add_argument("archive", type=Path)
    replay = jobs.add_parser("restore")
    replay.add_argument("archive", type=Path)
    replay.add_argument("destination", type=Path)
    for operation in (check, replay):
        operation.add_argument("--manifest-sha256", help="Trusted digest returned by the backup command")
    args = cli.parse_args()
    if args.command == "create":
        result = backup(args.root, args.archive, args.include)
    elif args.command == "verify":
        result = {"verified": True, "files_and_directories": len(verify(args.archive.resolve(), args.manifest_sha256)["files"])}
    else:
        result = restore(args.archive, args.destination, args.manifest_sha256)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
