"""Exercise immutable workspace-scoped imports with source changes, failed pulls, retries and native units."""

import base64
import json
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from dozo.model_arena import imports as lib
from dozo.model_arena import tables as arena_tables


CSV = b"model,score\nPI,0.86\nOther-A,0.87\nOther-B,0.87\nUnmeasured,--\n"
MODELS = [{"id": "pi0"}, {"id": "pi05"}]
SPEC = dict(
    label="Robot comparison",
    metric="Accuracy",
    unit="fraction",
    protocol="Fixed protocols",
    model_column="model",
    score_column="score",
    higher_is_better=True,
    mapping={"PI": "pi0"},
)
URL = "https://huggingface.co/spaces/HuggingFaceVLA/libero-vla-leaderboard"


class ImportedLeaderboardTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def preview(self, raw=CSV):
        return lib.preview(self.root, "alpha", {"source_url": URL}, fetch=lambda url: raw)

    def create(self):
        staged = self.preview()
        return lib.save(self.root, "alpha", {**SPEC, "preview_id": staged["preview_id"]}, "editor", MODELS)

    def test_export_limits_apply_before_building_an_oversized_csv(self):
        raw = b"model,score\nFirst,0.8\nSecond,0.9\n"
        with self.assertRaisesRegex(ValueError, "row limit"):
            arena_tables.read_export(raw, max_rows=1, max_columns=2)
        columns, rows, mime = arena_tables.read_export(raw, max_rows=2, max_columns=2)
        self.assertEqual(columns, ["model", "score"])
        self.assertEqual(rows[-1], {"model": "Second", "score": "0.9"})
        self.assertEqual(mime, "text/csv")

    def test_snapshot_and_optimistic_writes_are_scoped(self):
        p = self.preview()
        args = {**SPEC, "preview_id": p["preview_id"]}
        with self.assertRaises(KeyError):
            lib.save(self.root, "other", args, "editor", MODELS)
        board = lib.save(self.root, "alpha", args, "editor", MODELS)
        self.assertEqual(lib.save(self.root, "alpha", args, "editor", MODELS)["id"], board["id"])
        with self.assertRaises(RuntimeError):
            lib.save(self.root, "alpha", {**args, "metric": "changed"}, "editor", MODELS)
        self.assertEqual([r["rank"] for r in board["rows"]], [1, 1, 3])
        self.assertEqual([r["model"] for r in board["rows"]], [None, None, "pi0"])
        self.assertEqual(board["unscored_names"], ["Unmeasured"])
        self.assertEqual(lib.boards(self.root, "other"), [])
        self.assertEqual(lib.boards(self.root, "alpha"), [board])
        original = {"id": board["id"], "revision": 1}
        with self.assertRaises(KeyError):
            lib.artifact(self.root, "other", board["id"], board["sha256"])
        self.assertEqual(lib.artifact(self.root, "alpha", board["id"], board["sha256"]), (CSV, "text/csv"))
        newer = lib.refresh(
            self.root, "alpha", original, "reviewer", MODELS, fetch=lambda _: CSV.replace(b"0.86", b"0.94")
        )
        self.assertEqual(newer["rows"][0], dict(name="PI", rank=1, model="pi0", value=0.94))
        self.assertNotEqual(newer["sha256"], board["sha256"])
        self.assertEqual(lib.artifact(self.root, "alpha", board["id"], board["sha256"])[0], CSV)
        with self.assertRaises(RuntimeError):
            lib.remove(self.root, "alpha", original)
        with self.assertRaises(KeyError):
            lib.remove(self.root, "other", {**original, "revision": 2})
        with self.assertRaisesRegex(ValueError, "distinct"):
            lib.refresh(
                self.root,
                "alpha",
                {**original, "revision": 2},
                "editor",
                MODELS,
                fetch=lambda _: b"model,changed\nPI,0\n",
            )
        last = lib.boards(self.root, "alpha")[0]
        self.assertEqual(last["revision"], 3)
        self.assertEqual(last["rows"], newer["rows"])
        self.assertEqual(last["sha256"], newer["sha256"])
        self.assertTrue(last["last_error"])
        recovered = lib.refresh(
            self.root, "alpha", {**original, "revision": 3}, "editor", MODELS, fetch=lambda _: CSV
        )
        self.assertIsNone(recovered["last_error"])
        lib.remove(self.root, "alpha", {**original, "revision": 4})
        self.assertEqual(lib.boards(self.root, "alpha"), [])
        with self.assertRaises(KeyError):
            lib.artifact(self.root, "alpha", board["id"], board["sha256"])

    def test_gradio_source_and_native_api(self):
        rows = lib._table(
            json.dumps(
                {
                    "components": [
                        {
                            "type": "dataframe",
                            "props": {
                                "value": {
                                    "headers": ["Model", "Average"],
                                    "data": [['<a href="https://hf.co/test">lab/pi0</a>', 0.87]],
                                }
                            },
                        }
                    ]
                }
            ).encode()
        )[1]
        self.assertEqual(rows, [{"Model": "lab/pi0", "Average": 0.87}])
        self.assertEqual(lib._feed(URL), "https://huggingfacevla-libero-vla-leaderboard.hf.space/config")
        self.assertEqual(
            lib._feed("https://huggingface.co/datasets/org/bench"),
            "https://huggingface.co/api/datasets/org/bench/leaderboard",
        )
        self.assertEqual(
            lib._feed("https://huggingface.co/spaces/org/repo/blob/main/a.csv"),
            "https://huggingface.co/spaces/org/repo/resolve/main/a.csv",
        )
        raw = b'[{"modelId":"lab/pi05","value":43,"author":{"name":"Lab"}},{"modelId":"lab/pi0","value":51}]'
        p = self.preview(raw)
        self.assertEqual(p["columns"], ["modelId", "value"])
        board = lib.save(
            self.root,
            "alpha",
            {
                **SPEC,
                "unit": "%",
                "model_column": "modelId",
                "score_column": "value",
                "higher_is_better": False,
                "mapping": {},
                "preview_id": p["preview_id"],
            },
            "test",
            MODELS,
        )
        self.assertEqual([r["value"] for r in board["rows"]], [43, 51])

    def test_native_hub_row_direction_citation_and_verification(self):
        doc = [
            dict(
                modelId="lab/model",
                value=0.8,
                lower_is_better=True,
                verified=False,
                source={"url": "https://example.org/score"},
            )
        ]
        p = self.preview(json.dumps(doc).encode())
        spec = {
            **SPEC,
            "model_column": "modelId",
            "score_column": "value",
            "mapping": {},
            "preview_id": p["preview_id"],
        }
        with self.assertRaisesRegex(ValueError, "direction"):
            lib.save(self.root, "alpha", spec, "editor", MODELS)
        b = lib.save(self.root, "alpha", {**spec, "higher_is_better": False}, "editor", MODELS)
        self.assertEqual(b["rows"][0]["publisher_url"], "https://example.org/score")
        self.assertIs(b["rows"][0]["publisher_verified"], False)

    def test_paper_table_is_read_mapped_and_reread_from_its_pdf(self):
        try:
            import pymupdf
        except ImportError:
            self.skipTest("PyMuPDF is not installed")
        doc = pymupdf.open()
        page = doc.new_page()
        page.insert_text((72, 60), "Table I: LIBERO success rates", fontsize=10)
        grid = [["Method", "Spatial", "Long", "Average"], ["OpenVLA", "84.7", "53.7", "76.5"],
                ["pi0", "96.8 ± 0.8", "85.2", "94.2"], ["Ours", "**97.6**", "94.5%", "97.1"]]
        for r, row in enumerate(grid):
            for c, text in enumerate(row):
                box = pymupdf.Rect(72 + c * 100, 80 + r * 22, 172 + c * 100, 102 + r * 22)
                page.draw_rect(box, width=0.6)
                page.insert_textbox(box + (4, 5, 0, 0), text, fontsize=9)
        raw = doc.tobytes()
        self.assertEqual(lib._feed("https://arxiv.org/abs/2502.19645v2"), "https://arxiv.org/html/2502.19645v2")
        staged = lib.preview(self.root, "alpha", {"source_url": "https://arxiv.org/pdf/2502.19645"}, fetch=lambda url: raw)
        self.assertEqual(staged["columns"], ["Method", "Spatial", "Long", "Average"])
        self.assertEqual([r["Spatial"] for r in staged["rows"]], [84.7, 96.8, 97.6])
        self.assertEqual(staged["document"]["tables"][0]["page"], 1)
        self.assertTrue(base64.b64decode(staged["document"]["image"]).startswith(b"\x89PNG"))
        with self.assertRaises(ValueError):
            lib.preview(self.root, "alpha", {"source_url": URL, "table": 3}, fetch=lambda url: raw)
        spec = {**SPEC, "unit": "%", "model_column": "Method", "score_column": "Average", "mapping": {"pi0": "pi0"}}
        board = lib.save(self.root, "alpha", {**spec, "preview_id": staged["preview_id"]}, "editor", MODELS)
        self.assertEqual([(r["name"], r["value"], r["rank"], r["model"]) for r in board["rows"]],
                         [("Ours", 97.1, 1, None), ("pi0", 94.2, 2, "pi0"), ("OpenVLA", 76.5, 3, None)])
        raw_bytes, mime = lib.artifact(self.root, "alpha", board["id"], board["sha256"])
        self.assertEqual((raw_bytes, mime), (raw, "application/pdf"))
        refreshed = lib.refresh(self.root, "alpha", {"id": board["id"], "revision": 1}, "editor", MODELS, fetch=lambda url: raw)
        self.assertEqual(refreshed["rows"], board["rows"])

    def test_table_preview_refuses_a_page_outside_the_document(self):
        try:
            import pymupdf
        except ImportError:
            self.skipTest("PyMuPDF is not installed")
        from dozo.model_arena import paper_reader
        source = pymupdf.open()
        for _ in range(2):
            source.new_page().draw_rect(pymupdf.Rect(72, 80, 272, 160), width=0.6)
        raw = source.tobytes()
        box = [72, 80, 272, 160]
        with pymupdf.open(stream=raw, filetype="pdf") as doc:
            self.assertTrue(paper_reader.preview(doc, {"page": 2, "bbox": box}).startswith(b"\x89PNG"))
            # Page 0 and negative pages would otherwise index from the end and render the wrong page.
            for page in (0, -1, 3, True, 1.0, "1", None):
                with self.subTest(page=page), self.assertRaisesRegex(ValueError, "page outside the document"):
                    paper_reader.preview(doc, {"page": page, "bbox": box})
        # The reader process reports the refusal as an operator message, not as a crashed reader.
        with self.assertRaisesRegex(ValueError, "page outside the document"):
            lib._pdf_worker(raw, "preview", {"page": 3, "bbox": box})

    def test_html_paper_tables_keep_captions_spanning_headers_and_missing_values(self):
        page = """<html><body><h2>Results</h2>
        <figure class="ltx_table"><figcaption>TABLE I: LIBERO success rates</figcaption>
        <table class="ltx_tabular"><tr><td></td><td colspan="2">LIBERO</td><td>Mean</td></tr>
        <tr><td>Method</td><td>Spatial</td><td>Long <math><annotation encoding="application/x-tex">\\uparrow</annotation></math></td><td>Average</td></tr>
        <tr><td colspan="4">Policy inputs: third-person image</td></tr>
        <tr><td>OpenVLA</td><td>84.7</td><td>53.7</td><td>76.5</td></tr>
        <tr><td><b>Ours</b></td><td><b>97.6</b></td><td>–</td><td>97.1&nbsp;±&nbsp;0.6</td></tr></table></figure>
        <table><tr><td>Unrelated</td><td>notes</td></tr></table></body></html>""".encode()
        staged = lib.preview(self.root, "alpha", {"source_url": "https://arxiv.org/abs/2502.19645"}, fetch=lambda url: page)
        self.assertEqual(staged["columns"], ["Method", "LIBERO Spatial", "LIBERO Long", "Mean Average"])
        self.assertEqual(staged["document"]["tables"], [{"page": None, "caption": "TABLE I: LIBERO success rates", "columns": 4, "rows": 2}])
        self.assertIsNone(staged["document"]["image"])
        spec = {**SPEC, "unit": "%", "model_column": "Method", "score_column": "LIBERO Long", "mapping": {}}
        board = lib.save(self.root, "alpha", {**spec, "preview_id": staged["preview_id"]}, "editor", MODELS)
        self.assertEqual([(r["name"], r["value"]) for r in board["rows"]], [("OpenVLA", 53.7)])
        self.assertEqual(board["unscored_names"], ["Ours"])
        self.assertEqual(lib.artifact(self.root, "alpha", board["id"], board["sha256"])[1], "text/html")

    def test_rejects_ambiguous_or_out_of_range_measurements(self):
        for data, changes in [
            (b"model,score\na,0.2\na,0.4", {}),
            (b"model,score\nPI,123", {}),
            (b"model,score\nPI,nan", {}),
            (CSV, {"mapping": {"PI": "pi0", "Other-A": "pi0"}}),
            (CSV, {"mapping": {"typo": "pi0"}}),
            (CSV, {"mapping": {"PI": "not-registered"}}),
        ]:
            p = self.preview(data)
            with self.subTest(changes=changes, data=data), self.assertRaises(ValueError):
                lib.save(
                    self.root, "alpha", {**SPEC, **changes, "preview_id": p["preview_id"]}, "editor", MODELS
                )
        self.assertEqual(lib.boards(self.root, "alpha"), [])
        for data in (
            b"model,score,score\na,1,2",
            b"model,score\na,1,2",
            b"<!DOCTYPE html><title>Results</title>",
        ):
            with self.assertRaises(ValueError):
                self.preview(data)

    def test_network_capacity_remains_bounded_during_delayed_resolution(self):
        release = threading.Event()
        slots = threading.BoundedSemaphore(1)
        config = {**lib.settings(), "request_timeout_seconds": 0.05}

        def slow_download(url, deadline):
            release.wait(timeout=5)
            return CSV

        with (
            patch.object(lib, "_slots", return_value=slots),
            patch.object(lib, "settings", return_value=config),
            patch.object(lib, "_download", side_effect=slow_download),
        ):
            try:
                with self.assertRaisesRegex(OSError, "timed out"):
                    lib._fetch(URL)
                with self.assertRaisesRegex(RuntimeError, "Other imports"):
                    lib._fetch(URL)
            finally:
                release.set()
        self.assertTrue(slots.acquire(timeout=1))

    def test_file_provenance_limits_and_public_transport(self):
        with self.assertRaises(ValueError):
            lib.preview(
                self.root, "alpha", dict(source_url=URL, text="x" * (lib.settings()["upload_bytes"] + 1))
            )
        p = lib.preview(self.root, "alpha", dict(source_url=URL, text=CSV.decode()))
        b = lib.save(self.root, "alpha", {**SPEC, "preview_id": p["preview_id"]}, "editor", MODELS)
        with self.assertRaisesRegex(ValueError, "file"):
            lib.refresh(self.root, "alpha", {"id": b["id"], "revision": 1}, "editor", MODELS)
        with patch.object(
            lib.socket,
            "getaddrinfo",
            return_value=[(lib.socket.AF_INET, lib.socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))],
        ):
            with self.assertRaisesRegex(ValueError, "public Internet"):
                lib._fetch(URL)
        with self.assertRaisesRegex(ValueError, "public HTTPS"):
            lib.preview(self.root, "alpha", {"source_url": "http://example.com/file"}, fetch=lambda _: CSV)


if __name__ == "__main__":
    unittest.main()
