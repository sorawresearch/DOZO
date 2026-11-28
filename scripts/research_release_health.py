"""Verify the workbench seal, TLS identity and HTTP upgrade on the same gateway socket."""
import argparse
from contextlib import closing
from functools import partial
import hashlib
import http.client
import json
import os
from pathlib import Path
import socket
import ssl
import sys
import threading
from urllib.parse import urlsplit


def probe_settings(root, node):
    from lab_tls import ingress
    from site_config import normalize_browser_origin

    profile, _ = ingress(root)
    origin = normalize_browser_origin(f"https://{node['host']}:{node['port']}")
    if profile["mode"] == "release_ca":
        ca = root / "var/dozo/private/pki/authority/root.crt"
    else:
        origin = profile.get("canonical_origin", origin)
        ca = os.environ.get("DOZO_TLS_CA_FILE") or None
    return urlsplit(origin), ssl.create_default_context(cafile=ca)


def verify_entry(address, origin, context, digest, acceptance=None):
    # The socket is local even when the browser name resolves through a different network.
    with socket.create_connection(address, timeout=5) as raw:
        with context.wrap_socket(raw, server_hostname=origin.hostname) as secure:
            connection = http.client.HTTPSConnection(origin.hostname, origin.port, context=context)
            connection.sock = secure
            connection.request("GET", "/workbench/", headers={"Host": origin.netloc})
            with connection.getresponse() as response:
                if acceptance is not None and response.headers.get("X-DOZO-Acceptance") != acceptance:
                    raise ValueError("The live gateway did not enter write-protected acceptance.")
                if response.status != 200 or hashlib.sha256(response.read()).hexdigest() != digest:
                    raise ValueError(f"The gateway failed its sealed HTTPS entry check (HTTP {response.status}).")

    # Use the approved browser authority, even when testing a forwarded port via loopback.
    # HTTP must respond without serving application data or relying on a redirect-following client.
    bookmark = "/workbench/?view=metrics"
    for method, path, status, locations in (("GET", bookmark, 308, [origin.geturl() + bookmark]),
                                           ("POST", "/workbench/", 400, [])):
        with closing(http.client.HTTPConnection(*address, timeout=5)) as plain:
            plain.request(method, path, headers={"Host": origin.netloc})
            with plain.getresponse() as response:
                if (response.status != status or response.headers.get_all("Location", []) != locations
                        or response.headers.get("Set-Cookie") is not None or (status == 308 and response.read(1))):
                    raise ValueError(f"The gateway failed its HTTP-to-HTTPS redirect check for {method} (HTTP {response.status}).")


def check(root, receipt):
    # Compile the managed Python source using the actual runtime, without publishing bytecode.
    files = receipt["files"]
    for name in files:
        if name.endswith(".py"):
            path = root / name
            compile(path.read_bytes(), str(path), "exec")
    seal = json.loads((root / "workbench/bundle.json").read_bytes())
    assets = {name.removeprefix("workbench/"): meta["sha256"] for name, meta in files.items()
              if name.startswith("workbench/") and name != "workbench/bundle.json"}
    if (seal.get("schema_version") != 1 or seal.get("inputs_sha256") != receipt["bundle_input_sha256"]
            or seal.get("files") != assets):
        raise ValueError("The installed workbench seal and release inventory describe different assets.")

    sys.path.insert(0, str(root / "deploy"))
    from accounts import Accounts
    from lab_tls import setup_listener
    from preview_server import Handler
    from site_config import read_site
    from workbench_http import WorkbenchHTTPServer

    node = read_site(root / "configs/project/site.json")["network"]["research"]
    origin, client = probe_settings(root, node)
    handler = partial(Handler, directory=str(root / "var/visualization/live"))
    with WorkbenchHTTPServer(("127.0.0.1", 0), handler) as gateway:
        if setup_listener(gateway, research_root=root) != "https":
            raise RuntimeError("The candidate research gateway did not configure TLS.")
        gateway.launch_root = root
        gateway.gateway_role = "research"
        gateway.operators = set()
        gateway.accounts = Accounts(root)
        thread = threading.Thread(target=gateway.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            verify_entry(gateway.server_address[:2], origin, client, assets["index.html"])
        finally:
            gateway.shutdown()
            thread.join()


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root", type=Path)
    cli.add_argument("receipt", type=Path)
    args = cli.parse_args()
    check(args.root.resolve(), json.loads(args.receipt.read_bytes()))
