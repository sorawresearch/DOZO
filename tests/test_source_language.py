import json
import unittest

from scripts.check_repo import ROOT, check_language


class SourceLanguageTest(unittest.TestCase):
    def test_comments_literals_and_encoded_labels_are_checked_with_line_numbers(self):
        word = chr(0x4e2d) + chr(0x6587)
        for label in (word, json.dumps(word), json.dumps(chr(0x20000)),
                      r"\u{" + "20000}", "&#" + str(ord(word[0])) + ";"):
            with self.subTest(label=label):
                with self.assertRaisesRegex(ValueError, "example.ts:2:"):
                    check_language(ROOT / "example.ts", "const n = 1;\n// " + label)

    def test_english_manual_keeps_language_links_in_english(self):
        label = chr(0x4e2d) + chr(0x6587)
        for link in (f"[{label}](manual.zh-CN.md)", f'<a href="manual.zh-CN.md">{label}</a>'):
            with self.subTest(link=link), self.assertRaisesRegex(ValueError, "manual.en.md:1:"):
                check_language(ROOT / "manual.en.md", link)

    def test_technical_unicode_ranges_and_archived_text_are_preserved(self):
        check_language(ROOT / "example.ts", "const formula = 'Δt × σ';")
        endpoints = [json.dumps(chr(i))[1:-1] for i in (0x4e00, 0x9fff)]
        check_language(ROOT / "example.ts", "const pattern = /[" + "-".join(endpoints) + "]/u;")
        check_language(ROOT / "verification/archive.json", json.dumps(chr(0x4e2d)))

    def test_localized_manual_checks_fences_and_inline_examples(self):
        path = ROOT / "docs/manual.zh-CN.md"
        word = chr(0x4e2d)
        check_language(path, word + " `run --help`\n~~~~sh\n# Run from the checkout.\n~~~~")
        for sample, number in (("~~~~sh\n# " + word + "\n~~~~", 3),
                               (word + " ``run " + word + "``", 2)):
            with self.subTest(sample=sample):
                with self.assertRaisesRegex(ValueError, f"manual.zh-CN.md:{number}:"):
                    check_language(path, word + "\n" + sample)
