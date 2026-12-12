"""Linked hardware libraries on Hugging Face and GitHub, pinned to a commit.

A link resolves the requested branch or tag to a commit once. Browsing reads the file tree at
that commit and imports download a folder into a package, verifying every Git blob or LFS digest.
"""

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from dozo.core.records import write_json
from dozo.hardware.packages import limits, permitted, store_download
from dozo.scenes.assets import digest, relative


COMMIT = re.compile(r"[a-f0-9]{40}\Z")
REPOSITORY = re.compile(r"[A-Za-z0-9_][\w.-]{0,95}/[A-Za-z0-9_][\w.-]{0,95}\Z", re.ASCII)
HOSTS = {
    "huggingface": ("huggingface.co", "hf.co"),
    "github": ("api.github.com", "github.com", "raw.githubusercontent.com", "codeload.github.com"),
}


class Redirect(HTTPRedirectHandler):
    def __init__(self, hosts):
        self.hosts = hosts

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        host = parsed.hostname or ""
        if (parsed.scheme != "https" or parsed.username or parsed.password or parsed.port not in (None, 443)
                or not (host in self.hosts or host.endswith(tuple("." + h for h in self.hosts)))):
            raise ValueError("The source redirected outside its supported HTTPS hosts.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_url(kind, url):
    try:
        return build_opener(Redirect(HOSTS[kind])).open(
            Request(url, headers={"User-Agent": "DOZO-Labs-Hardware/1", "Accept": "application/json"}),
            timeout=limits()["network_timeout_s"])
    except HTTPError as error:
        error.close()
        name = "Hugging Face" if kind == "huggingface" else "GitHub"
        raise ValueError(f"{name} returned HTTP {error.code}. Check public access, repository and revision.") from None


def _json(kind, url):
    cap = limits()["max_metadata_bytes"]
    with open_url(kind, url) as stream:
        data = stream.read(cap + 1)
    if len(data) > cap:
        raise ValueError("Repository metadata exceeds the configured size limit.")
    return json.loads(data)


def parse(body):
    """Accept a repository ID or URL. Hugging Face datasets use a datasets/ prefix."""
    kind, text, ref = body.get("kind"), body.get("repository"), body.get("revision") or "main"
    if kind not in HOSTS or not isinstance(text, str) or not isinstance(ref, str):
        raise ValueError("Choose Hugging Face or GitHub and enter a repository.")
    text = text.strip().removesuffix("/").removesuffix(".git")
    group = "models"
    if kind == "huggingface":
        text = re.sub(r"\Ahttps://(?:www\.)?(?:huggingface\.co|hf\.co)/", "", text)
        if text.startswith("datasets/"):
            group, text = "datasets", text[len("datasets/"):]
    else:
        text = re.sub(r"\Ahttps://(?:www\.)?github\.com/", "", text)
    text = "/".join(text.split("/")[:2])
    if not REPOSITORY.fullmatch(text) or ".." in text:
        raise ValueError("Enter a repository such as owner/name.")
    if not re.fullmatch(r"[A-Za-z0-9][\w./-]{0,159}", ref, re.ASCII) or any(p in ("", ".", "..") for p in ref.split("/")):
        raise ValueError("Enter a branch, tag or full 40-character commit.")
    return {"kind": kind, "repository": text, "group": group, "revision": ref}


def resolve(source):
    """Return the commit for the requested branch or tag."""
    if source["kind"] == "huggingface":
        url = f"https://huggingface.co/api/{source['group']}/{source['repository']}/revision/{quote(source['revision'], safe='')}"
        commit = _json("huggingface", url + "?expand%5B%5D=sha").get("sha", "")
    else:
        url = f"https://api.github.com/repos/{source['repository']}/commits/{quote(source['revision'], safe='')}"
        commit = _json("github", url).get("sha", "")
    if not COMMIT.fullmatch(commit) or (COMMIT.fullmatch(source["revision"]) and commit != source["revision"]):
        raise ValueError("The source did not return the requested immutable revision.")
    return commit


def _hub_rows(root, source, folder, recursive):
    """Read one pinned Hub directory. Imports recurse only within the chosen model."""
    if folder:
        relative(folder)
    key = digest([source["group"], source["repository"], source["commit"], folder, recursive])
    cache = Path(root) / "var/dozo/hardware/sources" / f"hf-{key}.json"
    if cache.is_file():
        return json.loads(cache.read_bytes())
    base = f"https://huggingface.co/api/{source['group']}/{source['repository']}/tree/{source['commit']}"
    if folder:
        base += "/" + quote(folder)
    page = base + f"?recursive={'true' if recursive else 'false'}&limit=1000"
    rows, visited, remaining = [], set(), limits()["max_metadata_bytes"]
    while page:
        if not page.startswith(base + "?") or page in visited:
            raise ValueError("Unexpected repository pagination.")
        visited.add(page)
        with open_url("huggingface", page) as stream:
            data = stream.read(remaining + 1)
            remaining -= len(data)
            if remaining < 0:
                raise ValueError("Choose a smaller folder within the metadata limit.")
            batch = json.loads(data)
            match = re.search(r'<([^>]+)>;\s*rel="next"', stream.headers.get("Link", ""))
        page = match[1] if match else None
        prefix = folder + "/" if folder else ""
        for row in batch:
            path = relative(row["path"])
            if not path.startswith(prefix) or (not recursive and "/" in path[len(prefix):]):
                raise ValueError("The source returned a path outside the selected folder.")
            if row["type"] == "directory":
                if not recursive:
                    rows.append({"path": path, "type": "folder", "name": PurePosixPath(path).name})
            elif row["type"] == "file":
                size, oid = row.get("size"), (row.get("lfs") or {}).get("oid") or row.get("oid")
                if type(size) is not int or size < 0 or not isinstance(oid, str) or not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", oid):
                    raise ValueError("The source did not provide a pinned file size and digest.")
                if recursive and not permitted(path[len(prefix):]):
                    continue
                rows.append({"path": path, "name": PurePosixPath(path).name, "type": "file", "size": size, "oid": oid})
                if recursive and len(rows) > limits()["import_files"]:
                    raise ValueError(f"Choose a folder with at most {limits()['import_files']} model files.")
    rows.sort(key=lambda r: (r["type"] != "folder", r["path"]))
    cache.parent.mkdir(parents=True, exist_ok=True)
    write_json(cache, rows)
    return rows


def _git_tree(root, source):
    cache = Path(root) / "var/dozo/hardware/sources" / f"github-{source['repository'].replace('/', '--')}-{source['commit']}.json"
    if cache.is_file():
        return json.loads(cache.read_text())
    url = f"https://api.github.com/repos/{source['repository']}/git/trees/{source['commit']}?recursive=1"
    listing = _json("github", url)
    if listing.get("truncated"):
        raise ValueError("This repository is too large to list in one request.")
    files = {row["path"]: [row["size"], row["sha"]] for row in listing.get("tree", [])
             if row.get("type") == "blob" and type(row.get("size")) is int}
    cache.parent.mkdir(parents=True, exist_ok=True)
    write_json(cache, files)
    return files


def browse(files, folder):
    """One level of the tree: folders with their file counts, then files."""
    prefix = (relative(folder) + "/") if folder else ""
    folders, entries = {}, []
    for name, (size, _) in files.items():
        if not name.startswith(prefix):
            continue
        rest = name[len(prefix):]
        if "/" in rest:
            head = rest.split("/", 1)[0]
            count, total = folders.get(head, (0, 0))
            folders[head] = (count + 1, total + size)
        else:
            entries.append({"name": rest, "path": name, "size": size, "type": "file"})
    rows = [{"name": k, "path": prefix + k, "files": v[0], "size": v[1], "type": "folder"} for k, v in sorted(folders.items())]
    return rows + sorted(entries, key=lambda e: e["name"])


def list_folder(root, source, folder):
    if source["kind"] == "huggingface":
        return _hub_rows(root, source, folder, False)
    return browse(_git_tree(root, source), folder)


def _download(source, name, spec, destination):
    size, expected = spec
    if source["kind"] == "huggingface":
        url = ("https://huggingface.co/" + ("datasets/" if source["group"] == "datasets" else "")
               + f"{source['repository']}/resolve/{source['commit']}/{quote(name)}")
    else:
        url = f"https://raw.githubusercontent.com/{source['repository']}/{source['commit']}/{quote(name)}"
    sha = hashlib.sha256()
    git = hashlib.sha1(f"blob {size}\0".encode()) if len(expected) == 40 else None
    count = 0
    with open_url(source["kind"], url) as response, destination.open("xb") as output:
        while block := response.read(1024 * 1024):
            count += len(block)
            if count > size:
                raise ValueError(f"{name} is larger than its pinned size.")
            sha.update(block)
            if git:
                git.update(block)
            output.write(block)
    if count != size or (git or sha).hexdigest() != expected:
        raise ValueError(f"{name} failed pinned file verification.")
    return sha.hexdigest(), count


def import_folder(root, source, folder):
    """Download the supported files under a folder into a package. Paths are kept relative to the folder."""
    settings = limits()
    if source["kind"] == "huggingface":
        files = {row["path"]: (row["size"], row["oid"]) for row in _hub_rows(root, source, folder, True)}
    else:
        files = _git_tree(root, source)
    prefix = (relative(folder) + "/") if folder else ""
    chosen = {name[len(prefix):]: spec for name, spec in files.items()
              if name.startswith(prefix) and permitted(name[len(prefix):])}
    if not chosen:
        raise ValueError("This folder has no supported model files.")
    if len(chosen) > settings["import_files"]:
        raise ValueError(f"Choose a folder with at most {settings['import_files']} model files.")
    if sum(spec[0] for spec in chosen.values()) > settings["package_bytes"]:
        raise ValueError("This folder exceeds the package size limit.")

    def fetch(name, destination):
        digest, size = _download(source, prefix + name, chosen[name], destination)
        return {"path": name, "size": size, "sha256": digest}

    # ponytail: imports run inside the request; move to a worker if folders grow past a few hundred files.
    return store_download(root, sorted(chosen), fetch)


def describe(source, folder=""):
    """Provenance kept with a library entry."""
    record = {k: source[k] for k in ("kind", "repository", "commit")}
    if source["kind"] == "huggingface":
        record["group"] = source["group"]
    if folder:
        record["path"] = str(PurePosixPath(relative(folder)))
    return record


# Public catalogs ------------------------------------------------------------------------------

IMAGE_SUFFIXES = (".png", ".jpg", ".jpeg")
IMAGE_BYTES = 2 * 1024 * 1024
FOLDER = re.compile(r"[A-Za-z0-9_][\w.-]{0,127}\Z", re.ASCII)


def parse_catalog(text):
    """Rows of the model gallery in a MuJoCo Menagerie style README.

    Rows sit under ``## Menagerie Models``, grouped by ``### Section`` or ``**Section.**`` headings.

    Returns:
        list[dict]: ``{"folder", "name", "section", "dofs": int | None, "license": str | None,
        "preview": str | None}`` in README order. ``folder`` is the model's top-level folder, from its
        license link or else its live-preview link. Empty when the README has no such section.
    """
    rows, section, inside = [], None, False
    for line in text.splitlines():
        if line.startswith("## "):
            inside = line[3:].strip() == "Menagerie Models"
            continue
        if not inside:
            continue
        heading = re.fullmatch(r"###\s+(.+?)\.?\s*|\*\*(.+?)\.?\*\*\s*", line)
        if heading:
            section = (heading[1] or heading[2]).strip()
            continue
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if section is None or not line.startswith("|") or len(cells) < 4 or not cells[0].startswith("<"):
            continue  # Header, divider and prose.
        preview, name, dofs, license_cell = cells[:4]
        licensed = re.search(r"\[([^\[\]]+)\]\(([^()\[\]]+)/LICENSE\)", license_cell)
        live = re.search(r"model=github:[^/]+/[^/]+/[^/]+/([^/'\"]+)/", preview)
        folder = licensed[2] if licensed else live[1] if live else ""
        if not FOLDER.match(folder):
            continue
        # A broken preview must not consume the next tag or invalidate the model.
        image = None
        for tag in re.finditer(r"<img\s[^<>]*>", preview):
            image = re.search(r"""\ssrc=(['"])([^'"]+)\1""", tag[0])
            if image:
                break
        rows.append({"folder": folder, "name": name, "section": section, "dofs": int(dofs) if dofs.isdigit() else None,
                     "license": licensed[1] if licensed else None, "preview": image[2] if image else None})
    return rows


def _spec(root, source, path):
    """Pinned ``(size, digest)`` of one file at the source's commit, or ``None``."""
    if source["kind"] == "github":
        return _git_tree(root, source).get(path)
    parent = str(PurePosixPath(path).parent)
    for row in _hub_rows(root, source, "" if parent == "." else parent, False):
        if row["path"] == path and row["type"] == "file":
            return row["size"], row["oid"]
    return None


def _fetch_once(source, path, spec, target):
    """Download a pinned file to ``target`` through a temporary name, so readers never see part of it."""
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as staging:
        partial = Path(staging) / "partial"
        _download(source, path, spec, partial)
        os.replace(partial, target)


def catalog(root, source):
    """The source's model gallery, read from its README at the pinned commit and cached per commit."""
    key = hashlib.sha1(source["repository"].encode()).hexdigest()[:12]
    cache = Path(root) / "var/dozo/hardware/catalogs" / f"{source['commit']}-{key}.json"
    if cache.is_file():
        return json.loads(cache.read_text())
    spec = _spec(root, source, "README.md")
    cache.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    if spec and spec[0] <= limits()["max_metadata_bytes"]:
        with tempfile.TemporaryDirectory(dir=cache.parent) as staging:
            readme = Path(staging) / "README.md"
            _download(source, "README.md", spec, readme)
            rows = parse_catalog(readme.read_text(errors="replace"))
    write_json(cache, rows)
    return rows


def source_image(root, source, path):
    """A PNG or JPEG from the source at its commit, cached by its pinned digest.

    Raises:
        ValueError: The path is not a package-local PNG or JPEG, or the image exceeds 2 MiB.
        KeyError: The source has no such file.
    """
    name = relative(path)
    suffix = PurePosixPath(name).suffix.lower()
    if suffix not in IMAGE_SUFFIXES:
        raise ValueError("Choose a PNG or JPEG image from this source.")
    spec = _spec(root, source, name)
    if spec is None:
        raise KeyError(name)
    if spec[0] > IMAGE_BYTES:
        raise ValueError("This image is larger than 2 MiB.")
    target = Path(root) / "var/dozo/hardware/images" / (spec[1] + suffix)
    if not target.is_file():
        _fetch_once(source, name, spec, target)
    return target
