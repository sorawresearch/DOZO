"""Provision or verify the shared identity used for read-only workcell snapshots."""

import argparse
import hmac
import os
import sys
from pathlib import Path
import re
import secrets
import shlex
import subprocess

# Private bytes only travel through SSH standard streams. The temporary file and
# atomic link keep simultaneous installers from replacing an existing identity.
REMOTE = """
import os, sys, tempfile
from pathlib import Path
folder = Path(sys.argv[2]) / "var/dozo/private"
key = folder / 'snapshot.key'
if key.is_symlink():
    raise SystemExit('Expected a private regular key file.')
if sys.argv[1] == 'install':
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    folder.chmod(0o700)
    with tempfile.NamedTemporaryFile(dir=folder) as temp:
        temp.write(sys.stdin.buffer.read(65))
        temp.flush()
        os.fsync(temp.fileno())
        try:
            os.link(temp.name, key)
        except FileExistsError:
            pass
if key.exists():
    if not key.is_file() or key.stat().st_mode & 0o077:
        raise SystemExit('The snapshot key must be private to the service account.')
    sys.stdout.buffer.write(key.read_bytes().strip())
"""


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--user", default=os.environ.get("DOZO_SSH_USER") or os.environ.get("USER", "dozo"))
    args.add_argument("--research-control", help="Existing OpenSSH control socket for the research host.")
    args.add_argument("--workcell-control", help="Existing OpenSSH control socket for the workcell.")
    args.add_argument("--verify-only", action="store_true")
    args.add_argument("--root", default="/opt/dozo/current", help="Installation root on both hosts")
    args.add_argument("--site-profile", type=Path, help="Private site profile from setup_site.py")
    opts = args.parse_args()
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", opts.user):
        args.error("Specify the remote Linux service account using --user.")
    if not Path(opts.root).is_absolute() or Path(opts.root) == Path("/") or ".." in Path(opts.root).parts:
        args.error("Specify the absolute remote installation directory.")
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root / "web"))
    from site_config import profile_path, read_site, require_workcell
    private_site = profile_path(opts.site_profile or root / "configs/project/site.local.json")
    if not private_site.is_file():
        args.error("Configure the two hosts using scripts/setup_site.py first.")
    profile = read_site(private_site)
    try:
        require_workcell(profile)
    except ValueError as error:
        args.error(str(error))
    nodes = profile["network"]

    def key(role, action, value=b""):
        socket = getattr(opts, role + "_control")
        ssh = ["ssh"] + (["-S", socket] if socket else [])
        command = shlex.join(["python3", "-c", REMOTE, action, opts.root])
        result = subprocess.run(
            [*ssh, opts.user + "@" + nodes[role]["host"], command],
            input=value,
            stdout=subprocess.PIPE,
            check=True,
        ).stdout
        if result and not re.fullmatch(b"[a-f0-9]{64}", result):
            raise SystemExit("Unexpected snapshot key format on " + role)
        return result

    values = {role: key(role, "read") for role in ("research", "workcell")}
    if all(values.values()) and not hmac.compare_digest(*values.values()):
        raise SystemExit("The two snapshot identities differ. Existing keys were preserved.")
    if opts.verify_only and not all(values.values()):
        raise SystemExit("The snapshot identity is missing on one or both hosts.")
    shared = next((value for value in values.values() if value), None) or secrets.token_hex(32).encode()
    for role, value in values.items():
        if not value and not hmac.compare_digest(key(role, "install", shared), shared):
            raise SystemExit("A concurrent installation changed the identity. Check both hosts.")
    print("Both hosts have the same private snapshot identity.")


if __name__ == "__main__":
    main()
