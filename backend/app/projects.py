"""Persistent local projects and optimistic concurrency."""
import json
import math
import re
import sqlite3
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from . import media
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


class Highlight(StrictModel):
    start: Annotated[int, Field(strict=True, ge=0)]
    end: Annotated[int, Field(strict=True, gt=0)]


class Review(StrictModel):
    highlights: list[Highlight] = Field(default_factory=list)
    transcript: Transcript | None = None
    corrected_text: str | None = None
    review_state: Literal["transcribed", "in_review", "reviewed"] | None = None

    @model_validator(mode="after")
    def check_review(self):
        if self.highlights:
            if not self.transcript:
                raise ValueError("Highlights require a transcript")
            text = self.corrected_text if self.corrected_text is not None else self.transcript.text
            # Browser textarea offsets count UTF-16 units with normalized line breaks.
            text = text.replace("\r\n", "\n").replace("\r", "\n")
            length = len(text.encode("utf-16-le")) // 2
            previous = 0
            for marker in self.highlights:
                if not previous <= marker.start < marker.end <= length:
                    raise ValueError("Invalid or overlapping highlight")
                previous = marker.end
        if not self.transcript and (self.corrected_text is not None or self.review_state is not None):
            raise ValueError("Review requires a transcript")
        if self.transcript and self.review_state is None:
            self.review_state = "transcribed"
        return self


class Segment(Review):
    id: Identifier
    start_ms: Milliseconds
    end_ms: Milliseconds
    included: bool
    provider: Provider | None = None
    alternatives: dict[Provider, Review] = Field(default_factory=dict)

    @model_validator(mode="after")
    def check_segment(self):
        if self.end_ms <= self.start_ms:
            raise ValueError("end_ms must be greater than start_ms")
        for provider, review in self.alternatives.items():
            if not review.transcript or review.transcript.provider != provider:
                raise ValueError("Saved transcript must match its provider")
            if self.transcript and provider == self.transcript.provider:
                raise ValueError("Duplicate provider result")
        for review in [self, *self.alternatives.values()]:
            result = review.transcript
            if result and (result.segment_id != self.id or result.start_ms != self.start_ms
                           or result.end_ms != self.end_ms):
                raise ValueError("Transcript must match its segment and boundaries")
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
            for review in [segment, *segment.alternatives.values()]:
                if review.transcript and review.transcript.media_id != self.media_id:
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
    project_id, timestamp = str(uuid4()), now()
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        validate_media(body)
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


def linked(path: Path) -> bool:
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def managed_files(folder: Path) -> list[Path]:
    # Published imports are flat UUID directories. Never traverse links or staging.
    if not re.fullmatch("[0-9a-f]{32}", folder.name) or not folder.is_dir():
        return []
    if any(linked(path) for path in (folder.parent.parent, folder.parent, folder)):
        return []
    manifest = folder / "metadata.json"
    files = list(folder.iterdir())
    if manifest not in files or any(linked(f) or not f.is_file() for f in files):
        return []
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("id") != str(UUID(folder.name)):
            return []
    except ValueError:
        return []
    return [f for f in files if f != manifest] + [manifest]


def media_storage(*, cleanup=False, only: UUID | None = None):
    total = unused = failed = 0
    removed = []
    with connect() as db:
        # Serialize reference checks and deletion with project creation and saves.
        if cleanup:
            db.execute("BEGIN IMMEDIATE")
        referenced = {row[0] for row in db.execute("SELECT media_id FROM projects WHERE media_id IS NOT NULL")}
        root = media.MEDIA_ROOT
        folders = [media.media_folder(only)] if only else (root.iterdir() if root.is_dir() else [])
        for folder in folders:
            try:
                files = managed_files(folder)
                if not files:
                    continue
                identifier = str(UUID(folder.name))
                size = sum(f.stat().st_size for f in files)
                if identifier not in referenced:
                    if cleanup:
                        for file in files:
                            file.unlink()
                        folder.rmdir()
                        removed.append(identifier)
                        continue
                    unused += size
                total += size
            except OSError:
                failed += 1
    return {"total_bytes": total, "unused_bytes": unused, "removed": removed, "failed": failed}


@router.get("/storage/media")
def storage_usage():
    return media_storage()


@router.post("/storage/media/cleanup")
def cleanup_media():
    return media_storage(cleanup=True)


@router.delete("/{project_id}")
def delete_project(project_id: UUID):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT media_id FROM projects WHERE id = ?", (str(project_id),)).fetchone()
        if row is None:
            raise HTTPException(404, "Project not found.")
        db.execute("DELETE FROM projects WHERE id = ?", (str(project_id),))
    # Commit first so a rollback can never restore a project with missing media.
    if row["media_id"]:
        return media_storage(cleanup=True, only=UUID(row["media_id"]))
    return {"removed": [], "failed": 0}


@router.get("/{project_id}")
def get_project(project_id: UUID):
    with connect() as db:
        row = db.execute("SELECT * FROM projects WHERE id = ?", (str(project_id),)).fetchone()
    if row is None:
        raise HTTPException(404, "Project not found.")
    return serialize(row)


@router.put("/{project_id}")
def update_project(project_id: UUID, body: UpdateProject):
    with connect() as db:
        db.execute("BEGIN IMMEDIATE")
        previous = db.execute("SELECT * FROM projects WHERE id = ?", (str(project_id),)).fetchone()
        if previous is None:
            raise HTTPException(404, "Project not found.")
        if previous["revision"] != body.revision:
            raise HTTPException(409, "Project has changed. Reload before saving.")
        validate_media(body)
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
                segment["highlights"] = []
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
