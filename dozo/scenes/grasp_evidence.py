"""Score a supported cube using object height and bilateral contacts at every physics step."""

from collections import deque
import math

from dozo.simulation.grasp_settings import passed_grasp


def configure(settings, grasp, engine):
    """Use the same integration rate, phase durations and contact thresholds as the native grasp."""
    native = grasp[engine]
    settings.update(physics_hz=native["physics_hz"], fps=native["render_fps"], settle_steps=native["settle_steps"])
    frames = phase_frames(settings, grasp, engine)
    settings["demo_frames"] = sum(frames)
    settings["policy"]["steps"] = sum(frames)
    settings["policy"]["timeout_s"] = settings.get("grasp_policy_timeout_s", settings["policy"]["timeout_s"])
    if settings["physics_hz"] % settings["fps"]:
        raise ValueError("Grasp sampling requires an integral number of physics steps per image.")


def phase_frames(settings, grasp, engine):
    durations = [*grasp[engine]["phase_seconds"], grasp["motion"]["hold_seconds"]]
    # Round upward to ensure the nominal hold covers its full duration.
    return [max(1, math.ceil(seconds * settings["fps"])) for seconds in durations]


def sample_valid(sample):
    return (isinstance(sample, (tuple, list)) and len(sample) == 3
            and type(sample[0]) in (float, int) and math.isfinite(sample[0])
            and type(sample[1]) is int and 0 <= sample[1] <= 2 and type(sample[2]) is bool)


class HoldWindow:
    """A trailing physical-time window. Raw samples are world Z in metres, pad count, support contact."""

    def __init__(self, plan, initial):
        if not sample_valid(initial) or not initial[2]:
            raise ValueError("The selected cube must settle in contact with the support before starting.")
        self.initial = list(initial)
        self.hz = plan["settings"]["physics_hz"]
        self.interval_steps = self.hz // plan["settings"]["fps"]
        self.window = deque(maxlen=math.ceil(plan["grasp"]["motion"]["hold_seconds"] * self.hz))
        self.evaluation = plan["grasp"]["evaluation"]

    def extend(self, samples):
        if len(samples) != self.interval_steps or not all(sample_valid(sample) for sample in samples):
            raise ValueError("Missing or invalid native grasp evidence for this control interval.")
        self.window.extend(samples)

    def metrics(self):
        steps = len(self.window)
        if steps != self.window.maxlen:
            return {"task_success": None, "hold_steps": steps}
        minimum = 1000 * (min(s[0] for s in self.window) - self.initial[0])
        bilateral = sum(s[1] == 2 for s in self.window) / steps
        supports = sum(s[2] for s in self.window)
        return {"minimum_hold_lift_mm": minimum, "bilateral_hold_fraction": bilateral,
                "table_contact_steps": supports, "hold_steps": steps, "hold_seconds": steps / self.hz,
                "task_success": passed_grasp(self.evaluation, minimum, bilateral, supports)}


def verify_interval(plan, row, window):
    if row.get("target_id") != plan["target_id"]:
        raise ValueError("Grasp trace uses a different target instance.")
    if window is None:
        window = HoldWindow(plan, row["grasp_initial"])
    window.extend(row["grasp_samples"])
    z = row["state"]["body_centers_m"][plan["target_id"]][2]
    if not math.isclose(z, row["grasp_samples"][-1][0], abs_tol=1e-6):
        raise ValueError("Grasp contact sample differs from the measured final cube position.")
    return window


def verify_control(folder, plan, report):
    """Replay a scored run without a checkpoint: the open-jaw control or a method with a host decision."""
    import json
    from .tasks import GraspYellowCube

    method = plan.get("method")
    window = None
    count = 0
    with (folder / 'trace.jsonl').open() as stream:
        for count, line in enumerate(stream, 1):
            row = json.loads(line)
            if (row["frame"] != count - 1 or (method is None and (row["target_joints_rad"][-1] != plan["grasp"]["motion"]["open_jaw_rad"]
                    or row["action"][-1] != -1)) or row["episode"] != plan["settings"]["episodes"][0]["id"]):
                raise ValueError("The run did not execute its admitted sequence.")
            window = verify_interval(plan, row, window)
    if (count != plan['settings']['demo_frames'] or report['frames'] != count or window is None
            or report['task_id'] != GraspYellowCube.id or report['target_id'] != plan['target_id']
            or report['metrics'] != window.metrics()
            or (report.get('control') != 'open_jaw' if method is None else
                report.get('method') != {k: method[k] for k in ('id', 'digest')}
                or report.get('decision') != json.loads((folder / 'policy-exchange/0.json').read_bytes()))):
        raise ValueError("The report differs from its native measurements or host decision.")
