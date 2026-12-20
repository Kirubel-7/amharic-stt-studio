"""Assemble a saved transcript once and render it in memory."""
import re
from dataclasses import dataclass
from io import BytesIO
from typing import Literal
from urllib.parse import quote

from docx import Document
from docx.shared import Inches, Pt
from fastapi import HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(max_length=200)
    author: str = Field(default="", max_length=200)
    inclusion: Literal["reviewed", "all"] = "reviewed"
    timestamps: StrictBool = False
    format: Literal["txt", "md", "docx", "pdf"] = "txt"
    pdf_font_size: int = Field(default=12, ge=10, le=18, exclude_if=lambda value: value == 12)
    pdf_line_spacing: float = Field(default=1.5, ge=1.25, le=2, exclude_if=lambda value: value == 1.5)


@dataclass
class Manuscript:
    title: str
    author: str
    sections: list[tuple[str, str]]


def timestamp(ms):
    seconds, fraction = divmod(ms, 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02}.{fraction:03}"


def assemble(project):
    settings = Settings.model_validate(project["document"])
    sections = []
    for segment in sorted(project["segments"], key=lambda s: s["start_ms"]):
        if not segment["included"] or not segment["transcript"]:
            continue
        if settings.inclusion == "reviewed" and segment.get("review_state") != "reviewed":
            continue
        text = segment.get("corrected_text")
        if text is None:
            text = segment["transcript"]["text"]
        label = ""
        if settings.timestamps:
            label = f'{timestamp(segment["start_ms"])} – {timestamp(segment["end_ms"])}'
        sections.append((label, text.replace("\r\n", "\n").replace("\r", "\n")))
    return Manuscript(settings.title.strip() or project["title"], settings.author.strip(), sections)


def plain(doc, markdown):
    def escape(text):
        if not markdown:
            return text
        return re.sub(r"([\\\x60*_{}\[\]()<>#+.!|~>-])", r"\\\1", text.replace("&", "&amp;"))

    parts = [("# " if markdown else "") + escape(doc.title)]
    if doc.author:
        parts.append(escape(doc.author))
    for label, text in doc.sections:
        parts.append((label + ("  \n" if markdown else "\n") if label else "") + escape(text))
    return ("\n\n".join(parts) + "\n").encode("utf-8")


def word(doc):
    file = Document()
    file.core_properties.author = doc.author
    file.core_properties.title = doc.title
    page = file.sections[0]
    page.left_margin = page.right_margin = page.top_margin = page.bottom_margin = Inches(1)
    for name, size in (("Normal", 12), ("Title", 24), ("Subtitle", 13), ("Caption", 10)):
        style = file.styles[name]
        style.font.name = "Noto Sans Ethiopic"
        style.font.size = Pt(size)
        style.paragraph_format.space_after = Pt(9)
        style.paragraph_format.line_spacing = 1.35
    file.add_heading(doc.title, level=0)
    if doc.author:
        file.add_paragraph(doc.author, "Subtitle")
    for label, text in doc.sections:
        if label:
            file.add_paragraph(label, "Caption").paragraph_format.keep_with_next = True
        for paragraph in text.split("\n\n"):
            file.add_paragraph(paragraph)
    output = BytesIO()
    file.save(output)
    return output.getvalue()


def download(project):
    doc = assemble(project)
    if not doc.sections:
        raise HTTPException(422, "No transcripts match these settings.")
    fmt = project["document"]["format"]
    mime = {"pdf": "application/pdf", "txt": "text/plain", "md": "text/markdown",
            "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"}[fmt]
    name = re.sub(r'[^\w -]', "_", doc.title)[:60].strip() or "Transcript"
    if re.fullmatch(r"(?i:con|prn|aux|nul|com\d|lpt\d)", name):
        name = "_" + name
    headers = {}
    try:
        if fmt == "pdf":
            from .pdf import render_pdf
            data, skipped = render_pdf(doc, Settings.model_validate(project["document"]))
            headers["X-PDF-Skipped-Characters"] = str(skipped)
        else:
            data = word(doc) if fmt == "docx" else plain(doc, fmt == "md")
    except ValueError as exc:
        raise HTTPException(422, "Remove unsupported control characters before exporting.") from exc
    return Response(data, media_type=mime, headers={
        **headers,
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}.{fmt}",
        "Cache-Control": "no-store",
    })
