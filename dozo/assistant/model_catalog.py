"""Fetch the authenticated model directory for one hosted assistant provider.

The profile entry selects the wire format. ``catalog_format`` is
``"anthropic"``, ``"google"``, or ``"bearer"``. Redirects are refused so a
workspace API key is never sent to another host. Model ids longer than
``MODEL_ID_LIMIT`` (512) are rejected.
"""
import http.client
import json
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


MODEL_ID_LIMIT = 512


class CatalogError(ValueError):
    """Provider failure whose text is safe to show a workspace member.

    The message names the HTTP status or a generic read failure. It does not
    include the API key, the response body, or the request URL's query string.
    """


class _NoRedirect(HTTPRedirectHandler):
    """Drop redirects so an Authorization header cannot follow a 3xx.

    ``redirect_request`` returns ``None``. urllib then surfaces the redirect
    as ``HTTPError``, which ``_page`` turns into ``CatalogError``.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """Refuse every redirect.

        Args:
            req, fp, code, msg, headers, newurl: urllib redirect arguments.
                They are ignored.

        Returns:
            None. That tells urllib not to issue a second request.
        """
        return None


def _page(url, headers, timeout):
    """GET one JSON document and refuse a body larger than 16 MiB.

    Args:
        url (str): Absolute URL, including any query string.
        headers (dict[str, str]): Request headers. May contain an API key.
        timeout (float): Socket timeout in seconds. Must be positive.

    Returns:
        dict | list: ``json.loads`` of the body. Callers require a dict.

    Raises:
        CatalogError: HTTP status other than success, a body over 16 MiB,
        a transport error, or a body that is not JSON. The status code is
        the only response detail kept.
    """
    try:
        with build_opener(_NoRedirect()).open(Request(url, headers=headers), timeout=timeout) as response:
            raw = response.read(16 * 1024 * 1024 + 1)
        if len(raw) > 16 * 1024 * 1024:
            raise CatalogError("The provider model list was too large.")
        return json.loads(raw)
    except HTTPError as exc:
        exc.close()
        raise CatalogError(f"The model list request returned HTTP {exc.code}.") from None
    except CatalogError:
        raise
    except (OSError, URLError, http.client.HTTPException, ValueError):
        raise CatalogError("Could not read the provider's model list.") from None


def fetch(provider, key, profile):
    """List model ids for one hosted provider, following at most 20 pages.

    Args:
        provider (str): Key in ``profile["providers"]``. ``"local"`` has no
            catalog URL and must not be passed here.
        key (str): Workspace API key. Sent as ``x-api-key`` (Anthropic),
            ``x-goog-api-key`` (Google), or ``Authorization: Bearer`` (everyone
            else). The key is not written into the exception text.
        profile (dict): Object returned by ``config.profile``. The provider
            entry must include ``models_url`` (str) and ``catalog_format``.

    Returns:
        list[str]: Sorted unique model ids. Google ids have a leading
        ``"models/"`` removed, and rows without ``generateContent`` in
        ``supportedGenerationMethods`` are skipped. Each id is printable,
        has no leading or trailing space, and its length is in ``1..512``.

    Raises:
        CatalogError: Unknown ``catalog_format``, an invalid page, a repeated
        or empty cursor, or a list that is still incomplete after 20 seconds
        or 20 pages.

    Example:
        An Anthropic page ``{"data": [{"id": "claude-sonnet-4-6"}], "has_more": false}``
        returns ``["claude-sonnet-4-6"]``. A Google page uses ``"models"`` and
        ``nextPageToken`` instead of ``"data"`` and ``last_id``.
    """
    spec = profile["providers"][provider]
    endpoint = spec["models_url"]
    catalog_format = spec.get("catalog_format")
    if catalog_format not in ("anthropic", "google", "bearer"):
        raise CatalogError("Unknown model catalog format.")
    params = {}
    headers = {"Accept": "application/json"}
    if catalog_format == "anthropic":
        headers.update({"x-api-key": key, "anthropic-version": "2023-06-01"})
        params["limit"] = 1000
    elif catalog_format == "google":
        headers["x-goog-api-key"] = key
        params["pageSize"] = 1000
    else:
        headers["Authorization"] = "Bearer " + key

    models = set()
    cursors = set()
    deadline = time.monotonic() + 20
    for _ in range(20):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        data = _page(endpoint + ("?" + urlencode(params) if params else ""), headers, min(remaining, 10))
        field = "models" if catalog_format == "google" else "data"
        if not isinstance(data, dict) or not isinstance(data.get(field), list):
            raise CatalogError("The provider returned an invalid model list.")
        for item in data[field]:
            if not isinstance(item, dict):
                raise CatalogError("The provider returned an invalid model record.")
            if catalog_format == "google":
                methods = item.get("supportedGenerationMethods", [])
                if not isinstance(methods, list):
                    raise CatalogError("The provider returned invalid model capabilities.")
                if "generateContent" not in methods:
                    continue
                name = item.get("name")
                model = name.removeprefix("models/") if isinstance(name, str) else None
            else:
                model = item.get("id")
            if not isinstance(model, str) or not 0 < len(model) <= MODEL_ID_LIMIT or not model.isprintable() or model.strip() != model:
                raise CatalogError("The provider returned an invalid model ID.")
            models.add(model)
        if catalog_format == "google" and data.get("nextPageToken"):
            param, cursor = "pageToken", data["nextPageToken"]
        elif catalog_format == "anthropic" and data.get("has_more"):
            param, cursor = "after_id", data.get("last_id")
        else:
            return sorted(models)
        if not isinstance(cursor, str) or not cursor or cursor in cursors:
            break
        cursors.add(cursor)
        params[param] = cursor
    raise CatalogError("The provider model list could not be read completely.")
