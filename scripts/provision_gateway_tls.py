"""Provision a stable private lab root and a release-specific HTTPS chain inside a staged gateway."""
import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
from ipaddress import ip_address
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

# The installed script lives beside lab_tls. A source checkout keeps web handlers under web/.
if not (Path(__file__).parent / "lab_tls.py").exists():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "web"))
from lab_tls import ingress


def key_bytes(key):
    return key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                             serialization.NoEncryption())


def pem(cert):
    return cert.public_bytes(serialization.Encoding.PEM)


def issue(name, key, now, until, parent=None, signer=None, *, depth=None, hosts=()):
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    issuer_key = signer if signer is not None else key
    ca = depth is not None
    builder = (x509.CertificateBuilder().subject_name(subject)
               .issuer_name(parent.subject if parent else subject).public_key(key.public_key())
               .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=5))
               .not_valid_after(until).add_extension(x509.BasicConstraints(ca, depth), critical=True)
               .add_extension(x509.KeyUsage(not ca, False, False, False, False, ca, ca, False, False), critical=True)
               .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
               .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer_key.public_key()), critical=False))
    if hosts:
        sans = []
        for host in sorted(hosts):
            try:
                sans.append(x509.IPAddress(ip_address(host)))
            except ValueError:
                sans.append(x509.DNSName(host))
        builder = (builder.add_extension(x509.SubjectAlternativeName(sans), critical=False)
                   .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False))
    return builder.sign(issuer_key, hashes.SHA256())


def reusable_chain(pki, identity, renew_after):
    active = pki / "current"
    if not active.is_symlink() or active.resolve().parent != pki:
        return False
    chain = x509.load_pem_x509_certificates((active / "chain.pem").read_bytes())
    return (active / "release").read_text() == identity and chain[0].not_valid_after_utc > renew_after


def provision(root, release, *, check_only=False):
    if not re.fullmatch("[0-9a-f]{64}", release):
        raise ValueError("Expected the SHA-256 of the release receipt.")
    root = root.resolve()
    profile, origins = ingress(root)
    if profile["mode"] != "release_ca":
        return True
    now = datetime.now(timezone.utc)
    expiry = lambda kind: now + timedelta(days=profile[kind + "_validity_days"])
    pki = root / "var/dozo/private/pki"
    hosts = {urlsplit(origin).hostname for origin in origins}
    identity = hashlib.sha256((release + "|" + "|".join(sorted(hosts))).encode()).hexdigest()
    renew_after = now + timedelta(days=profile["renew_before_days"])
    if check_only:
        return reusable_chain(pki, identity, renew_after)
    pki.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (pki / "provision.lock").open("a") as lock, TemporaryDirectory(dir=pki) as work:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stage = Path(work)
        authority = pki / "authority"
        if not authority.exists():
            new = stage / "authority"
            new.mkdir(mode=0o700)
            root_key = ec.generate_private_key(ec.SECP256R1())
            cert = issue("DOZO laboratory root CA", root_key, now, expiry("root"), depth=1)
            (new / "root.key").write_bytes(key_bytes(root_key))
            (new / "root.key").chmod(0o600)
            (new / "root.crt").write_bytes(pem(cert))
            new.rename(authority)
        root_ca = x509.load_pem_x509_certificate((authority / "root.crt").read_bytes())
        root_key = serialization.load_pem_private_key((authority / "root.key").read_bytes(), password=None)
        if root_ca.public_key() != root_key.public_key() or root_ca.not_valid_after_utc < expiry("issuer"):
            raise ValueError("Existing lab root is mismatched or nearing expiry. Renew trust with the operators.")
        if reusable_chain(pki, identity, renew_after):
            return True
        issuer_key = ec.generate_private_key(ec.SECP256R1())
        issuer = issue("DOZO release " + release[:16], issuer_key, now, expiry("issuer"), root_ca, root_key, depth=0)
        server_key = ec.generate_private_key(ec.SECP256R1())
        leaf = issue("DOZO research gateway", server_key, now, expiry("server"), issuer, issuer_key, hosts=hosts)
        new = stage / "issued"
        new.mkdir(mode=0o700)
        (new / "server.key").write_bytes(key_bytes(server_key))
        (new / "server.key").chmod(0o600)
        (new / "chain.pem").write_bytes(pem(leaf) + pem(issuer))
        (new / "release").write_text(identity)
        destination = pki / ("issued-" + format(leaf.serial_number, "x"))
        new.rename(destination)
        replacement = stage / "current"
        replacement.symlink_to(destination.name)
        os.replace(replacement, pki / "current")
        return True


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--root", type=Path, required=True)
    cli.add_argument("--release", required=True)
    cli.add_argument("--check-only", action="store_true", help="Check whether the active chain can be reused without writing.")
    args = cli.parse_args()
    sys.exit(0 if provision(args.root, args.release, check_only=args.check_only) else 1)
