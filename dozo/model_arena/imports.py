"""Workspace-owned leaderboards imported from a publisher export. Source bytes stay tied to each board."""

from concurrent.futures import Future, TimeoutError as FutureTimeout
from contextlib import closing, contextmanager, nullcontext
from functools import lru_cache
import hashlib
import http.client
from ipaddress import ip_address
import json
import math
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import threading
import time
from urllib.parse import urljoin, urlsplit, urlunsplit
from uuid import uuid4

from . import tables as table_formats
from dozo.core.paths import CONFIG_DIR


@lru_cache(maxsize=1)
def settings():
    return json.loads((CONFIG_DIR / "model_arena/imports.json").read_text())


@lru_cache(maxsize=1)
def _slots():
    return threading.BoundedSemaphore(settings()["concurrent_fetches"])


def _text(value, label, limit):
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value) > limit
        or any(ord(c) < 32 for c in value)
    ):
        raise ValueError(f"Enter a valid {label} (up to {limit} characters).")
    return value.strip()


def _url(value):
    value = _text(value, "public HTTPS source URL", 2048)
    parts = urlsplit(value)
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
        or not value.isascii()
        or any(c.isspace() or c == "\\" for c in value)
    ):
        raise ValueError("Use a public HTTPS URL on port 443 without credentials.")
    return parts._replace(fragment="").geturl()


def _feed(url):
    """Resolve public Hub UI links to data; the gateway never runs publisher scripts."""
    p = urlsplit(url)
    bits = p.path.strip("/").split("/")
    if p.hostname == "huggingface.co" and len(bits) >= 3 and bits[0] in ("datasets", "spaces"):
        kind, owner, repo = bits[:3]
        if not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", v) for v in (owner, repo)):
            raise ValueError("The Hugging Face repository name is invalid.")
        if len(bits) == 3 or bits[3:] == ["embed", "leaderboard"]:
            if kind == "datasets":
                return f"https://huggingface.co/api/datasets/{owner}/{repo}/leaderboard" + (
                    "?" + p.query if p.query else ""
                )
            slug = re.sub(r"[^a-z0-9-]", "-", f"{owner}-{repo}".lower())
            return f"https://{slug}.hf.space/config"
        if len(bits) >= 6 and bits[3] == "blob":
            bits[3] = "resolve"
            return p._replace(path="/" + "/".join(bits)).geturl()
    if p.hostname in ("arxiv.org", "www.arxiv.org") and len(bits) == 2 and bits[0] in ("abs", "html"):
        if not re.fullmatch(r"[0-9]{4}\.[0-9]{4,5}(v[0-9]+)?", bits[1]):
            raise ValueError("The arXiv identifier is invalid.")
        return f"https://arxiv.org/html/{bits[1]}"
    if p.hostname == "github.com" and len(bits) >= 5 and bits[2] == "blob":
        return "https://raw.githubusercontent.com/" + "/".join(bits[:2] + bits[3:])
    return url


def fetch_source(source, fetch=None):
    fetch = fetch or _fetch
    target = _feed(source)
    if target.startswith("https://arxiv.org/html/"):
        try:
            raw = fetch(target)
            if raw.lstrip().startswith(b"<") and re.search(rb"<table[\s>]", raw, re.IGNORECASE):
                return raw
        except (ValueError, OSError):
            pass
        return fetch(target.replace("/html/", "/pdf/", 1))
    return fetch(target)


@contextmanager
def _read_deadline(sock, deadline):
    # Socket timeouts measure idle time. Close a response even if a slow publisher keeps its headers busy.
    def stop():
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    timer = threading.Timer(max(0, deadline - time.monotonic()), stop)
    timer.daemon = True
    timer.start()
    try:
        yield
    finally:
        timer.cancel()


def _fetch(url):
    slots = _slots()
    if not slots.acquire(blocking=False):
        raise RuntimeError("Other imports are downloading. Retry after they finish.")
    seconds = settings()["paper_timeout_seconds" if _paper_url(url) else "request_timeout_seconds"]
    deadline = time.monotonic() + seconds
    pending = Future()

    def download():
        try:
            pending.set_result(_download(url, deadline))
        except Exception as exc:
            pending.set_exception(exc)
        finally:
            slots.release()

    # The OS resolver has its own deadline. Bound the gateway wait and reserve a slot until DNS completes.
    threading.Thread(target=download, daemon=True).start()
    try:
        return pending.result(timeout=seconds)
    except FutureTimeout as exc:
        raise OSError("The public source timed out.") from exc


def _paper_url(url):
    p = urlsplit(url)
    return p.path.lower().endswith(".pdf") or p.hostname == "arxiv.org" and p.path.startswith(("/pdf/", "/html/"))


def _download(url, deadline):
    config = settings()
    limit = config["paper_bytes"] if _paper_url(url) else config["remote_bytes"]
    for _ in range(config["redirects"] + 1):
        p = urlsplit(_url(url))
        # Connect to the vetted numeric address directly. TLS still verifies the publisher hostname.
        try:
            addresses = socket.getaddrinfo(p.hostname, 443, type=socket.SOCK_STREAM)
            if not addresses or any(
                not ip_address(a[4][0]).is_global or ip_address(a[4][0]).is_multicast for a in addresses
            ):
                raise ValueError("The source must resolve exclusively to public Internet addresses.")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            # Try multiple public addresses within one deadline, including IPv4 on IPv6-limited hosts.
            for family, kind, proto, _, target in sorted(addresses, key=lambda a: a[0] != socket.AF_INET):
                sock = socket.socket(family, kind, proto)
                try:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError
                    sock.settimeout(remaining)
                    sock.connect(target)
                    break
                except OSError:
                    sock.close()
            else:
                raise OSError
            sock.settimeout(max(0.01, deadline - time.monotonic()))
            with (
                sock,
                ssl.create_default_context().wrap_socket(sock, server_hostname=p.hostname) as tls,
                _read_deadline(tls, deadline),
            ):
                with closing(http.client.HTTPSConnection(p.hostname)) as conn:
                    conn.sock = tls
                    conn.request(
                        "GET",
                        urlunsplit(("", "", p.path or "/", p.query, "")),
                        headers={"Accept-Encoding": "identity", "User-Agent": "DOZO-Arena/1.0"},
                    )
                    with conn.getresponse() as response:
                        if response.status in (301, 302, 303, 307, 308) and response.getheader("Location"):
                            url = urljoin(url, response.getheader("Location"))
                            continue
                        if response.status != 200:
                            raise OSError(f"Publisher returned HTTP {response.status}.")
                        if response.getheader("Content-Encoding", "identity").lower() != "identity":
                            raise ValueError("Use an uncompressed JSON or CSV export.")
                        if re.search(r'\brel\s*=\s*"?next\b', response.getheader("Link", ""), re.I):
                            raise ValueError("Export the complete leaderboard; this feed is paginated.")
                        if response.length is not None and response.length > limit:
                            raise ValueError(
                                "The remote leaderboard exceeds the configured import size limit."
                            )
                        raw = bytearray()
                        while len(raw) <= limit:
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                raise TimeoutError
                            tls.settimeout(remaining)
                            chunk = response.read1(min(65536, 1 + limit - len(raw)))
                            if not chunk:
                                if response.length:
                                    raise OSError("The publisher source download was incomplete.")
                                return bytes(raw)
                            raw.extend(chunk)
                        raise ValueError("The remote leaderboard exceeds the configured import size limit.")
        except (TimeoutError, socket.gaierror, ssl.SSLError, http.client.HTTPException) as exc:
            raise OSError("The public source could not be reached over HTTPS in time.") from exc
    raise ValueError("The source exceeded the redirect limit.")


@lru_cache(maxsize=1)
def _paper_slots():
    return threading.BoundedSemaphore(settings()["concurrent_paper_reads"])


def _pdf_worker(raw, operation, table=None):
    import subprocess
    import sys
    import tempfile
    from dozo.core.paths import PACKAGE_ROOT

    if not _paper_slots().acquire(timeout=settings()["request_timeout_seconds"]):
        raise ValueError("Other papers are being parsed. Retry this read.")
    try:
        with tempfile.TemporaryDirectory(prefix="dozo-arena-pdf-") as tmp:
            output = Path(tmp) / "result"
            done = subprocess.run(
                [sys.executable, "-m", "dozo.model_arena.paper_reader", operation, str(output), json.dumps(table)],
                input=raw, cwd=PACKAGE_ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=settings()["paper_parse_seconds"],
            )
            if done.returncode or not output.is_file():
                raise ValueError("The PDF reader failed or exceeded its resource limit.")
            if output.stat().st_size > settings()["paper_output_bytes"]:
                raise ValueError("The extracted tables exceed the configured output limit.")
            result = output.read_bytes()
            if result.startswith(b"ERROR "):
                raise ValueError(result[6:].decode("utf-8", "replace"))
            return result
    except subprocess.TimeoutExpired as exc:
        raise ValueError("The paper exceeded the configured parse duration.") from exc
    finally:
        _paper_slots().release()


def _paper(raw):
    return json.loads(_pdf_worker(raw, "tables"))


def page_image(raw, table):
    return _pdf_worker(raw, "preview", {"page": table["page"], "bbox": table["bbox"]})


class NoTables(ValueError):
    """The retrieved document can be cited even when it contains no machine-readable table."""


def _document(raw):
    """The result tables of a PDF or a web page, or None for a CSV or JSON export."""
    if raw.startswith(b"%PDF-"):
        tables, pages = _paper(raw)
        mime = "application/pdf"
    elif raw.lstrip(b"\xef\xbb\xbf \t\r\n").startswith(b"<"):
        tables, pages, mime = table_formats.read_html_tables(raw), None, "text/html"
    else:
        return None
    if not tables:
        raise NoTables("No result tables were found. Use the publisher's CSV or JSON export, or the paper's PDF.")
    return tables, pages, mime


def _table(raw, table=0, read=None):
    read = read or _document(raw)
    if read:
        tables, _, mime = read
        if type(table) is not int or not 0 <= table < len(tables):
            raise ValueError("Choose one of the tables found in the source.")
        columns, rows = tables[table]["columns"], tables[table]["rows"]
        if not 1 <= len(rows) <= settings()["max_rows"] or not 2 <= len(columns) <= settings()["max_columns"]:
            raise ValueError("The table is empty, has too few columns, or exceeds the row/column limit.")
        return columns, rows, mime
    limits = settings()
    return table_formats.read_export(raw, max_rows=limits["max_rows"], max_columns=limits["max_columns"])


@contextmanager
def _db(root):
    path = Path(root) / "var/dozo/arena/leaderboards.sqlite3"
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=10)) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS previews (
                workspace TEXT, id TEXT, created REAL, source TEXT, kind TEXT, raw BLOB,
                PRIMARY KEY (workspace,id));
            CREATE TABLE IF NOT EXISTS boards (
                workspace TEXT, id TEXT, ordinal INTEGER, details TEXT, spec TEXT,
                PRIMARY KEY (workspace,id));
            CREATE TABLE IF NOT EXISTS snapshots (
                workspace TEXT, board TEXT, sha TEXT, mime TEXT, raw BLOB,
                PRIMARY KEY (workspace,board,sha));
        """)
        db.row_factory = sqlite3.Row
        with db:
            yield db


def boards(root, workspace):
    path = Path(root) / "var/dozo/arena/leaderboards.sqlite3"
    if not workspace or not path.is_file():
        return []
    # SQLite publishes changes to the database or its WAL, including writes from other processes.
    revision = []
    for file in (path, Path(str(path) + "-wal")):
        try:
            stat = file.stat()
            revision.append((stat.st_ino, stat.st_ctime_ns, stat.st_size))
        except FileNotFoundError:
            revision.append(None)
    return _read_boards(path, workspace, tuple(revision))


@lru_cache(maxsize=8)
def _read_boards(path, workspace, revision):
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='boards'").fetchone():
            return []
        return [json.loads(row[0]) for row in db.execute(
            "SELECT details FROM boards WHERE workspace=? ORDER BY ordinal,id", (workspace,))]


def preview(root, workspace, body, *, fetch=None, original=None, preview_key=None):
    source = _url(body.get("source_url"))
    if original is not None:
        raw, kind = original
    elif "text" in body:
        if not isinstance(body["text"], str):
            raise ValueError("Upload a UTF-8 CSV or JSON file.")
        raw = body["text"].encode()
        if len(raw) > settings()["upload_bytes"]:
            raise ValueError("The upload exceeds the configured import size limit.")
        kind = "file"
    else:
        raw = fetch_source(source, fetch)
        kind = "url"
    table = body.get("table", 0)
    read = _document(raw)
    columns, rows, mime = _table(raw, table, read)
    document = None
    if read:
        import base64
        tables, pages, _ = read
        document = {"pages": pages, "table": table, "format": "pdf" if pages else "html",
                    "image": base64.b64encode(page_image(raw, tables[table])).decode() if pages else None,
                    "tables": [{"page": t.get("page"), "caption": t["caption"][:300], "columns": len(t["columns"]),
                                "rows": len(t["rows"])} for t in tables]}
    sha = hashlib.sha256(raw).hexdigest()
    key = preview_key or uuid4().hex
    with _db(root) as db:
        db.execute("BEGIN IMMEDIATE")
        # Background work keeps its exact source available for review after the browser closes.
        retained = " AND id NOT IN (SELECT id FROM import_jobs WHERE workspace=previews.workspace)"
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='import_jobs'").fetchone():
            retained = ""
        db.execute("DELETE FROM previews WHERE created < ?" + retained, (time.time() - settings()["preview_seconds"],))
        db.execute(
            "INSERT OR IGNORE INTO previews VALUES(?,?,?,?,?,?)", (workspace, key, time.time(), source, kind, raw)
        )
        db.execute(
            """DELETE FROM previews WHERE workspace=? AND id NOT IN
                        (SELECT id FROM previews WHERE workspace=? ORDER BY created DESC LIMIT ?)""" + retained,
            (workspace, workspace, settings()["previews_per_workspace"]),
        )
    return dict(
        preview_id=key, sha256=sha, source_url=source, kind=kind, columns=columns, total=len(rows), rows=rows,
        size=len(raw), document=document,
    )


def _selection(body, models):
    mapping = body.get("mapping", {})
    ids = {m["id"] for m in models}
    if not isinstance(mapping, dict) or not all(
        isinstance(k, str) and isinstance(v, str) and v in ids for k, v in mapping.items()
    ):
        raise ValueError("Choose a registered model for every explicit mapping.")
    if len(set(mapping.values())) != len(mapping):
        raise ValueError("Two publisher entries cannot map to the same platform model.")
    direction = body.get("higher_is_better")
    if not isinstance(direction, bool):
        raise ValueError("Choose whether higher or lower scores rank first.")
    table = body.get("table", 0)
    if type(table) is not int or not 0 <= table < 1000:
        raise ValueError("Choose one of the tables found in the paper.")
    return {
        **{
            k: _text(body.get(k), label, limit)
            for k, label, limit in (
                ("label", "leaderboard name", 100),
                ("metric", "metric name", 100),
                ("unit", "unit", 48),
                ("protocol", "evaluation protocol", 640),
                ("model_column", "model column", 120),
                ("score_column", "score column", 120),
            )
        },
        "higher_is_better": direction,
        "mapping": mapping,
        **({"table": table} if table else {}),
    }


def _ranking(raw, spec, *, importing):
    read = _document(raw)
    index = spec.get("table", 0)
    columns, data, mime = _table(raw, index, read)
    locator = None
    if read:
        item = read[0][index]
        locator = {"index": index, "page": item.get("page"), "caption": item["caption"], "columns": columns,
                   "region": item.get("bbox"), "row_labels": [str(r.get(spec["model_column"])) for r in data]}

    model, score = spec["model_column"], spec["score_column"]
    if model == score or model not in columns or score not in columns:
        raise ValueError("The publisher table needs the selected distinct model and score columns.")
    rows, seen, missing, unscored_cells = [], set(), [], {}
    for row_index, item in enumerate(data):
        label = _text(item.get(model), "model name", 200)
        if label in seen:
            raise ValueError(
                "Model names repeat. Export one evaluation protocol with one row per model version."
            )
        seen.add(label)
        printed_cells = read[0][index].get("reported_cells", {}).get(str(row_index), {}) if read else {}
        source_cells = {key: printed_cells.get(key, item[key]) for key in columns if key not in
                        (model, score, "Source URL", "lower_is_better", "verified")
                        and item.get(key) is not None and isinstance(item[key], (str, int, float))}
        value = item.get(score)
        if (
            value is None
            or isinstance(value, str)
            and value.strip().casefold() in ("", "-", "--", "–", "—", "n/a", "na", "null")
        ):
            missing.append(label)
            if source_cells:
                unscored_cells[label] = source_cells
            continue
        if isinstance(value, str):
            value = value.strip().removesuffix("%").strip() if spec["unit"] == "%" else value.strip()
        try:
            number = float(value)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(
                f"'{label}' does not contain a numeric value in the chosen score column."
            ) from exc
        if (
            not math.isfinite(number)
            or spec["unit"] == "%"
            and not 0 <= number <= 100
            or spec["unit"].casefold() == "fraction"
            and not 0 <= number <= 1
        ):
            raise ValueError(f"The score for '{label}' is outside the declared unit range.")
        result = dict(name=label, value=number, model=spec["mapping"].get(label))
        if source_cells:
            result["source_cells"] = source_cells
        if read:
            printed = printed_cells.get(score)
            if printed:
                result["reported_value"] = printed
        if model == "modelId" and score == "value":
            lower = item.get("lower_is_better")
            if lower in ("true", "false") and spec["higher_is_better"] == (lower == "true"):
                raise ValueError(
                    "The selected score direction conflicts with the publisher's lower_is_better field."
                )
            if item.get("verified") in ("true", "false"):
                result["publisher_verified"] = item["verified"] == "true"
            if item.get("Source URL"):
                try:
                    result["publisher_url"] = _url(item["Source URL"])
                except ValueError:
                    pass
        rows.append(result)
    if not rows or importing and set(spec["mapping"]) - seen:
        raise ValueError("Select a nonempty score column and map only model names in this preview.")
    rows.sort(key=lambda r: (-r["value"] if spec["higher_is_better"] else r["value"], r["name"]))
    last, rank = None, 0
    for i, row in enumerate(rows, 1):
        if row["value"] != last:
            rank = i
        row["rank"] = rank
        last = row["value"]
    return rows, missing, unscored_cells, mime, locator


def _archive(db, workspace, key, raw, sha, mime):
    if db.execute(
        "SELECT 1 FROM snapshots WHERE workspace=? AND board=? AND sha=?", (workspace, key, sha)
    ).fetchone():
        return
    used = db.execute(
        "SELECT COALESCE(SUM(length(raw)),0) FROM snapshots WHERE workspace=?", (workspace,)
    ).fetchone()[0]
    if used + len(raw) > settings()["snapshot_bytes_per_workspace"]:
        raise ValueError("The workspace source archive is full. Remove an unused imported leaderboard.")
    db.execute("INSERT INTO snapshots VALUES(?,?,?,?,?)", (workspace, key, sha, mime, raw))


def _pending_preview(db, workspace, preview_id, table):
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='import_jobs'").fetchone():
        job = db.execute("SELECT state,table_idx FROM import_jobs WHERE workspace=? AND id=?", (workspace,preview_id)).fetchone()
        if job:
            if job["state"] != "ready" or job["table_idx"] != table:
                raise RuntimeError("The selected table changed. Reopen this source read before saving.")
            return db.execute("SELECT * FROM previews WHERE workspace=? AND id=?", (workspace,preview_id)).fetchone()
    return db.execute("SELECT * FROM previews WHERE workspace=? AND id=? AND created>=?",
                      (workspace,preview_id,time.time()-settings()["preview_seconds"])).fetchone()


def save(root, workspace, body, actor, models, *, ownership=nullcontext()):
    spec = _selection(body, models)
    preview_id = _text(body.get("preview_id"), "preview ID", 64)
    key = "import-" + preview_id
    def replay(db):
        existing = db.execute("SELECT spec,details FROM boards WHERE workspace=? AND id=?", (workspace, key)).fetchone()
        if existing and json.loads(existing["spec"]) != spec:
            raise RuntimeError("This preview has already been saved with a different configuration.")
        return json.loads(existing["details"]) if existing else None

    with _db(root) as db:
        if existing := replay(db):
            return existing
        item = _pending_preview(db, workspace, preview_id, spec.get("table", 0))
        if item is None:
            raise KeyError("The preview expired or belongs to another workspace.")
        raw = item["raw"]
    # Keep the SQLite writer available while the isolated reader processes the frozen source.
    rows, missing, unscored_cells, mime, locator = _ranking(raw, spec, importing=True)
    with ownership, _db(root) as db:
        db.execute("BEGIN IMMEDIATE")
        if existing := replay(db):
            return existing
        if _pending_preview(db, workspace, preview_id, spec.get("table", 0)) is None:
            raise KeyError("The source read expired before the board could be saved.")
        if db.execute("SELECT COUNT(*) FROM boards WHERE workspace=?", (workspace,)).fetchone()[0] >= settings()["boards_per_workspace"]:
            raise ValueError("The workspace has reached its leaderboard limit.")
        now = time.time()
        board = {
            **spec,
            "id": key,
            "source_url": item["source"],
            "kind": item["kind"],
            "sha256": hashlib.sha256(raw).hexdigest(),
            "revision": 1,
            "updated_at": now,
            "checked_at": now,
            "last_error": None,
            "created_by": actor,
            "rows": rows,
            "unscored_names": missing,
            "unscored_cells": unscored_cells,
            "table_index": spec.get("table", 0),
            "source_columns_version": 1,
            **({"table_locator": locator} if locator else {}),
        }
        _archive(db, workspace, key, raw, board["sha256"], mime)
        db.execute(
            "INSERT INTO boards VALUES(?,?,?,?,?)", (workspace, key, now, json.dumps(board), json.dumps(spec))
        )
        return board


def _current(db, workspace, body):
    key = body.get("id")
    if not isinstance(key, str) or not re.fullmatch(r"import-[0-9a-f]{32}", key):
        raise KeyError("Unknown leaderboard.")
    row = db.execute(
        "SELECT details,spec FROM boards WHERE workspace=? AND id=?", (workspace, key)
    ).fetchone()
    if row is None:
        raise KeyError("Unknown leaderboard in this workspace.")
    board = json.loads(row["details"])
    if type(body.get("revision")) is not int or body["revision"] != board["revision"]:
        raise RuntimeError("The leaderboard changed. Reload and try again.")
    return board, json.loads(row["spec"])


def refresh(root, workspace, body, actor, models, *, fetch=None):
    with _db(root) as db:
        board, spec = _current(db, workspace, body)
    if board["kind"] != "url":
        raise ValueError("This leaderboard was imported from a file. Import a new file to replace it.")
    failure = None
    try:
        raw = fetch_source(board["source_url"], fetch)
        rows, missing, unscored_cells, mime, locator = _ranking(raw, spec, importing=False)
        if hashlib.sha256(raw).hexdigest() != board["sha256"] and (locator or board.get("table_locator")):
            previous = board.get("table_locator") or {}
            if (not locator or not previous or
                any(previous.get(k) != locator.get(k) for k in ("index", "page", "caption", "columns", "region")) or
                not set(previous["row_labels"]).intersection(locator["row_labels"])):
                raise ValueError("The document table changed identity. Reimport and review the table.")
    except (ValueError, OSError, RuntimeError) as exc:
        failure = exc
    with _db(root) as db:
        db.execute("BEGIN IMMEDIATE")
        board, _ = _current(db, workspace, body)
        now = time.time()
        if failure is None:
            sha = hashlib.sha256(raw).hexdigest()
            _archive(db, workspace, board["id"], raw, sha, mime)
            if sha != board["sha256"]:
                board["updated_at"] = now
            board.update(sha256=sha, rows=rows, unscored_names=missing, unscored_cells=unscored_cells, source_columns_version=1)
        board.update(
            revision=board["revision"] + 1,
            checked_at=now,
            last_error=str(failure)[:300] if failure else None,
            last_checked_by=actor,
        )
        db.execute(
            "UPDATE boards SET details=? WHERE workspace=? AND id=?",
            (json.dumps(board), workspace, board["id"]),
        )
    if failure is not None:
        raise failure
    return board


def remove(root, workspace, body):
    with _db(root) as db:
        db.execute("BEGIN IMMEDIATE")
        board, _ = _current(db, workspace, body)
        if board.get("submission_kind"):
            raise ValueError("Accepted reviews retain their source ledger and board.")
        key = board["id"]
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='import_jobs'").fetchone():
            db.execute("DELETE FROM import_jobs WHERE workspace=? AND id=?", (workspace,key.removeprefix("import-")))
        db.execute("DELETE FROM snapshots WHERE workspace=? AND board=?", (workspace, key))
        db.execute(
            "DELETE FROM previews WHERE workspace=? AND id=?", (workspace, key.removeprefix("import-"))
        )
        db.execute("DELETE FROM boards WHERE workspace=? AND id=?", (workspace, key))
    return {"id": key}


def artifact(root, workspace, key, sha):
    with _db(root) as db:
        row = db.execute(
            "SELECT raw,mime FROM snapshots WHERE workspace=? AND board=? AND sha=?", (workspace, key, sha)
        ).fetchone()
    if row is None:
        raise KeyError("Source snapshot unavailable in this workspace.")
    data = row["raw"]
    if hashlib.sha256(data).hexdigest() != sha:
        raise OSError("The archived source failed verification.")
    return data, row["mime"]


def index_archived_columns(root):
    """Recover missing source columns in older imports without downloading or changing evidence."""
    path = Path(root) / "var/dozo/arena/leaderboards.sqlite3"
    if not path.is_file():
        return
    with _db(root) as db:
        boards = list(db.execute("SELECT workspace,id,details,spec FROM boards"))
    for workspace, key, details, spec in boards:
        board = json.loads(details)
        if board.get("source_columns_version"):
            continue
        try:
            raw, _mime = artifact(root, workspace, key, board["sha256"])
            if board.get("submission_kind"):
                from . import submissions
                receipts = {r["id"]: r for r in json.loads(raw)}
                rows = []
                for row in board["rows"]:
                    body = receipts[row["receipt"]]["submission"]
                    cells = {}
                    if body["kind"] == "evaluation_run":
                        evidence = submissions.evidence(root, workspace, row["receipt"])
                        cells = submissions.task_cells(json.loads(evidence)["episodes"])
                    rows.append(dict(row, base_model=body["model_id"], **({"source_cells": cells} if cells else {})))
            else:
                rows, _, board["unscored_cells"], _, _ = _ranking(raw, json.loads(spec), importing=False)
            if [(r["name"], r["value"], r["rank"]) for r in rows] != [
                (r["name"], r["value"], r["rank"]) for r in board["rows"]
            ]:
                continue
            board.update(rows=rows, source_columns_version=1)
            with _db(root) as db:
                db.execute("UPDATE boards SET details=? WHERE workspace=? AND id=? AND details=?",
                           (json.dumps(board), workspace, key, details))
        except (KeyError, ValueError, OSError, RuntimeError):
            continue


def refresh_due_boards(root, interval, stop):
    path = Path(root) / "var/dozo/arena/leaderboards.sqlite3"
    if not path.is_file():
        return
    with _db(root) as db:
        workspaces = [r[0] for r in db.execute("SELECT DISTINCT workspace FROM boards")]
    for workspace in workspaces:
        for board in boards(root, workspace):
            if stop.is_set():
                return
            if board["kind"] == "url" and time.time() - board["checked_at"] >= interval:
                try:
                    refresh(root, workspace, board, "Scheduled refresh", [])
                except (KeyError, ValueError, RuntimeError, OSError):
                    # A deleted or concurrently updated board is skipped. Source failures keep the last good rows.
                    continue
