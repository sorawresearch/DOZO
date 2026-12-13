"""Recorded, read-only workcell measurements on the authenticated Simulation Computer.

Serves the Arm A to D455 calibration sessions (hand-eye correspondences) for the workbench. The
gateway (``access_gateway``) calls ``serve_calibrations`` for every path under ``/api/calibrations``:

  GET  /api/calibrations                      sessions, the caller's permissions and the fit and holdout counts
  POST /api/calibrations {"title", "mode", "offset"}             201 a new draft session
  GET  /api/calibrations/<id>                 the session without its raw rows
  GET  /api/calibrations/<id>/pairs           download the recorded pixel and arm correspondences
  GET  /api/calibrations/<id>/export           download the accepted camera transform
  GET  /api/calibrations/<id>/image/pose-<id> the D455 color image of one capture
  POST /api/calibrations/<id>/capture|mark|accept {"revision", ...}  capture a pose, mark its pixel, accept

Viewing needs ``workcell_view``, changes ``workcell_edit``, and acceptance a platform administrator.
A POST must carry ``X-Workcell-Action: calibrate`` and the session revision the operator loaded.
Sessions are folders under ``var/dozo/calibrations/<24 hex>`` with ``record.json``; captures come from
the Onboard Computer's ``/api/isaac-snapshot`` over the lab TLS link. Measurement is shared with the
``scripts/roarm_observation/collect_tcp.py`` CLI. Times are seconds since the epoch; pixels are D455
color image coordinates.
"""

from contextlib import closing, contextmanager
import fcntl
import http.client
import io
import json
from pathlib import Path
import re
import secrets
import shutil
import sys
import tarfile
from tempfile import TemporaryDirectory
import time

from access_capabilities import effective_access
from access_gateway import _service_key, principal
from auth_routes import session_token
from hardware_registry import admission_snapshot, capture_monitor, devices_enabled, read_admission
from lab_tls import peer_connection

# The deployed measurement modules live beside this adapter. The CLI uses the same collector.
if Path(__file__).resolve().parent.name == "web":
    sys.path.insert(
        0, str(Path(__file__).resolve().parents[1] / "scripts/roarm_observation")
    )
from collect_tcp import (
    Collection,
    FIT_COUNT,
    HOLDOUT_COUNT,
    SITE,
    SNAPSHOT_FILES,
    write_json,
)

BASE = "/api/calibrations"
ROUTE = re.compile(
    r"/api/calibrations/([0-9a-f]{24})(?:/(capture|mark|accept|export|pairs|image/pose-[0-9a-f]{16}))?\Z"
)


class Conflict(ValueError):
    """A concurrent or stale change; the reply is 409 and the operator refreshes."""

    pass


class GrantChanged(Exception):
    """The caller's session or workcell rights changed during the request; the reply is 403."""

    pass


class PeerUnavailable(Exception):
    """The Onboard Computer's snapshot service could not be reached or refused; the reply is 503."""

    pass


def snapshot(folder, root, nodes, max_bytes):
    """Fetch one workcell snapshot from the Onboard Computer and unpack it into the new ``folder``.

    ``nodes`` are the gateway's peer addresses (None uses the site defaults) and ``max_bytes`` bounds
    both the download and the unpacked members. The archive must hold exactly ``SNAPSHOT_FILES`` as
    nonempty regular files. Raises PeerUnavailable when the peer or its credential is missing and
    ValueError for an oversized, incomplete or malformed archive.
    """
    key = _service_key(root)
    if not key:
        raise PeerUnavailable("The Simulation Computer has no workcell snapshot credential.")
    try:
        with closing(peer_connection("workcell", nodes, timeout=12)) as conn:
            conn.request(
                "GET",
                "/api/isaac-snapshot",
                headers={"X-Dozo-Snapshot-Key": key.decode("ascii")},
            )
            with conn.getresponse() as response:
                if response.status != 200:
                    raise PeerUnavailable("Fresh workcell feedback is unavailable.")
                data = response.read(max_bytes + 1)
    except (OSError, http.client.HTTPException) as exc:
        raise PeerUnavailable("The workcell snapshot service is unavailable.") from exc
    if len(data) > max_bytes:
        raise ValueError("Snapshot exceeds the configured size limit.")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
        members = archive.getmembers()
        if (
            len(members) != len(SNAPSHOT_FILES)
            or {m.name for m in members} != SNAPSHOT_FILES
        ):
            raise ValueError("Incomplete workcell snapshot.")
        if sum(m.size for m in members) > max_bytes or any(
            m.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or m.size <= 0
            for m in members
        ):
            raise ValueError("Invalid workcell snapshot entry.")
        folder.mkdir(mode=0o700)
        for m in members:
            (folder / m.name).write_bytes(archive.extractfile(m).read())


@contextmanager
def exclusive(path):
    """Hold a nonblocking exclusive lock on ``path``; a second writer gets Conflict instead of waiting."""
    with path.open("a") as stream:
        try:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise Conflict(
                "Another operator is updating this calibration. Refresh and try again."
            ) from exc
        yield


def permissions(actor):
    """Map the actor's effective access to the calibration rights the workbench shows: view, edit, accept."""
    access = effective_access(actor)
    return {
        "view": access["workcell_view"],
        "edit": access["workcell_edit"],
        "accept": access["platform_admin"],
    }



def check_grant(current, actor, permission):
    """Require that the session read again now (``current``) is still ``actor`` with ``permission``.

    Raises GrantChanged when the session ended or the right was withdrawn, and Conflict when the
    operator switched workspace since the request began.
    """
    if not current or current["user"] != actor["user"] or not permissions(current)[permission]:
        raise GrantChanged("Your workcell permissions changed. Refresh before continuing.")
    if current["workspace"] != actor["workspace"]:
        raise Conflict("The active workspace changed. Refresh before continuing.")


@contextmanager
def authorized_write(handler, actor, permission):
    """Hold the account authority's write transaction and re-check ``permission`` before a commit."""
    # Serialize the file commit with session revocation, new grants, and active workspace changes.
    authority = handler.server.accounts
    with authority.transaction() as db:
        check_grant(authority._principal(db, session_token(handler), touch=False), actor, permission)
        yield db


def state(folder):
    """Read a session's ``record.json``."""
    return json.loads((folder / "record.json").read_bytes())


def summary(record):
    """The list fields of a session: ID, title, status, owner, update time, revision and pose count."""
    return {
        k: record[k]
        for k in ("id", "title", "status", "owner", "updated", "revision", "pose_count")
    }


def persist(folder, record, collection):
    """Save the collection state into ``record``, bump its revision and write it atomically.

    A draft becomes ``validated`` once the collection holds a holdout validation. Returns the record.
    """
    record.update(
        collection.state(),
        rows=collection.rows,
        reference_orientation=collection.reference_orientation,
        updated=time.time(),
        revision=record["revision"] + 1,
    )
    if collection.validation and record["status"] == "draft":
        record["status"] = "validated"
    write_json(folder / "record.json", record)
    return record


def restored(folder, record):
    """Rebuild the measurement ``Collection`` of a saved session so it can capture, mark or export."""
    collection = Collection(folder, existing=True)
    for key in (
        "marker",
        "rows",
        "reference_orientation",
        "pending",
        "validation",
        "fit_error",
    ):
        setattr(collection, key, record[key])
    return collection


def view(record):
    """The session as the workbench reads it: every field except raw rows, plus each pose's slot,
    capture ID and marked pixel."""
    return {
        **{k: v for k, v in record.items() if k != "rows"},
        "poses": [
            {"slot": r["slot"], "capture_id": r["capture_id"], "pixel": r["pixel"]}
            for r in record["rows"]
        ],
    }


def create(store, actor, body, limit):
    """Create a draft session owned by ``actor`` and return its record.

    ``body`` carries ``title`` (1 to 96 printable characters) and the marker ``mode`` and ``offset``
    that ``Collection.setup_marker`` validates. ``limit`` is the configured maximum number of sessions.
    The catalog lock keeps two creates from passing the limit together, and a failed setup removes the
    half-created folder. Raises ValueError for a bad title, marker or a full catalog.
    """
    title = body.get("title")
    if (
        not isinstance(title, str)
        or not title.strip()
        or len(title.strip()) > 96
        or not title.isprintable()
    ):
        raise ValueError("Enter a session name of 1–96 printable characters.")
    with exclusive(store / ".catalog"):
        if sum(1 for _ in store.glob("*/record.json")) >= limit:
            raise ValueError("The calibration session limit has been reached.")
        identity = secrets.token_hex(12)
        folder = store / identity
        collection = Collection(folder)
        try:
            collection.setup_marker(body.get("mode"), body.get("offset"))
            return persist(
                folder,
                {
                    "id": identity,
                    "title": title.strip(),
                    "arm": "arm_A",
                    "camera_serial": SITE["camera"]["serial"],
                    "status": "draft",
                    "revision": 0,
                    "owner": actor["user"],
                },
                collection,
            )
        except BaseException:
            shutil.rmtree(folder)
            raise


def blob(h, content, mime, name=None):
    """Send ``content`` uncached; ``name`` makes it a download. HEAD sends only the headers."""
    h.send_response(200)
    h.send_header("Content-Type", mime)
    h.send_header("Content-Length", str(len(content)))
    h.send_header("Cache-Control", "private, no-store")
    if name:
        h.send_header("Content-Disposition", f'attachment; filename="{name}"')
    h.end_headers()
    if h.command != "HEAD":
        h.wfile.write(content)


def serve_calibrations(h, path, actor):
    """Serve one calibration request (routes in the module docstring) for the signed-in ``actor``.

    Writes take the session's folder lock, require the loaded ``revision`` and reject a frozen
    (validated or accepted) session for capture and mark. A capture also requires the Onboard
    Computer, camera and Arm A to be enabled and unchanged for its whole duration, and respects the
    workspace storage limit in ``configs/project/resource-access.json``. Errors reply 403 (rights),
    404 (unknown session or artifact), 405, 409 (conflict), 400 (bad request) or 503 (peer or storage).
    """
    rights = permissions(actor)
    post = h.command == "POST"
    if h.command not in ("HEAD", "GET", "POST"):
        return h.json_reply(405, {"error": "Unsupported calibration method."})
    if not rights["view"] or (post and not rights["edit"]):
        return h.json_reply(
            403,
            {"error": "Workcell access is required. Changes require editor access."},
        )
    if post and h.headers.get("X-Workcell-Action") != "calibrate":
        return h.json_reply(403, {"error": "Use the calibration form to make changes."})
    root = h.server.launch_root
    store = root / "var/dozo/calibrations"
    try:
        policy = (
            json.loads((root / "configs/project/resource-access.json").read_bytes())
            if post
            else None
        )
        # Calibration requests are tiny JSON objects; anything else is rejected before it is read.
        if post:
            length = int(h.headers.get("Content-Length", "0"))
            if (
                h.headers.get_content_type() != "application/json"
                or not 0 < length <= 4096
            ):
                raise ValueError("Send a small JSON calibration request.")
            body = json.loads(h.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("Invalid calibration request.")
        if path == BASE:
            if not post:
                records = sorted(
                    (summary(state(p.parent)) for p in store.glob("*/record.json")),
                    key=lambda r: r["updated"],
                    reverse=True,
                )
                return h.json_reply(
                    200,
                    {
                        "sessions": records,
                        "permissions": rights,
                        "arm": "arm_A",
                        "camera_serial": SITE["camera"]["serial"],
                        "fit_count": FIT_COUNT,
                        "holdout_count": HOLDOUT_COUNT,
                    },
                )
            with authorized_write(h, actor, "edit"):
                store.mkdir(parents=True, exist_ok=True, mode=0o700)
                result = view(create(store, actor, body, policy["workspace_file_limit"]))
            return h.json_reply(201, result)
        match = ROUTE.fullmatch(path)
        if not match or not (store / match[1] / "record.json").is_file():
            return h.json_reply(404, {"error": "Unknown calibration."})
        folder, action = store / match[1], match[2]
        if not post:
            record = state(folder)
            if action is None:
                return h.json_reply(200, view(record))
            if action == "pairs":
                pairs = restored(folder, record).pairs(record["rows"])
                pairs["camera_serial"] = record["camera_serial"]
                return blob(
                    h,
                    json.dumps(pairs, indent=2).encode(),
                    "application/json",
                    f"{match[1]}-pairs.json",
                )
            # Only an accepted session exports a transform; others fall through to 404.
            if action == "export" and record["status"] == "accepted":
                result = {
                    **record["validation"],
                    **summary(record),
                    "arm": record["arm"],
                    "camera_serial": record["camera_serial"],
                    "accepted_by": record["accepted_by"],
                    "accepted_at": record["accepted_at"],
                    "tool_point": restored(folder, record).pairs([])["tool_point"],
                }
                return blob(
                    h,
                    json.dumps(result, indent=2).encode(),
                    "application/json",
                    f"{match[1]}-transform.json",
                )
            if action and action.startswith("image/"):
                identity = action.split("/")[1]
                # Serve only images this session recorded or is waiting to have marked.
                ids = {r["capture_id"] for r in record["rows"]}
                if identity in ids or (record["pending"] or {}).get("id") == identity:
                    return blob(
                        h,
                        (folder / identity / "first/cloud-rgb.jpg").read_bytes(),
                        "image/jpeg",
                    )
            return h.json_reply(404, {"error": "Calibration artifact unavailable."})
        if action not in ("capture", "mark", "accept"):
            return h.json_reply(405, {"error": "Unsupported calibration action."})
        if action == "accept" and not rights["accept"]:
            return h.json_reply(
                403, {"error": "A platform administrator must accept the calibration."}
            )
        with exclusive(folder / ".lock"):
            record = state(folder)
            if (
                type(body.get("revision")) is not int
                or body["revision"] != record["revision"]
            ):
                raise Conflict("This calibration changed. Refresh before continuing.")
            collection = restored(folder, record)
            if record["camera_serial"] != SITE["camera"]["serial"]:
                raise Conflict("The configured camera has changed. Start a new calibration.")
            if action == "accept":
                if record["status"] != "validated" or not record["validation"]:
                    raise ValueError("Complete fit and independent holdout verification before acceptance.")
                with authorized_write(h, actor, "accept"):
                    record.update(status="accepted", accepted_at=time.time(), accepted_by=actor["user"])
                    result = persist(folder, record, collection)
            elif record["status"] != "draft":
                raise Conflict("This version is frozen. Start a new calibration for new measurements.")
            elif action == "mark":
                with authorized_write(h, actor, "edit"):
                    collection.save(body["id"], body["u"], body["v"])
                    result = persist(folder, record, collection)
            else:
                # The device admission revision read here must hold until the measurements are published.
                capture_policy = read_admission(h.server.accounts, builtins_only=True)
                if not devices_enabled(capture_policy, "camera", "arm_A"):
                    raise Conflict("Enable the Onboard Computer, camera and Arm A to capture a calibration pose.")
                with exclusive(store / ".capture"):
                    size = sum(p.stat().st_size for p in store.rglob("*") if p.is_file())
                    if size + 6 * policy["max_upload_bytes"] > policy["workspace_storage_bytes"]:
                        raise ValueError("Calibration recordings have reached the configured storage limit.")
                    # Pose acquisition can outlast the caller's workspace grant. Stage both frames
                    # privately, then publish the raw measurements and revision under current authority.
                    with TemporaryDirectory(prefix=".capture-", dir=folder) as staging:
                        collection.folder = Path(staging)
                        def acquire_frame(destination):
                            check_grant(principal(h), actor, "edit")
                            if read_admission(h.server.accounts, builtins_only=True)["revision"] != capture_policy["revision"]:
                                raise Conflict("Device participation changed during calibration capture.")
                            snapshot(destination, root, getattr(h.server, "gateway_nodes", None),
                                     policy["max_upload_bytes"])

                        completed = False
                        try:
                            collection.capture(body["slot"], snapshot=acquire_frame)
                            completed = True
                        finally:
                            collection.folder = folder
                            with authorized_write(h, actor, "edit") as db:
                                policy = admission_snapshot(db)
                                if policy["revision"] != capture_policy["revision"]:
                                    raise Conflict("Device participation changed during calibration capture.")
                                # A disabled Arm B must not appear in recorded feedback.
                                if not policy["devices"]["arm_B"]:
                                    for feedback in Path(staging).glob("*/*/monitor-status.json"):
                                        feedback.write_bytes(capture_monitor(feedback.read_bytes(), policy))
                                # Retain authorized failed measurement attempts alongside successful ones.
                                for pose in Path(staging).iterdir():
                                    pose.rename(folder / pose.name)
                                if completed:
                                    result = persist(folder, record, collection)
        return h.json_reply(200, view(result))
    except GrantChanged as exc:
        return h.json_reply(403, {"error": str(exc)})
    except Conflict as exc:
        return h.json_reply(409, {"error": str(exc)})
    except PeerUnavailable as exc:
        return h.json_reply(503, {"error": str(exc)})
    except (ValueError, TypeError, KeyError, tarfile.TarError) as exc:
        return h.json_reply(400, {"error": str(exc)})
    except OSError:
        return h.json_reply(503, {"error": "Calibration storage is unavailable."})
