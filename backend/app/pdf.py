"""Offline, selectable A4 manuscripts using embedded static Noto faces."""
from io import BytesIO
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas

from .documents import Manuscript, Settings

REGULAR = "NotoSansEthiopic-Regular"
BOLD = "NotoSansEthiopic-Bold"
MARGIN = 25 * mm
WIDTH, HEIGHT = A4
for name in (REGULAR, BOLD):
    pdfmetrics.registerFont(TTFont(name, str(Path(__file__).with_name("fonts") / f"{name}.ttf")))


def wrap_line(line, font, size):
    """Prefer word boundaries, including Ethiopic wordspace, then split long runs."""
    face = pdfmetrics.getFont(font).face
    limit = (WIDTH - 2 * MARGIN) * 1000 / size
    line = line.expandtabs(4)
    start = boundary = 0
    width = boundary_width = 0
    for index, char in enumerate(line):
        code = ord(char)
        advance = face.charWidths[code]
        if width + advance > limit:
            if boundary > start:
                yield line[start:boundary]
                start = boundary
                width -= boundary_width
            if width + advance > limit:
                yield line[start:index]
                start = index
                width = 0
        width += advance
        if char in " \u1361":
            boundary = index + 1
            boundary_width = width
    yield line[start:]


def render_pdf(doc: Manuscript, settings: Settings) -> tuple[bytes, int]:
    skipped = 0

    def supported(text, font=REGULAR):
        nonlocal skipped
        glyphs = pdfmetrics.getFont(font).face.charToGlyph
        filtered = "".join(c for c in text if c in "\n\r\t" or glyphs.get(ord(c)))
        skipped += len(text) - len(filtered)
        return filtered

    title = supported(doc.title, BOLD)
    author = supported(doc.author)
    output = BytesIO()
    page = Canvas(output, pagesize=A4, initialFontName=REGULAR, pageCompression=1)
    page.setTitle(title)
    page.setAuthor(author)
    size = settings.pdf_font_size
    leading = size * settings.pdf_line_spacing
    top = HEIGHT - MARGIN
    y = top

    def finish_page():
        nonlocal y
        page.setFillGray(0)
        page.setFont(REGULAR, 10)
        page.drawCentredString(WIDTH / 2, MARGIN / 2, str(page.getPageNumber()))
        page.showPage()
        y = top

    def draw(line, font, points, step, gray=0):
        nonlocal y
        if y < MARGIN + step:
            finish_page()
        page.setFillGray(gray)
        page.setFont(font, points)
        page.drawString(MARGIN, y - points, line)
        y -= step

    for line in wrap_line(title.replace("\n", " ").replace("\r", " "), BOLD, 24):
        draw(line, BOLD, 24, 33)
    if author:
        y -= 3
        for line in wrap_line(author.replace("\n", " ").replace("\r", " "), REGULAR, 12):
            draw(line, REGULAR, 12, 18)
    y -= 18

    sections = [(label, supported(text)) for label, text in doc.sections]
    if not settings.timestamps:
        sections = [("", " ".join(text for _, text in sections if text))]
    for label, text in sections:
        if label:
            if y < MARGIN + 16 + 2 * leading:
                finish_page()
            draw(label, REGULAR, 9, 16, 0.4)
        for paragraph in text.split("\n"):
            if not paragraph.strip():
                # Preserve blank lines without creating empty trailing pages.
                if y < top:
                    y -= leading
                continue
            lines = list(wrap_line(paragraph, REGULAR, size))
            offset = 0
            while offset < len(lines):
                remaining = len(lines) - offset
                count = min(remaining, int((y - MARGIN) // leading))
                if count < min(2, remaining):
                    finish_page()
                    continue
                if count > 2 and remaining == count + 1:
                    count -= 1
                for line in lines[offset:offset + count]:
                    draw(line, REGULAR, size, leading)
                offset += count
        y -= leading / 2

    finish_page()
    page.save()
    return output.getvalue(), skipped
