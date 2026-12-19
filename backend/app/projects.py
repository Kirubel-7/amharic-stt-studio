"""Persistent local projects and optimistic concurrency."""
import json
import math
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from .media import local_only, metadata
from .documents import Settings, download
from .providers import ProviderName as Provider

DATABASE = Path(__file__).resolve().parents[2] / "data" / "projects.sqlite3"
router = APIRouter(prefix="/projects", dependencies=[Depends(local_only)])
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
Milliseconds = Annotated[int, Field(strict=True, ge=0)]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Transcript(StrictModel):
    media_id: UUID
    segment_id: Identifier
    start_ms: Milliseconds
    end_ms: Milliseconds
    provider: Provider
    model: Annotated[str, StringConstraints(min_length=1, max_length=512)]
    text: str
    duration_seconds: Annotated[float, Field(ge=0)]
    processing_seconds: Annotated[float, Field(ge=0)]
    input_tokens: Annotated[int, Field(strict=True, ge=0)] | None
    output_tokens: Annotated[int, Field(strict=True, ge=0)] | None


class Segment(StrictModel):
    id: Identifier
    start_ms: Milliseconds
    end_ms: Milliseconds
    included: bool
    provider: Provider | None = None
    transcript: Transcript | None = None
    corrected_text: str | None = None
    review_state: Literal["transcribed", "in_review", "reviewed"] | None = None

    @model_validator(mode="after")
    def check_segment(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("end_ms must be greater than start_ms")
        if self.transcript and (self.transcript.segment_id != self.id or
                self.transcript.start_ms != self.start_ms or self.transcript.end_ms != self.end_ms):
            raise ValueError("Transcript must match its segment and boundaries")
        if not self.transcript and (self.corrected_text is not None or self.review_state is not None):
            raise ValueError("Review requires a transcript")
        if self.transcript and self.review_state is None:
            self.review_state = "transcribed"
        return self


class ProjectContent(StrictModel):
    document: Settings | None = None
    title: Name
    media_id: UUID | None = None
    default_provider: Provider = "saarai"
    segments: list[Segment] = Field(default_factory=list, max_length=10000)

    @model_validator(mode="after")
    def check_content(self):
        if self.segments and not self.media_id:
            raise ValueError("Segments require a media association")
        if len({s.id for s in self.segments}) != len(self.segments):
            raise ValueError("Segment IDs must be unique")
        for segment in self.segments:
            if segment.transcript and segment.transcript.media_id != self.media_id:
                raise ValueError("Transcript media must match project media")
        for left, right in zip(self.segments, self.segments[1:]):
            if left.end_ms > right.start_ms:
                raise ValueError("Segments must be ordered and non-overlapping")
        return self


class CreateProject(ProjectContent):
    pass


class UpdateProject(ProjectContent):
    revision: Annotated[int, Field(strict=True, ge=1)]


@contextmanager
def connect():
    connection = sqlite3.connect(DATABASE, timeout=10)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def initialize():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS inference_settings (
            provider_id TEXT PRIMARY KEY, settings TEXT NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS projects (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL, revision INTEGER NOT NULL,
            media_id TEXT, default_provider TEXT NOT NULL, segments TEXT NOT NULL
        )""")
        if "document" not in {row["name"] for row in db.execute("PRAGMA table_info(projects)")}:
            db.execute("ALTER TABLE projects ADD COLUMN document TEXT")


def now():
    return datetime.now(timezone.utc).isoformat()


def serialize(row):
    return {**dict(row), "segments": json.loads(row["segments"]),
            "document": json.loads(row["document"]) if row["document"] else Settings(title=row["title"]).model_dump()}


def validate_media(content):
    if content.media_id:
        item = metadata(content.media_id)
        duration = math.floor(item.duration_seconds * 1000 + 0.5)
        if any(segment.end_ms > duration for segment in content.segments):
            raise HTTPException(422, "Segments must fit within the media duration.")


@router.post("", status_code=201)
def create_project(body: CreateProject):
    validate_media(body)
    project_id, timestamp = str(uuid4()), now()
    with connect() as db:
        db.execute("INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                   (project_id, body.title, timestamp, timestamp, 1,
                    str(body.media_id) if body.media_id else None, body.default_provider,
                    json.dumps([s.model_dump(mode="json") for s in body.segments], ensure_ascii=False),
                    body.document.model_dump_json() if body.document else None))
        row = db.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
    return serialize(row)


@router.get("")
def list_projects():
    with connect() as db:
        rows = db.execute("SELECT * FROM projects ORDER BY updated_at DESC, id").fetchall()
    return [serialize(row) for row in rows]


@router.get("/{project_id}")
def get_project(project_id: UUID):
    with connect() as db:
        row = db.execute("SELECT * FROM projects WHERE id = ?", (str(project_id),)).fetchone()
    if row is None:
        raise HTTPException(404, "Project not found.")
    return serialize(row)


@router.put("/{project_id}")
def update_project(project_id: UUID, body: UpdateProject):
    validate_media(body)
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT * FROM projects WHERE id = ?", (str(project_id),)).fetchone()
        if previous is None:
            raise HTTPException(404, "Project not found.")
        if previous["revision"] != body.revision:
            raise HTTPException(409, "Project has changed. Reload before saving.")
        old = {item["id"]: item for item in json.loads(previous["segments"])}
        segments = [s.model_dump(mode="json") for s in body.segments]
        for segment in segments:
            prior = old.get(segment["id"])
            if (prior and segment["transcript"] and
                    (previous["media_id"] != (str(body.media_id) if body.media_id else None) or
                     prior["start_ms"] != segment["start_ms"] or prior["end_ms"] != segment["end_ms"]) and
                    segment["transcript"] == prior.get("transcript")):
                segment["transcript"] = None
                segment["corrected_text"] = None
                segment["review_state"] = None
        db.execute("""UPDATE projects SET title=?, updated_at=?, revision=revision+1,
                   media_id=?, default_provider=?, segments=?, document=COALESCE(?, document)
                   WHERE id=? AND revision=?""",
                   (body.title, now(), str(body.media_id) if body.media_id else None, body.default_provider,
                    json.dumps(segments, ensure_ascii=False), body.document.model_dump_json() if body.document else None,
                    str(project_id), body.revision))
        row = db.execute("SELECT * FROM projects WHERE id = ?", (str(project_id),)).fetchone()
    return serialize(row)


@router.get("/{project_id}/export")
def export_project(project_id: UUID, revision: int):
    project = get_project(project_id)
    if project["revision"] != revision:
        raise HTTPException(409, "Project changed. Reopen the latest revision before downloading.")
    return download(project)
