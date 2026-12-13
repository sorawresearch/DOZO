"""Fetch repository metadata and bytes without importing or executing publisher code.

This module talks to Hugging Face for Hugging Face imports. It sends anonymous HTTPS requests,
so only public repositories can be imported, and it never loads, unpickles or runs the
downloaded files. ``dozo.hub.imports.Imports.prepare_submission`` calls ``selection``
to validate a ``POST /api/hub/imports`` body; the background ``dozo.hub.worker.Worker`` calls
``plan`` to pin a revision to a commit and ``download_file`` to fetch and verify each file.
Limits are the ``configs/project/hub.json`` profile passed in as ``limits``.
"""

import hashlib
import json
from pathlib import PurePosixPath
import re
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request

from dozo.scenes.assets import relative


# A full, lowercase 40-character Git commit ID. Only such a revision is immutable; a branch or
# tag is resolved to one by ``plan``.
COMMIT = re.compile(r"[a-f0-9]{40}\Z")


class HubRedirect(HTTPRedirectHandler):
    """Only the publisher and its artifact CDN can supply returned bytes."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """Follow a redirect only to HTTPS on port 443 of huggingface.co, hf.co or their subdomains.

        Raises:
            ValueError: The target uses another scheme, port or host, or carries credentials.
        """
        parsed = urlsplit(newurl)
        host = parsed.hostname or ""
        if (
            parsed.scheme != "https"
            or parsed.username
            or parsed.password
            or parsed.port not in (None, 443)
            or not (host in {"huggingface.co", "hf.co"} or host.endswith((".huggingface.co", ".hf.co")))
        ):
            raise ValueError("Hugging Face returned a download location outside its supported HTTPS hosts.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_url(url, timeout):
    """Open an anonymous GET request whose redirects are restricted by ``HubRedirect``.

    Args:
        url: An ``https://huggingface.co/`` URL.
        timeout: Socket timeout in seconds for each blocking operation, not for the whole body.

    Returns:
        The open HTTP response; the caller closes it.

    Raises:
        ValueError: Hugging Face answered with an HTTP error status, whose message carries only
            the status code, or redirected off its hosts.
        OSError: The connection failed or timed out (``URLError`` and socket errors pass through).
    """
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
    """Validate the import request an operator submits.

    Args:
        body: The JSON object with ``kind`` (``model`` or ``dataset``), ``repository`` (an
            ``owner/name`` ID or a ``https://huggingface.co/`` URL of the selected kind),
            optional ``revision`` (branch, tag or full commit; empty or missing means ``main``)
            and optional ``files`` (exact repository paths; empty or missing means every
            permitted file at the revision).
        limits: The hub profile; uses ``max_import_files`` and ``file_suffixes``.

    Returns:
        tuple: ``(kind, repository, revision, files)`` with the URL prefix stripped from the
        repository and the file paths deduplicated and sorted.

    Raises:
        ValueError: An unknown field, kind, repository, revision or file path, too many files,
            or a file type outside the allowlist. The message is shown to the operator.
    """
    if set(body) - {"kind", "repository", "revision", "files"} or body.get("kind") not in (
        "model",
        "dataset",
    ):
        raise ValueError("Select a Hugging Face model or dataset.")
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
    """Whether a repository path may be imported.

    Args:
        name: A relative POSIX path already checked by ``dozo.scenes.assets.relative``.
        allowed: Lowercase file suffixes, including the dot, such as ``.safetensors``.

    Returns:
        bool: False for any hidden path component such as ``.git`` or ``.cache``; otherwise True
        when the suffix (compared in lowercase) is allowed or the file is named ``LICENSE`` or
        ``NOTICE``.
    """
    return all(not part.startswith(".") for part in name.split("/")) and (
        PurePosixPath(name).suffix.lower() in allowed or PurePosixPath(name).name in ("LICENSE", "NOTICE")
    )


def plan(record, requested, limits):
    """Resolve the revision to a commit and pin the identity of every file to download.

    Args:
        record: The import view from ``Imports.view``. Uses ``kind``, ``repository``,
            ``revision`` and ``commit``. When ``commit`` is already set (a transfer requeued
            after a restart), that commit is planned again, so a branch that moved meanwhile
            does not change the snapshot.
        requested: The selected paths; empty selects every permitted file.
        limits: The hub profile; uses ``network_timeout_s``, ``max_metadata_bytes``,
            ``file_suffixes``, ``max_import_bytes`` and ``max_import_files``.

    Returns:
        tuple: ``(commit, files)`` where ``files`` maps each path to ``(size, oid)``: the size
        in bytes and either the SHA-256 of a Git LFS file (64 hex digits) or the Git blob SHA-1
        of an ordinary file (40 hex digits).

    Raises:
        ValueError: The metadata is too large or malformed, the commit does not match a pinned
            revision, a file identity is invalid, the selection exceeds the size or count
            limit, or a selected file is missing at the revision.
        KeyError: The metadata lacks an expected field. The worker reports it as a generic
            transfer failure.
    """
    group = "models" if record["kind"] == "model" else "datasets"
    rev = record["commit"] or record["revision"]
    url = (
        f"https://huggingface.co/api/{group}/{record['repository']}/revision/{quote(rev, safe='')}?blobs=true"
    )
    with open_url(url, limits["network_timeout_s"]) as stream:
        # Read one byte past the limit so an oversized response is detected without buffering it all.
        data = stream.read(limits["max_metadata_bytes"] + 1)
    if len(data) > limits["max_metadata_bytes"]:
        raise ValueError("Repository metadata exceeds the configured size limit.")
    metadata = json.loads(data)
    commit = metadata.get("sha", "")
    if not COMMIT.fullmatch(commit) or (COMMIT.fullmatch(rev) and rev != commit):
        raise ValueError("Hugging Face did not return the requested immutable revision.")
    allowed, selected = set(limits["file_suffixes"]), set(requested)
    files, total = {}, 0
    for row in metadata["siblings"]:
        name = relative(row["rfilename"])
        if (selected and name not in selected) or not permitted(name, allowed):
            continue
        # LFS files are identified by the SHA-256 of their content, ordinary files by their Git blob ID.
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
    """Download one file at the pinned commit and verify it against its planned identity.

    Args:
        record: The import view; uses ``kind``, ``repository`` and the resolved ``commit``.
        name: The repository path of the file.
        spec: ``(size, oid)`` from ``plan``.
        destination: The staging path to create. It must not exist yet.
        timeout: Socket timeout in seconds.
        progress: Called after each block of up to 1 MiB with the bytes of this file received
            so far. It may raise to abort the transfer.

    Returns:
        dict: The manifest entry ``{"path", "size", "sha256"}``. The file is left read-only.

    Raises:
        ValueError: The body is longer or shorter than the planned size, or its digest differs.
        FileExistsError: ``destination`` already exists.
        OSError: The network or the disk failed.
    """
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
