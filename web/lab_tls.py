"""Optional CA-validated HTTPS for a workbench listener and its fixed lab peers."""

from functools import lru_cache
import http.client
import json
from pathlib import Path
import os
import ssl
from urllib.parse import urlsplit

from site_config import site


def endpoint(role, nodes=None):
    node = (site()["network"] if nodes is None else nodes)[role]
    key = {"research": "DOZO_RESEARCH_ORIGIN", "workcell": "DOZO_WORKCELL_ORIGIN"}[role]
    override = os.environ.get(key)
    if not override:
        return urlsplit(f"http://{node['host']}:{node['port']}")
    parsed = urlsplit(override)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
        or not 0 < (parsed.port or 443) <= 65535
    ):
        raise ValueError(f"{key} must be an HTTPS origin with no path or credentials.")
    # HTTP Host convention omits default ports; bracket IPv6 literals in the authority component.
    host = "[" + parsed.hostname + "]" if ":" in parsed.hostname else parsed.hostname
    return urlsplit("https://" + host + (f":{parsed.port}" if parsed.port not in (None, 443) else ""))


def request_origin(handler):
    scheme = "https" if isinstance(handler.connection, ssl.SSLSocket) else "http"
    return scheme + "://" + handler.headers.get("Host", "")


@lru_cache(maxsize=4)
def _client_context(cafile):
    context = ssl.create_default_context()
    if cafile:
        context.load_verify_locations(cafile=cafile)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def peer_connection(role, nodes=None, timeout=30):
    url = endpoint(role, nodes)
    if url.scheme == "https":
        context = _client_context(os.environ.get("DOZO_TLS_CA_FILE"))
        return http.client.HTTPSConnection(url.hostname, url.port, timeout=timeout, context=context)
    return http.client.HTTPConnection(url.hostname, url.port, timeout=timeout)


def ingress(root):
    """Read the research gateway profile from the installation being activated."""
    profile = json.loads((Path(root) / "configs/project/ingress.json").read_text())
    if profile.get("mode") not in ("release_ca", "provided_tls"):
        raise ValueError("Choose release_ca or provided_tls for the research gateway.")
    keys = ("renew_before_days", "server_validity_days", "issuer_validity_days", "root_validity_days")
    if any(type(profile.get(k)) is not int for k in keys):
        raise ValueError("TLS validity settings must be whole days.")
    renew, server, issuer, ca = (profile[k] for k in keys)
    if not 0 < renew < server < issuer < ca <= 7300:
        raise ValueError("TLS settings must satisfy 0 < renewal < server < issuer < root <= 7300 days.")
    from site_config import normalize_browser_origin, profile_path
    node = json.loads(profile_path(Path(root) / "configs/project/site.json").read_text())["network"]["research"]
    origins = {normalize_browser_origin(value) for value in node.get("browser_origins", [])}
    node_origin = f"https://{node['host']}:{node['port']}"
    origins.update((node_origin, normalize_browser_origin(node_origin)))
    if any(urlsplit(origin).scheme != "https" for origin in origins):
        raise ValueError("Every approved production browser origin must use HTTPS.")
    if profile["mode"] == "provided_tls" and "canonical_origin" in profile:
        profile["canonical_origin"] = normalize_browser_origin(profile["canonical_origin"])
        if profile["canonical_origin"] not in origins:
            raise ValueError("The provided certificate's canonical_origin must be an approved HTTPS browser origin.")
    return profile, origins


def setup_listener(server, research_root=None):
    cert, key = os.environ.get("DOZO_TLS_CERT_FILE"), os.environ.get("DOZO_TLS_KEY_FILE")
    if research_root is not None:
        policy, origins = ingress(research_root)
        server.approved_tls_origins = frozenset(origins)
        if policy["mode"] == "release_ca":
            active = Path(research_root) / "var/dozo/private/pki/current"
            cert, key = active / "chain.pem", active / "server.key"
        elif "certificate_file" in policy or "private_key_file" in policy:
            # The service and release verifier must load the same externally renewed files.
            cert, key = policy.get("certificate_file"), policy.get("private_key_file")
            if not all(isinstance(value, str) and Path(value).is_absolute() for value in (cert, key)):
                raise ValueError("Set certificate_file and private_key_file together as absolute PEM paths.")
        elif not cert or not key:
            raise ValueError("The production gateway requires a TLS certificate and private key.")
    if bool(cert) != bool(key):
        raise ValueError("Set both DOZO_TLS_CERT_FILE and DOZO_TLS_KEY_FILE for HTTPS.")
    if cert:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(cert, key)
        if research_root is not None:
            # Keep the accept socket raw across listener rebinds. The bounded worker selects the protocol.
            if not hasattr(server, "research_tls_context"):
                raise TypeError("The research TLS gateway requires a WorkbenchHTTPServer.")
            server.research_tls_context = ctx
        else:
            server.socket = ctx.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
    return "https" if cert else "http"
