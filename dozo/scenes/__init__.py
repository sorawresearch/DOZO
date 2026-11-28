"""Content-addressed scenes and native assets for DOZO's simulation workbench."""

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .store import SceneStore

__all__ = ["SceneStore"]


def __dir__():
    return sorted(set(globals()).union(__all__))


def __getattr__(name: str):
    # The station reuses geometry and action definitions without installing the simulation store.
    if name == "SceneStore":
        from .store import SceneStore
        return SceneStore
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
