"""Narrow bearer API for external researchers and cookie-scoped curation routes for the workbench."""

from urllib.parse import parse_qs, unquote, urlsplit
import re
import ssl
import time

from dozo.model_arena import imports as arena_imports, jobs as arena_jobs, leaderboards as arena, papers as arena_papers, submissions
from workspace_scope import ownership_write

V1 = "/api/v1/arena/"
MANAGE = "/api/arena/imports/"
READ = re.compile(
    r"/api/arena/imports/(?:jobs(?:/[a-f0-9]{32})?|papers(?:/[a-f0-9]{32}/evidence)?|submissions(?:/[a-f0-9]{32}/evidence)?|credentials)"
)
WRITE = {
    MANAGE + k
    for k in (
        "jobs",
        "jobs/upload",
        "jobs/table",
        "papers/save",
        "credentials/issue",
        "credentials/revoke",
        "submissions/review",
    )
}


def _raw(h, limit):
    lengths = h.headers.get_all("Content-Length") or []
    if (
        len(lengths) != 1
        or not re.fullmatch(r"[0-9]{1,10}", lengths[0])
        or h.headers.get("Transfer-Encoding")
    ):
        raise ValueError("A valid Content-Length is required.")
    n = int(lengths[0])
    if n > limit:
        raise OverflowError("Request exceeds the configured size limit.")
    seconds = arena_imports.settings()["request_timeout_seconds"]
    h.connection.settimeout(seconds)
    with arena_imports._read_deadline(h.connection, time.monotonic() + seconds):
        raw = h.rfile.read(n)
    if len(raw) != n:
        raise ValueError("Incomplete request.")
    return raw


def _json(h):
    if h.headers.get_content_type() != "application/json":
        raise ValueError("Use application/json.")
    value = submissions.strict_json(
        _raw(h, arena_imports.settings()["max_request_bytes"])
    )
    if not isinstance(value, dict):
        raise ValueError("A JSON object is required.")
    return value


def _error(h, exc):
    code = (
        403
        if isinstance(exc, PermissionError)
        else 404
        if isinstance(exc, KeyError)
        else 409
        if isinstance(exc, RuntimeError)
        else 413
        if isinstance(exc, OverflowError)
        else 503
        if isinstance(exc, OSError)
        else 400
    )
    message = (
        "Record unavailable in this workspace."
        if code == 404
        else "Source or storage unavailable."
        if code == 503
        else str(exc)
    )
    h.json_reply(code, {"error": message})


def machine(h, path):
    if h.headers.get("Origin") or h.headers.get("Cookie"):
        return h.json_reply(
            403,
            {"error": "Use a non-browser client with an Arena submission credential."},
        )
    if getattr(h.server, "gateway_role", None) != "research" or not getattr(
        h.server, "accounts", None
    ):
        return h.json_reply(404, {"error": "Unknown research route."})
    if not isinstance(h.connection, ssl.SSLSocket) and h.server.server_address[
        0
    ] not in ("127.0.0.1", "::1"):
        return h.json_reply(403, {"error": "Use the HTTPS research endpoint."})
    root = h.server.launch_root
    try:
        actor = submissions.identity(root, h.headers.get("Authorization"))
    except PermissionError as exc:
        return h.json_reply(401, {"error": str(exc)})
    try:
        suffix = path[len(V1) :]

        def membership():
            return h.server.accounts.ownership_write(
                actor["workspace"], actor["owner"], actor["owner"]
            )

        # Authorize before reading bytes, then recheck when committing. A slow upload never owns the account writer.
        with membership():
            pass
        if h.command == "GET" and suffix == "protocols":
            catalog = arena.catalog_for_workspace(root)
            data = {
                "schema_version": 1,
                "submission_schema": submissions.submission_schema(),
                "episode_evidence_schema": submissions.episode_schema(),
                "evaluation_runs": submissions.protocols(),
                "published_claims": catalog["protocols"],
                "models": [
                    {"id": m["id"], "name": m["name"]} for m in catalog["models"]
                ],
            }
            return h.json_reply(200, data)
        if h.command == "POST" and suffix == "artifacts":
            if not h.headers.get("Content-Type"):
                raise ValueError("Specify the artifact media type.")
            raw = _raw(h, arena_imports.settings()["agent_artifact_bytes"])
            with membership():
                data = submissions.store_artifact(
                    root, actor, raw, h.headers.get_content_type()
                )
            return h.json_reply(201, data)
        if h.command == "POST" and suffix == "submissions":
            body = _json(h)
            catalog = arena.catalog_for_workspace(root)
            with membership():
                data = submissions.submit(
                    root, actor, h.headers.get("Idempotency-Key"), body, catalog
                )
            return h.json_reply(202, data)
        if h.command == "GET" and (
            match := re.fullmatch(r"submissions/([a-f0-9]{32})", suffix)
        ):
            return h.json_reply(
                200,
                submissions.receipt(root, actor["workspace"], match[1], actor["id"]),
            )
        return h.json_reply(404, {"error": "Unknown v1 Arena operation."})
    except (
        KeyError,
        PermissionError,
        OSError,
        RuntimeError,
        ValueError,
        OverflowError,
        TypeError,
    ) as exc:
        return _error(h, exc)


def browser(h, path):
    from arena_api import identity
    from access_gateway import research_can_edit

    root = h.server.launch_root
    user, w = identity(h)
    suffix = path[len(MANAGE) :]
    admin = research_can_edit(h, admin_only=True)
    try:
        if h.command in ("GET", "HEAD"):
            if suffix == "jobs":
                return h.json_reply(200, {"jobs": arena_jobs.history(root, w)})
            if suffix.startswith("jobs/"):
                return h.json_reply(200, arena_jobs.get(root, w, suffix.split("/")[1]))
            if suffix == "papers":
                return h.json_reply(200, {"papers": arena_papers.list_papers(root, w)})
            if suffix == "submissions":
                cursor = parse_qs(urlsplit(h.path).query).get("before", [None])[0]
                return h.json_reply(200, submissions.list_receipts(root, w, cursor))
            if suffix == "credentials":
                if not research_can_edit(h):
                    raise PermissionError("Workspace editor access is required.")
                return h.json_reply(
                    200, {"credentials": submissions.tokens(root, w, user, admin=admin)}
                )
            if match := re.fullmatch(
                r"(submissions|papers)/([a-f0-9]{32})/evidence", suffix
            ):
                raw, ext = (
                    arena_papers.evidence(root, w, match[2])
                    if match[1] == "papers"
                    else (submissions.evidence(root, w, match[2]), "evidence")
                )
                h.send_response(200)
                h.send_header("Content-Type", "application/octet-stream")
                h.send_header(
                    "Content-Disposition",
                    f'attachment; filename="arena-{match[2]}.{ext}"',
                )
                h.send_header("Content-Length", str(len(raw)))
                h.end_headers()
                if h.command != "HEAD":
                    h.wfile.write(raw)
                return
        if h.command != "POST" or not h.operator_request("arena"):
            raise PermissionError("An authorized workspace editor request is required.")
        if suffix == "jobs/upload":
            if h.headers.get_content_type() != "application/pdf":
                raise ValueError("Use application/pdf.")
            body = {"source_url": unquote(h.headers.get("X-Arena-Source", ""))}
            pdf = _raw(h, arena_imports.settings()["upload_pdf_bytes"])
        else:
            body, pdf = _json(h), None
        if suffix == "papers/save":
            with ownership_write(h):
                data = arena_papers.save(root, w, user, body)
            return h.json_reply(200, data)
        if suffix in ("jobs", "jobs/upload", "jobs/table"):
            with ownership_write(h):
                if suffix == "jobs/table":
                    data = arena_jobs.select_table(root, w, body["id"], body["table"])
                else:
                    data = arena_jobs.create(root, w, user, body, pdf)
            return h.json_reply(202, data)
        if suffix == "credentials/issue":
            return h.json_reply(201, submissions.issue(root, w, user, body["name"]))
        if suffix == "credentials/revoke":
            return h.json_reply(
                200, submissions.revoke(root, w, user, body["id"], admin=admin)
            )
        if suffix == "submissions/review":
            return h.json_reply(200, submissions.review(root, w, user, body))
        return h.json_reply(404, {"error": "Unknown Arena operation."})
    except (
        KeyError,
        PermissionError,
        OSError,
        RuntimeError,
        ValueError,
        OverflowError,
        TypeError,
    ) as exc:
        return _error(h, exc)
