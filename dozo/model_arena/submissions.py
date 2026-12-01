"""Machine submissions are immutable proposals. Publication requires workspace review of archived evidence."""

import hashlib
import json
import re
import secrets
import time
from functools import lru_cache
from uuid import uuid4

from . import imports
from dozo.data.integrity import digest_json
from dozo.core import notifications
from dozo.core.paths import CONFIG_DIR

SHA = re.compile("[0-9a-f]{64}")
ID = re.compile("[a-f0-9]{32}")
MIMES = {"application/json", "application/pdf", "text/csv", "text/html", "text/plain"}


def _schema(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS arena_tokens (
          id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, workspace TEXT NOT NULL, owner TEXT NOT NULL,
          name TEXT NOT NULL, expires REAL NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS agent_artifacts (
          workspace TEXT NOT NULL, sha TEXT NOT NULL, mime TEXT NOT NULL, raw BLOB NOT NULL, PRIMARY KEY(workspace,sha));
        CREATE TABLE IF NOT EXISTS agent_submissions (
          id TEXT PRIMARY KEY, workspace TEXT NOT NULL, owner TEXT NOT NULL, token_id TEXT NOT NULL,
          request_key TEXT NOT NULL, digest TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL,
          state TEXT NOT NULL, created REAL NOT NULL, reviewed REAL, reviewer TEXT, note TEXT, board TEXT,
          UNIQUE(token_id,request_key), UNIQUE(workspace,digest));
    """)


def tokens(root, workspace, owner, *, admin=False):
    with imports._db(root) as db:
        _schema(db)
        return [
            dict(r)
            for r in db.execute(
                "SELECT id,owner,name,expires,revoked FROM arena_tokens WHERE workspace=? AND (? OR owner=?) ORDER BY expires DESC",
                (workspace, admin, owner),
            )
        ]


def issue(root, workspace, owner, name):
    name = imports._text(name, "credential label", 80)
    secret = "dozo_arena_" + secrets.token_urlsafe(32)
    key, expires = (
        uuid4().hex,
        time.time() + 3600 * imports.settings()["agent_token_hours"],
    )
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        db.execute(
            "DELETE FROM arena_tokens WHERE workspace=? AND (revoked OR expires<=?) AND NOT EXISTS (SELECT 1 FROM agent_submissions WHERE token_id=arena_tokens.id)",
            (workspace, time.time()),
        )
        if (
            db.execute(
                "SELECT count(*) FROM arena_tokens WHERE workspace=? AND revoked=0 AND expires>?",
                (workspace, time.time()),
            ).fetchone()[0]
            >= imports.settings()["agent_tokens_per_workspace"]
        ):
            raise ValueError("The workspace credential limit has been reached.")
        db.execute(
            "INSERT INTO arena_tokens VALUES(?,?,?,?,?,?,0)",
            (
                key,
                hashlib.sha256(secret.encode()).hexdigest(),
                workspace,
                owner,
                name,
                expires,
            ),
        )
    return {
        "id": key,
        "token": secret,
        "expires": expires,
        "workspace": workspace,
        "scope": "arena:submit",
    }


def revoke(root, workspace, actor, key, *, admin=False):
    with imports._db(root) as db:
        _schema(db)
        if not db.execute(
            "UPDATE arena_tokens SET revoked=1 WHERE id=? AND workspace=? AND (? OR owner=?)",
            (key, workspace, admin, actor),
        ).rowcount:
            raise KeyError(key)
    return {"revoked": True}


def identity(root, bearer):
    if not isinstance(bearer, str) or not re.fullmatch(
        r"Bearer dozo_arena_[A-Za-z0-9_-]{43}", bearer
    ):
        raise PermissionError("An active Arena submission credential is required.")
    with imports._db(root) as db:
        _schema(db)
        row = db.execute(
            "SELECT id,workspace,owner FROM arena_tokens WHERE digest=? AND revoked=0 AND expires>?",
            (hashlib.sha256(bearer[7:].encode()).hexdigest(), time.time()),
        ).fetchone()
    if not row:
        raise PermissionError("The Arena submission credential is unavailable.")
    return dict(row)


def _active(db, identity):
    if not db.execute(
        "SELECT 1 FROM arena_tokens WHERE id=? AND workspace=? AND owner=? AND revoked=0 AND expires>?",
        (identity["id"], identity["workspace"], identity["owner"], time.time()),
    ).fetchone():
        raise PermissionError("The Arena submission credential is unavailable.")


def store_artifact(root, identity, raw, mime):
    if (
        not raw
        or len(raw) > imports.settings()["agent_artifact_bytes"]
        or mime not in MIMES
    ):
        raise ValueError("Invalid artifact size or media type.")
    if mime == "application/pdf":
        if not raw.startswith(b"%PDF-"):
            raise ValueError("The artifact does not have a PDF header.")
    elif mime == "application/json":
        strict_json(raw)
    else:
        raw.decode("utf-8-sig")
    sha = hashlib.sha256(raw).hexdigest()
    w = identity["workspace"]
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        _active(db, identity)
        archived = db.execute(
            "SELECT mime FROM agent_artifacts WHERE workspace=? AND sha=?", (w, sha)
        ).fetchone()
        if archived and archived["mime"] != mime:
            raise RuntimeError(
                "Those bytes were already uploaded with another media type."
            )
        if not archived:
            n, size = db.execute(
                "SELECT count(*),coalesce(sum(length(raw)),0) FROM agent_artifacts WHERE workspace=?",
                (w,),
            ).fetchone()
            if (
                n >= imports.settings()["agent_artifacts_per_workspace"]
                or size + len(raw) > imports.settings()["snapshot_bytes_per_workspace"]
            ):
                raise ValueError("The workspace artifact quota has been reached.")
            db.execute(
                "INSERT INTO agent_artifacts VALUES(?,?,?,?)", (w, sha, mime, raw)
            )
    return {"sha256": sha, "bytes": len(raw), "media_type": mime}


def protocols():
    result = {}
    for suite in imports.settings()["external_suites"]:
        if not re.fullmatch(r"[a-z0-9-]+", suite):
            raise ValueError("Invalid external evaluation profile.")
        cfg = json.loads((CONFIG_DIR / "evaluation" / (suite + ".json")).read_bytes())
        if cfg.get("kind") != "simulation":
            raise ValueError(
                "This external-run evaluator requires simulation episode verdicts."
            )
        # Local installation paths do not define equivalent robot evaluation conditions.
        spec = {
            key: cfg[key]
            for key in (
                "suite",
                "label",
                "native_suite",
                "seed",
                "initial_states",
                "settle_steps",
                "max_steps",
                "camera_size",
            )
        }
        spec.update(
            tasks=[t["id"] for t in cfg["tasks"]],
            environment_revision=cfg["environment"]["source_commit"],
            metric="success_rate",
            unit="%",
            higher_is_better=True,
            aggregation="successes / all planned episodes",
        )
        result[suite] = {**spec, "protocol_sha256": digest_json(spec)}
    return result


@lru_cache(maxsize=1)
def submission_schema():
    return json.loads((CONFIG_DIR / "model_arena/submission.schema.json").read_bytes())


@lru_cache(maxsize=1)
def episode_schema():
    return json.loads((CONFIG_DIR / "model_arena/episode-evidence.schema.json").read_bytes())


def strict_json(raw):
    def unique(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("Duplicate JSON field: " + key[:80])
            value[key] = item
        return value

    def invalid(_):
        raise ValueError("Non-finite JSON number.")

    try:
        return json.loads(
            raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid
        )
    except (UnicodeError, RecursionError) as exc:
        raise ValueError("Invalid UTF-8 JSON.") from exc


def _result(body, raw, mime, catalog):
    from jsonschema import Draft202012Validator
    import math

    if not isinstance(body, dict) or type(body.get("schema_version")) is not int:
        raise ValueError("A v1 submission object is required.")
    if (
        next(Draft202012Validator(submission_schema()).iter_errors(body), None)
        is not None
    ):
        raise ValueError("The submission does not match the published v1 JSON Schema.")
    for k, v in body.items():
        if isinstance(v, str):
            imports._text(v, k, 2048)
    models = {m["id"]: m for m in catalog["models"]}
    if body["model_id"] not in models:
        raise ValueError("Unknown model_id. Use the protocol catalog.")
    model = models[body["model_id"]]["name"]
    if body["kind"] == "published_claim":
        protocol = catalog["protocols"].get(body["benchmark_id"], {})
        suite = next(
            (s for s in protocol.get("suites", []) if s["id"] == body["suite_id"]), None
        )
        if not suite:
            raise ValueError("Unknown benchmark or suite ID.")
        url = imports._url(body["source_url"])
        value = body["value"]
        unit = suite.get("metric_unit", "%")
        if (
            type(value) not in (int, float)
            or not math.isfinite(value)
            or (unit == "%" and not 0 <= value <= 100)
        ):
            raise ValueError(
                "The submitted value is outside the declared metric range."
            )
        cohort = [
            "paper",
            body["artifact_sha256"],
            url,
            body["benchmark_id"],
            body["suite_id"],
            body["protocol"],
        ]
        return dict(
            label=protocol["label"]
            + " "
            + suite["label"]
            + " · paper "
            + body["artifact_sha256"][:8],
            metric=suite["label"],
            unit=unit,
            protocol=body["protocol"],
            value=value,
            source_url=url,
            locator=body["locator"],
            cohort=cohort,
            model=model,
            checkpoint=body["checkpoint_revision"],
        )
    p = protocols().get(body["protocol_id"])
    if not p or p["protocol_sha256"] != body["protocol_sha256"]:
        raise ValueError("Unknown evaluation protocol revision.")
    if mime != "application/json":
        raise ValueError("External run evidence must be an episode JSON artifact.")
    evidence = strict_json(raw)
    if not Draft202012Validator(episode_schema()).is_valid(evidence):
        raise ValueError(
            "The episode evidence does not match its published v1 JSON Schema."
        )
    required = {
        "schema_version",
        "model_id",
        "checkpoint_revision",
        "checkpoint_sha256",
        "protocol_sha256",
        "evaluator_revision",
        "environment_revision",
        "episodes",
    }
    if (
        not isinstance(evidence, dict)
        or set(evidence) != required
        or type(evidence["schema_version"]) is not int
        or evidence["schema_version"] != 1
    ):
        raise ValueError("Invalid episode artifact fields.")
    for k in (
        "model_id",
        "checkpoint_revision",
        "checkpoint_sha256",
        "protocol_sha256",
        "evaluator_revision",
    ):
        if evidence[k] != body[k]:
            raise ValueError("The artifact disagrees on " + k + ".")
    if evidence["environment_revision"] != p["environment_revision"]:
        raise ValueError("The environment revision differs from the protocol.")
    expected = {(t, i) for t in p["tasks"] for i in p["initial_states"]}
    if not isinstance(evidence["episodes"], list) or len(evidence["episodes"]) != len(
        expected
    ):
        raise ValueError("Supply a terminal outcome for every planned trial.")
    seen, successes = set(), 0
    for e in evidence["episodes"]:
        if (
            not isinstance(e, dict)
            or set(e) != {"task", "initial_state", "seed", "outcome"}
            or not isinstance(e["task"], str)
            or type(e["initial_state"]) is not int
            or type(e["seed"]) is not int
        ):
            raise ValueError("Invalid episode identity.")
        key = (e["task"], e["initial_state"])
        if (
            key not in expected
            or key in seen
            or e["seed"] != p["seed"]
            or e["outcome"] not in ("success", "failure", "timeout")
        ):
            raise ValueError("The episode set or outcome differs from the protocol.")
        successes += e["outcome"] == "success"
        seen.add(key)
    cohort = ["external", body["protocol_sha256"], body["evaluator_revision"]]
    return dict(
        label=p["label"] + " · external " + body["evaluator_revision"][:8],
        metric="Success rate",
        unit="%",
        value=100 * successes / len(expected),
        successes=successes,
        episodes=len(expected),
        source_cells=task_cells(evidence["episodes"]),
        protocol=p["aggregation"],
        cohort=cohort,
        model=model,
        checkpoint=body["checkpoint_revision"],
    )


def task_cells(episodes):
    counts = {}
    for episode in episodes:
        wins, total = counts.get(episode["task"], (0, 0))
        counts[episode["task"]] = (wins + (episode["outcome"] == "success"), total + 1)
    return {task + " · successes / episodes": f"{wins}/{total}" for task, (wins, total) in counts.items()}


def _receipt(row):
    return {
        "id": row["id"],
        "state": row["state"],
        "created_at": row["created"],
        "created_by": row["owner"],
        "credential_id": row["token_id"],
        "submission": json.loads(row["request"]),
        "measurement": json.loads(row["result"]),
        "reviewed_at": row["reviewed"],
        "reviewer": row["reviewer"],
        "note": row["note"],
        "board_id": row["board"],
    }


def submit(root, identity, request_key, body, catalog):
    if not isinstance(request_key, str) or not re.fullmatch(
        "[A-Za-z0-9._:-]{1,100}", request_key
    ):
        raise ValueError(
            "Provide an Idempotency-Key (1–100 ASCII letters, digits, dots, colons, dashes or underscores)."
        )
    w = identity["workspace"]
    sha = body.get("artifact_sha256") if isinstance(body, dict) else None
    if not isinstance(sha, str) or not SHA.fullmatch(sha):
        raise ValueError("A SHA-256 artifact reference is required.")
    digest = digest_json(body)
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        _active(db, identity)
        old = db.execute(
            "SELECT * FROM agent_submissions WHERE token_id=? AND request_key=?",
            (identity["id"], request_key),
        ).fetchone()
        if old:
            if old["digest"] != digest:
                raise RuntimeError("Idempotency-Key already has different content.")
            return _receipt(old)
        old = db.execute(
            "SELECT * FROM agent_submissions WHERE workspace=? AND digest=?",
            (w, digest),
        ).fetchone()
        if old:
            if old["token_id"] != identity["id"]:
                raise RuntimeError(
                    "This evidence submission already exists in the workspace."
                )
            raise RuntimeError(
                "This content has already been submitted with another Idempotency-Key."
            )
        row = db.execute(
            "SELECT mime,raw FROM agent_artifacts WHERE workspace=? AND sha=?", (w, sha)
        ).fetchone()
        if not row or hashlib.sha256(row["raw"]).hexdigest() != sha:
            raise ValueError("A verified workspace artifact is required.")
        result = _result(body, row["raw"], row["mime"], catalog)
        if (
            db.execute(
                "SELECT count(*) FROM agent_submissions WHERE workspace=?", (w,)
            ).fetchone()[0]
            >= imports.settings()["agent_submissions_per_workspace"]
        ):
            raise ValueError("The workspace submission quota has been reached.")
        key = uuid4().hex
        db.execute(
            "INSERT INTO agent_submissions VALUES(?,?,?,?,?,?,?,?,'pending_review',?,NULL,NULL,NULL,NULL)",
            (
                key,
                w,
                identity["owner"],
                identity["id"],
                request_key,
                digest,
                json.dumps(body),
                json.dumps(result),
                time.time(),
            ),
        )
        created = _receipt(
            db.execute("SELECT * FROM agent_submissions WHERE id=?", (key,)).fetchone()
        )
    notifications.emit(
        root,
        "arena-review:" + key,
        "review",
        "accent",
        "Review requested · " + result["label"],
        f"{identity['owner']} submitted {result['model']} for review.",
        w,
        "?view=imports#arena",
        {"type": "arena-submission", "id": key},
    )
    return created


def receipt(root, workspace, key, token_id=None):
    with imports._db(root) as db:
        _schema(db)
        row = db.execute(
            "SELECT * FROM agent_submissions WHERE workspace=? AND id=? AND (? IS NULL OR token_id=?)",
            (workspace, key, token_id, token_id),
        ).fetchone()
        if not row:
            raise KeyError(key)
        return _receipt(row)


def list_receipts(root, workspace, before=None):
    limit = imports.settings()["agent_inbox_page_size"]
    with imports._db(root) as db:
        _schema(db)
        clause, args = "", [workspace]
        if before:
            previous = db.execute(
                "SELECT created FROM agent_submissions WHERE workspace=? AND id=?",
                (workspace, before),
            ).fetchone()
            if not previous:
                raise KeyError("Unknown inbox cursor.")
            clause = " AND (created,id)<(?,?)"
            args.extend([previous["created"], before])
        rows = list(
            db.execute(
                "SELECT * FROM agent_submissions WHERE workspace=?"
                + clause
                + " ORDER BY created DESC,id DESC LIMIT ?",
                (*args, limit + 1),
            )
        )
        return {
            "submissions": [_receipt(r) for r in rows[:limit]],
            "next_cursor": rows[limit - 1]["id"] if len(rows) > limit else None,
        }


def evidence(root, workspace, key):
    with imports._db(root) as db:
        _schema(db)
        row = db.execute(
            "SELECT request FROM agent_submissions WHERE workspace=? AND id=?",
            (workspace, key),
        ).fetchone()
        if not row:
            raise KeyError(key)
        sha = json.loads(row[0])["artifact_sha256"]
        item = db.execute(
            "SELECT raw FROM agent_artifacts WHERE workspace=? AND sha=?",
            (workspace, sha),
        ).fetchone()
        if not item or hashlib.sha256(item[0]).hexdigest() != sha:
            raise RuntimeError("The archived artifact failed verification.")
        return item[0]


def review(root, workspace, actor, body):
    if (
        set(body) != {"id", "decision", "note"}
        or body["decision"] not in ("accept", "reject")
        or not isinstance(body["id"], str)
    ):
        raise ValueError("Provide the submission ID, decision and review note.")
    note = imports._text(body["note"], "review note", 320)
    with imports._db(root) as db:
        _schema(db)
        db.execute("BEGIN IMMEDIATE")
        row = db.execute(
            "SELECT * FROM agent_submissions WHERE id=? AND workspace=?",
            (body["id"], workspace),
        ).fetchone()
        if not row:
            raise KeyError(body["id"])
        if row["state"] != "pending_review":
            raise RuntimeError("This submission was already reviewed.")
        state = "accepted" if body["decision"] == "accept" else "rejected"
        result = json.loads(row["result"])
        if state == "accepted":
            request = json.loads(row["request"])
            expected = request["artifact_sha256"]
            artifact = db.execute(
                "SELECT raw FROM agent_artifacts WHERE workspace=? AND sha=?",
                (workspace, expected),
            ).fetchone()
            if (
                digest_json(request) != row["digest"]
                or not artifact
                or hashlib.sha256(artifact[0]).hexdigest() != expected
            ):
                raise ValueError(
                    "The submitted record or its artifact failed verification."
                )
        board_id = (
            "import-" + digest_json(result["cohort"])[:32]
            if state == "accepted"
            else None
        )
        db.execute(
            "UPDATE agent_submissions SET state=?,reviewer=?,reviewed=?,note=?,board=? WHERE id=?",
            (state, actor, time.time(), note, board_id, row["id"]),
        )
        if board_id:
            _publish(db, workspace, board_id)
        return _receipt(
            db.execute(
                "SELECT * FROM agent_submissions WHERE id=?", (row["id"],)
            ).fetchone()
        )


def _publish(db, workspace, key):
    # Accepted receipts remain immutable. The column shows the latest accepted evidence for each exact checkpoint.
    receipts = [
        _receipt(r)
        for r in db.execute(
            "SELECT * FROM agent_submissions WHERE workspace=? AND board=? ORDER BY reviewed,id",
            (workspace, key),
        )
    ]
    previous = db.execute(
        "SELECT details FROM boards WHERE workspace=? AND id=?", (workspace, key)
    ).fetchone()
    if (
        not previous
        and db.execute(
            "SELECT count(*) FROM boards WHERE workspace=?", (workspace,)
        ).fetchone()[0]
        >= imports.settings()["boards_per_workspace"]
    ):
        raise ValueError("The workspace leaderboard quota has been reached.")
    latest = {}
    for r in receipts:
        body = r["submission"]
        m = r["measurement"]
        k = (
            body["model_id"],
            body["checkpoint_revision"],
            body.get("checkpoint_sha256"),
        )
        latest[k] = (r, m)
    rows = []
    for (model, rev, sha), (r, m) in latest.items():
        name = f"{m['model']} · {rev}" + (" · " + sha[:12] if sha else "")
        rows.append(dict(name=name, model=None, base_model=model, value=m["value"], receipt=r["id"],
                         **({"source_cells": m["source_cells"]} if m.get("source_cells") else {})))
    rows.sort(key=lambda r: (-r["value"], r["name"]))
    for n, item in enumerate(rows):
        item["rank"] = (
            n + 1
            if not n or rows[n - 1]["value"] != item["value"]
            else rows[n - 1]["rank"]
        )
    last = receipts[-1]
    m = last["measurement"]
    first = receipts[0]
    now = time.time()
    raw = json.dumps(receipts, sort_keys=True, ensure_ascii=False).encode()
    sha = hashlib.sha256(raw).hexdigest()
    board = dict(
        id=key,
        label=m["label"],
        metric=m["metric"],
        unit=m["unit"],
        protocol=m["protocol"],
        higher_is_better=True,
        rows=rows,
        unscored_names=[],
        mapping={},
        model_column="model",
        score_column="value",
        source_url=m.get("source_url") or "",
        kind="file",
        submission_kind=last["submission"]["kind"],
        source_columns_version=1 if all(r["submission"]["kind"] != "evaluation_run" or r["measurement"].get("source_cells") for r, _ in latest.values()) else 0,
        sha256=sha,
        revision=json.loads(previous[0])["revision"] + 1 if previous else 1,
        checked_at=now,
        updated_at=now,
        created_by=first["created_by"],
        last_error=None,
    )
    imports._archive(db, workspace, key, raw, sha, "application/json")
    db.execute(
        "INSERT INTO boards VALUES(?,?,?,?,?) ON CONFLICT(workspace,id) DO UPDATE SET details=excluded.details",
        (workspace, key, first["created_at"], json.dumps(board), "{}"),
    )
