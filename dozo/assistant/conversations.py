"""Account-scoped JSONL transcripts and their rebuildable summary index.

One conversation is one file::

    {root}/var/dozo/ra/sessions/<sha256(workspace)[:24]>/<sha256(user)[:24]>/ra-<24 hex>.jsonl

The first line is ``{"type": "meta", ...}`` and has no ``seq``. Later lines are
events with ``seq`` (int, starting at 1) and ``at`` (float, Unix seconds).
Event ``type`` is ``user``, ``turn``, ``agent``, ``assistant``, ``tool``,
``part``, or ``approval``. The summary index is ``summaries.sqlite3`` in the
same directory and can be deleted; the JSONL is the record.

A lock is per account directory, so two workspaces do not wait on each other.
Append and rename of the same file share that lock. ``seq`` is
``last.seq + 1`` under the lock.
"""
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import threading
import time
from weakref import WeakValueDictionary

from . import session_index
from .config import _bool, _choice, home, validate_text

SESSION_ID = re.compile(r"ra-[0-9a-f]{24}")
_folder_locks = WeakValueDictionary()
_registry_lock = threading.Lock()


def _folder_lock(folder):
    """Return the re-entrant lock for one account directory.

    The registry holds the lock weakly. A thread that owns or waits on the
    lock keeps it alive. An idle directory drops out of the registry.

    Args:
        folder (pathlib.Path): Account directory, or a file's parent.

    Returns:
        threading.RLock: Same object for the same resolved path.
    """
    # A holder or waiter keeps the lock alive. Idle account directories need no registry entry.
    key = folder.resolve()
    with _registry_lock:
        lock = _folder_locks.get(key)
        if lock is None:
            lock = threading.RLock()
            _folder_locks[key] = lock
        return lock


def _digest(value):
    """Directory-name hash for a workspace id or an account id.

    Args:
        value (str): Workspace id or account id. Encoded as UTF-8.

    Returns:
        str: First 24 characters of the SHA-256 hex digest. This is a path
        component, not an authentication token. Two ids can theoretically
        collide; the meta line still stores the full account id.
    """
    return hashlib.sha256(value.encode()).hexdigest()[:24]


def _folder(root, user, workspace):
    """Account directory for one user in one workspace, created as ``0o700``.

    Args:
        root (str | pathlib.Path): Research data root.
        user (str): Account id.
        workspace (str): Workspace id.

    Returns:
        pathlib.Path: ``home(root) / "sessions" / digest(workspace) / digest(user)``.
    """
    path = home(root) / "sessions" / _digest(workspace) / _digest(user)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def _file(root, user, workspace, sid):
    """Path of one transcript. The file is not required to exist yet.

    Args:
        root, user, workspace: See ``_folder``.
        sid (str): Session id. Must match ``ra-`` plus 24 lowercase hex digits.

    Returns:
        pathlib.Path: ``_folder(...) / (sid + ".jsonl")``.

    Raises:
        KeyError: ``sid`` is not that shape. The message is
        ``"Unknown conversation."``.
    """
    if not isinstance(sid, str) or not SESSION_ID.fullmatch(sid):
        raise KeyError("Unknown conversation.")
    return _folder(root, user, workspace) / (sid + ".jsonl")


def require_session(root, user, workspace, sid):
    """Confirm a transcript exists without parsing it.

    Args:
        root, user, workspace, sid: See ``_file``.

    Returns:
        None.

    Raises:
        KeyError: The id is malformed or the JSONL file is absent.

    Example:
        Turn admission calls this before starting Node, so a missing id fails
        before a worker process is spawned.
    """
    if not _file(root, user, workspace, sid).is_file():
        raise KeyError("Unknown conversation.")


def _line(event):
    """Encode one transcript object as a single JSONL line.

    Args:
        event (dict): JSON-serializable event. Compact separators, UTF-8,
            non-ASCII kept as characters.

    Returns:
        bytes: ``json + b"\\n"``.
    """
    return (json.dumps(event, separators=(",", ":")) + "\n").encode()


def _publish(path, meta, lines, *, create=False):
    """Replace or create a transcript atomically and refresh its summary.

    The temporary file is fsynced, then linked (create) or ``os.replace``d.
    The directory is fsynced so the new name survives a crash. Only the final
    name appears in ``sessions`` listings.

    Args:
        path (pathlib.Path): Final ``ra-….jsonl`` path.
        meta (dict): First line. Shape ``{"type": "meta", "id": str,
            "title": str, "origin": "page"|"window", "created_at": float,
            "account": str}``. ``pinned`` is included when set.
        lines: Iterable of already encoded event lines (bytes), not including
            ``meta``.
        create (bool): When true, ``os.link`` the staged file onto ``path``
            and fail if ``path`` exists. When false, ``os.replace``.

    Returns:
        dict: Summary from ``summarize``, the same shape ``sessions`` returns
        for one row.
    """
    # Publish a complete creation, rename or branch. Only final names appear in session listings.
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as stream:
        staged = Path(stream.name)
        try:
            stream.write(_line(meta))
            stream.writelines(lines)
            stream.flush()
            os.fsync(stream.fileno())
            item = _read_summary(staged)
            if create:
                os.link(staged, path)
            else:
                os.replace(staged, path)
        finally:
            staged.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    with session_index.connect(path.parent) as db:
        session_index.put(db, path.stem, session_index.stamp(path), item)
    return item


def _new(root, user, workspace, title, origin, events=()):
    """Allocate ``ra-`` plus 12 random bytes and publish a new transcript.

    Args:
        root, user, workspace: See ``_folder``.
        title (str): Passed through ``validate_text`` with limit 160. Falsy
            becomes ``"New conversation"``.
        origin (str): ``"page"`` or ``"window"``.
        events: Iterable of event dicts written after the meta line. ``create``
            passes none. ``fork`` passes the kept prefix. Events are encoded
            as stored; this function does not assign ``seq``.

    Returns:
        dict: Summary of the new file. ``id`` is the new session id.
    """
    sid = "ra-" + secrets.token_hex(12)
    meta = {"type": "meta", "id": sid, "title": validate_text(title or "New conversation", 160, "title"),
            "origin": _choice(origin, ("page", "window"), "origin"), "created_at": time.time(), "account": user}
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent):
        return _publish(path, meta, map(_line, events), create=True)


def create(root, user, workspace, title, origin):
    """Create an empty conversation and return its summary.

    Args:
        root (str | pathlib.Path): Research data root.
        user (str): Account id, stored as ``meta.account``.
        workspace (str): Workspace id. Only its digest is stored, in the path.
        title (str): At most 160 characters. Blank becomes ``"New conversation"``.
        origin (str): ``"page"`` or ``"window"``.

    Returns:
        dict: ``{"id": "ra-<24 hex>", "title": str, "origin": str,
        "created_at": float, "updated_at": float, "state": "idle",
        "model": None, "pinned": bool, "messages": 0, "cursor": 0}``.

    Example:
        ``create(root, "ada", "lab", "Gripper drift", "page")`` writes one
        file whose only line is the meta object with ``"type": "meta"``.
    """
    return _new(root, user, workspace, title, origin)


def _records(stream):
    """Yield JSON objects from a binary JSONL stream.

    A final line that does not end in ``\\n`` and does not parse is skipped.
    The next ``append`` saves that torn tail beside the file as
    ``*.partial-<16 hex>`` before continuing. A corrupt line that does end in
    ``\\n`` raises.

    Args:
        stream: Binary file opened for reading.

    Yields:
        dict: One decoded line. Blank lines are skipped.

    Raises:
        UnicodeDecodeError, json.JSONDecodeError: A terminated line is not JSON.
    """
    for raw in stream:
        if not raw.strip():
            continue
        try:
            yield json.loads(raw)
        except (UnicodeDecodeError, json.JSONDecodeError):
            if raw.endswith(b"\n"):
                raise
            # A torn final record is preserved for recovery by the next append.


def _meta(lines):
    """Take the first record and require it to exist.

    Args:
        lines: Iterator of decoded records, usually from ``_records``.

    Returns:
        dict: The meta object. Callers require ``type == "meta"`` by convention
        of ``_publish``; this function checks only that a record exists.

    Raises:
        ValueError: The iterator is empty. Message:
        ``"Conversation metadata is incomplete."``.
    """
    meta = next(lines, None)
    if not meta:
        raise ValueError("Conversation metadata is incomplete.")
    return meta


def read(root, user, workspace, sid):
    """Read one transcript under the account-directory lock.

    Args:
        root, user, workspace, sid: See ``_file``.

    Returns:
        tuple[dict, list[dict]]: ``(meta, events)``. ``meta`` is the first
        line. ``events`` is every later decoded line, in file order. A torn
        final line is omitted, matching ``_records``.

    Raises:
        KeyError: Unknown id or missing file.
        ValueError: The file has no complete first record.
    """
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent):
        try:
            with path.open("rb") as stream:
                lines = _records(stream)
                return _meta(lines), list(lines)
        except FileNotFoundError as exc:
            raise KeyError("Unknown conversation.") from exc


def _tail(stream, end=None):
    """Read the last JSONL record ending at ``end``, scanning backward by 8 KiB.

    Args:
        stream: Binary file positioned anywhere. The function seeks.
        end (int | None): Exclusive byte offset of the record's terminating
            newline, or the file size when the last line is not terminated.
            ``None`` means the current end of the file.

    Returns:
        tuple[int, bytes, bool]: ``(offset, raw, terminated)``. ``offset`` is
        the first byte of the record. ``raw`` excludes the trailing newline.
        ``terminated`` is true when the byte before ``end`` is ``\\n``.

    Raises:
        ValueError: ``end`` is 0. Message:
        ``"Conversation metadata is missing."``.
    """
    if end is None:
        end = stream.seek(0, os.SEEK_END)
    if not end:
        raise ValueError("Conversation metadata is missing.")
    stream.seek(end - 1)
    terminated = stream.read(1) == b"\n"
    offset = end - int(terminated)
    while offset:
        start = max(0, offset - 8192)
        stream.seek(start)
        index = stream.read(offset - start).rfind(b"\n")
        if index >= 0:
            offset = start + index + 1
            break
        offset = start
    stream.seek(offset)
    return offset, stream.read(end - offset - int(terminated)), terminated


def append(root, user, workspace, sid, entries):
    """Append events, assigning ``seq`` and ``at``, then fsync.

    ``seq`` continues from the last complete record. A torn tail is written to
    ``<sid>.partial-<sha256(raw)[:16]>`` and truncated before the new lines.
    The summary cache advances only when it still matches the pre-append stamp.

    Args:
        root, user, workspace, sid: See ``_file``.
        entries (list[dict]): Events without ``seq``. Each dict gains
            ``seq`` (int) and ``at`` (float, Unix seconds). An entry that
            already has ``at`` keeps it. ``type`` is the caller's string:
            ``user``, ``turn``, ``agent``, ``assistant``, ``tool``, ``part``,
            or ``approval``.

    Returns:
        list[dict]: The stored events, including the assigned ``seq`` and ``at``.

    Raises:
        KeyError: The conversation does not exist.
        ValueError, json.JSONDecodeError: The file has no recoverable last record.

    Example:
        If the last record is ``{"type": "meta"}`` (no ``seq``), one user entry
        is stored as ``{"type": "user", "text": "hi", "seq": 1, "at": <now>}``.
    """
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent):
        if not path.is_file():
            raise KeyError("Unknown conversation.")
        previous = session_index.stamp(path)
        with path.open("r+b") as stream:
            offset, raw, terminated = _tail(stream)
            try:
                last = json.loads(raw)
            except (UnicodeDecodeError, json.JSONDecodeError):
                if terminated or not offset:
                    raise
                # Preserve the interrupted write before appending to the last complete sequence.
                tail = path.with_suffix(".partial-" + hashlib.sha256(raw).hexdigest()[:16])
                tail.write_bytes(raw)
                stream.truncate(offset)
                _, previous_record, _ = _tail(stream)
                last = json.loads(previous_record)
                terminated = True
            stream.seek(0, os.SEEK_END)
            if not terminated:
                stream.write(b"\n")
            seq = last.get("seq", 0)
            stored = [{**entry, "seq": seq + index, "at": entry.get("at", time.time())}
                      for index, entry in enumerate(entries, 1)]
            stream.writelines(map(_line, stored))
            stream.flush()
            os.fsync(stream.fileno())
        # Advance an existing projection only from the exact prefix just extended. An
        # interrupted append or an out-of-band edit is rebuilt on the next list read.
        with session_index.connect(path.parent) as db:
            cached = session_index.get(db, sid, previous)
            if cached:
                session_index.put(db, sid, session_index.stamp(path), _advance(cached, stored))
    return stored


def summary(root, user, workspace, sid):
    """Return the cached or rebuilt summary for one conversation.

    Args:
        root, user, workspace, sid: See ``_file``.

    Returns:
        dict: See ``summarize``. The list view uses the same shape.

    Raises:
        KeyError: The file is missing.
    """
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent), session_index.connect(path.parent) as db:
        try:
            return _summary(path, db, session_index.stamp(path))
        except FileNotFoundError as exc:
            raise KeyError("Unknown conversation.") from exc


def _advance(item, events):
    """Fold new events into a summary dict in place.

    Args:
        item (dict): Summary. Updated keys are ``updated_at`` (float),
            ``cursor`` (int), ``messages`` (int, incremented on ``type == "user"``),
            ``state`` (str, replaced on ``type == "turn"`` from ``event["state"]``),
            and ``model`` (str, set when an assistant event has a model).
        events (list[dict]): Records that each have ``at``, ``type``, and
            usually ``seq``.

    Returns:
        dict: The same ``item``.
    """
    for event in events:
        item["updated_at"] = event["at"]
        item["cursor"] = event.get("seq", item["cursor"])
        kind = event["type"]
        if kind == "user":
            item["messages"] += 1
        elif kind == "turn":
            item["state"] = event["state"]
        elif kind == "assistant" and event.get("model"):
            item["model"] = event["model"]
    return item


def summarize(meta, events):
    """Build a summary from a meta line and the events that follow it.

    Args:
        meta (dict): ``id``, ``title``, ``origin``, ``created_at``, optional
            ``pinned`` (bool, default false).
        events: Iterable of event dicts, including ones without ``seq``
            (the meta line is not in this iterable).

    Returns:
        dict: ``id``, ``title``, ``origin``, ``created_at``, ``updated_at``,
        ``state`` (``"idle"`` until a turn event), ``model`` (``None`` until an
        assistant event names one), ``pinned``, ``messages``, ``cursor``.
    """
    return _advance({"id": meta["id"], "title": meta["title"], "origin": meta["origin"], "created_at": meta["created_at"],
                     "updated_at": meta["created_at"], "state": "idle", "model": None, "pinned": meta.get("pinned", False),
                     "messages": 0, "cursor": 0}, events)


def _read_summary(path):
    """Rebuild a summary by scanning the JSONL. Tool payloads are not copied.

    The scan uses ``_records``, so a torn last line is ignored the same way
    ``read`` ignores it. Only the fields in ``summarize`` are kept.

    Args:
        path (pathlib.Path): Transcript file.

    Returns:
        dict: Summary from ``summarize``.
    """
    with path.open("rb") as stream:
        lines = _records(stream)
        return summarize(_meta(lines), lines)


def _summary(path, db, version):
    """Return the index row for this stamp, or rebuild and store it.

    Args:
        path (pathlib.Path): Transcript file. ``path.stem`` is the session id.
        db: Connection from ``session_index.connect``, or ``None``.
        version (str): Current ``session_index.stamp(path)``.

    Returns:
        dict: Summary. A cache hit is the stored object, not a copy.
    """
    item = session_index.get(db, path.stem, version)
    if item is None:
        item = _read_summary(path)
        session_index.put(db, path.stem, version, item)
    return item


@lru_cache(maxsize=256)
def _poll_summary(path, version):
    """Cached ``_summary`` for pollers. The cache key is the path plus the stamp.

    Callers hold the account-directory lock. Append, atomic rename, and an
    external edit change the stamp and miss this cache. Only the small summary
    is retained, never message text or tool results. The cache holds at most
    256 entries.

    Args:
        path (pathlib.Path): Transcript file.
        version (str): File stamp. Included in the cache key.

    Returns:
        dict: Summary. Callers that mutate it must copy first.
    """
    with session_index.connect(path.parent) as db:
        return _summary(path, db, version)


def events_since(root, user, workspace, sid, after):
    """Return the summary and the events whose ``seq`` is greater than ``after``.

    For a file whose last ``seq`` is 42, ``after=42`` returns an empty event
    list even when the model has streamed more text. That unsaved text is the
    gateway's in-memory ``partial``, not a JSONL row. ``after <= 0`` reads the
    whole file. Otherwise the file is scanned backward until ``seq <= after``.

    Args:
        root, user, workspace, sid: See ``_file``.
        after (int): Last sequence the client has already applied.

    Returns:
        tuple[dict, list[dict]]: ``(summary, events)``. ``events`` is in
        increasing ``seq`` order. Rows of type ``agent`` are included here;
        the HTTP poll drops them before the browser sees the list.

    Raises:
        KeyError: Unknown conversation.
    """
    if after <= 0:
        meta, events = read(root, user, workspace, sid)
        return summarize(meta, events), events
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent):
        try:
            version = session_index.stamp(path)
        except FileNotFoundError as exc:
            raise KeyError("Unknown conversation.") from exc
        # Give each request its own dictionary; UI state must never modify a cached projection.
        item = _poll_summary(path, version).copy()
        recent = []
        if item["cursor"] > after:
            with path.open("rb") as stream:
                end = stream.seek(0, os.SEEK_END)
                while end:
                    end, raw, complete = _tail(stream, end)
                    if not raw.strip():
                        continue
                    try:
                        event = json.loads(raw)
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        if complete:
                            raise
                        continue
                    seq = event.get("seq", 0)
                    if seq <= after:
                        break
                    recent.append(event)
                    if seq == after + 1:
                        break
            recent.reverse()
        return item, recent


def sessions(root, user, workspace, retention_days):
    """List summaries for one account, newest ``updated_at`` first.

    A conversation whose ``updated_at`` is older than the retention window and
    whose ``pinned`` is false is deleted, after a fresh read confirms the
    summary. ``retention_days == 0`` means keep everything.

    Args:
        root, user, workspace: See ``_folder``.
        retention_days (int): ``30``, ``180``, or ``0``. The cutoff is
            ``time.time() - retention_days * 86400`` when non-zero.

    Returns:
        list[dict]: Summary dicts. A file that disappears during the scan is
        skipped. Each item has the shape from ``summarize``.
    """
    out = []
    cutoff = time.time() - retention_days * 86400 if retention_days else None
    folder = _folder(root, user, workspace)
    with _folder_lock(folder), session_index.connect(folder) as db:
        for path in folder.glob("ra-*.jsonl"):
            try:
                item = _summary(path, db, session_index.stamp(path))
            except (FileNotFoundError, KeyError, ValueError):
                continue
            if cutoff and item["updated_at"] < cutoff and not item["pinned"]:
                # Retention deletes source data. Confirm the native record first.
                item = _read_summary(path)
                if item["updated_at"] < cutoff and not item["pinned"]:
                    path.unlink(missing_ok=True)
                    session_index.discard(db, path.stem)
                    continue
            out.append(item)
    return sorted(out, key=lambda s: s["updated_at"], reverse=True)


def rename(root, user, workspace, sid, title=None, pinned=None):
    """Change the title, the pinned flag, or both, without rewriting event bytes.

    The meta line is rewritten. Every byte after it, including a torn final
    line, is copied through. The file is published with ``os.replace``.

    Args:
        root, user, workspace, sid: See ``_file``.
        title (str | None): New title, at most 160 characters. ``None`` keeps
            the stored title.
        pinned (bool | None): ``None`` keeps the stored flag. Any other value
            must be a real bool.

    Returns:
        dict: Summary of the published file.

    Raises:
        KeyError: Unknown conversation.
        ValueError: ``title`` or ``pinned`` fails validation.
    """
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent):
        try:
            source = path.open("rb")
        except FileNotFoundError as exc:
            raise KeyError("Unknown conversation.") from exc
        with source:
            meta = _meta(_records(source))
            if title is not None:
                meta["title"] = validate_text(title, 160, "title")
            if pinned is not None:
                meta["pinned"] = _bool(pinned, "Pinned")
            # Preserve the original event bytes, including any interrupted final append.
            return _publish(path, meta, source)


def remove(root, user, workspace, sid):
    """Delete one transcript and its summary row.

    Args:
        root, user, workspace, sid: See ``_file``.

    Returns:
        None.

    Raises:
        KeyError: The file is already gone. The caller should stop a live
        turn before calling this; ``runner.remove_if_idle`` does that check.
    """
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent), session_index.connect(path.parent) as db:
        if not path.is_file():
            raise KeyError("Unknown conversation.")
        path.unlink()
        session_index.discard(db, sid)


def fork(root, user, workspace, sid, seq):
    """Branch a new conversation from one user message.

    The new file copies events whose ``seq`` is less than the chosen message
    and keeps the same origin. The chosen user message itself is returned so
    the caller can start a turn with that text. It is not copied into the new file.

    Args:
        root, user, workspace, sid: Source conversation.
        seq (int): ``seq`` of a ``type == "user"`` event. Other types at that
            sequence are rejected.

    Returns:
        tuple[dict, dict]: ``(new_summary, user_event)``. The new title is the
        source title truncated to 151 characters plus ``" · branch"``.

    Raises:
        KeyError: Unknown source.
        ValueError: ``seq`` is not an int or does not name a user message.

    Example:
        Source events with ``seq`` 1 (user), 2 (turn), 3 (assistant).
        ``fork(..., seq=1)`` creates an empty branch and returns the seq-1
        user event. Events with ``seq < 1`` do not exist, so the branch has
        only its meta line.
    """
    path = _file(root, user, workspace, sid)
    with _folder_lock(path.parent):
        meta, events = read(root, user, workspace, sid)
        message = next((e for e in events if e.get("seq") == seq and e["type"] == "user"), None)
        if type(seq) is not int or message is None:
            raise ValueError("Branch from one of your messages.")
        kept = [e for e in events if e.get("seq", 0) < seq]
        new = _new(root, user, workspace, meta["title"][:151] + " · branch", meta["origin"], kept)
        return new, message
