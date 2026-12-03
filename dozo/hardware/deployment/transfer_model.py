"""Serve one registered physical handover's frozen policy over an authenticated SSH stdio session."""
import argparse
import base64
from contextlib import ExitStack, contextmanager, redirect_stdout
import hashlib
from io import BytesIO
import os
from pathlib import Path
import signal
import sys
import time


from dozo.hardware.deployment.transfer import MessageReader, check_package, profile, output
from dozo.core.paths import PACKAGE_ROOT
from dozo.scenes.worlds import WorldStore
from dozo.training import gpu_devices, numerical_cuda, vla_runs


def check_live_evidence(family, pkg):
    from dozo.hardware.deployment.transfer import check_current_measurement
    from dozo.hardware.deployment.station_protocol import current
    check_current_measurement(family, pkg)
    current(family, pkg)


def active_package(root, selector):
    if not isinstance(selector, dict) or "receiver_versions" not in selector:
        raise ValueError("The connected station did not report a handover protocol. Upgrade the station receiver to v2.")
    if set(selector) != {"family_id", "workspace", "package_sha256", "receiver_versions"}:
        raise ValueError("Identify one registered transfer package.")
    family = WorldStore(root, selector["workspace"]).get(selector["family_id"])
    pkg = next((entry["receipt"] for entry in family["events"] if entry["event"] == "handover" and
                entry["receipt"]["package_sha256"] == selector["package_sha256"]), None)
    check_package(pkg)
    check_live_evidence(family, pkg)
    versions = selector["receiver_versions"]
    if (not isinstance(versions, list) or any(type(v) is not int for v in versions)
            or versions != pkg["station_protocol"]["supported_handover_versions"]):
        raise ValueError("The connected station receiver differs from the pinned protocol report.")
    if pkg["limits"] != profile():
        raise ValueError("Review this handover again under the current physical limits.")
    return pkg


@contextmanager
def worker_watchdog(seconds):
    """The dedicated SSH worker must also release GPU/file leases if native inference hangs."""
    previous = signal.signal(signal.SIGALRM, signal.SIG_DFL)
    def renew():
        signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        renew()
        yield renew
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def session(root, inp, out, renew):
    from PIL import Image
    from dozo.scenes.policy_registry import pin
    from dozo.training.checkpoints import vla_guard
    from dozo.robot_learning.deployment.policy import load_policy
    # The controller session is opened by the on-site operator over the research host's SSH account.
    for path in (root / "deploy", PACKAGE_ROOT / "web"):
        if (path / "accounts.py").is_file():
            sys.path.insert(0, str(path))
            break
    from accounts import Accounts
    from hardware_registry import admission_snapshot, devices_enabled
    from dozo.hardware.deployment.transfer_registry import calibration, hardware_pair
    from resource_catalog import ResourceCatalog

    reader = MessageReader(inp)
    timeout = profile()["model_timeout_s"]
    pkg = active_package(root, reader.read(4096, time.monotonic() + timeout))
    accounts = Accounts(root)
    catalog = ResourceCatalog(root, accounts)

    worlds = WorldStore(root, pkg["workspace"])

    def active():
        check_live_evidence(worlds.get(pkg["family_id"]), pkg)
        arm, camera = hardware_pair(accounts, pkg["device_id"], pkg["capture_device_id"])
        if arm["observation"] != pkg["device_binding"]:
            raise ValueError("The physical arm was rebound.")
        with accounts.transaction(write=False) as db:
            if not devices_enabled(admission_snapshot(db), camera["observation"], arm["observation"]):
                raise PermissionError("The arm, camera or onboard computer is excluded.")
        for kind, key in (("scene-run", pkg["run_id"]), ("vla", pkg["checkpoint_id"])):
            grant = catalog.entry(kind, key)
            if ((grant is None and pkg["workspace"] != "legacy") or
                    (grant is not None and (grant["archived"] or grant["workspace"] != pkg["workspace"]))):
                raise PermissionError("This handover's evidence is unavailable in the original workspace.")
        current = calibration(root, pkg["calibration"]["id"], arm, pkg["calibration"])
        if current != pkg["calibration"]:
            raise ValueError("The selected workcell calibration changed.")

    active()
    folder = vla_runs.run_path(root, pkg["checkpoint_id"])
    renew()
    with ExitStack() as locks:
        card = locks.enter_context(vla_guard(folder))
        if card.get("trashed") or card.get("purged"):
            raise ValueError("Restore the selected checkpoint before executing a handover.")
        model = pin(root, pkg["checkpoint_id"], pkg["checkpoint_digest"])
        if (model["instruction"], model["task_id"], model["base_revision"]) != (
                pkg["instruction"], pkg["task_id"], pkg["base_revision"]):
            raise ValueError("The physical handover differs from the frozen model.")
        spec = model["robot_policy"]
        if pkg.get("robot_policy", spec if spec["id"] == "openvla" else None) != spec:
            raise ValueError("The physical handover policy differs from the registered checkpoint.")
        _, index = numerical_cuda.runtime()
        cards = gpu_devices.allocation(gpu_devices.inventory(refresh=True), [index], index, distributed=False)
        uid = cards[0]["uuid"]
        locks.enter_context(gpu_devices.reservation(root, [uid]))
        # This one-session SSH process sets the CUDA mask before importing the native model.
        os.environ["CUDA_VISIBLE_DEVICES"] = uid
        decide = load_policy({"robot_policy": spec}, folder, physical=True)
        output(out, {"ready": True, "package_sha256": pkg["package_sha256"]}, time.monotonic() + timeout)
        limit = pkg["limits"]["max_frame_bytes"]
        for step in range(pkg["limits"]["max_steps"]):
            renew()
            try:
                msg = reader.read(limit * 4 // 3 + 2048, time.monotonic() + timeout)
            except EOFError:
                return
            renew()
            if msg.keys() != {"step", "png", "image_sha256"} or type(msg["step"]) is not int or msg["step"] != step:
                raise ValueError("Unexpected policy exposure or step.")
            raw = base64.b64decode(msg["png"], validate=True)
            if len(raw) > limit or hashlib.sha256(raw).hexdigest() != msg["image_sha256"]:
                raise ValueError("The model exposure differs from the station pin.")
            active()
            with Image.open(BytesIO(raw)) as image:
                if image.format != "PNG" or image.mode != "RGB" or list(image.size) != pkg["camera_shape"][:2][::-1]:
                    raise ValueError("Expected one original rectified camera exposure.")
                started = time.monotonic()
                image.load()
                # Use the same complete field of view and raster size as the frozen sim policy.
                if list(image.size) != pkg["policy_image_size_px"]:
                    image = image.resize(tuple(pkg["policy_image_size_px"]), Image.Resampling.BILINEAR)
                reply = decide(image, pkg["instruction"])
            active()
            output(out, {"step": step, "image_sha256": msg["image_sha256"], "package_sha256": pkg["package_sha256"],
                         "proposal": reply["action"], **({"token_ids": reply["token_ids"]} if "token_ids" in reply else {}),
                         "inference_ms": (time.monotonic() - started) * 1000}, time.monotonic() + timeout)


@contextmanager
def protocol_stdout():
    # Libraries may write directly to fd 1 in C++. Keep logs off the lossless request/reply channel.
    sys.stdout.flush()
    fd = sys.stdout.fileno()
    with os.fdopen(os.dup(fd), "wb", buffering=0) as wire:
        try:
            os.dup2(sys.stderr.fileno(), fd)
            with redirect_stdout(sys.stderr):
                yield wire
        finally:
            os.dup2(wire.fileno(), fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    args = parser.parse_args()
    with protocol_stdout() as wire:
        try:
            # The outer bound includes checkpoint locks, weight loading and native GPU calls.
            cfg = profile()
            with worker_watchdog(cfg["model_timeout_s"] + cfg["control_timeout_s"]) as renew:
                session(args.root, sys.stdin.buffer, wire, renew)
        except Exception as exc:
            try:
                output(wire, {"error": str(exc)[:500]}, time.monotonic() + profile()["control_timeout_s"])
            except OSError:
                pass
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
