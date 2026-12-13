"""Isolate native PDF extraction and rasterization from the gateway process.

The Model Arena paper import reads result tables from a publisher PDF with PyMuPDF, a native
library that parses untrusted bytes. ``dozo.model_arena.imports._pdf_worker`` therefore runs
this module as a child process (``python -m dozo.model_arena.paper_reader OPERATION OUTPUT
SELECTOR``) on the Simulation Computer, writes the PDF bytes to its standard input and reads
the single result file it leaves at ``OUTPUT``. Limits come from
``configs/model_arena/imports.json`` through ``imports.settings()``.

Output protocol, one file per run:

- ``tables``: UTF-8 JSON ``[tables, page_count]`` where each table is a normalized grid from
  ``dozo.model_arena.tables.normalize_grid``.
- ``preview``: PNG bytes of one table region.
- A failure the operator can act on: ``ERROR `` followed by a message of at most 500 bytes.
  Any other exception, or a resource limit that kills the process, leaves a nonzero exit
  status, which the caller reports as a reader failure.
"""

import json
import math
from pathlib import Path
import resource
import sys

from .imports import settings
from .tables import normalize_grid, parse_cell


def tables(doc):
    """Extract every result table PyMuPDF finds in an open PDF.

    Args:
        doc: An open ``pymupdf.Document``.

    Returns:
        bytes: UTF-8 JSON ``[tables, page_count]``. Each table carries its 1-based ``page``,
        its ``bbox`` in PDF points (1/72 inch, PyMuPDF page coordinates with the origin at the
        top-left) rounded to 0.1, and a ``Page N`` caption. Grids that ``normalize_grid``
        rejects are left out.

    Raises:
        ValueError: The document has more pages than ``paper_pages``.
    """
    config = settings()
    if doc.page_count > config["paper_pages"]:
        raise ValueError("The paper exceeds the page limit.")
    output = []
    for page in doc:
        for found in page.find_tables().tables:
            # Skip oversized grids instead of failing the paper. The extra row allows for the
            # header row above ``max_rows`` body rows.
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
    """Render one table region of an open PDF as a PNG for the import review.

    Args:
        doc: An open ``pymupdf.Document``.
        selection: ``{"page": int, "bbox": [x0, y0, x1, y1]}`` as returned by ``tables``:
            a 1-based page number and a box in PDF points.

    Returns:
        bytes: PNG image of the box plus a 12-point margin, clipped to the page, at no more
        than 110 dpi and no more than ``paper_preview_pixels`` pixels in total.

    Raises:
        ValueError: The page is not a whole number from 1 to the page count, or the clipped
            region is empty, invalid or has a non-finite area.
    """
    import pymupdf

    number = selection.get("page")
    # A document indexes from the end for page 0 and negative pages, so check the range here.
    if type(number) is not int or not 1 <= number <= doc.page_count:
        raise ValueError("The PDF table names a page outside the document.")
    page = doc[number - 1]
    clip = (pymupdf.Rect(selection["bbox"]) + (-12, -12, 12, 12)) & page.rect
    if not clip.is_valid or clip.is_empty or not math.isfinite(clip.get_area()):
        raise ValueError("The PDF table has invalid dimensions.")
    # A scale of s turns an area of A square points into s*s*A pixels, so the square root caps
    # the pixel count; 110/72 caps the resolution at 110 dpi for small tables.
    scale = min(
        110 / 72, math.sqrt(settings()["paper_preview_pixels"] / clip.get_area())
    )
    return page.get_pixmap(clip=clip, matrix=pymupdf.Matrix(scale, scale)).tobytes(
        "png"
    )


def main():
    """Run one operation from the command line under the configured resource limits.

    Reads the PDF from standard input and takes ``OPERATION OUTPUT SELECTOR`` from argv, where
    ``OPERATION`` is ``tables`` or ``preview`` and ``SELECTOR`` is the JSON selection for
    ``preview`` (``null`` for ``tables``). Writes the result or an ``ERROR`` message to
    ``OUTPUT``; see the module docstring for the format.
    """
    config = settings()
    # Limits apply to this child process only. The CPU soft limit sends SIGXCPU and the hard
    # limit one second later kills the process. RLIMIT_FSIZE bounds the result file.
    resource.setrlimit(
        resource.RLIMIT_CPU,
        (config["paper_parse_seconds"], config["paper_parse_seconds"] + 1),
    )
    resource.setrlimit(
        resource.RLIMIT_FSIZE,
        (config["paper_output_bytes"], config["paper_output_bytes"]),
    )
    # The Simulation Computer runs Linux. The address-space cap is not set on other platforms.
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
        result = b"ERROR Install the PDF reader dependency (PyMuPDF) on the Simulation Computer."
    except (ValueError, RuntimeError, OverflowError, MemoryError) as exc:
        result = b"ERROR " + (str(exc) or "The PDF could not be read.").encode()[:500]
    Path(output).write_bytes(result)


if __name__ == "__main__":
    main()
