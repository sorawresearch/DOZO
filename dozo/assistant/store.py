"""Workspace settings, personal settings, provider keys, and model-catalog refresh.

Conversations are not stored here. See ``conversations``. This module owns:

* ``settings.sqlite3`` tables ``settings`` and ``spend`` under ``var/dozo/ra``.
  A settings row is ``(scope, workspace, account, body, revision, updated_at, updated_by)``.
  ``scope`` is ``"workspace"`` or ``"account"``. Workspace rows use ``account == ""``.
  ``body`` is a JSON object whose keys match the profile defaults exactly.
* ``keys.json``, mode ``0600``. Shape ``{workspace: {provider: {key, hint, updated_at, updated_by, catalog}}}``.
  ``hint`` is the last four characters when the key is longer than eight.
  ``catalog`` is ``{models: list[str], preselected: list[str], fetched_at, checked_at, error, request, failures}``.

``profile`` is re-exported from ``config`` so existing callers can use ``store.profile()``.
"""
from contextlib import closing, contextmanager
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time

from . import model_catalog
from .config import _bool, _choice, _int, home, profile, validate_text

THINKING = ("off", "low", "medium", "high")
PERMISSIONS = ("allow", "ask", "off")
_lock = threading.RLock()
_catalog_requests = {}


# ----- settings -----------------------------------------------------------------------------------

@contextmanager
def _db(root):
    """Open ``settings.sqlite3`` and create the settings and spend tables.

    Args:
        root: Research data root passed to ``config.home``.

    Yields:
        sqlite3.Connection: Row factory is the default tuple factory. The
        connection commits on clean exit from the ``with`` block because
        ``db`` is used as a context manager.

    Tables:
        ``settings(scope, workspace, account, body, revision, updated_at, updated_by)``
        primary key ``(scope, workspace, account)``.
        ``spend(workspace, account, day, usd)`` primary key
        ``(workspace, account, day)``. ``day`` is ``YYYY-MM-DD`` in UTC.
        ``usd`` is a float accumulated for that UTC day.
    """
    with closing(sqlite3.connect(home(root) / "settings.sqlite3", timeout=10)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS settings (
            scope TEXT NOT NULL, workspace TEXT NOT NULL, account TEXT NOT NULL,
            body TEXT NOT NULL, revision INTEGER NOT NULL, updated_at REAL NOT NULL, updated_by TEXT NOT NULL,
            PRIMARY KEY (scope, workspace, account))""")
        db.execute("""CREATE TABLE IF NOT EXISTS spend (
            workspace TEXT NOT NULL, account TEXT NOT NULL, day TEXT NOT NULL, usd REAL NOT NULL,
            PRIMARY KEY (workspace, account, day))""")
        yield db


def _model(value, label):
    """Validate one ``{provider, model}`` choice.

    Args:
        value (dict): Keys must be exactly ``provider`` and ``model``.
        label (str): Place name used in errors, ``"chat"`` or ``"window"``.

    Returns:
        dict: ``{"provider": str, "model": str}``. Local model ids are limited
        to 120 characters. Hosted ids use ``MODEL_ID_LIMIT`` (512).

    Raises:
        ValueError: Extra keys, an unknown provider, or an illegal model id.
    """
    if not isinstance(value, dict) or value.keys() != {"provider", "model"}:
        raise ValueError(f"Choose a provider and a model for {label}.")
    provider = _choice(value["provider"], profile()["providers"], "provider")
    limit = 120 if provider == "local" else model_catalog.MODEL_ID_LIMIT
    return {"provider": provider, "model": validate_text(value["model"], limit, "model ID")}


def _base_url(value):
    """Validate a local OpenAI-compatible base URL.

    Args:
        value (str): At most 300 characters. Must match
            ``http(s)://host[:port][/path]``.

    Returns:
        str: The URL with one trailing slash removed.

    Raises:
        ValueError: The text is illegal. The message includes the example
        ``http://127.0.0.1:8000/v1``.
    """
    value = validate_text(value, 300, "server URL")
    if not re.fullmatch(r"https?://[A-Za-z0-9.\-\[\]:]+(:[0-9]{1,5})?(/[^\s]*)?", value):
        raise ValueError("Enter the server's http or https URL, for example http://127.0.0.1:8000/v1.")
    return value.rstrip("/")


def validate(scope, body):
    """Return the complete settings object for one scope.

    The key set must equal the profile default for that scope. Unknown keys
    and missing keys are both refused. File-changing tools cannot be ``allow``.

    Args:
        scope (str): ``"workspace"`` or ``"account"``.
        body (dict): Candidate settings.

    Returns:
        dict: Workspace shape::

            {"providers": {id: {"enabled": bool, "base_url"?: str}},
             "enabled_models": {provider: list[str]},
             "tools": {name: "allow"|"ask"|"off"},
             "limits": {"max_steps": int, "spend_per_day_usd": int, "tasks_at_once": int},
             "instructions": str}

        Personal shape::

            {"models": {"chat"|"window": {"provider": str, "model": str}},
             "thinking": "off"|"low"|"medium"|"high",
             "max_output_tokens": int,  # 256..64000
             "page_context": {flag: bool},
             "launcher": {"visible": bool, "side": "left"|"right",
                          "selection": bool, "mark": "arm"|"antenna"},
             "retention_days": 30|180|0}

        ``max_steps`` is 1..200. ``spend_per_day_usd`` is 0..1000.
        ``tasks_at_once`` is 1..8.

    Raises:
        ValueError: The document is not the full settings object, a nested
        value is the wrong type, or a file tool is set to ``allow``.
    """
    defaults = profile()["workspace_defaults" if scope == "workspace" else "personal_defaults"]
    if not isinstance(body, dict) or body.keys() != defaults.keys():
        raise ValueError("Submit all settings for the selected scope.")
    s = body
    if scope == "workspace":
        providers = s["providers"]
        if not isinstance(providers, dict) or providers.keys() != defaults["providers"].keys():
            raise ValueError("Settings must name every provider.")
        out = {}
        for key, item in providers.items():
            if not isinstance(item, dict):
                raise ValueError("Invalid provider settings.")
            out[key] = {"enabled": _bool(item.get("enabled"), profile()["providers"][key]["label"])}
            if key == "local":
                out[key]["base_url"] = _base_url(item.get("base_url", ""))
            elif "base_url" in item:
                raise ValueError("Only the local provider accepts a workspace server URL.")
        enabled = s["enabled_models"]
        if not isinstance(enabled, dict) or enabled.keys() - (providers.keys() - {"local"}):
            raise ValueError("Choose hosted providers for enabled models.")
        for models in enabled.values():
            if not isinstance(models, list) or any(not isinstance(m, str) or not 0 < len(m) <= model_catalog.MODEL_ID_LIMIT for m in models):
                raise ValueError("Choose models from the provider list.")
        tools = s["tools"]
        if not isinstance(tools, dict) or tools.keys() != defaults["tools"].keys():
            raise ValueError("Settings must name every tool.")
        if any(tools.get(name) == "allow" for name in ("workspace_write_text", "workspace_manage_file")):
            raise ValueError("Workspace file changes require review. Choose Ask or Off.")
        limits = s["limits"]
        if not isinstance(limits, dict) or limits.keys() != defaults["limits"].keys():
            raise ValueError("Settings must name every limit.")
        return {
            "providers": out,
            "enabled_models": {p: sorted(set(ids)) for p, ids in enabled.items()},
            "tools": {k: _choice(v, PERMISSIONS, "permission for " + k) for k, v in tools.items()},
            "limits": {"max_steps": _int(limits["max_steps"], 1, 200, "Steps per task"),
                       "spend_per_day_usd": _int(limits["spend_per_day_usd"], 0, 1000, "Spend per day"),
                       "tasks_at_once": _int(limits["tasks_at_once"], 1, 8, "Tasks at once")},
            "instructions": validate_text(s["instructions"], 4000, "instruction", empty=True),
        }
    page, launcher = s["page_context"], s["launcher"]
    if not isinstance(page, dict) or page.keys() != defaults["page_context"].keys() \
            or not isinstance(launcher, dict) or launcher.keys() != defaults["launcher"].keys():
        raise ValueError("Settings must name every page context and launcher option.")
    models = s["models"]
    if not isinstance(models, dict) or models.keys() != defaults["models"].keys():
        raise ValueError("Choose a model for each place RA runs.")
    return {
        "models": {k: _model(v, k) for k, v in models.items()},
        "thinking": _choice(s["thinking"], THINKING, "thinking level"),
        "max_output_tokens": _int(s["max_output_tokens"], 256, 64000, "Longest answer"),
        "page_context": {k: _bool(v, k) for k, v in page.items()},
        "launcher": {"visible": _bool(launcher["visible"], "Launcher"),
                     "side": _choice(launcher["side"], ("left", "right"), "launcher side"),
                     "selection": _bool(launcher["selection"], "Ask about a selection"),
                     "mark": _choice(launcher["mark"], ("arm", "antenna"), "assistant figure")},
        "retention_days": _choice(s["retention_days"], (30, 180, 0), "retention"),
    }


def _row(db, scope, workspace, account):
    """Fetch one settings row.

    Args:
        db (sqlite3.Connection): Open settings database.
        scope (str): ``"workspace"`` or ``"account"``.
        workspace (str): Workspace id.
        account (str): Account id. Ignored for workspace scope; the query
            uses ``""`` so every member shares one workspace row.

    Returns:
        tuple | None: ``(body_json: str, revision: int, updated_at: float, updated_by: str)``
        or ``None`` when the scope has never been saved.
    """
    return db.execute("SELECT body, revision, updated_at, updated_by FROM settings WHERE scope=? AND workspace=? AND account=?",
                      (scope, workspace, account if scope == "account" else "")).fetchone()


def _view(scope, row):
    """Turn a database row into the settings object the API returns for one scope.

    Args:
        scope (str): ``"workspace"`` or ``"account"``.
        row: Value from ``_row``, or ``None`` to use profile defaults.

    Returns:
        dict: ``{"values": dict, "revision": int, "updated_at": float|None, "updated_by": str|None}``.
        A missing row has ``revision`` 0 and null timestamps. ``values`` has
        passed ``validate``, so new profile keys are filled from defaults.
    """
    defaults = profile()["workspace_defaults" if scope == "workspace" else "personal_defaults"]
    values = validate(scope, json.loads(row[0]) if row else defaults)
    return {"values": values, "revision": row[1] if row else 0, "updated_at": row[2] if row else None,
            "updated_by": row[3] if row else None}


def personal_settings(root, user, workspace):
    """Read one account's personal settings without catalogs or the Node probe.

    Args:
        root: Research data root.
        user (str): Account id.
        workspace (str): Workspace id.

    Returns:
        dict: The ``_view`` object for scope ``"account"``.
    """
    with _db(root) as db:
        return _view("account", _row(db, "account", workspace, user))


def settings(root, user, workspace):
    """Read both scopes for the settings screen and for turn admission.

    Args:
        root: Research data root.
        user (str): Account id. Selects the personal row.
        workspace (str): Workspace id. Selects both rows.

    Returns:
        dict: ``{"workspace": view, "personal": view}`` where each view is the
        object from ``_view``.
    """
    with _db(root) as db:
        team = _view("workspace", _row(db, "workspace", workspace, user))
        mine = _view("account", _row(db, "account", workspace, user))
    return {"workspace": team, "personal": mine}


def save_batch(root, user, workspace, changes):
    """Save one or both scopes when each names the revision it read.

    The write takes the process settings lock and ``BEGIN IMMEDIATE``. A stale
    revision raises ``RuntimeError`` and leaves the previous row in place.
    Enabling models that are not in the current catalog is refused.

    Args:
        root: Research data root.
        user (str): Account id of the editor. Stored as ``updated_by``.
        workspace (str): Workspace id.
        changes (dict): Keys are a non-empty subset of ``"workspace"`` and
            ``"account"``. Each value is ``{"values": dict, "revision": int}``.
            ``values`` must be a complete settings object for that scope.

    Returns:
        dict: The same shape as ``settings`` after the commit. Each saved
        scope has ``revision`` equal to the submitted revision plus one.

    Raises:
        ValueError: The batch shape is wrong, validation fails, the local URL
        is not in ``worker.local_endpoints``, or a newly enabled model is not
        in the catalog.
        RuntimeError: ``revision`` is not the current integer revision.
    """
    if not isinstance(changes, dict) or not changes or changes.keys() - {"workspace", "account"}:
        raise ValueError("Choose personal or workspace settings.")
    with _lock, _db(root) as db:
        db.execute("BEGIN IMMEDIATE")
        catalogs = provider_catalogs(root, workspace)
        for scope in ("workspace", "account"):
            if scope not in changes:
                continue
            change = changes[scope]
            if not isinstance(change, dict) or change.keys() != {"values", "revision"}:
                raise ValueError("Each settings change requires values and its original revision.")
            row = _row(db, scope, workspace, user)
            body = change["values"]
            values = validate(scope, body)
            current = row[1] if row else 0
            if type(change["revision"]) is not int or change["revision"] != current:
                raise RuntimeError("These settings changed in another window. Reload them and try again.")
            if scope == "workspace":
                previous = _view(scope, row)["values"]["enabled_models"]
                if values["providers"]["local"]["enabled"]:
                    check_endpoint(values["providers"]["local"]["base_url"])
                for provider in previous.keys() | values["enabled_models"].keys():
                    ids = values["enabled_models"].get(provider)
                    if ids != previous.get(provider) and (ids is None or set(ids) - set(catalogs[provider]["models"])):
                        raise ValueError("The provider list changed. Reload and select available models.")
            else:
                team = _view("workspace", _row(db, "workspace", workspace, user))["values"]
                old_models = _view(scope, row)["values"]["models"]
                for place, choice in values["models"].items():
                    if choice != old_models[place]:
                        check_model(team, choice, catalogs)
            db.execute("""INSERT INTO settings VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(scope, workspace, account) DO UPDATE SET body=excluded.body, revision=excluded.revision,
                updated_at=excluded.updated_at, updated_by=excluded.updated_by""",
                       (scope, workspace, user if scope == "account" else "", json.dumps(values), current + 1, time.time(), user))
    return settings(root, user, workspace)


def check_endpoint(url):
    """Accept only a local base URL listed in the deployment profile.

    Args:
        url (str): Candidate, already normalized by ``_base_url`` when it came
            from ``validate``.

    Returns:
        None.

    Raises:
        ValueError: ``url`` is not in ``profile()["worker"]["local_endpoints"]``.
    """
    if url not in profile()["worker"]["local_endpoints"]:
        raise ValueError("Choose a local model endpoint allowed by the deployment profile.")


def record_spend(root, user, workspace, usd):
    """Add one priced reply to today's UTC spend for this account.

    Args:
        root: Research data root.
        user (str): Account id.
        workspace (str): Workspace id.
        usd (float): Dollars to add. ``0`` and other falsy values are ignored
            and do not create a row.

    Returns:
        None. The ``spend`` primary key is ``(workspace, account, day)`` with
        ``day`` equal to ``YYYY-MM-DD`` in UTC.
    """
    if not usd:
        return
    day = time.strftime("%Y-%m-%d", time.gmtime())
    with _db(root) as db:
        db.execute("""INSERT INTO spend VALUES (?, ?, ?, ?) ON CONFLICT(workspace, account, day)
            DO UPDATE SET usd = usd + excluded.usd""", (workspace, user, day, float(usd)))


def spent_today(root, user, workspace):
    """Return this account's accumulated USD for the current UTC day.

    Args:
        root: Research data root.
        user (str): Account id.
        workspace (str): Workspace id.

    Returns:
        float: Stored ``usd``, or ``0.0`` when no row exists. This is the
        number the gateway compares with ``limits.spend_per_day_usd``.
    """
    day = time.strftime("%Y-%m-%d", time.gmtime())
    with _db(root) as db:
        row = db.execute("SELECT usd FROM spend WHERE workspace=? AND account=? AND day=?", (workspace, user, day)).fetchone()
    return row[0] if row else 0.0


# ----- provider keys ------------------------------------------------------------------------------

def _keys_path(root):
    """Path of the secret file. It is not required to exist.

    Args:
        root: Research data root.

    Returns:
        pathlib.Path: ``home(root) / "keys.json"``.
    """
    return home(root) / "keys.json"


def _read_keys(root):
    """Read the secret file.

    Args:
        root: Research data root.

    Returns:
        dict: ``{workspace: {provider: entry}}``. An absent file returns ``{}``.
        An entry is ``{"key": str, "hint": str|None, "updated_at": float,
        "updated_by": str, "catalog": dict}``.
    """
    path = _keys_path(root)
    return json.loads(path.read_text()) if path.is_file() else {}


def key_status(root, workspace):
    """Describe keys without returning the secret.

    Args:
        root: Research data root.
        workspace (str): Workspace id.

    Returns:
        dict: One entry per profile provider id::

            {provider: {"set": bool, "hint": str|None,
                        "updated_at": float|None, "updated_by": str|None}}

        ``hint`` is the last four characters, and only when the stored key is
        longer than eight characters. Otherwise ``hint`` is ``None``.
    """
    stored = _read_keys(root).get(workspace, {})
    return {p: {"set": p in stored, "hint": stored[p]["hint"] if p in stored and len(stored[p]["key"]) > 8 else None,
                "updated_at": stored.get(p, {}).get("updated_at"), "updated_by": stored.get(p, {}).get("updated_by")}
            for p in profile()["providers"]}


def provider_catalogs(root, workspace):
    """Public model lists for the settings screen. Secrets are omitted.

    Args:
        root: Research data root.
        workspace (str): Workspace id.

    Returns:
        dict: ``{provider: {"label": str, "api": str, "base_url"?: str,
        "models": list[str], "preselected": list[str], "fetched_at": float|None,
        "checked_at": float|None, "error": str|None}}``. Local ``models`` come
        from the profile. Hosted ``models`` come from the last successful fetch.
    """
    records = _read_keys(root).get(workspace, {})
    result = {}
    for provider, spec in profile()["providers"].items():
        catalog = records.get(provider, {}).get("catalog", {})
        result[provider] = {"label": spec["label"], "api": spec["api"],
                            **({"base_url": spec["base_url"]} if "base_url" in spec else {}),
                            "models": spec["models"] if provider == "local" else catalog.get("models", []),
                            "preselected": catalog.get("preselected", []), "fetched_at": catalog.get("fetched_at"),
                            "checked_at": catalog.get("checked_at"), "error": catalog.get("error")}
    return result


def check_model(team, choice, catalogs):
    """Require a personal model choice to be enabled for this workspace.

    Args:
        team (dict): Validated workspace settings (``values``, not the view).
        choice (dict): ``{"provider": str, "model": str}``.
        catalogs (dict): Return value of ``provider_catalogs``.

    Returns:
        None.

    Raises:
        ValueError: The provider is disabled, or a hosted model is missing
        from the fetched list or from ``enabled_models``. Local models skip
        the catalog membership check.
    """
    provider, model = choice["provider"], choice["model"]
    if not team["providers"][provider]["enabled"]:
        raise ValueError("This provider is turned off in the workspace. Choose another provider in Settings.")
    if provider != "local":
        catalog = catalogs[provider]
        enabled = team["enabled_models"].get(provider, catalog["preselected"])
        if model not in catalog["models"] or model not in enabled:
            raise ValueError("Choose a model enabled in the workspace's assistant settings.")


def _write_keys(root, stored):
    """Atomically replace ``keys.json`` with mode ``0600``.

    Args:
        root: Research data root.
        stored (dict): Full secret document. The previous file is replaced
            with ``os.replace`` of a sibling ``keys.tmp``.

    Returns:
        None.
    """
    path = _keys_path(root)
    temp = path.with_suffix(".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(stored, f)
    os.replace(temp, path)


def set_key(root, user, workspace, provider, key):
    """Set or clear one workspace provider key.

    A changed key drops the previous catalog. The same key keeps ``catalog``.
    ``None`` deletes the provider entry.

    Args:
        root: Research data root.
        user (str): Account id stored as ``updated_by``.
        workspace (str): Workspace id.
        provider (str): Provider id present in the profile, including ``local``.
        key (str | None): Secret, at most 400 characters, with no whitespace.
            ``None`` clears it.

    Returns:
        dict: ``key_status`` for the workspace after the write.

    Raises:
        ValueError: Unknown provider, or a key that fails ``validate_text``
        or contains whitespace.
    """
    _choice(provider, profile()["providers"], "provider")
    if key is not None:
        key = validate_text(key, 400, "key")
        if re.search(r"\s", key):
            raise ValueError("A key has no spaces or line breaks.")
    with _lock:
        stored = _read_keys(root)
        team = stored.setdefault(workspace, {})
        if key is None:
            team.pop(provider, None)
        else:
            old = team.get(provider, {})
            team[provider] = {**(old if old.get("key") == key else {"catalog": {}}), "key": key,
                              "hint": key[-4:] if len(key) > 8 else None, "updated_at": time.time(), "updated_by": user}
        _write_keys(root, stored)
    return key_status(root, workspace)


def _catalog_due(catalog):
    """Decide whether a stored catalog should be fetched again.

    Args:
        catalog (dict): The ``catalog`` object on a key entry. Uses
            ``checked_at`` (float Unix seconds or missing), ``error``, and
            ``failures`` (int).

    Returns:
        bool: True when ``checked_at`` is missing, or when now is past
        ``checked_at + delay``. ``delay`` is ``catalog_refresh_s`` (at least
        1 second). After an error it is also capped by
        ``catalog_retry_s * 2 ** (failures - 1)``, with the exponent clamped
        to 0..16.
    """
    checked = catalog.get("checked_at")
    if checked is None:
        return True
    config = profile()["worker"]
    delay = max(1, config["catalog_refresh_s"])
    if catalog.get("error"):
        failures = max(0, min(catalog.get("failures", 1) - 1, 16))
        delay = min(delay, max(1, config["catalog_retry_s"]) * 2 ** failures)
    return time.time() >= checked + delay


def _enabled_provider(root, workspace, provider):
    """Read whether the workspace currently enables one hosted provider.

    Args:
        root: Research data root.
        workspace (str): Workspace id.
        provider (str): Provider id that exists on the validated settings.

    Returns:
        bool: ``providers[provider].enabled``.
    """
    with _db(root) as db:
        team = _view("workspace", _row(db, "workspace", workspace, ""))["values"]
    return team["providers"][provider]["enabled"]


def refresh_catalog(root, workspace, provider, *, expected_key=None, scheduled=False):
    """Fetch one provider's model list and store it on the key entry.

    The HTTP call runs outside the settings lock. A second caller for the same
    in-flight request waits up to 30 seconds instead of issuing another fetch.
    ``local`` is not a hosted catalog.

    Args:
        root: Research data root.
        workspace (str): Workspace id.
        provider (str): Hosted provider id.
        expected_key (str | None): When set, the fetch is skipped unless the
            stored key is still exactly this string. Turn admission uses that
            so a replaced key does not publish a catalog for the old secret.
        scheduled (bool): When true, skip if a fetch is already running, the
            catalog is not due, or the provider is disabled. A manual refresh
            passes false and raises when no key is saved.

    Returns:
        None. On success ``catalog["models"]`` becomes ``list[str]`` from
        ``model_catalog.fetch``. On failure ``catalog["error"]`` is the
        ``CatalogError`` text and ``failures`` increments, capped at 17.

    Raises:
        ValueError: Manual refresh with no saved key, or an unknown provider.
        RuntimeError: A joined in-flight request is still running after 30 seconds.
    """
    _choice(provider, profile()["providers"].keys() - {"local"}, "hosted provider")
    with _lock:
        stored = _read_keys(root)
        entry = stored.get(workspace, {}).get(provider)
        if expected_key is not None and (not entry or entry["key"] != expected_key):
            return
        if not entry:
            if scheduled:
                return
            raise ValueError("Save a provider key before refreshing its models.")
        key = entry["key"]
        catalog = entry["catalog"]
        active = _catalog_requests.get(catalog.get("request"))
        if scheduled and (active or not _catalog_due(catalog) or not _enabled_provider(root, workspace, provider)):
            return
        if not active:
            request = secrets.token_hex(12)
            catalog["request"] = request
            _write_keys(root, stored)
            _catalog_requests[request] = threading.Event()
    if active:
        # A manual refresh can join a scheduled request for this exact credential.
        if not active.wait(30):
            raise RuntimeError("The model list request is still running. Reload settings shortly.")
        return
    try:
        try:
            models = model_catalog.fetch(provider, key, profile())
            error = None
        except model_catalog.CatalogError as exc:
            error = str(exc)
        with _lock:
            stored = _read_keys(root)
            entry = stored.get(workspace, {}).get(provider, {})
            catalog = entry.get("catalog", {})
            if catalog.get("request") != request:
                return
            catalog.pop("request")
            if scheduled and not _enabled_provider(root, workspace, provider):
                _write_keys(root, stored)
                return
            catalog.update(checked_at=time.time(), error=error)
            if error:
                catalog["failures"] = min(17, catalog.get("failures", 0) + 1)
            else:
                catalog.pop("failures", None)
                if "preselected" not in catalog:
                    choices = profile()["personal_defaults"]["models"].values()
                    catalog["preselected"] = sorted({c["model"] for c in choices if c["provider"] == provider} & set(models))
                catalog.update(models=models, fetched_at=catalog["checked_at"])
            _write_keys(root, stored)
    finally:
        with _lock:
            _catalog_requests.pop(request).set()


def refresh_due_catalogs(root, stop):
    """Refresh every due hosted catalog, one provider at a time.

    Args:
        root: Research data root.
        stop (threading.Event): Checked between providers. A set event returns
            before the next fetch. It does not cancel the fetch already running.

    Returns:
        None.
    """
    hosted = profile()["providers"].keys() - {"local"}
    with _lock:
        pending = [(workspace, provider) for workspace, records in _read_keys(root).items()
                   for provider, entry in records.items()
                   if provider in hosted and entry.get("key") and _catalog_due(entry["catalog"])]
    for workspace, provider in pending:
        if stop.is_set():
            return
        refresh_catalog(root, workspace, provider, scheduled=True)


def start_catalog_maintenance(root):
    """Start the single background refresher for this gateway process.

    The thread is named ``assistant-model-catalogs`` and is a daemon. It sleeps
    ``worker.catalog_scan_s`` seconds between scans (at least 1). One pass calls
    ``refresh_due_catalogs``. Disk and validation errors are logged and the
    loop continues.

    Args:
        root: Research data root.

    Returns:
        threading.Event: Set it to ask the loop to stop after the current wait
        or between providers.
    """
    from dozo.core.research_components import installed
    stop = threading.Event()
    if "assistant" not in installed(root):
        return stop

    def maintain():
        """Scan due catalogs until ``stop`` is set.

        Returns:
            None. ``OSError``, ``ValueError``, and ``sqlite3.Error`` are logged
            and the loop waits ``catalog_scan_s`` before the next pass.
        """
        while not stop.is_set():
            try:
                refresh_due_catalogs(root, stop)
            except (OSError, ValueError, sqlite3.Error):
                logging.warning("Assistant model catalog maintenance could not read or save its workspace state.")
            stop.wait(max(1, profile()["worker"]["catalog_scan_s"]))
    threading.Thread(target=maintain, name="assistant-model-catalogs", daemon=True).start()
    return stop


def turn_key(root, user, workspace, place, *, scripted=False):
    """Resolve the model, settings, and API key for one new turn.

    Args:
        root: Research data root.
        user (str): Account id.
        workspace (str): Workspace id.
        place (str): ``"chat"`` or ``"window"``. Selects
            ``personal.models[place]``, which is ``{"provider", "model"}``.
        scripted (bool): When true, a missing hosted key and a model that is
            not in the catalog are allowed. The faux worker uses this. The
            provider must still be enabled. Local endpoints are still checked.

    Returns:
        tuple[dict, dict, str | None]: ``(workspace_values, personal_values, key)``.
        ``key`` is ``None`` for a local provider or a scripted turn with no key.
        The key itself is not logged; the caller sends it only on the worker stdin.

    Raises:
        ValueError: The provider is off, the local URL is not allowed, a real
        turn has no key, or the model is not enabled.
    """
    with _lock:
        current = settings(root, user, workspace)
        team, personal = current["workspace"]["values"], current["personal"]["values"]
        model = personal["models"][place]
        provider = model["provider"]
        key = provider_key(root, workspace, provider)
        if not team["providers"][provider]["enabled"]:
            raise ValueError("This provider is turned off in the workspace.")
        if provider == "local":
            check_endpoint(team["providers"][provider]["base_url"])
        elif not scripted:
            if not key:
                raise ValueError(f"No {profile()['providers'][provider]['label']} key is set for this workspace. An editor adds it in Settings.")
            check_model(team, model, provider_catalogs(root, workspace))
        return team, personal, key


def provider_key(root, workspace, provider):
    """Return one stored secret, or ``None`` when that provider has no key.

    Args:
        root: Research data root.
        workspace (str): Workspace id.
        provider (str): Provider id.

    Returns:
        str | None: The ``key`` field. Callers must not put this value in a
        transcript, a log line, or a child process environment.
    """
    return _read_keys(root).get(workspace, {}).get(provider, {}).get("key")
