"""Dataset services on the research host and integrity primitives shared with the station."""

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .store import DatasetStore

__all__ = ["DatasetStore"]


def __dir__():
    return sorted(set(globals()).union(__all__))


def __getattr__(name: str):
    # Importing a digest on the workcell must not start loading the research catalog.
    if name == "DatasetStore":
        from .store import DatasetStore
        return DatasetStore
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
