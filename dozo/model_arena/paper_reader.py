"""Isolate native PDF extraction and rasterization from the research gateway process."""

import json
import math
from pathlib import Path
import resource
import sys

from .imports import settings
from .tables import normalize_grid, parse_cell


def tables(doc):
    config = settings()
    if doc.page_count > config["paper_pages"]:
        raise ValueError("The paper exceeds the page limit.")
    output = []
    for page in doc:
        for found in page.find_tables().tables:
            if (
                found.row_count > config["max_rows"] + 1
                or found.col_count > config["max_columns"]
            ):
                continue
            item = normalize_grid(
                [[parse_cell(c) for c in row] for row in found.extract()],
                page=page.number + 1,
                bbox=[round(v, 1) for v in found.bbox],
                caption=f"Page {page.number + 1}",
            )
            if item:
                output.append(item)
    return json.dumps([output, doc.page_count], allow_nan=False).encode()


def preview(doc, selection):
    import pymupdf

    page = doc[selection["page"] - 1]
    clip = (pymupdf.Rect(selection["bbox"]) + (-12, -12, 12, 12)) & page.rect
    if not clip.is_valid or clip.is_empty or not math.isfinite(clip.get_area()):
        raise ValueError("The PDF table has invalid dimensions.")
    scale = min(
        110 / 72, math.sqrt(settings()["paper_preview_pixels"] / clip.get_area())
    )
    return page.get_pixmap(clip=clip, matrix=pymupdf.Matrix(scale, scale)).tobytes(
        "png"
    )


def main():
    config = settings()
    resource.setrlimit(
        resource.RLIMIT_CPU,
        (config["paper_parse_seconds"], config["paper_parse_seconds"] + 1),
    )
    resource.setrlimit(
        resource.RLIMIT_FSIZE,
        (config["paper_output_bytes"], config["paper_output_bytes"]),
    )
    if sys.platform.startswith("linux"):
        resource.setrlimit(
            resource.RLIMIT_AS,
            (config["paper_worker_bytes"], config["paper_worker_bytes"]),
        )
    operation, output, selector = sys.argv[1:]
    try:
        import pymupdf

        with pymupdf.open(stream=sys.stdin.buffer.read(), filetype="pdf") as doc:
            result = (
                tables(doc)
                if operation == "tables"
                else preview(doc, json.loads(selector))
            )
        if len(result) > config["paper_output_bytes"]:
            raise ValueError("The extracted tables exceed the configured output limit.")
    except ImportError:
        result = b"ERROR Install the research host PDF reader dependency (PyMuPDF)."
    except (ValueError, RuntimeError, OverflowError, MemoryError) as exc:
        result = b"ERROR " + (str(exc) or "The PDF could not be read.").encode()[:500]
    Path(output).write_bytes(result)


if __name__ == "__main__":
    main()
