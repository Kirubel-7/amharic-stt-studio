import re
import unittest

from app.documents import download
from reportlab.pdfbase import pdfmetrics

from app.documents import Manuscript, Settings
from app.pdf import BOLD, MARGIN, REGULAR, WIDTH, render_pdf, wrap_line


class PdfTests(unittest.TestCase):
    def test_wrapping_preserves_words_punctuation_and_long_runs(self):
        for text in ("ሰላም፡ዓለም። እንዴት ነህ፧ ፠፡።፣፤፥፦፧፨", "English & <text>", "ሰላም English", "W" * 500):
            for font, size in ((REGULAR, 12), (REGULAR, 18), (BOLD, 24)):
                lines = list(wrap_line(text * 8, font, size))
                self.assertEqual("".join(lines), text * 8)
                for line in lines:
                    self.assertLessEqual(pdfmetrics.stringWidth(line, font, size), WIDTH - 2 * MARGIN)

    def test_multipage(self):
        settings = Settings(title="Title", format="pdf")
        doc = Manuscript("ሰላም", "Writer", [("", "English ሰላም። " * 1200)])
        data, skipped = render_pdf(doc, settings)
        self.assertEqual(skipped, 0)
        self.assertGreater(len(re.findall(rb"/Type /Page\b", data)), 1)

    def test_pdf_skips_unsupported_characters_without_changing_source(self):
        emoji = chr(0x1f600)
        correction = f"Hello{emoji}{emoji} world"
        segment = dict(start_ms=0, included=True, transcript={"text": "original"},
                       corrected_text=correction, review_state="reviewed")
        project = dict(document=dict(title="Title" + emoji, format="pdf"), segments=[segment])
        response = download(project)
        self.assertTrue(response.body.startswith(b"%PDF-"))
        self.assertEqual(response.headers["X-PDF-Skipped-Characters"], "3")
        self.assertEqual(segment["corrected_text"], correction)
        self.assertEqual(segment["transcript"]["text"], "original")
        project["document"]["format"] = "txt"
        self.assertIn(correction, download(project).body.decode())
