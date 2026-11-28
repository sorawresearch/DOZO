"""Build and boot a disposable HTTPS research gateway using the active development Python."""
from contextlib import closing, contextmanager
import hashlib
from http.client import HTTPSConnection
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time

from urllib.parse import urlsplit

from research_release_health import verify_entry

REPO = Path(__file__).resolve().parents[1]


@contextmanager
def running_gateway(root, env, port, context):
    log_path = root.parent / "gateway.log"
    with log_path.open("ab") as log:
        process = subprocess.Popen([sys.executable, root / "deploy/preview_server.py", "--site-service", "research",
                                    "--root", root / "var/visualization/live", "--launch-root", root],
                                   cwd=root, env=env, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    with closing(HTTPSConnection("127.0.0.1", port, context=context, timeout=2)) as client:
                        client.request("GET", "/api/auth/session")
                        with client.getresponse() as response:
                            if response.status == 401:
                                break
                except (ConnectionRefusedError, TimeoutError):
                    pass
                time.sleep(0.15)
            else:
                raise RuntimeError("Gateway startup failed.\n" + log_path.read_text(errors="replace")[-3000:])
            yield
        finally:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def authenticate(origin, context, password=None, cookie=None):
    login = password is not None
    headers = {"Origin": origin.geturl(), "Content-Type": "application/json"}
    if cookie:
        headers["Cookie"] = cookie
    body = json.dumps({"user": "admin", "password": password}) if login else None
    with closing(HTTPSConnection(origin.hostname, origin.port, context=context, timeout=10)) as conn:
        conn.request("POST" if login else "GET", "/api/auth/" + ("login" if login else "session"), body, headers)
        with conn.getresponse() as response:
            if response.status != 200 or json.load(response).get("user") != "admin":
                raise RuntimeError(f"Administrator verification failed (HTTP {response.status}).")
            if login:
                token = SimpleCookie(response.getheader("Set-Cookie"))["dozo_session"]
                if not (token["secure"] and token["httponly"]):
                    raise RuntimeError("The gateway session requires a secure, HTTP-only cookie.")
                return token.OutputString(attrs=[])


def rehearse(directory):
    root = directory / "release"
    subprocess.run(["bash", REPO / "scripts/install_overlay.sh", "simulation", root], cwd=REPO, check=True)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    site = root / "configs/project/site.local.json"
    subprocess.run([sys.executable, REPO / "scripts/setup_site.py", "--research-port", str(port),
                    "--output", site], check=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith("DOZO_")}
    env.update(DOZO_ROOT=str(root), HOME=str(directory), PYTHONPATH=str(root / "runtime"))
    deploy = root / "deploy"
    digest = hashlib.sha256((root / "workbench/index.html").read_bytes()).hexdigest()
    release = hashlib.sha256((root / "workbench/bundle.json").read_bytes()).hexdigest()
    subprocess.run([sys.executable, deploy / "provision_gateway_tls.py", "--root", root, "--release", release],
                   env=env, check=True)
    account = [sys.executable, deploy / "accounts.py", "--root", root]
    subprocess.run([*account, "provision-admin", "admin"], env=env, check=True)
    password = secrets.token_urlsafe(36)
    # A detached process reads getpass from its private stdin instead of the operator's terminal.
    subprocess.run([*account, "set-password", "admin"], env=env, start_new_session=True, check=True,
                   input=(password + "\n") * 2, text=True, capture_output=True)
    context = ssl.create_default_context(cafile=root / "var/dozo/private/pki/authority/root.crt")
    origin = urlsplit(f"https://127.0.0.1:{port}")
    with running_gateway(root, env, port, context):
        verify_entry((origin.hostname, port), origin, context, digest)
        cookie = authenticate(origin, context, password=password)
    with running_gateway(root, env, port, context):
        authenticate(origin, context, cookie=cookie)
    print("PASS: sealed HTTPS page, HTTP redirect, anonymous session check, administrator login and session after restart.")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dozo-gateway-") as scratch:
        rehearse(Path(scratch).resolve())
