"""The simulated target of the example plug-in: one robot lifting one marked box per key.

Each key names one installation, drawn from ``streams("device", key)``. Its hidden explanation is one of
two, with an offset in millimetres:

- ``payload``: the box carries an off-centre mass. The fix is a grasp shift on this box, the same from
  both sides.
- ``tool``: the fingers close off the command in the gripper frame. The fix flips with the side and
  applies to every box on this robot.

Units: millimetres along the box marker axis. ``side`` is +1 for the original approach and -1 for the
opposite one. A lift commanded at ``command_mm`` is misaligned by
``payload_mm - command_mm + tool_mm * side``. The reading adds Gaussian noise, clipped at three standard
deviations and drawn from the stream the caller names, and is rounded to 1e-4 mm. A lift passes when its
reading is within ``LEVEL_MM`` of level. The reference box is uniform: on it only the tool offset acts.

Boundary: the improver reaches the installations only through :func:`execute`, which returns readings,
and uses the public task constants and :func:`check_params` and :func:`bin_of`. :func:`hidden_device`,
:func:`misalignment`, :class:`Device` and ``DIFFICULTY`` expose the hidden installations; the evaluator
module is the only user outside this module (``tests/test_rsi_plugins.py`` checks it).
"""

from dataclasses import dataclass

LEVEL_MM = 3.0
BINS = ("low", "level", "high")
EXPLANATIONS = ("payload", "tool")
# Offsets are uniform in offset_mm. The reading noise standard deviation is noise_mm. A share tool_share of
# installations have the tool explanation. With no offset, clipped noise stays inside LEVEL_MM, so under
# "none" no lift ever fails.
DIFFICULTY = {
    "none": {"offset_mm": (0.0, 0.0), "noise_mm": 0.8, "tool_share": 0.6},
    "default": {"offset_mm": (7.0, 11.0), "noise_mm": 0.8, "tool_share": 0.6},
    "hard": {"offset_mm": (5.0, 13.0), "noise_mm": 1.4, "tool_share": 0.6},
}


@dataclass(frozen=True)
class Device:
    explanation: str
    offset_mm: float


def check_params(params):
    """The difficulty named by ``params`` (default ``"default"``). Unknown values raise ValueError."""
    difficulty = (params or {}).get("difficulty", "default")
    if difficulty not in DIFFICULTY:
        raise ValueError(f"unknown difficulty {difficulty!r}; choose one of {', '.join(DIFFICULTY)}")
    return difficulty


def hidden_device(params, key, streams):
    """The hidden installation of ``key``. Evaluator side only."""
    preset = DIFFICULTY[check_params(params)]
    rng = streams("device", key)
    explanation = "tool" if rng.random() < preset["tool_share"] else "payload"
    low, high = preset["offset_mm"]
    return Device(explanation, rng.uniform(low, high))


def misalignment(device, side, command_mm, reference=False):
    """Noise-free misalignment of one lift, in millimetres. Evaluator side only."""
    payload = device.offset_mm if device.explanation == "payload" and not reference else 0.0
    tool = device.offset_mm if device.explanation == "tool" else 0.0
    return payload - command_mm + tool * side


def bin_of(reading_mm):
    if abs(reading_mm) <= LEVEL_MM:
        return "level"
    return "high" if reading_mm > 0.0 else "low"


def execute(params, key, streams, side, command_mm, draw, reference=False):
    """One lift on the installation of ``key``. ``draw`` is ``(purpose, *parts)``; the noise comes from
    ``streams(purpose, key, *parts)``. The packet holds the side, command, reading and bin, nothing hidden."""
    sd = DIFFICULTY[check_params(params)]["noise_mm"]
    noise = max(-3.0 * sd, min(3.0 * sd, streams(draw[0], key, *draw[1:]).gauss(0.0, sd)))
    reading = round(misalignment(hidden_device(params, key, streams), side, command_mm, reference) + noise, 4)
    return {"side": side, "command_mm": command_mm, "reading_mm": reading, "bin": bin_of(reading)}
