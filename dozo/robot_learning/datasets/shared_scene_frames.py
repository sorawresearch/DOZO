"""One parent's verified RGB selection, passed read-only to its local spawn workers."""
from contextlib import contextmanager
import errno
import hashlib
from multiprocessing.reduction import DupFd
import os
from tempfile import NamedTemporaryFile

from dozo.data.integrity import IntegrityError


def _receive(handle, episodes, manifest, size):
    return SharedSceneFrames(os.fdopen(handle.detach(), "rb"), episodes, manifest, size)


class SharedSceneFrames:
    def __init__(self, stream, episodes, manifest, size):
        self.stream = stream
        self.episodes = episodes
        self.manifest = manifest
        self.size = size

    def __reduce__(self):
        # Each spawn gets its own read-only descriptor for the same unlinked inode.
        return _receive, (DupFd(self.stream.fileno()), self.episodes, self.manifest, self.size)

    def read(self, filename, frame):
        from PIL import Image
        item = self.episodes[filename]
        offset, expected = item["frames"][frame]
        width, height = item["size"]
        data = os.pread(self.stream.fileno(), width * height * 3, offset)
        if hashlib.sha256(data).digest() != expected:
            raise ValueError("Shared RGB frame differs from its verified scene recording.")
        return Image.frombytes("RGB", (width, height), data)

    def close(self):
        self.stream.close()


@contextmanager
def prepare_shared_scene_frames(config, run, scratch, world_size):
    """A local supervisor finishes writing before handing descriptors to any worker."""
    from .scene_demonstrations import SceneDemonstrations
    shared = None
    if world_size > 1 and config.get("input") == "scene_demonstrations" and config.get("scene_frame_cache_bytes", 0) > 0:
        reader = SceneDemonstrations(config, run / "inputs")
        readonly = None
        try:
            # Unlink immediately. SIGKILL of the job cannot leave a named frame cache.
            with NamedTemporaryFile(dir=scratch, delete=False) as writer:
                try:
                    os.fchmod(writer.fileno(), 0o400)
                    readonly = open(writer.name, "rb")
                finally:
                    os.unlink(writer.name)
                episodes = reader.write_shared_training_frames(writer)
                if episodes:
                    shared = SharedSceneFrames(readonly, episodes, reader.expected_manifest, writer.tell())
        except (OSError, IntegrityError) as exc:
            shared = None
            # verified_copy can wrap an exhausted scratch spool in IntegrityError.
            failure = exc.__cause__ if isinstance(exc, IntegrityError) else exc
            if not isinstance(failure, OSError) or failure.errno not in (errno.ENOSPC, errno.EDQUOT, errno.EROFS, errno.EACCES):
                raise
        finally:
            reader.close()
            if readonly is not None and shared is None:
                readonly.close()
    try:
        yield shared
    finally:
        if shared is not None:
            shared.close()
