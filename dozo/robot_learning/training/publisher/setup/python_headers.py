"""Install matching Ubuntu CPython headers inside a training venv when its compiler needs them."""
import argparse
from email.parser import Parser
import fcntl
import hashlib
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory


def ensure_headers(python: Path, cache_root: Path):
    """Reuse a full interpreter's headers or extract the exact distro development package."""
    python = Path(python)
    version, include = subprocess.check_output(
        [python, "-c", "import platform,sysconfig; print(platform.python_version()); print(sysconfig.get_path('include'))"],
        text=True).splitlines()
    major_minor = ".".join(version.split(".")[:2])
    installed = python.parent.parent / "include"
    if (Path(include) / "Python.h").is_file() or (installed / f"python{major_minor}/Python.h").is_file():
        return
    if not shutil.which("apt-get") or not shutil.which("dpkg-query"):
        raise ValueError(f"Use a CPython {version} interpreter with matching C headers or install its development package")

    package = f"libpython{major_minor}-dev"
    distro_version = subprocess.check_output(
        ["dpkg-query", "-W", "-f=${Version}", f"libpython{major_minor}-stdlib"], text=True).strip()
    if distro_version.split("-", 1)[0].split(":")[-1] != version:
        raise ValueError(f"Ubuntu's {package} version {distro_version} must match CPython {version}")

    # apt-cache reads authenticated release metadata; independently check the exact
    # downloaded .deb before exposing its headers to the CUDA extension compiler.
    spec = f"{package}={distro_version}"
    text = subprocess.check_output(["apt-cache", "show", spec], text=True)
    record = Parser().parsestr(text.split("\n\n", 1)[0])
    folder = Path(cache_root) / "debian" / f"python{major_minor}-dev" / distro_version
    folder.mkdir(parents=True, exist_ok=True)
    deb = folder / Path(record["Filename"]).name

    def verified(file):
        if not file.is_file():
            return False
        digest = hashlib.sha256()
        with file.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest() == record["SHA256"]

    with (folder / ".headers.lock").open("a") as lock, TemporaryDirectory(dir=folder) as temporary:
        fcntl.flock(lock, fcntl.LOCK_EX)
        staging = Path(temporary)
        if not verified(deb):
            subprocess.run(["apt-get", "download", spec], cwd=staging, check=True)
            candidate, = staging.glob("*.deb")
            if not verified(candidate):
                raise ValueError(f"The downloaded {spec} failed its published SHA-256 check")
            candidate.replace(deb)
        subprocess.run(["dpkg-deb", "-x", str(deb), str(staging / "unpacked")], check=True)
        shutil.copytree(staging / "unpacked/usr/include", installed, dirs_exist_ok=True)
    if not (installed / f"python{major_minor}/Python.h").is_file():
        raise ValueError(f"{spec} did not provide the expected CPython headers")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python", type=Path)
    parser.add_argument("cache", type=Path)
    args = parser.parse_args()
    ensure_headers(args.python, args.cache)
