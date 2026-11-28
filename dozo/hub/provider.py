"""Fetch repository metadata and bytes without importing or executing publisher code."""

import hashlib
import json
from pathlib import PurePosixPath
import re
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

from dozo.scenes.assets import relative


COMMIT = re.compile(r"[a-f0-9]{40}\Z")


class HubRedirect(HTTPRedirectHandler):
    """Only the publisher and its artifact CDN can supply returned bytes."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        host = parsed.hostname or ""
        if (
            parsed.scheme != "https"
            or parsed.username
            or parsed.password
            or parsed.port not in (None, 443)
            or not (host in {"huggingface.co", "hf.co"} or host.endswith((".huggingface.co", ".hf.co")))
        ):
            raise ValueError("The Hub returned a download location outside its supported HTTPS hosts.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_url(url, timeout):
    try:
        return build_opener(HubRedirect()).open(
            Request(url, headers={"User-Agent": "DOZO-Labs-Hub/1"}), timeout=timeout
        )
    except HTTPError as error:
        error.close()
        raise ValueError(
            f"Hugging Face returned HTTP {error.code}. Check public access, repository and revision."
        ) from None


def selection(body, limits):
    if set(body) - {"kind", "repository", "revision", "files"} or body.get("kind") not in (
        "model",
        "dataset",
    ):
        raise ValueError("Select a Hub model or dataset.")
    kind = body["kind"]
    repo = body.get("repository")
    if isinstance(repo, str):
        repo = repo.strip()
        if repo.startswith("https://"):
            prefix = "https://huggingface.co/" + ("datasets/" if kind == "dataset" else "")
            if not repo.startswith(prefix) or (kind == "model" and repo.startswith(prefix + "datasets/")):
                raise ValueError("Use a Hugging Face repository URL for the selected type.")
            repo = repo[len(prefix) :].rstrip("/")
    if (
        not isinstance(repo, str)
        or not re.fullmatch(r"[A-Za-z0-9_][\w.-]{0,95}(?:/[A-Za-z0-9_][\w.-]{0,95})?", repo, re.ASCII)
        or ".." in repo
    ):
        raise ValueError("Enter a repository ID such as openvla/openvla-7b.")
    revision = body.get("revision", "main")
    if revision == "":
        revision = "main"
    if (
        not isinstance(revision, str)
        or not re.fullmatch(r"[A-Za-z0-9][\w./-]{0,159}", revision, re.ASCII)
        or any(part in ("", ".", "..") for part in revision.split("/"))
    ):
        raise ValueError("Enter a branch, tag or full 40-character commit.")
    files = body.get("files", [])
    if not isinstance(files, list) or len(files) > limits["max_import_files"]:
        raise ValueError("Select a bounded list of exact repository file paths.")
    allowed = set(limits["file_suffixes"])
    for name in files:
        if not permitted(relative(name), allowed):
            raise ValueError("Only supported data and weight file types can be imported.")
    return kind, repo, revision, sorted(set(files))


def permitted(name, allowed):
    return all(not part.startswith(".") for part in name.split("/")) and (
        PurePosixPath(name).suffix.lower() in allowed or PurePosixPath(name).name in ("LICENSE", "NOTICE")
    )


def plan(record, requested, limits):
    group = "models" if record["kind"] == "model" else "datasets"
    rev = record["commit"] or record["revision"]
    url = (
        f"https://huggingface.co/api/{group}/{record['repository']}/revision/{quote(rev, safe='')}?blobs=true"
    )
    with open_url(url, limits["network_timeout_s"]) as stream:
        data = stream.read(limits["max_metadata_bytes"] + 1)
    if len(data) > limits["max_metadata_bytes"]:
        raise ValueError("Repository metadata exceeds the configured size limit.")
    metadata = json.loads(data)
    commit = metadata.get("sha", "")
    if not COMMIT.fullmatch(commit) or (COMMIT.fullmatch(rev) and rev != commit):
        raise ValueError("The Hub did not return the requested immutable revision.")
    allowed, selected = set(limits["file_suffixes"]), set(requested)
    files, total = {}, 0
    for row in metadata["siblings"]:
        name = relative(row["rfilename"])
        if (selected and name not in selected) or not permitted(name, allowed):
            continue
        lfs = row.get("lfs")
        oid = lfs["sha256"] if lfs else row["blobId"]
        size = row["size"]
        if (
            not isinstance(oid, str)
            or not re.fullmatch(r"[0-9a-f]{64}" if lfs else r"[0-9a-f]{40}", oid)
            or type(size) is not int
            or size < 0
            or name in files
        ):
            raise ValueError("Repository metadata has an invalid file identity.")
        total += size
        if total > limits["max_import_bytes"] or len(files) >= limits["max_import_files"]:
            raise ValueError(
                "The selected files exceed the configured import limit. Select a smaller subset."
            )
        files[name] = (size, oid)
    if not files or (selected and selected != files.keys()):
        raise ValueError("One or more selected files are unavailable at this revision.")
    return commit, files


def download_file(record, name, spec, destination, timeout, progress):
    size, expected = spec
    url = "https://huggingface.co/" + ("datasets/" if record["kind"] == "dataset" else "")
    url += record["repository"] + "/resolve/" + record["commit"] + "/" + quote(name)
    sha = hashlib.sha256()
    # For ordinary Git blobs the provider identity includes the Git object header.
    git = hashlib.sha1(f"blob {size}\0".encode()) if len(expected) == 40 else None
    count = 0
    destination.parent.mkdir(parents=True, exist_ok=True)
    with open_url(url, timeout) as response, destination.open("xb") as output:
        while block := response.read(1024 * 1024):
            count += len(block)
            if count > size:
                raise ValueError("Downloaded content exceeds its pinned file size.")
            sha.update(block)
            if git:
                git.update(block)
            output.write(block)
            progress(count)
    if count != size or (git or sha).hexdigest() != expected:
        raise ValueError("Downloaded bytes failed pinned file verification.")
    destination.chmod(0o444)
    return {"path": name, "size": count, "sha256": sha.hexdigest()}
