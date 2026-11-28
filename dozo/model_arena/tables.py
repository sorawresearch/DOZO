"""Decode publisher exports and extract comparable tables from HTML or PDF cell grids.

The gateway supplies the configured table bounds. Parsed rows retain source column
names, missing values and any reported uncertainty for later ranking and citation.
"""

import csv
from html.parser import HTMLParser
import io
import json
import math
import re


class _PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.text = []

    def handle_data(self, value):
        self.text.append(value)


def plain_text(value):
    """Return the visible text of a markup cell; keep numeric and ordinary text cells unchanged."""
    if isinstance(value, str) and value.lstrip().startswith("<"):
        parser = _PlainText()
        parser.feed(value)
        return "".join(parser.text).strip()
    return value


def _rows(raw, max_rows, max_columns):
    text = raw.decode("utf-8-sig")
    if text.lstrip().startswith(("{", "[")):
        doc = json.loads(text)
        if isinstance(doc, dict) and "components" in doc:
            tables = [
                c["props"]["value"]
                for c in doc["components"]
                if isinstance(c, dict)
                and c.get("type") == "dataframe"
                and isinstance(c.get("props"), dict)
                and isinstance(c["props"].get("value"), dict)
                and c["props"]["value"].get("data")
            ]
            if len(tables) != 1:
                raise ValueError("This Space needs a direct export of one populated leaderboard table.")
            doc = tables[0]
        if (
            isinstance(doc, dict)
            and isinstance(doc.get("headers"), list)
            and isinstance(doc.get("data"), list)
        ):
            header = doc["headers"]
            if len(header) > max_columns or len(doc["data"]) > max_rows:
                raise ValueError("The publisher dataframe exceeds the row/column limit.")
            if any(not isinstance(k, str) for k in header) or len(set(header)) != len(header):
                raise ValueError("Leaderboard column names must be unique strings.")
            if any(not isinstance(row, list) or len(row) != len(header) for row in doc["data"]):
                raise ValueError("A published dataframe row does not match its header.")
            doc = [dict(zip(header, map(plain_text, row))) for row in doc["data"]]
        if isinstance(doc, dict):
            if doc.get("next") or doc.get("next_cursor"):
                raise ValueError("Export the complete leaderboard; this feed is paginated.")
            doc = doc.get("rows", doc.get("data"))
        if not isinstance(doc, list) or not doc or not all(isinstance(r, dict) for r in doc):
            raise ValueError(
                "Use a nonempty JSON array of records, CSV export, or a supported Hugging Face leaderboard."
            )
        if len(doc) > max_rows:
            raise ValueError("The source exceeds the row limit.")
        # Native Hub entries may carry individual model cards, verification flags and sort direction.
        # Keep their citations visible while leaving all nested data intact in the captured export.
        for row in doc:
            source = row.get("source")
            if (
                "modelId" in row
                and "value" in row
                and isinstance(source, dict)
                and isinstance(source.get("url"), str)
            ):
                row.setdefault("Source URL", source["url"])
        columns = list(
            dict.fromkeys(k for row in doc for k, v in row.items() if isinstance(v, (str, int, float)))
        )
        if len(columns) > max_columns:
            raise ValueError("The source exceeds the column limit.")
        scalar_keys = set(columns)
        rows = [
            {
                k: (str(v).lower() if isinstance(v, bool) else v)
                for k, v in row.items()
                if k in scalar_keys and isinstance(v, (str, int, float))
            }
            for row in doc
        ]
        mime = "application/json"
    else:
        if text.lstrip().startswith("<"):
            raise ValueError("This URL returns a web page. Select the publisher's CSV or JSON export.")
        reader = csv.DictReader(io.StringIO(text, newline=""), strict=True)
        columns = reader.fieldnames or []
        if not columns or len(set(columns)) != len(columns):
            raise ValueError("CSV column names must be present and unique.")
        rows = []
        for row in reader:
            if len(rows) >= max_rows:
                raise ValueError("The source exceeds the row limit.")
            if None in row or None in row.values():
                raise ValueError("A CSV row does not match its header.")
            rows.append(row)
        mime = "text/csv"
    if not 1 <= len(rows) <= max_rows or not 2 <= len(columns) <= max_columns:
        raise ValueError("The table is empty, has too few columns, or exceeds the row/column limit.")
    if any(not k.strip() or len(k) > 120 for k in columns):
        raise ValueError("Use nonempty column names of at most 120 characters.")
    if any(isinstance(v, float) and not math.isfinite(v) for row in rows for v in row.values()):
        raise ValueError("Export missing values as blanks or null; numbers must be finite.")
    return columns, rows, mime


_NUMBER = re.compile(r"[*_\s]*([-+]?[0-9]+(?:\.[0-9]+)?)[*_\s]*%?\s*(?:(?:±|\+/-|\+-)\s*[0-9.]+\s*%?)?[*_\s]*")


class _Estimate(float):
    """Keep a source's printed uncertainty beside the central estimate used for ranking."""


def parse_cell(value):
    """Preserve printed uncertainty alongside the sortable central estimate in a paper cell."""
    text = re.sub(r"\s+", " ", value or "").strip()
    match = _NUMBER.fullmatch(text)
    if not match:
        return text
    if any(mark in text for mark in ("±", "+/-", "+-")):
        value = _Estimate(match.group(1))
        value.reported = text
        return value
    return float(match.group(1))


def normalize_grid(grid, **where):
    """A table whose first numeric row starts its body. Text rows above it join into column names.
    A full-width row titles the section below it ("Policy inputs: …"); a name that repeats across sections keeps it."""
    width = max((len(r) for r in grid), default=0)
    if len(grid) < 2 or width < 2:
        return None
    kept, section = [], ""
    for row in grid:
        row = [re.sub(r"\s*\[\s*[0-9]+(?:\s*,\s*[0-9]+)*\s*\]", "", v) if isinstance(v, str) else v for v in row]
        row += [""] * (width - len(row))
        texts = [str(v) for v in row if str(v).strip()]
        if width >= 3 and str(row[0]).strip() and len(set(texts)) == 1 and len(texts) >= width - 1:
            section = texts[0]
            continue
        kept.append((section, row))
    body = next((i for i, (_, row) in enumerate(kept) if any(isinstance(v, float) for v in row[1:])), None)
    if not body:
        return None
    names = []
    for i in range(width):
        label = " ".join(dict.fromkeys(str(r[i]) for _, r in kept[:body] if str(r[i]).strip())).strip()[:120] or f"Column {i + 1}"
        while label in names:
            label += " ·"
        names.append(label)
    # A header repeated inside the body has no entry name and no number.
    entries = [(sec, row) for sec, row in kept[body:]
               if any(v not in ("", None) for v in row) and (str(row[0]).strip() or any(isinstance(v, float) for v in row))]
    count = {}
    for _, row in entries:
        count[row[0]] = count.get(row[0], 0) + 1
    seen, rows = set(), []
    for sec, row in entries:
        if isinstance(row[0], str) and row[0] and count[row[0]] > 1:
            row = [row[0] + (" · " + sec[:80] if sec else "")] + row[1:]
            base, n = row[0], 2
            while row[0] in seen:
                row[0], n = f"{base} ({n})", n + 1
        seen.add(row[0])
        rows.append(dict(zip(names, row)))
    printed = {str(i): {col: v.reported for col, v in row.items() if isinstance(v, _Estimate)}
               for i, row in enumerate(rows) if any(isinstance(v, _Estimate) for v in row.values())}
    return {**where, "columns": names, "rows": rows, **({"reported_cells": printed} if printed else {})}


class _HtmlTables(HTMLParser):
    """Tables of a web page or an arXiv HTML paper, each with its caption or nearest heading."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tables, self.stack, self.text, self.heading, self.figures, self.hidden = [], [], None, "", [], 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("annotation", "annotation-xml", "script", "style"):
            # MathML keeps the TeX source beside the rendered symbol.
            self.hidden += 1
        elif tag == "table":
            self.stack.append({"grid": [], "caption": ""})
        elif tag == "tr" and self.stack:
            self.stack[-1]["grid"].append([])
        elif tag in ("td", "th") and self.stack and self.stack[-1]["grid"]:
            span = a.get("colspan") or "1"
            self.stack[-1]["span"] = min(int(span), 40) if span.isdigit() else 1
            self.text = []
        elif tag in ("caption", "figcaption", "h1", "h2", "h3", "h4"):
            self.text = []
        elif tag == "figure":
            self.figures.append([])

    def handle_endtag(self, tag):
        if tag in ("annotation", "annotation-xml", "script", "style"):
            self.hidden = max(0, self.hidden - 1)
        elif tag in ("td", "th") and self.stack and self.text is not None and self.stack[-1]["grid"]:
            value = parse_cell(" ".join(self.text))
            span = self.stack[-1].pop("span", 1)
            # A spanning header repeats over its columns so "LIBERO" prefixes each suite.
            self.stack[-1]["grid"][-1].extend([value] + [value if isinstance(value, str) else ""] * (span - 1))
            self.text = None
        elif tag == "caption" and self.stack and self.text is not None:
            self.stack[-1]["caption"] = re.sub(r"\s+", " ", " ".join(self.text)).strip()
            self.text = None
        elif tag == "figcaption" and self.text is not None:
            caption = re.sub(r"\s+", " ", " ".join(self.text)).strip()
            for table in self.figures[-1] if self.figures else []:
                table["caption"] = table["caption"] or caption
            self.heading, self.text = caption, None
        elif tag in ("h1", "h2", "h3", "h4") and self.text is not None:
            self.heading, self.text = re.sub(r"\s+", " ", " ".join(self.text)).strip(), None
        elif tag == "table" and self.stack:
            done = self.stack.pop()
            table = normalize_grid(done["grid"], caption=done["caption"] or self.heading)
            if table:
                self.tables.append(table)
                if self.figures:
                    self.figures[-1].append(table)
        elif tag == "figure" and self.figures:
            self.figures.pop()

    def handle_data(self, value):
        if self.text is not None and not self.hidden:
            self.text.append(value)


def read_export(raw: bytes, *, max_rows: int, max_columns: int):
    """Return (column names, records, MIME type) from a bounded CSV or JSON source."""
    try:
        return _rows(raw, max_rows, max_columns)
    except (csv.Error, UnicodeError, RecursionError, TypeError, KeyError) as exc:
        raise ValueError("The publisher export is not a supported UTF-8 JSON or CSV table.") from exc


def read_html_tables(raw: bytes):
    """Return each recognized results table with its heading or caption in publication order."""
    parser = _HtmlTables()
    try:
        parser.feed(raw.decode("utf-8", "replace"))
        parser.close()
    except (AssertionError, ValueError) as exc:
        raise ValueError("The web page could not be read.") from exc
    return parser.tables
