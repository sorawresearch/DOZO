"""Export the reviewed Git index as a new repository with one parentless commit."""

import argparse
import os
from pathlib import Path, PureWindowsPath
import re
import subprocess
from tempfile import TemporaryDirectory


def git(*args, cwd, env=None):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=cwd, env=env, text=True).strip()


def check_tree(checkout, tree):
    """Inspect only the selected objects, including the contents of staged symlinks."""
    raw = subprocess.check_output(["git", "--no-replace-objects", "ls-tree", "-rtz", tree], cwd=checkout)
    entries = {}
    links = {}
    private = re.compile(
        r"^(?:papers|configs/robot_learning/extensions|configs/research/workbench\.overrides\.json)(?:/|$)|"
        r"(^|/)(?:private|captures|var|node_modules|\.git)(/|$)|"
        r"(^|/)(?:\.env(?:\..*)?|auth\.json|id_rsa|id_ed25519|[^/]*\.local\.(?:json|ya?ml))$|"
        r"\.(?:pem|p12|pfx|key|sqlite3?|safetensors|ckpt)$", re.I,
    )
    for entry in raw.split(b"\0")[:-1]:
        meta, filename = entry.split(b"\t", 1)
        mode, _, oid = meta.split()
        name = os.fsdecode(filename)
        if private.search(name):
            raise ValueError("Remove private or generated material from the index: " + name)
        entries[name] = mode
        if mode == b"120000":
            target = os.fsdecode(subprocess.check_output(["git", "--no-replace-objects", "cat-file", "blob", oid], cwd=checkout))
            if not target or target.startswith("/") or PureWindowsPath(target).drive or "\\" in target or "\0" in target:
                raise ValueError("Use a portable relative symlink target in the index: " + name)
            links[name] = target

    required = ["LICENSE", "README.md", "THIRD_PARTY.md"]
    if b"160000" in entries.values():
        required.append(".gitmodules")
    for name in required:
        if entries.get(name) not in (b"100644", b"100755") or git("cat-file", "-s", tree + ":" + name, cwd=checkout) == "0":
            raise ValueError("Stage the required release file: " + name)

    for name, target in links.items():
        # Resolve against the frozen tree. A preceding link can change where a
        # later '..' leads, so filepath normalization alone is insufficient.
        directory = name.split("/")[:-1]
        pending = target.split("/")[::-1]
        expansions = 0
        while pending:
            current = "/".join(directory)
            if current and entries.get(current) != b"040000":
                raise ValueError("Symlink target is missing from the staged tree: " + name)
            part = pending.pop()
            if part in ("", "."):
                continue
            if part == "..":
                if not directory:
                    raise ValueError("Symlink escapes the selected source: " + name)
                directory.pop()
                continue
            child = "/".join([*directory, part])
            if child in links:
                expansions += 1
                if expansions > 40:
                    raise ValueError("Loop or excessive symlink depth in the index: " + name)
                pending.extend(reversed(links[child].split("/")))
            else:
                if child not in entries:
                    raise ValueError("Symlink target is missing from the staged tree: " + name)
                directory.append(part)


def export_source(destination):
    checkout = Path(git("rev-parse", "--show-toplevel", cwd=Path.cwd()))
    destination = destination.parent.resolve() / destination.name
    if os.path.lexists(destination):
        raise ValueError("Choose a new output filename.")
    if destination.is_relative_to(checkout):
        raise ValueError("Store the distribution outside the source checkout.")
    # Reading the index freezes exactly what the maintainer selected, including
    # executable bits and submodule pins. No working-tree directory is copied.
    tree = git("write-tree", cwd=checkout)
    check_tree(checkout, tree)

    object_format = git("rev-parse", "--show-object-format", cwd=checkout)
    objects = git("rev-parse", "--path-format=absolute", "--git-path", "objects", cwd=checkout)
    # Keep repository selection and temporary-index overrides out of the new Git
    # process. Only immutable objects for the selected tree need to be visible.
    clean = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    clean.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
    with TemporaryDirectory(dir=destination.parent) as folder:
        root = Path(folder)
        repo = root / "distribution.git"
        git("init", "--bare", "-q", "--template=", "--initial-branch=main", "--object-format=" + object_format,
            str(repo), cwd=root, env=clean)
        isolated = dict(clean, GIT_ALTERNATE_OBJECT_DIRECTORIES=objects)
        commit = git("-c", "user.name=CyPhAI Labs", "-c", "user.email=dozo@users.noreply.github.com",
                     "commit-tree", tree, "-m", "DOZO public source release", cwd=repo, env=isolated)
        git("update-ref", "refs/heads/main", commit, cwd=repo, env=isolated)
        bundle = root / "source.bundle"
        git("bundle", "create", str(bundle), "HEAD", "refs/heads/main", cwd=repo, env=isolated)
        # Verify without access to the private object database. A fresh clone
        # must contain the identical tree and exactly one reachable commit.
        probe = root / "verification.git"
        git("clone", "--bare", "-q", "--template=", str(bundle), str(probe), cwd=root, env=clean)
        if (git("rev-parse", "HEAD^{tree}", cwd=probe, env=clean) != tree or
                git("rev-list", "--count", "--all", cwd=probe, env=clean) != "1"):
            raise ValueError("The independent clone did not match the selected source.")
        if git("fsck", "--full", "--no-reflogs", "--unreachable", cwd=probe, env=clean):
            raise ValueError("The bundle includes objects outside the reviewed source.")
        os.link(bundle, destination)
    return commit


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="New .bundle path in an existing directory outside the checkout")
    try:
        print(export_source(parser.parse_args().output))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, str(error) + "\n")
