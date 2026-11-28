"""Read scene evidence from a gateway using the operator's existing browser session."""

import json
from pathlib import Path
import re
import ssl
import time
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, HTTPSHandler, Request


class DirectResponse(HTTPRedirectHandler):
    """Evidence must come from the requested gateway endpoint."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def options(parser):
    parser.add_argument("--session-state", type=Path, help="Private Playwright storage state for this HTTPS host.")
    parser.add_argument("--ca-file", type=Path, help="Additional trusted lab root certificate (PEM).")


def evidence_reader(origin, session_state=None, ca_file=None):
    site = urlsplit(origin)
    if site.scheme not in ("http", "https") or not site.hostname or site.path not in ("", "/") or (
        site.username is not None or site.password is not None or site.query or site.fragment
    ):
        raise ValueError("Provide a workbench origin with no path or credentials.")
    cookie = None
    if session_state:
        if site.scheme != "https":
            raise ValueError("A saved session requires the HTTPS workbench origin.")
        matches = [c["value"] for c in json.loads(session_state.read_text())["cookies"]
                   if c.get("name") == "dozo_session" and c.get("domain") == site.hostname
                   and c.get("path") == "/" and c.get("secure") and c.get("httpOnly")
                   and (c.get("expires") == -1 or c.get("expires", 0) > time.time())]
        if len(matches) != 1 or not re.fullmatch(r"[\w-]+", matches[0], flags=re.ASCII):
            raise ValueError("Sign in at this HTTPS address and save a fresh private browser state.")
        cookie = "dozo_session=" + matches[0]
    trust = ssl.create_default_context()
    if ca_file:
        trust.load_verify_locations(cafile=str(ca_file))
    opener = build_opener(DirectResponse(), HTTPSHandler(context=trust))

    def read(path, timeout):
        if not path.startswith("/api/") or urlsplit(path).netloc:
            raise ValueError("Expected a relative workbench API path.")
        request = Request(origin.rstrip("/") + path)
        if cookie:
            request.add_unredirected_header("Cookie", cookie)
        with opener.open(request, timeout=timeout) as response:
            return response.read()

    return read
