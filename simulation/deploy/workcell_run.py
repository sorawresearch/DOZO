"""Run the measured D455 workcell task on Isaac Sim and publish its observations.

``simulation/deploy/web_run.py`` starts this script on the Simulation Computer for the ``workcell``
simulation preset, with ``deploy/workcell`` on ``PYTHONPATH`` and the run folder as its argument. The
run fetches a D455 snapshot from the Onboard Computer over the lab TLS link, renders the measured
scene in Isaac Sim, lets the visual policy locate the block in the rendered image and in a second
D455 observation, and checks both against the measured tabletop. Progress and images go to
``var/visualization/live`` (``isaac-workcell.json``, ``isaac-<label>.jpg``) for the live view, and the
verdict to ``result.json`` in the run folder. Distances are meters in the D455 aligned-depth camera
frame unless a field name says ``_mm``. No arm moves: the result records ``arm_motion_tested`` false.
"""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
from contextlib import closing

from PIL import Image, ImageDraw
import numpy as np
from scene_geometry import read_cloud, table_frame
from verify_pair import check
from lab_tls import peer_connection
from hardware_registry import capture_monitor, devices_enabled, recording_admission

ROOT = Path(os.environ.get("DOZO_ROOT", "/opt/dozo/current"))
TOOLS = ROOT / "deploy/workcell"
PYTHON = ROOT / "runtime/.venv/bin/python"
PUBLIC = ROOT / "var/visualization/live"
# The members of a D455 snapshot archive; any other set is rejected as incomplete or unexpected.
FILES = {
    "cloud.ply",
    "cloud-rgb.jpg",
    "cloud-meta.json",
    "monitor-status.json",
    "capture.json",
}


def camera_policy():
    """Return the device recording admission, requiring the Onboard Computer and camera to be enabled.

    The returned policy carries a ``revision`` that ``capture`` compares before and after the snapshot.
    Raises ValueError with an operator message when either participant is disabled in Hardware.
    """
    policy = recording_admission(ROOT)
    if not devices_enabled(policy, "camera"):
        raise ValueError("Enable the Onboard Computer and camera to record workcell observations.")
    return policy


def capture(folder):
    """Fetch one D455 snapshot from the Onboard Computer and unpack it into ``folder``.

    The request authenticates with the private snapshot service key and reads at most 16 MiB. The
    archive must hold exactly ``FILES`` as regular files. ``monitor-status.json`` is rewritten by
    ``capture_monitor`` so it records only devices the admission policy lets this run keep. ``folder``
    must not exist yet. Raises ValueError for a non-200 reply, an oversized or incomplete archive, an
    unexpected member, or a device admission change during the fetch (the operator retries).
    """
    initial_policy = camera_policy()
    service_key = (ROOT / "var/dozo/private/snapshot.key").read_text().strip()
    with closing(peer_connection("workcell", timeout=18)) as conn:
        conn.request("GET", "/api/isaac-snapshot", headers={"X-Dozo-Snapshot-Key": service_key})
        with conn.getresponse() as response:
            if response.status != 200:
                raise ValueError(f"Workcell snapshot unavailable (HTTP {response.status}).")
            raw = response.read(16 * 1024 * 1024 + 1)
    if len(raw) > 16 * 1024 * 1024:
        raise ValueError("Snapshot exceeds size limit")
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        members = archive.getmembers()
        if len(members) != len(FILES) or {m.name for m in members} != FILES:
            raise ValueError("Incomplete D455 snapshot")
        # Re-read the admission after the network fetch: a device disabled meanwhile must not be recorded.
        policy = camera_policy()
        if policy["revision"] != initial_policy["revision"]:
            raise ValueError("Device participation changed while acquiring the snapshot. Retry the capture.")
        folder.mkdir()
        for member in members:
            if not member.isfile():
                raise ValueError("Unexpected entry in D455 snapshot")
            data = archive.extractfile(member).read()
            if member.name == "monitor-status.json":
                data = capture_monitor(data, policy)
            (folder / member.name).write_bytes(data)


def publish_file(source, name):
    """Copy ``source`` into the live visualization folder as ``name`` with an atomic rename."""
    temp = PUBLIC / (name + ".tmp")
    shutil.copyfile(source, temp)
    os.replace(temp, PUBLIC / name)


def localize(folder):
    """Run the visual policy (``observe.py --yellow``) on ``folder`` and store its answer in ``result.json``.

    Raises CalledProcessError on a nonzero exit and TimeoutExpired after 185 s.
    """
    with (folder / "result.json").open("w") as output:
        subprocess.run(
            [PYTHON, TOOLS / "observe.py", "--yellow", "--input", folder],
            stdout=output,
            check=True,
            timeout=185,
        )


def run(folder):
    """Execute the whole workcell task in a new private run ``folder`` and publish each phase.

    Phases: capture the D455 reference, render the measured scene in Isaac Sim (300 s limit), locate
    the block in the render and check it against the reference, require a confident tabletop plane
    (RMSE at most 4 mm, at least half the candidates as inliers) and a block top 5 mm to 120 mm above
    the table, draw the planned hover point 50 mm along the table normal, then capture and locate a
    second D455 observation. Every phase rewrites ``progress.json`` and its live copy. On any error
    the published state becomes ``failed`` with the message and the exception propagates, so the
    caller records the run as failed.
    """
    folder.mkdir(mode=0o700)
    status = {"run": folder.name, "state": "running", "images": []}

    def phase(name, **values):
        status.update(values, stage=name)
        path = folder / "progress.json"
        path.write_text(json.dumps(status, allow_nan=False))
        publish_file(path, "isaac-workcell.json")

    def image(source, label):
        publish_file(source, f"isaac-{label}.jpg")
        status["images"].append(label)

    try:
        phase("Capturing the D455 reference")
        ref, sim, real = (folder / key for key in ("reference", "sim", "real"))
        capture(ref)
        image(ref / "cloud-rgb.jpg", "reference")
        identity = dict(
            method="runtime",
            adapter_sha256=hashlib.sha256(
                (TOOLS / "observe.py").read_bytes()
            ).hexdigest(),
        )
        (folder / "experiment.json").write_text(json.dumps(identity))
        phase("Reconstructing the measured scene in Isaac Sim")
        subprocess.run(
            [ROOT / "bin/dozo-container", TOOLS / "render_workcell.py", folder],
            check=True,
            timeout=300,
        )
        image(sim / "cloud-rgb.jpg", "render")
        phase("The visual policy is locating the block in the Isaac image")
        localize(sim)
        measured = check(folder, "sim")
        points, colors, _ = read_cloud(ref / "cloud.ply")
        transform, plane = table_frame(points, colors)
        if plane["rmse_m"] > 0.004 or plane["inliers"] < 0.5 * plane["candidates"]:
            raise ValueError("Insufficient tabletop plane confidence")
        top = np.asarray(measured["sim_xyz_m"])
        height = transform[2, :3] @ top + transform[2, 3]
        if not 0.005 < height < 0.12:
            raise ValueError(
                "Selected surface is outside the tabletop object height range"
            )
        # Row 2 of the table frame is the table normal in camera coordinates; hover 50 mm above the top.
        hover = top + 0.05 * transform[2, :3]
        cam = json.loads((ref / "cloud-meta.json").read_text())[
            "aligned_depth_intrinsics"
        ]
        # Pinhole projection of the hover point into the rendered image, for the overlay only.
        u = cam["fx"] * hover[0] / hover[2] + cam["ppx"]
        v = cam["fy"] * hover[1] / hover[2] + cam["ppy"]
        with Image.open(sim / "cloud-rgb.jpg") as frame:
            draw = ImageDraw.Draw(frame)
            draw.line([tuple(measured["sim_pixel"]), (u, v)], fill="white", width=2)
            draw.ellipse((u - 5, v - 5, u + 5, v + 5), outline="cyan", width=2)
            frame.save(sim / "hover.jpg", quality=94)
        image(sim / "hover.jpg", "hover")
        phase("Capturing a second D455 observation")
        capture(real)
        image(real / "cloud-rgb.jpg", "real")
        phase("The visual policy is locating the block in the D455 image")
        localize(real)
        result = check(folder, "real")
        result.update(
            status="localization_verified",
            hover_camera_m=hover.tolist(),
            planned_clearance_mm=50,
            height_above_table_mm=height * 1000,
            table_fit_rmse_mm=plane["rmse_m"] * 1000,
            arm_motion_tested=False,
        )
        (folder / "result.json").write_text(
            json.dumps(result, indent=2, allow_nan=False)
        )
        phase("Localization verified", state="complete", result=result)
    except Exception as exc:
        phase("Run failed", state="failed", error=str(exc))
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    run(parser.parse_args().folder)
