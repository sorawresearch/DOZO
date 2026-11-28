"""Upgrade plain HTTP bookmarks before the research gateway can process an application request."""

import re
import time
from urllib.parse import unquote_plus

from site_config import normalize_browser_origin

# HTTP/1 entry limits apply only to the redirect. TLS application routes keep their existing limits.
MAX_HEADER_BYTES = 32768
MAX_REQUEST_TARGET_BYTES = 8192
HEADER = re.compile(rb"([!#$%&'*+.^_`|~0-9a-zA-Z-]+):([^\x00-\x08\x0a-\x1f\x7f]*)")
SENSITIVE_HEADERS = {b"authorization", b"cookie", b"proxy-authorization", b"x-api-key",
                     b"x-dozo-snapshot-key", b"x-dozo-workcell-request"}
SENSITIVE_QUERY_KEYS = {"password", "passwd", "access_token", "refresh_token", "id_token", "token",
                        "api_key", "apikey", "client_secret"}


def _destination(head, approved_origins):
    lines = head.split(b"\r\n")
    request = lines[0].split(b" ")
    if len(request) != 3:
        return None
    method, target, version = request
    if method not in (b"GET", b"HEAD") or version not in (b"HTTP/1.0", b"HTTP/1.1"):
        return None
    if (len(target) > MAX_REQUEST_TARGET_BYTES or not target.startswith(b"/") or target.startswith(b"//")
            or not re.fullmatch(rb"[!-~]+", target) or b"#" in target or b"\\" in target
            or re.search(rb"%(?![0-9a-fA-F]{2})", target)):
        return None
    query = target.partition(b"?")[2]
    if any(unquote_plus(pair.partition(b"=")[0].decode("ascii")).lower() in SENSITIVE_QUERY_KEYS
           for pair in query.split(b"&")):
        return None

    host = None
    has_length = False
    for line in lines[1:]:
        match = HEADER.fullmatch(line)
        if not match:
            return None
        name = match[1].lower()
        if name in SENSITIVE_HEADERS or name in (b"expect", b"transfer-encoding", b"upgrade"):
            return None
        value = match[2].strip(b" \t")
        if name == b"host":
            if host is not None:
                return None
            host = value
        if name == b"content-length":
            if has_length or value != b"0":
                return None
            has_length = True
    if not host or b"/" in host:
        return None
    try:
        origin = normalize_browser_origin("https://" + host.decode("ascii"))
    except (UnicodeError, ValueError):
        return None
    if origin not in approved_origins:
        return None
    return origin.encode("ascii") + target


def redirect_plain_http(connection, approved_origins, deadline):
    """Handle exactly one header block under a wall-clock deadline. No request is logged or forwarded."""
    data = bytearray()
    destination = None
    while len(data) < MAX_HEADER_BYTES:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        connection.settimeout(remaining)
        chunk = connection.recv(min(4096, MAX_HEADER_BYTES - len(data)))
        if not chunk:
            return
        start = max(0, len(data) - 3)
        data.extend(chunk)
        boundary = data.find(b"\r\n\r\n", start)
        if boundary >= 0:
            # Additional bytes belong to a subsequent message; responses always close the connection.
            destination = _destination(bytes(data[:boundary]), approved_origins)
            break
    if destination is None:
        message = b"Use the approved HTTPS address for this request.\n"
        response = (b"HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\n"
                    + b"Content-Length: " + str(len(message)).encode("ascii") + b"\r\n")
        body = b"" if data.startswith(b"HEAD ") else message
    else:
        response = b"HTTP/1.1 308 Permanent Redirect\r\nLocation: " + destination + b"\r\nContent-Length: 0\r\n"
        body = b""
    connection.sendall(response + b"Cache-Control: no-store\r\nConnection: close\r\n\r\n" + body)
