"""Bounded, on-demand raster tiles for the scene catalog. Originals remain available."""
import os
from tempfile import NamedTemporaryFile

from PIL import Image, ImageOps, features

from .assets import digest, locked, reserve_cache


def open_tile(store, source, *, poster=False):
    edge = store.limits["thumbnail_poster_edge" if poster else "thumbnail_tile_edge"]
    max_edge = 2048 if poster else 512
    if type(edge) is not int or not 1 <= edge <= max_edge:
        raise ValueError(f"The preview image edge must be between 1 and {max_edge} pixels.")
    codec, limit, quality = "PNG", None, None
    if poster:
        limit, quality = store.limits["thumbnail_poster_max_bytes"], store.limits["thumbnail_poster_quality"]
        if type(limit) is not int or limit < 1024 or type(quality) is not int or not 1 <= quality <= 100:
            raise ValueError("Poster limits require at least 1024 bytes and quality from 1 to 100.")
        if features.check("webp"):
            codec = "WEBP"
    stat = source.stat()
    if stat.st_size > store.limits["max_thumbnail_bytes"]:
        raise ValueError("Publisher thumbnail exceeds the thumbnail file budget.")
    revision = [str(source.relative_to(store.base)), stat.st_ino, stat.st_ctime_ns, stat.st_size, edge]
    if poster:
        revision.extend(["poster-v1", codec, limit, quality])
    directory = store.base / "discovery" / "tiles"
    target = directory / (digest(revision) + "." + codec.lower())
    try:
        return target, target.open("rb")
    except FileNotFoundError:
        pass
    with locked(directory / ".lock"):
        if not target.exists():
            try:
                decoded = Image.open(source, formats=("JPEG", "PNG"))
            except (Image.UnidentifiedImageError, Image.DecompressionBombError) as exc:
                raise ValueError("Invalid publisher thumbnail.") from exc
            with decoded as image:
                if image.width * image.height * 4 > store.limits["max_preview_texture_bytes"]:
                    raise ValueError("Publisher thumbnail exceeds the decoded image budget.")
                image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                with NamedTemporaryFile(dir=directory, delete=False) as staged:
                    try:
                        # Strip embedded source profiles and metadata; a list tile only needs pixels.
                        pixels = ImageOps.exif_transpose(image).convert("RGBA") if poster else image.convert("RGBA")
                        pixels.info.clear()
                        while True:
                            staged.seek(0)
                            staged.truncate()
                            pixels.save(staged, format=codec, **({"quality": quality} if codec == "WEBP" else {}))
                            size = staged.tell()
                            if limit is None or size <= limit:
                                break
                            # Lossless PNG fallback and noisy/transparent images can exceed the budget.
                            pixels.thumbnail(tuple(max(1, n * 3 // 4) for n in pixels.size), Image.Resampling.LANCZOS)
                        staged.flush()
                        budget = store.limits["max_preview_cache_bytes"]
                        if size > budget:
                            raise ValueError("Publisher tile exceeds the preview cache budget.")
                        reserve_cache(directory, "[0-9a-f]*.*", size, budget)
                        os.replace(staged.name, target)
                    finally:
                        if os.path.exists(staged.name):
                            os.unlink(staged.name)
        # Open under the writer lock so a later eviction cannot interrupt this response.
        return target, target.open("rb")
