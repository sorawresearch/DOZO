"""Store each account's matrix columns in each workspace, over a workspace default set by its editors.

The Model Arena matrix shows one column per benchmark. Preferences live in
``var/dozo/arena/preferences.sqlite3``: ``matrix_preferences`` (an account's columns in a
workspace), ``matrix_defaults`` (the workspace default, shown as the lab default) and
``arena_model_scope`` (whether an account sees the full model list or the tracked one). The
shipped defaults come from ``configs/model_arena/matrix.json``. The module also turns the
workspace's own Hugging Face model imports and registered adapters into extra model rows.

``web/arena_api.py`` calls it for ``GET /api/arena`` and ``POST /api/arena/preferences`` and
when it saves or refreshes a leaderboard import. That handler supplies the signed-in account
and active workspace and requires editor access before a workspace default is changed.
"""
from contextlib import closing
from pathlib import Path
import json
import sqlite3

from dozo.data.integrity import digest_json
from dozo.core.paths import CONFIG_DIR


def allowed_columns(protocols, imports, lab_suites):
    """The column keys a matrix may show in the workspace.

    Args:
        protocols: Published benchmark protocols by key, each with ``suites``.
        imports: The workspace's imported leaderboards, each with an ``id``.
        lab_suites: Lab benchmark suites, each with an ``id``.

    Returns:
        set: Each protocol key (its primary summary), ``protocol/suite`` for every other suite,
        each leaderboard ID and ``lab:<suite id>`` for each lab suite. The primary suite is the
        protocol's ``primary_summary_suite``, else ``average`` when present, else the first.
    """
    columns = set(protocols)
    for key, protocol in protocols.items():
        suites = [s["id"] for s in protocol["suites"]]
        primary = protocol.get("primary_summary_suite") or ("average" if "average" in suites else next(iter(suites), None))
        columns.update(f"{key}/{suite}" for suite in suites if suite != primary)
    columns.update(board["id"] for board in imports)
    columns.update("lab:" + suite["id"] for suite in lab_suites)
    return columns


def _database(root):
    return Path(root) / "var/dozo/arena/preferences.sqlite3"


def _view(row, allowed, lab=None):
    """Combine a saved account row and workspace default into the response.

    ``row`` and ``lab`` are ``(columns JSON or None, generation)`` rows or None. Saved columns
    outside ``allowed`` are dropped. ``revision`` covers both generations, the defaults
    and the allowed set, so a save against a stale view is refused.
    """
    configured = [k for k in json.loads((CONFIG_DIR / "model_arena/matrix.json").read_bytes())["default_benchmarks"] if k in allowed]
    custom = [k for k in json.loads(lab[0]) if k in allowed] if lab and lab[0] else []
    defaults = custom or configured
    saved = json.loads(row[0]) if row and row[0] is not None else None
    visible = [k for k in saved if k in allowed] if saved else []
    # A deleted import must disappear, including when it was the user's only column.
    return {"default_benchmarks": defaults, "visible_benchmarks": visible or defaults, "lab_default": bool(custom),
            "revision": digest_json([row[1] if row else 0, lab[1] if lab else 0, defaults, sorted(allowed)])}


def _row(db, user, workspace):
    """The account's ``(columns, generation)`` row in the workspace, or None."""
    return db.execute("SELECT columns, generation FROM matrix_preferences WHERE account=? AND workspace=?",
                      (user, workspace)).fetchone()


def _lab(db, workspace):
    """The workspace default ``(columns, generation)`` row, or None before any was saved."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='matrix_defaults'").fetchone():
        return None
    return db.execute("SELECT columns, generation FROM matrix_defaults WHERE workspace=?", (workspace,)).fetchone()


def preferences(root, user, workspace, allowed):
    """Read the account's matrix view in the workspace without creating the database.

    Args:
        root: The installation root.
        user: The signed-in account.
        workspace: The active workspace.
        allowed: The set from ``allowed_columns``.

    Returns:
        dict: ``default_benchmarks`` (the workspace default when set, else the shipped default),
        ``visible_benchmarks`` (the account's columns, or the defaults when none are saved or
        none remain allowed), ``lab_default`` (whether a workspace default is set) and
        ``revision`` to send back with a change.
    """
    path = _database(root)
    if not path.is_file():
        return _view(None, allowed)
    with closing(sqlite3.connect(path)) as db:
        # A concurrent first writer may not yet have committed the table.
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='matrix_preferences'").fetchone():
            return _view(_row(db, user, workspace), allowed, _lab(db, workspace))
    return _view(None, allowed)


def save_preferences(root, user, workspace, allowed, body):
    """Save the account's own view, or with scope "workspace" the default every member starts from.

    Args:
        root: The installation root.
        user: The signed-in account.
        workspace: The active workspace.
        allowed: The set from ``allowed_columns``.
        body: ``{"visible_benchmarks": [...] or None, "scope": "account" or "workspace",
            "revision": str}``. None restores the defaults. The caller has already required
            editor access for the workspace scope.

    Returns:
        dict: The updated view, as from ``preferences``. Saving an unchanged value returns the
        current view without a new generation.

    Raises:
        ValueError: The scope is unknown, ``visible_benchmarks`` is missing, or the columns are
            empty, repeated or not allowed.
        RuntimeError: ``revision`` does not match the stored view; the gateway answers 409.
    """
    chosen = body.get("visible_benchmarks")
    lab = body.get("scope", "account") == "workspace"
    if body.get("scope", "account") not in ("account", "workspace") or "visible_benchmarks" not in body or (chosen is not None and (
        not isinstance(chosen, list) or not chosen or any(not isinstance(k, str) or k not in allowed for k in chosen)
        or len(set(chosen)) != len(chosen)
    )):
        raise ValueError("Select one or more distinct available columns, or restore the defaults.")
    path = _database(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=10)) as db, db:
        # Take the write lock before reading so the revision check and the write are atomic.
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS matrix_preferences (
            account TEXT NOT NULL, workspace TEXT NOT NULL, columns TEXT, generation INTEGER NOT NULL,
            PRIMARY KEY (account, workspace))""")
        db.execute("""CREATE TABLE IF NOT EXISTS matrix_defaults (
            workspace TEXT PRIMARY KEY, columns TEXT, generation INTEGER NOT NULL)""")
        row, default = _row(db, user, workspace), _lab(db, workspace)
        current = _view(row, allowed, default)
        if body.get("revision") != current["revision"]:
            raise RuntimeError("The matrix settings or available columns changed. Reload and try again.")
        value = json.dumps(chosen) if chosen is not None else None
        target = default if lab else row
        if (target[0] if target else None) == value:
            return current
        generation = (target[1] if target else 0) + 1
        if lab:
            db.execute("""INSERT INTO matrix_defaults VALUES (?, ?, ?)
                ON CONFLICT(workspace) DO UPDATE SET columns=excluded.columns,generation=excluded.generation""",
                       (workspace, value, generation))
            return _view(row, allowed, (value, generation))
        db.execute("""INSERT INTO matrix_preferences VALUES (?, ?, ?, ?)
            ON CONFLICT(account,workspace) DO UPDATE SET columns=excluded.columns,generation=excluded.generation""",
                   (user, workspace, value, generation))
        return _view((value, generation), allowed, default)


def full_list(root, user, workspace, value=None):
    """This preference is independent of column edits and belongs to the active account/workspace.

    Args:
        root: The installation root.
        user: The signed-in account.
        workspace: The active workspace.
        value: None to read; True to show every model or False to show the tracked models.

    Returns:
        bool: The stored or newly saved value; False when nothing was saved.

    Raises:
        ValueError: ``value`` is neither None nor a bool.
    """
    path = _database(root)
    if value is None and not path.is_file():
        return False
    if value is not None:
        if type(value) is not bool:
            raise ValueError("Choose a model list.")
        path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=10)) as db, db:
        if value is not None:
            db.execute("""CREATE TABLE IF NOT EXISTS arena_model_scope (account TEXT, workspace TEXT,
                full_list INTEGER NOT NULL, PRIMARY KEY(account,workspace))""")
            db.execute("""INSERT INTO arena_model_scope VALUES(?,?,?) ON CONFLICT(account,workspace)
                DO UPDATE SET full_list=excluded.full_list""", (user, workspace, value))
            return value
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='arena_model_scope'").fetchone():
            return False
        row = db.execute("SELECT full_list FROM arena_model_scope WHERE account=? AND workspace=?",
                         (user, workspace)).fetchone()
        return bool(row and row[0])


# The model family that groups rows from ``workspace_models`` in the matrix.
WORKSPACE_FAMILY = {"id": "workspace-registrations", "name": "Workspace models and algorithms",
                    "monogram": "WS", "color": "#A5B1FF", "hf_org": None}


def workspace_models(root, workspace, published):
    """Only immutable identities from the active workspace can supply a local ranking row.

    Args:
        root: The installation root.
        workspace: The active workspace.
        published: The published model rows; ``hf_repo`` links one to a Hugging Face repository.

    Returns:
        tuple: ``(rows, matched)``. ``rows`` adds one model per ready Hugging Face model import
        at its commit whose repository no published model names, and one per non-archived
        registered adapter version. Their IDs are ``local-`` plus a digest of the workspace and
        the identity, so they stay stable across reads. ``matched`` holds the IDs of published
        models the workspace imported or registered, which ``tracked_ids`` then includes.
    """
    from dozo.hub.imports import Imports, has_imports
    from dozo.integrations import catalog as adapters

    local, matched = {}, set()
    repos = {(m.get("hf_repo") or "").casefold(): m["id"] for m in published if m.get("hf_repo")}
    public_ids = {m["id"] for m in published}

    def add(identity, name, kind, revision, summary):
        key = "local-" + digest_json([workspace, *identity])
        local[key] = dict(id=key, name=name, family=WORKSPACE_FAMILY["id"], summary=summary,
                          workspace_registration=kind, registration_revision=revision,
                          params={"value": None, "source": None, "kind": "stated"},
                          memory=dict.fromkeys(("inference", "lora", "full", "int4")),
                          inputs=None, arms=None, released=None, license=None, open_weights=None)

    if has_imports(root, workspace):
        for item in Imports(root).list(workspace):
            if item["kind"] != "model" or item["state"] != "ready" or not item["commit"]:
                continue
            repo, commit = item["repository"], item["commit"]
            if repo.casefold() in repos:
                matched.add(repos[repo.casefold()])
            else:
                add(["hub", repo.casefold(), commit], repo + " · " + commit[:10], "Hugging Face model", commit,
                    "Imported model files from " + repo + " at commit " + commit + ".")
    if adapters.has_entries(root, workspace):
        with adapters.store(root) as db:
            for item in adapters.entries(db, workspace):
                if item["archived"]:
                    continue
                if item["id"] in public_ids:
                    matched.add(item["id"])
                kind = "Registered " + item["kind"]
                add(["adapter", item["id"], item["version"], item["digest"]], item["name"] + " · " + item["version"],
                    kind, item["version"], kind + " " + item["id"] + " · runtime " + item["runtime_release"] + ".")
    return list(local.values()), matched


def tracked_ids(models, checkpoints, matched):
    """The model IDs shown when the account picks the tracked list.

    Starts from the configured ``tracked_models``, ``matched``, the base models of checkpoints,
    foundation models and workspace registrations, adds the parents of those, then returns
    every model whose ID or parent is in that set.
    """
    config = json.loads((CONFIG_DIR / "model_arena/matrix.json").read_bytes())
    ids = set(config["tracked_models"]) | matched
    ids.update(c["base_model"] for c in checkpoints if c.get("base_model"))
    ids.update(m["id"] for m in models if m.get("foundation_id") or m.get("workspace_registration"))
    ids.update(m["parent_model"] for m in models if m["id"] in ids and m.get("parent_model"))
    return {m["id"] for m in models if m["id"] in ids or m.get("parent_model") in ids}
