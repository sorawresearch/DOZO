"""Node.js version floor shared by release checks, installation, and the gateway.

The worker's Pi SDK requires at least ``PI_NODE_FLOOR``. A deployment may set
a higher ``worker.minimum_node_version`` in the assistant profile. The gateway
compares the full major.minor.patch triple, not the major alone.
"""
import json
from pathlib import Path
import re
import sys


# (major, minor, patch). The Pi SDKs require this minimum Node 22 release.
PI_NODE_FLOOR = (22, 19, 0)


def minimum_node(config):
    """Highest of the Pi floor and the profile's declared minimum.

    Args:
        config (dict): The profile's ``worker`` object. It must contain
            ``minimum_node_version`` as ``"major.minor.patch"``, for example
            ``"22.19.0"``.

    Returns:
        tuple[int, int, int]: Three non-negative integers. Each component is
        the max of ``PI_NODE_FLOOR`` and the parsed profile value.

    Raises:
        ValueError: ``minimum_node_version`` is missing or is not three
        dot-separated integers with no suffix.

    Example:
        ``minimum_node({"minimum_node_version": "22.19.0"})`` returns
        ``(22, 19, 0)``. A profile of ``"22.0.0"`` still returns
        ``(22, 19, 0)`` because the Pi floor is higher.
    """
    version = config.get("minimum_node_version")
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("Expected minimum_node_version in major.minor.patch format.")
    return max(PI_NODE_FLOOR, tuple(map(int, version.split("."))))


def node_supported(version, minimum):
    """Report whether one Node binary meets ``minimum``.

    Args:
        version (str | None): Output of ``node --version``, for example
            ``"v22.19.0"``. A leading ``v`` is optional. Pre-release suffixes
            fail the match and count as unsupported.
        minimum (tuple[int, int, int]): Inclusive floor from ``minimum_node``.

    Returns:
        bool: True only when ``version`` parses as three integers and the
        triple is greater than or equal to ``minimum``.
    """
    match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", version or "")
    return bool(match and tuple(map(int, match.groups())) >= minimum)


if __name__ == "__main__":
    # ``python -m dozo.assistant.node_version <assistant.json> <node --version>``
    # exits 0 when the binary meets the profile floor, else 1.
    worker = json.loads(Path(sys.argv[1]).read_bytes())["worker"]
    sys.exit(0 if node_supported(sys.argv[2], minimum_node(worker)) else 1)
