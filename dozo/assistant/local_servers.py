"""Detect the models, windows and effort levels of the local model servers the operator approved.

The deployment operator lists OpenAI-compatible servers in ``worker.local_endpoints`` of the assistant profile, for
example ``http://127.0.0.1:8000/v1`` (vLLM or SGLang), ``http://127.0.0.1:11434/v1`` (Ollama) and
``http://127.0.0.1:1234/v1`` (LM Studio). The caller passes those addresses; this module never probes another one.

Each endpoint is read as follows (verified against each server's documentation on 2026-12-09):

* Every server: ``GET {endpoint}/models`` gives the model ids (``{"data": [{"id": ...}]}``).
* Ollama (``GET {root}/api/tags`` answers ``{"models": [...]}``): a model's window is the ``context_length`` it is
  loaded with (``GET {root}/api/ps``), else the ``num_ctx`` line of its ``parameters`` (``POST {root}/api/show``),
  else unknown. The trained maximum in ``model_info`` is never used. String ``thinking.values`` that RA knows become
  the model's efforts and ``thinking.default`` its default; boolean-only thinking gives no effort control.
* LM Studio (``GET {root}/api/v1/models`` answers ``{"models": [...]}``): the first loaded instance's
  ``config.context_length``, else ``max_context_length``, else unknown. No efforts, because LM Studio does not document
  which ``reasoning_effort`` values its OpenAI endpoint accepts.
* Any other server: ids only.

``root`` is the endpoint without a trailing ``/v1``. A key saved for an endpoint travels to that endpoint only, as
``Authorization: Bearer <key>``, on every request including the native ``/api/...`` ones. Redirects are refused,
proxies are bypassed, bodies are capped at 4 MiB and each request times out after 1.5 seconds. Results are cached
for ``CACHE_S`` seconds per endpoint and key, so that the settings screen and turn admission do not hammer a server.
"""
from concurrent.futures import ThreadPoolExecutor
import copy
import hashlib
import http.client
from ipaddress import ip_address
import json
import re
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .registry import levels

CACHE_S = 15
TIMEOUT_S = 1.5
BODY_LIMIT = 4 * 1024 * 1024
MODEL_LIMIT = 200
SHOW_LIMIT = 50
ID_LIMIT = 160
# Endpoints probed at once by one scan, and Ollama /api/show requests at once for one endpoint.
_ENDPOINT_WORKERS = 16
_SHOW_WORKERS = 8
_NUM_CTX = re.compile(r"^\s*num_ctx\s+(\d{1,12})\s*$", re.MULTILINE)

_lock = threading.Lock()
# (endpoint, sha256 of the key or "") -> (monotonic time of the probe, result)
_cache = {}
# (endpoint, sha256 of the key or "") -> lock held while that pair is probed, so concurrent callers wait for one probe.
_probing = {}


class _Problem(Exception):
    """A probe failure whose text is safe to show: no response body, no key, no URL."""


class _NoRedirect(HTTPRedirectHandler):
    """Drop redirects so a local key cannot follow a 3xx to another address."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """Refuse every redirect.

        Args:
            req, fp, code, msg, headers, newurl: urllib redirect arguments. They are ignored.

        Returns:
            None. urllib then raises ``HTTPError`` with the 3xx status instead of issuing a second request.
        """
        return None


def require_key_transport(url, key):
    """Keep credentials off cleartext links outside this host."""
    if not key:
        return
    parts = urlsplit(url)
    if parts.scheme == "https" or parts.hostname == "localhost":
        return
    try:
        if ip_address(parts.hostname).is_loopback:
            return
    except ValueError:
        pass
    raise ValueError("Use HTTPS for a Local server with an API key outside the loopback interface.")


def _request(url, key, payload=None):
    """Send one request to a local server and parse its JSON answer.

    Args:
        url (str): Absolute http or https URL on the endpoint being probed.
        key (str | None): The key saved for that endpoint. Sent as ``Authorization: Bearer <key>`` when present.
        payload (dict | None): JSON body. ``None`` sends a GET, a dict sends a POST.

    Returns:
        Any: ``json.loads`` of the body. Callers check the shape.

    Raises:
        _Problem: A transport failure or timeout, an HTTP status other than success (a redirect included), a body
        over 4 MiB or a body that is not JSON. The text keeps at most the status code.

    Example:
        ``_request("http://127.0.0.1:11434/api/show", None, {"model": "qwen3:8b"})`` returns Ollama's model record.
    """
    headers = {"Accept": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    data = None
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    # ProxyHandler({}) keeps the request (and its key) off any proxy named in the environment.
    opener = build_opener(ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(Request(url, data=data, headers=headers), timeout=TIMEOUT_S) as response:
            raw = response.read(BODY_LIMIT + 1)
    except HTTPError as exc:
        exc.close()
        if 300 <= exc.code < 400:
            raise _Problem("The server answered with a redirect, which is not followed.") from None
        raise _Problem(f"The server returned HTTP {exc.code}.") from None
    except (OSError, http.client.HTTPException, ValueError):
        raise _Problem("Not reachable.") from None
    if len(raw) > BODY_LIMIT:
        raise _Problem("The server's answer was larger than 4 MiB.")
    try:
        return json.loads(raw)
    except (ValueError, RecursionError):
        raise _Problem("The server's answer was not JSON.") from None


def _try(url, key, payload=None):
    """Like :func:`_request`, but ``None`` on any failure; for the optional native endpoints."""
    try:
        return _request(url, key, payload)
    except _Problem:
        return None


def _listed(body, field):
    """``body[field]`` when ``body`` is an object holding a list there, else None."""
    return body[field] if isinstance(body, dict) and isinstance(body.get(field), list) else None


def _web_address(url):
    """Whether ``url`` is an http or https URL with a host, so that no other scheme (``file:``) is ever opened."""
    try:
        parts = urlsplit(url)
        return parts.scheme in ("http", "https") and bool(parts.hostname)
    except ValueError:
        return False


def _valid_id(value):
    """Whether ``value`` is a printable string of 1..160 characters without surrounding whitespace."""
    return isinstance(value, str) and 0 < len(value) <= ID_LIMIT and value.isprintable() and value.strip() == value


def _window(value):
    """A stated token count: a positive integer, else None."""
    return value if type(value) is int and value > 0 else None


def _model(model_id, window=None, efforts=(), default=None):
    """One model entry of a scan result; ``default`` is kept only when it is one of ``efforts``."""
    efforts = list(efforts)
    return {"id": model_id, "window": window, "efforts": efforts,
            "effort_default": default if default in efforts else None}


def _ollama_show(root, model_id, key):
    """Window and efforts that Ollama's ``/api/show`` states for one model.

    Args:
        root (str): Server root without ``/v1``, for example ``http://127.0.0.1:11434``.
        model_id (str): Model name as ``/v1/models`` lists it.
        key (str | None): The endpoint's key.

    Returns:
        tuple[int | None, list[str], str | None]: ``num_ctx`` from ``parameters`` (or None), the string
        ``thinking.values`` RA knows, lowest first, and ``thinking.default`` when it is one of them.

    Example:
        ``{"parameters": "num_ctx 8192", "thinking": {"values": ["high", "low"], "default": "low"}}`` gives
        ``(8192, ["low", "high"], "low")``. ``{"thinking": {"values": [false, true]}}`` gives ``(None, [], None)``.
    """
    shown = _try(root + "/api/show", key, {"model": model_id})
    if not isinstance(shown, dict):
        return None, [], None
    window = None
    if isinstance(shown.get("parameters"), str):
        match = _NUM_CTX.search(shown["parameters"])
        window = _window(int(match.group(1))) if match else None
    thinking = shown.get("thinking")
    values = thinking.get("values") if isinstance(thinking, dict) else None
    efforts = levels(values) if isinstance(values, list) else []
    default = thinking.get("default") if isinstance(thinking, dict) else None
    return window, efforts, default if default in efforts else None


def _ollama(root, ids, key):
    """Model entries for an Ollama server.

    Args:
        root (str): Server root without ``/v1``.
        ids (list[str]): Model ids from ``/v1/models``, at most ``MODEL_LIMIT``.
        key (str | None): The endpoint's key.

    Returns:
        list[dict]: One entry per id, in order. The loaded ``context_length`` from ``/api/ps`` applies to every id
        (it is one request); ``/api/show`` is asked for the first ``SHOW_LIMIT`` ids only, so later ones that are not
        loaded keep an unknown window and no efforts.
    """
    loaded = {}
    for item in _listed(_try(root + "/api/ps", key), "models") or []:
        if not isinstance(item, dict) or _window(item.get("context_length")) is None:
            continue
        for field in ("name", "model"):
            if isinstance(item.get(field), str):
                loaded.setdefault(item[field], item["context_length"])
    shown = {}
    asked = ids[:SHOW_LIMIT]
    if asked:
        with ThreadPoolExecutor(max_workers=min(_SHOW_WORKERS, len(asked))) as pool:
            shown = dict(zip(asked, pool.map(lambda model_id: _ollama_show(root, model_id, key), asked)))
    models = []
    for model_id in ids:
        configured, efforts, default = shown.get(model_id, (None, [], None))
        models.append(_model(model_id, loaded.get(model_id) or configured, efforts, default))
    return models


def _lmstudio(records, ids):
    """Model entries for an LM Studio server.

    Args:
        records (list): ``models`` from ``GET {root}/api/v1/models``. A record names its model in ``key`` or ``id``.
        ids (list[str]): Model ids from ``/v1/models``.

    Returns:
        list[dict]: One entry per id, in order, with the first loaded instance's ``config.context_length``, else
        ``max_context_length``, else None. Efforts are always empty.

    Example:
        ``{"key": "qwen2.5-7b-instruct", "max_context_length": 32768, "loaded_instances": [{"config":
        {"context_length": 16384}}]}`` gives ``window`` 16384.
    """
    by_id = {}
    for record in records:
        if isinstance(record, dict):
            for field in ("key", "id"):
                if isinstance(record.get(field), str):
                    by_id.setdefault(record[field], record)
    models = []
    for model_id in ids:
        record = by_id.get(model_id, {})
        instances = record.get("loaded_instances")
        first = instances[0] if isinstance(instances, list) and instances else None
        config = first.get("config") if isinstance(first, dict) else None
        served = _window(config.get("context_length")) if isinstance(config, dict) else None
        models.append(_model(model_id, served or _window(record.get("max_context_length"))))
    return models


def _probe(endpoint, key):
    """Probe one endpoint without the cache.

    Args:
        endpoint (str): An approved endpoint, for example ``http://127.0.0.1:11434/v1``.
        key (str | None): The key saved for that endpoint.

    Returns:
        dict: One scan entry, see :func:`scan`.
    """
    result = {"endpoint": endpoint, "kind": None, "running": False, "models": [], "error": None, "checked_at": 0.0}
    base = endpoint.rstrip("/") if isinstance(endpoint, str) else ""
    try:
        if not _web_address(base):
            raise _Problem("The address is not an http or https URL.")
        if key and not (key.isascii() and key.isprintable()):
            raise _Problem("The saved key cannot be sent in an HTTP header.")
        try:
            require_key_transport(base, key)
        except ValueError as error:
            raise _Problem(str(error)) from None
        data = _listed(_request(base + "/models", key), "data")
        if data is None:
            raise _Problem("The server did not return a model list.")
    except _Problem as problem:
        result["error"] = str(problem)
        result["checked_at"] = time.time()
        return result
    ids = []
    for item in data:
        model_id = item.get("id") if isinstance(item, dict) else None
        if _valid_id(model_id) and model_id not in ids:
            ids.append(model_id)
            if len(ids) == MODEL_LIMIT:
                break
    root = base.removesuffix("/v1")
    result["running"] = True
    if _listed(_try(root + "/api/tags", key), "models") is not None:
        result["kind"], result["models"] = "ollama", _ollama(root, ids, key)
    elif (records := _listed(_try(root + "/api/v1/models", key), "models")) is not None:
        result["kind"], result["models"] = "lmstudio", _lmstudio(records, ids)
    else:
        result["kind"], result["models"] = "openai", [_model(model_id) for model_id in ids]
    result["checked_at"] = time.time()
    return result


def _fingerprint(key):
    """The cache's name for a key: its sha256 hex digest, or ``""`` when there is none."""
    return hashlib.sha256(key.encode("utf-8", "surrogatepass")).hexdigest() if key else ""


def _cached(endpoint, key):
    """The cached result for one endpoint and key, probing first when it is missing or older than ``CACHE_S``.

    Args:
        endpoint (str): An approved endpoint.
        key (str | None): The key saved for it.

    Returns:
        dict: The cached scan entry itself. Callers copy it before handing it out.
    """
    name = (endpoint, _fingerprint(key))
    with _lock:
        gate = _probing.setdefault(name, threading.Lock())
    with gate:
        with _lock:
            hit = _cache.get(name)
            if hit is not None and time.monotonic() - hit[0] < CACHE_S:
                return hit[1]
        result = _probe(endpoint, key)
        with _lock:
            now = time.monotonic()
            for stale in [other for other, (at, _) in _cache.items() if now - at >= CACHE_S]:
                del _cache[stale]
            _cache[name] = (now, result)
        return result


def scan(endpoints, key_for):
    """Detect the models on each approved local endpoint, probing the endpoints in parallel.

    Args:
        endpoints (list[str]): Addresses from ``worker.local_endpoints``, for example
            ``["http://127.0.0.1:8000/v1", "http://127.0.0.1:11434/v1"]``. Nothing else is probed.
        key_for (Callable[[str], str | None]): Returns the workspace key saved for one endpoint, or None. It is called
            once per endpoint, in the caller's thread, and the key is sent only to that endpoint.

    Returns:
        list[dict]: One entry per endpoint, in the given order::

            {"endpoint": str,
             "kind": "ollama" | "lmstudio" | "openai" | None,   # None when not running
             "running": bool,                                   # /models answered with a valid list
             "models": [{"id": str, "window": int | None, "efforts": list[str], "effort_default": str | None}],
             "error": str | None,                               # e.g. "Not reachable.", "The server returned HTTP 401."
             "checked_at": float}                               # Unix time of the probe

        ``models`` keeps the server's order, without duplicates, at most 200. ``efforts`` are lowest first and
        ``effort_default`` is one of them or None. A result younger than ``CACHE_S`` seconds for the same endpoint
        and key is returned without a request. ``error`` never holds a response body or the key.

    Example:
        An Ollama server with ``qwen3:8b`` loaded at 32768 tokens gives ``{"endpoint": "http://127.0.0.1:11434/v1",
        "kind": "ollama", "running": True, "models": [{"id": "qwen3:8b", "window": 32768, "efforts": [],
        "effort_default": None}], "error": None, "checked_at": 1796860800.0}``.
    """
    pairs = [(endpoint, key_for(endpoint)) for endpoint in endpoints]
    if not pairs:
        return []
    with ThreadPoolExecutor(max_workers=min(_ENDPOINT_WORKERS, len(pairs))) as pool:
        results = list(pool.map(lambda pair: _cached(*pair), pairs))
    return copy.deepcopy(results)


def describe(endpoint, model, key):
    """The window and efforts of one model on one local endpoint.

    Args:
        endpoint (str): An approved endpoint.
        model (str): Model id as the endpoint's ``/models`` lists it.
        key (str | None): The key saved for that endpoint.

    Returns:
        dict | None: ``{"window": int | None, "efforts": list[str], "effort_default": str | None}`` from the cached
        scan of that endpoint (probed again when older than ``CACHE_S``), or None when the endpoint is not running
        or does not list the model.

    Example:
        ``describe("http://127.0.0.1:11434/v1", "gpt-oss:20b", None)`` may give ``{"window": None, "efforts":
        ["low", "medium", "high"], "effort_default": "medium"}``.
    """
    result = _cached(endpoint, key)
    if not result["running"]:
        return None
    entry = next((item for item in result["models"] if item["id"] == model), None)
    if entry is None:
        return None
    return {"window": entry["window"], "efforts": list(entry["efforts"]), "effort_default": entry["effort_default"]}


def clear_cache():
    """Forget every cached result, so that the next scan or describe probes again.

    Returns:
        None.
    """
    with _lock:
        _cache.clear()
        _probing.clear()
