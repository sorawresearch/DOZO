"""Hold the configured loopback port while the native MuJoCo viewer is idle."""
import os
from pathlib import Path
import select
import socket
import subprocess
import sys

from site_config import read_site, site


def main():
    credentials = os.environ.get("CREDENTIALS_DIRECTORY")
    profile = read_site(Path(credentials) / "site.json") if credentials else site()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", profile["network"]["studio_port"]))
        listener.listen()
        fd = listener.fileno()
        while True:
            select.select([listener], [], [])
            subprocess.run([sys.executable, "-u", Path(__file__).with_name("studio.py")],
                           env={**os.environ, "DOZO_STUDIO_SOCKET_FD": str(fd)}, pass_fds=(fd,), check=True)


if __name__ == "__main__":
    main()
