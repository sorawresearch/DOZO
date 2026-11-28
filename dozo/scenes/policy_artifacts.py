"""Cross-check native robot policy rollout data, pose measurements, score and decoded replay.

Runs on CPU in the pinned model environment. The supervisor can run on a host
Python without NumPy or SciPy. No simulator or model is loaded for validation.
"""

import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation


from .tasks import GraspYellowCube, configured_task
from .grasp_evidence import verify_interval


def verify(plan, report, trace, archive, replay, *, strict=True):
    model = plan["checkpoint"]
    steps = plan["settings"]["policy"]["steps"]
    frames = steps + 1
    width, height = plan["settings"]["image_size_px"]
    if len(trace) != steps or report["frames"] != frames:
        raise ValueError("Incomplete trajectory or missing terminal exposure.")
    if report["image_size_px"] != [width, height]:
        raise ValueError("Report camera size differs from the admitted scene.")
    with np.load(archive, allow_pickle=False) as data:
        if set(data.files) != {
            "rgb",
            "final_rgb",
            "predicted_action",
            "measured_action",
            "target_joints_rad",
        }:
            raise ValueError("Unexpected policy archive arrays.")
        if (
            data["rgb"].shape != (steps, height, width, 3)
            or data["rgb"].dtype != np.uint8
            or data["final_rgb"].dtype != np.uint8
            or data["final_rgb"].shape != (height, width, 3)
        ):
            raise ValueError("Invalid native camera archive.")
        rgb = data["rgb"]
        observed = np.stack([r["measured_action"] for r in trace])
        matched_inputs = 0
        for i, row in enumerate(trace):
            if (
                row["step"] != i
                or row["checkpoint_id"] != model["id"]
                or (model.get("robot_policy", {}).get("id", "openvla") == "openvla" and len(row.get("token_ids", [])) != 7)
                or not re.fullmatch(r"[a-f0-9]{64}", row["rgb_sha256"])
            ):
                raise ValueError("Missing frame/decoder evidence.")
            pixels = rgb[i]
            if row.get("pixels_sha256"):
                if hashlib.sha256(pixels.tobytes()).hexdigest() != row["pixels_sha256"]:
                    raise ValueError("The recorded RGB differs from the model input.")
                matched_inputs += 1
            elif strict:
                raise ValueError("Missing model input pixel digest.")
            else:
                # First releases recorded the transport PNG digest. Match it when
                # the local encoder reproduces the original lossless PNG bytes.
                encoded = BytesIO()
                Image.fromarray(pixels).save(encoded, format="PNG")
                if hashlib.sha256(encoded.getvalue()).hexdigest() != row["rgb_sha256"]:
                    raise ValueError(
                        "Cannot reproduce the legacy model input PNG digest with this encoder."
                    )
                matched_inputs += 1
        for array, field in (
            ("target_joints_rad", "target_joints_rad"),
            ("predicted_action", "action"),
            ("measured_action", "measured_action"),
        ):
            saved = data[array]
            width_action = 6 if field == "target_joints_rad" else 7
            if (
                saved.shape != (steps, width_action)
                or saved.dtype.kind != "f"
                or not np.isfinite(saved).all()
            ):
                raise ValueError("Invalid or non-finite " + array + " trajectory.")
            np.testing.assert_array_equal(saved, np.stack([r[field] for r in trace]))
        distinct = len(
            {
                hashlib.sha256(image.tobytes()).hexdigest()
                for image in [*rgb, data["final_rgb"]]
            }
        )
    before = np.array([r["tcp_before_world"] for r in trace])
    after = np.array([r["tcp_after_world"] for r in trace])
    displacement = after[:, :3, 3] - before[:, :3, 3]
    np.testing.assert_allclose(displacement, observed[:, :3], atol=1e-6)
    rotation = Rotation.from_matrix(
        after[:, :3, :3] @ before[:, :3, :3].transpose(0, 2, 1)
    ).as_rotvec()
    np.testing.assert_allclose(rotation, observed[:, 3:6], atol=1e-6)
    np.testing.assert_allclose(after[:-1], before[1:], atol=1e-6)
    offsets = after[:, :3, 3] - before[0, :3, 3]
    robot = next(o for o in plan["scene"]["objects"] if o["id"] == plan["robot_id"])
    up = Rotation.from_euler("xyz", robot["rotation_deg"], degrees=True).apply(
        [0, 0, 1]
    )
    left = np.cross(up, before[0, :3, 3] - robot["position_m"])
    norm = np.linalg.norm(left)
    excursions = np.linalg.norm(offsets, axis=1)
    metrics = {
        "tcp_path_length_m": np.linalg.norm(displacement, axis=1).sum(),
        "max_excursion_m": excursions.max(),
        "left_excursion_m": max(0.0, np.max(offsets @ (left / max(1e-8, norm)))),
        "return_error_m": excursions[-1],
        "mean_tracking_error_m": np.linalg.norm(
            np.array([r["action"] for r in trace])[:, :3] - displacement, axis=1
        ).mean(),
        "mean_inference_ms": np.mean([r["inference_ms"] for r in trace]),
    }
    for k, value in metrics.items():
        np.testing.assert_allclose(report["metrics"][k], value, rtol=1e-6, atol=1e-7)
    protocol = plan["settings"]["policy"]
    success = None
    if "task_id" in plan["settings"]:
        task = configured_task(plan["settings"])
        if (model.get("task_id") != task.id or model["instruction"] != task.instruction
                or report.get("task_id") != task.id or report.get("instruction") != task.instruction):
            raise ValueError("Rollout task differs from the admitted model or task.")
        if task is GraspYellowCube:
            window = None
            for row in trace:
                window = verify_interval(plan, row, window)
            hold = window.metrics()
            if any(report["metrics"][key] != value for key, value in hold.items()):
                raise ValueError("Grasp verdict differs from the native contact evidence.")
            success = hold["task_success"]
        else:
            success = task.score(metrics["left_excursion_m"], metrics["return_error_m"], norm > 1e-8, protocol)
    # Decode a pre-binding historical verdict according to its original recorded protocol.
    elif norm > 1e-8 and model["instruction"] == protocol["scored_instruction"]:
        success = bool(
            metrics["left_excursion_m"] >= protocol["left_excursion_min_m"]
            and metrics["return_error_m"] <= protocol["return_error_max_m"]
        )
    if (
        report["metrics"]["task_success"] is not success
        or report["metrics"]["policy_steps"] != steps
    ):
        raise ValueError("Task score or job metrics differ from the native trajectory.")
    meta = json.loads(
        subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-count_frames",
                "-show_entries",
                "stream=width,height,nb_read_frames,codec_name",
                "-of",
                "json",
                str(replay),
            ]
        )
    )["streams"][0]
    if meta["codec_name"] != "h264" or [
        meta["width"],
        meta["height"],
        int(meta["nb_read_frames"]),
    ] != [
        width,
        height,
        frames,
    ]:
        raise ValueError("Replay metadata disagrees with the native camera archive.")
    return {
        "closed_loop_decisions": steps,
        "distinct_native_images": distinct,
        "matched_model_inputs": matched_inputs,
        "replay": meta,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    folder = parser.parse_args().folder

    def read(name):
        return json.loads((folder / name).read_bytes())

    rows = [
        json.loads(line) for line in (folder / "trace.jsonl").read_bytes().splitlines()
    ]
    verify(
        read("plan.json"),
        read("report.json"),
        rows,
        folder / "rollout.npz",
        folder / "replay.mp4",
    )
