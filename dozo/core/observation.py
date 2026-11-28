"""A named RGB exposure and a public observation at one control step."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Frame:
    """One encoded RGB exposure. shape is the decoded (height,width,3), not byte count."""

    name: str
    data: bytes
    mime: str
    shape: tuple[int, int, int]


@dataclass(frozen=True)
class Observation:
    """Only state + images go to the model. terminal_reason belongs to the evaluator."""

    state: dict
    images: tuple[Frame, ...]
    terminal_reason: str | None = None
