"""Verify pinned Pi packages or compare them with the current publisher release.

``package.json`` ``devDependencies`` names ``@earendil-works/pi-agent-core`` and
``@earendil-works/pi-ai``. Both must share one exact version. ``piCommit`` is
the 40-character reviewed git commit. ``pins`` returns
``({full_name: {"version": str, "integrity": str}}, revision)``.
"""
import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
CANONICAL = "earendil-works/pi"
DIRECTORIES = {"pi-agent-core": "packages/agent", "pi-ai": "packages/ai"}
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[\w.-]+)?")
COMMIT = re.compile("[a-f0-9]{40}")


def fetch_json(url):
    """GET JSON with a 20-second timeout.

    Args:
        url (str): HTTPS URL. A ``api.github.com`` host sends
            ``GITHUB_TOKEN`` as a bearer token when that environment variable
            is set. The token is not logged.

    Returns:
        dict | list: Decoded JSON body.
    """
    request = Request(url, headers={"User-Agent": "DOZO-assistant-release-check"})
    if urlsplit(url).hostname == "api.github.com" and os.environ.get("GITHUB_TOKEN"):
        request.add_unredirected_header("Authorization", "Bearer " + os.environ["GITHUB_TOKEN"])
    with urlopen(request, timeout=20) as response:
        return json.load(response)


def pins(directory=None):
    """Read the locked Pi versions from one runtime directory.

    Args:
        directory (pathlib.Path | None): Defaults to this file's directory.
            Reads ``package.json`` and ``package-lock.json``.

    Returns:
        tuple[dict, str]: The dict maps ``@earendil-works/pi-agent-core`` and
        ``@earendil-works/pi-ai`` to ``{"version": str, "integrity": str}``.
        The string is ``piCommit``.

    Raises:
        ValueError: A version is not exact, the lock disagrees, the two SDKs
        differ, or ``piCommit`` is not 40 hex characters.
    """
    directory = directory or ROOT
    manifest = json.loads((directory / "package.json").read_text())
    lock = json.loads((directory / "package-lock.json").read_text())["packages"]
    found = {}
    for name in DIRECTORIES:
        full = "@earendil-works/" + name
        version = manifest["devDependencies"][full]
        entry = lock["node_modules/" + full]
        if not VERSION.fullmatch(version) or entry["version"] != version:
            raise ValueError(f"{full} requires an exact version matching the lockfile.")
        found[full] = {"version": version, "integrity": entry["integrity"]}
    if len({pin["version"] for pin in found.values()}) != 1:
        raise ValueError("Pin both Pi SDKs to the same release.")
    revision = manifest["piCommit"]
    if not COMMIT.fullmatch(revision):
        raise ValueError("Pin the full reviewed Pi commit in package.json.")
    return found, revision


def package_record(full, selector):
    """Fetch one npm version document and require it to come from the Pi repo.

    Args:
        full (str): Package name, ``@earendil-works/pi-ai`` or ``pi-agent-core``.
        selector (str): Exact version.

    Returns:
        dict: The npm metadata document, including ``dist.integrity`` and
        ``engines.node``.

    Raises:
        ValueError: Name, version, git repository, or package directory disagree.
    """
    record = fetch_json(f"https://registry.npmjs.org/{full}/{selector}")
    metadata = record.get("repository", {})
    name = full.split("/")[-1]
    if (record.get("name") != full or not VERSION.fullmatch(record.get("version", "")) or
            metadata.get("url", "").removeprefix("git+") != f"https://github.com/{CANONICAL}.git" or
            metadata.get("directory") != DIRECTORIES[name]):
        raise ValueError(f"Publisher identity or source directory mismatch for {full}.")
    return record


def release_commit(version):
    """Resolve the git commit for tag ``v{version}``.

    Args:
        version (str): Exact release, for example ``"1.7.0"``.

    Returns:
        str: 40-character commit sha.

    Raises:
        ValueError: The GitHub response has no full sha.
    """
    revision = fetch_json(f"https://api.github.com/repos/{CANONICAL}/commits/v{version}").get("sha", "")
    if not COMMIT.fullmatch(revision):
        raise ValueError(f"Unverified release commit for v{version}.")
    return revision


def source_manifest(full, record, revision):
    """Require the tagged source ``package.json`` to match the npm record.

    Args:
        full (str): Package name.
        record (dict): npm metadata from ``package_record``.
        revision (str): 40-character commit.

    Returns:
        None.

    Raises:
        ValueError: Name, version, engines, or ``gitHead`` disagree.
    """
    directory = DIRECTORIES[full.split("/")[-1]]
    source = fetch_json(f"https://raw.githubusercontent.com/{CANONICAL}/{revision}/{directory}/package.json")
    if (source.get("name"), source.get("version"), source.get("engines")) != (full, record["version"], record.get("engines")):
        raise ValueError(f"The tagged source manifest for {full} disagrees with npm.")
    if record.get("gitHead", revision) != revision:
        raise ValueError(f"The published commit for {full} disagrees with its release tag.")


def verify(selected, revision):
    """Confirm the lockfile matches npm and the release tag matches ``revision``.

    Args:
        selected (dict): First item of ``pins()``.
        revision (str): Reviewed 40-character commit.

    Returns:
        None.

    Raises:
        ValueError: Tag, integrity, or the package's Node engine floor is
        above ``PI_NODE_FLOOR``.
    """
    if __package__:
        from ..node_version import PI_NODE_FLOOR
    else:
        sys.path.insert(0, str(ROOT.parent))
        from node_version import PI_NODE_FLOOR
    version = next(iter(selected.values()))["version"]
    if release_commit(version) != revision:
        raise ValueError(f"The upstream v{version} tag differs from the reviewed Pi commit.")
    for full, pinned in selected.items():
        record = package_record(full, pinned["version"])
        if record["version"] != pinned["version"] or record["dist"]["integrity"] != pinned["integrity"]:
            raise ValueError(f"The locked version or integrity differs for {full}.")
        engine = re.fullmatch(r">=(\d+)\.(\d+)\.(\d+)", record["engines"]["node"])
        if not engine or tuple(map(int, engine.groups())) > PI_NODE_FLOOR:
            raise ValueError(f"Review deployment compatibility for {full}: {record['engines']['node']}.")
        source_manifest(full, record, revision)
        print(f"{full} {pinned['version']} {revision}")


def check_latest(selected, reviewed_commit):
    """Compare the locked pins with the publisher's newest release.

    Confirms the GitHub repository owner is still ``earendil-works``, then
    reads the latest release tag and the npm metadata for that version.

    Args:
        selected (dict): First item of ``pins()``.
        reviewed_commit (str): 40-character commit currently pinned.

    Returns:
        tuple: The version, revision, and a list of human-readable changes.
        An empty change list means the pin already matches that release.
    """
    org = CANONICAL.split("/")[0]
    owner = fetch_json(f"https://api.github.com/repos/{CANONICAL}")
    if (owner.get("full_name"), owner.get("owner", {}).get("login")) != (CANONICAL, org):
        raise ValueError(f"Repository ownership changed for {CANONICAL}. Review the maintainer manually.")
    release = fetch_json(f"https://api.github.com/repos/{CANONICAL}/releases/latest")
    tag = release["tag_name"]
    if not tag.startswith("v") or not VERSION.fullmatch(tag[1:]) or release.get("draft") or release.get("prerelease"):
        raise ValueError("Expected a published stable upstream release.")
    version = tag[1:]
    revision = release_commit(version)
    changes = []
    for package, pin in selected.items():
        current = package_record(package, "latest")
        if current["version"] != version or current.get("deprecated"):
            raise ValueError(f"The stable GitHub release and npm latest tag disagree for {package}, or npm deprecated it.")
        source_manifest(package, current, revision)
        if (pin["version"], reviewed_commit) != (version, revision):
            changes.append(f"{package} {pin['version']} -> {version} (Node {current['engines']['node']})")
    return version, revision, changes


@contextmanager
def new_directory(destination):
    """Yield a temporary directory and publish it only if the block succeeds.

    Args:
        destination (pathlib.Path): Final path. The parent is created. The
            path itself must not exist.

    Yields:
        pathlib.Path: An empty temporary directory next to ``destination``.
        On success it is moved to ``destination``. On failure it is deleted.

    Raises:
        FileExistsError: ``destination`` already exists.
    """
    destination.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(destination):
        raise FileExistsError(destination)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        staged = Path(temp) / "candidate"
        staged.mkdir()
        yield staged
        # Reserve the name exclusively. A concurrent caller can never replace the winner.
        destination.mkdir()
        try:
            staged.replace(destination)
        except OSError:
            destination.rmdir()
            raise


def checkout(destination, revision):
    """Clone the reviewed Pi commit into a new directory.

    Args:
        destination (pathlib.Path): Must not already exist. The parent is created.
        revision (str): 40-character commit fetched from ``earendil-works/pi``.

    Returns:
        None. The directory is published only after ``git checkout`` succeeds.
    """
    with new_directory(destination) as staged:
        command = ["git", "-C", str(staged)]
        subprocess.run(command + ["init", "-q"], check=True)
        subprocess.run(command + ["remote", "add", "origin", f"https://github.com/{CANONICAL}.git"], check=True)
        subprocess.run(command + ["fetch", "--depth=1", "origin", revision], check=True)
        subprocess.run(command + ["checkout", "--detach", revision], check=True)


def prepare_upgrade(destination, version, revision):
    """Install a candidate Pi version in a new directory, not in this checkout.

    Args:
        destination (pathlib.Path): Empty destination for the candidate tree.
        version (str): npm version to write into both Pi ``devDependencies``.
        revision (str): Commit recorded as ``piCommit``.

    Returns:
        None. The destination contains a ``package.json`` and a lockfile
        produced by ``npm install``. The DOZO checkout is not modified.
    """
    manifest = json.loads((ROOT / "package.json").read_text())
    manifest["piCommit"] = revision
    integrity = {}
    for name in DIRECTORIES:
        package = "@" + CANONICAL.split("/")[0] + "/" + name
        record = package_record(package, version)
        source_manifest(package, record, revision)
        integrity[package] = {"version": version, "integrity": record["dist"]["integrity"]}
        manifest["devDependencies"][package] = version
    with new_directory(destination) as staged:
        (staged / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
        shutil.copyfile(ROOT / "package-lock.json", staged / "package-lock.json")
        subprocess.run(["npm", "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
                       cwd=staged, check=True)
        if pins(staged) != (integrity, revision):
            raise ValueError("The candidate lock differs from the verified release.")
    print(f"Prepared {version} ({revision}) in {destination}. Review the manifest and lock together.")


def main():
    """CLI: verify the lock, compare with the latest release, or check out the pin.

    ``--checkout PATH`` writes a new git checkout of the locked revision.
    With no flag, ``verify`` runs against the pins in this directory.
    Exit status is 0 on success.

    Returns:
        None. Uses ``sys.exit`` on argument or verification failure.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--checkout", type=Path, help="Create a new checkout of the locked revision.")
    group.add_argument("--checkout-latest", type=Path, help="Fetch the verified stable source into a new directory.")
    group.add_argument("--prepare-upgrade", type=Path, help="Generate the verified candidate manifest and lock in a new directory.")
    group.add_argument("--watch", action="store_true", help="Exit 3 when a release change requires review.")
    args = parser.parse_args()
    selected, revision = pins()
    if not (args.checkout_latest or args.prepare_upgrade):
        verify(selected, revision)
    if args.checkout:
        checkout(args.checkout, revision)
    if args.checkout_latest or args.prepare_upgrade or args.watch:
        version, latest, changes = check_latest(selected, revision)
        if args.checkout_latest:
            checkout(args.checkout_latest, latest)
            return 0
        if args.prepare_upgrade:
            prepare_upgrade(args.prepare_upgrade, version, latest)
            return 0
        link = f"https://github.com/{CANONICAL}/releases/tag/v{version}"
        summary = (f"Reviewed source: {revision}\nCanonical release: {link}\nTagged source: {latest}\n"
                   + ("Review required:\n" + "\n".join("- " + line for line in changes) if changes else "Pins match the upstream release."))
        print(summary)
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as report:
                report.write("### Research assistant upstream check\n\n" + summary + "\n")
        if changes:
            if os.environ.get("GITHUB_ACTIONS"):
                print("::error title=Assistant runtime upgrade requires review::See the verified package and source comparison in the job summary.")
            return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
