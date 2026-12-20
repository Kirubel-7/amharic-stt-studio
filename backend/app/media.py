import errno
import json
import logging
import math
import re
import shutil
import subprocess
import sys
import time
import wave
from array import array
from base64 import b64encode
from contextlib import contextmanager
from contextvars import ContextVar
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore, Lock
from typing import BinaryIO, Annotated, Literal
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import anyio
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect


MEDIA_ROOT = Path(__file__).resolve().parents[2] / "data" / "media"
logger = logging.getLogger(__name__)
MAX_BYTES = 5 * 1024**3
YOUTUBE_MAX_BYTES = 1024**3
WRITE_CHUNK_BYTES = 1024**2
DISK_FULL = "Insufficient disk space for media. Free space on the drive containing data/media and retry."
MAX_DURATION = 4 * 60 * 60
_operations = BoundedSemaphore(2)
_waveform_lock = Lock()
_loopback = {"127.0.0.1", "localhost", "::1"}
_input_options = [
    "-protocol_whitelist", "file",
    "-format_whitelist", "wav,mp3,mov,matroska,webm,flac,ogg,aac",
]

AudioFormat = Literal["wav", "mp3", "m4a", "flac"]
Output = Literal["speech", "wav", "mp3", "m4a", "flac"]
_audio_codecs = {
    "wav": ("pcm_s16le", "audio/wav"),
    "mp3": ("libmp3lame", "audio/mpeg"),
    "m4a": ("aac", "audio/mp4"),
    "flac": ("flac", "audio/flac"),
}


class Stream(BaseModel):
    index: int
    kind: Literal["audio", "video"]
    codec: str
    channels: int | None = None
    sample_rate: int | None = None
    width: int | None = None
    height: int | None = None


class Media(BaseModel):
    id: UUID
    name: str
    source: Literal["local", "youtube"]
    duration_seconds: float
    size_bytes: int
    format: str
    streams: list[Stream]
    playback_kind: Literal["audio", "video"]
    playback_mime: str
    playback_uses_original: bool


class Conversion(BaseModel):
    media_id: UUID
    output: Output
    format: AudioFormat
    size_bytes: int


class WaveformPeaks(BaseModel):
    interval_ms: int
    peaks: str


class YouTubeImport(BaseModel):
    url: Annotated[str, Field(max_length=2048)]


def local_only(request: Request) -> None:
    origin = request.headers.get("origin")
    if (
        request.url.hostname not in _loopback
        or request.client is None
        or request.client.host not in _loopback
        or request.headers.get("sec-fetch-site") == "cross-site"
        or (origin is not None and not re.fullmatch(r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?", origin))
    ):
        raise HTTPException(403, "Media services are available only on this computer.")


router = APIRouter(prefix="/media", dependencies=[Depends(local_only)])


# Only active requests are tracked. The POST remains authoritative for completion and errors.
_imports: dict[UUID, tuple[str, Path | None]] = {}
_import_lock = Lock()
# AnyIO copies the request context into the inspection worker.
_current_token = ContextVar[UUID | None]("media_token", default=None)
_uploads: dict[UUID, anyio.CancelScope] = {}
_processes: dict[UUID, subprocess.Popen] = {}
_cancelled: dict[UUID, float] = {}


def check_cancelled():
    if _current_token.get() in _cancelled:
        raise HTTPException(409, "Media operation cancelled.")


@router.post("/progress/{token}/cancel")
async def cancel_import(token: UUID) -> dict:
    with _import_lock:
        # Cancellation can reach the server before the upload or conversion POST.
        now = time.monotonic()
        for old, timestamp in list(_cancelled.items()):
            if old not in _imports and now - timestamp > 120:
                del _cancelled[old]
        _cancelled[token] = now
        if token in _uploads:
            _uploads[token].cancel()
        process = _processes.get(token)
        if process and process.poll() is None:
            process.kill()
        return {"stage": "cancelled"}


@contextmanager
def track_import(token: UUID | None):
    if token is not None:
        with _import_lock:
            if token in _imports:
                raise HTTPException(409, "This import is already running.")
            _imports[token] = ("uploading", None)
    previous = _current_token.set(token)
    try:
        check_cancelled()
        yield
    finally:
        _current_token.reset(previous)
        if token is not None:
            with _import_lock:
                _imports.pop(token)


def set_stage(token: UUID | None, stage: str, log: Path | None = None):
    if token is not None:
        with _import_lock:
            check_cancelled()
            _imports[token] = (stage, log)


@router.get("/progress/{token}")
def import_progress(token: UUID) -> dict:
    with _import_lock:
        if token in _cancelled:
            return {"stage": "cancelled"}
        stage, log = _imports.get(token, (None, None))
        result = {"stage": stage}
        if log:
            try:
                with log.open("rb") as stream:
                    stream.seek(max(0, log.stat().st_size - 4096))
                    lines = stream.read().split(b"\n")
            except OSError:
                return result
    if log:
        for line in reversed(lines[:-1]):
            fields = line.split()
            if len(fields) == 5 and fields[0] == b"stats":
                for key, raw in zip(("downloaded", "total", "speed", "eta"), fields[1:]):
                    try:
                        value = float(raw)
                    except ValueError:
                        continue
                    if math.isfinite(value) and value >= 0:
                        result[key] = value
                break
    return result


@contextmanager
def operation_slot():
    if not _operations.acquire(blocking=False):
        raise HTTPException(503, "Media preparation is busy. Try again shortly.")
    try:
        yield
    except OSError as exc:
        if exc.errno == errno.ENOSPC or getattr(exc, "winerror", None) in (39, 112):
            raise HTTPException(507, DISK_FULL) from exc
        logger.exception("Media storage operation failed.")
        raise HTTPException(507, "Could not write media to local storage. Check available space and permissions.") from exc
    finally:
        _operations.release()


def clean_staging() -> None:
    staging = MEDIA_ROOT / ".staging"
    if staging.is_dir():
        for folder in staging.glob("work-*"):
            try:
                if not folder.is_symlink() and folder.is_dir() and time.time() - folder.stat().st_mtime > 86400:
                    shutil.rmtree(folder)
            except OSError:
                logger.warning("Could not clear an abandoned media operation.", exc_info=True)


def staging_folder():
    staging = MEDIA_ROOT / ".staging"
    staging.mkdir(parents=True, exist_ok=True)
    return TemporaryDirectory(prefix="work-", dir=staging, ignore_cleanup_errors=True)


def executable(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise HTTPException(503, f"{name} is unavailable. Install FFmpeg and add both tools to PATH.")
    return path


def run_tool(args: list[str], timeout: int, failure: str, status: int, *, capture_errors: bool = False, stdout: BinaryIO | None = None) -> str:
    try:
        options = dict(stdin=subprocess.DEVNULL, stdout=stdout or subprocess.PIPE,
                       stderr=subprocess.PIPE if capture_errors else subprocess.DEVNULL,
                       encoding="utf-8", errors="replace")
        token = _current_token.get()
        if token is None:
            return subprocess.run(args, **options, timeout=timeout, check=True).stdout or ""
        with _import_lock:
            check_cancelled()
            process = subprocess.Popen(args, **options)
            _processes[token] = process
        try:
            with process:
                try:
                    output, errors = process.communicate(timeout=timeout)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.communicate()
                    raise
        finally:
            with _import_lock:
                del _processes[token]
        check_cancelled()
        if process.returncode:
            raise subprocess.CalledProcessError(process.returncode, args, stderr=errors)
        return output or ""
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(504, f"{failure} The operation timed out.") from exc
    except subprocess.CalledProcessError as exc:
        if exc.stderr and "no space left on device" in exc.stderr.lower():
            raise HTTPException(507, DISK_FULL) from exc
        raise HTTPException(status, failure) from exc
    except OSError as exc:
        raise HTTPException(503, "Could not start a required media tool.") from exc


def probe(path: Path) -> dict:
    return json.loads(run_tool([
        executable("ffprobe"), "-v", "error", *_input_options, "-show_format", "-show_streams",
        "-of", "json", str(path),
    ], 30, "This file is not readable supported audio or video.", 422))


def ffmpeg(path: Path, options: list[str], output: Path, failure: str) -> None:
    run_tool([
        executable("ffmpeg"), "-v", "error", "-nostdin", "-xerror",
        "-copyts", "-start_at_zero", *_input_options, "-i", str(path),
        "-map_metadata", "-1", "-map_chapters", "-1", *options, str(output),
    ], 1200, failure, 422, capture_errors=True)


def display_name(name: str) -> str:
    leaf = name.replace("\\", "/").rsplit("/", 1)[-1]
    return "".join(char for char in leaf if char.isprintable()).strip()[:200] or "Imported media"


def inspect_and_publish(folder: Path, name: str, source: Literal["local", "youtube"], token: UUID | None = None) -> Media:
    set_stage(token, "inspecting")
    path = folder / "source"
    size = path.stat().st_size
    check_size(size, source)
    info = probe(path)
    container = info.get("format", {})
    try:
        duration = float(container.get("duration", 0))
    except (TypeError, ValueError):
        duration = 0
    if not math.isfinite(duration) or not 0 < duration <= MAX_DURATION:
        raise HTTPException(422, "Media must have a measurable duration of up to four hours.")
    streams = [
        Stream(
            index=stream["index"], kind=stream["codec_type"], codec=stream.get("codec_name", "unknown"),
            channels=stream.get("channels"), sample_rate=stream.get("sample_rate"),
            width=stream.get("width"), height=stream.get("height"),
        )
        for stream in info.get("streams", [])
        if stream.get("codec_type") in ("audio", "video")
        and not stream.get("disposition", {}).get("attached_pic")
    ]
    audio = next((stream for stream in streams if stream.kind == "audio"), None)
    video = next((stream for stream in streams if stream.kind == "video"), None)
    if audio is None and video is None:
        raise HTTPException(422, "No usable audio or video stream was found.")

    format_name = container["format_name"].split(",")[0]
    if format_name == "mov":
        brand = container.get("tags", {}).get("major_brand", "").strip().lower()
        format_name = "mov" if brand == "qt" else ("m4a" if video is None else "mp4")
    # FFprobe shares one demuxer for Matroska and WebM. Check the EBML doctype.
    if format_name == "matroska":
        with path.open("rb") as file:
            if b"\x42\x82\x84webm" in file.read(1024):
                format_name = "webm"

    mime = None
    if video and format_name == "mp4" and video.codec == "h264" and (audio is None or audio.codec == "aac"):
        mime = "video/mp4"
    elif not video and audio:
        if (format_name, audio.codec) in {("wav", "pcm_s16le"), ("mp3", "mp3"), ("m4a", "aac")}:
            mime = {"wav": "audio/wav", "mp3": "audio/mpeg", "m4a": "audio/mp4"}[format_name]
    original = mime is not None
    if not original:
        set_stage(token, "converting")
        if video:
            mime = "video/mp4"
            options = [
                "-map", f"0:{video.index}", "-vf", "scale=w='min(1280,iw)':h=-2,scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            ]
            if audio:
                options += ["-map", f"0:{audio.index}", "-c:a", "aac"]
            ffmpeg(path, [*options, "-movflags", "+faststart"], folder / "preview.mp4",
                   "Could not create a browser video preview. Check the media and FFmpeg's H.264 support.")
        elif audio:
            mime = "audio/mp4"
            ffmpeg(path, ["-map", f"0:{audio.index}", "-c:a", "aac", "-movflags", "+faststart"],
                   folder / "preview.m4a", "Could not create a browser audio preview.")
    assert mime is not None
    media = Media(
        id=uuid4(), name=display_name(name), source=source, duration_seconds=duration,
        size_bytes=size, format=format_name, streams=streams, playback_kind="video" if video else "audio",
        playback_mime=mime, playback_uses_original=original,
    )
    (folder / "metadata.json").write_text(media.model_dump_json(), encoding="utf-8")
    with _import_lock:
        check_cancelled()
        folder.rename(MEDIA_ROOT / media.id.hex)
    return media


def youtube_url(value: str) -> str:
    try:
        parts = urlsplit(value.strip())
        if parts.scheme != "https" or parts.username or parts.password or parts.port is not None:
            raise ValueError
        if parts.hostname == "youtu.be":
            video_id = parts.path.removeprefix("/")
        elif parts.hostname in {"youtube.com", "www.youtube.com", "m.youtube.com"}:
            if parts.path == "/watch":
                video_id = parse_qs(parts.query).get("v", [""])[0]
            else:
                match = re.fullmatch(r"/(?:shorts|live|embed)/([^/]+)", parts.path)
                video_id = match[1] if match else ""
        else:
            raise ValueError
        if re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
            return f"https://www.youtube.com/watch?v={video_id}"
    except ValueError:
        pass
    raise HTTPException(422, "Enter an HTTPS link to a single YouTube video.")


def downloader() -> list[str]:
    if find_spec("yt_dlp") is not None:
        return [sys.executable, "-m", "yt_dlp"]
    path = shutil.which("yt-dlp")
    if path:
        return [path]
    raise HTTPException(503, "yt-dlp is unavailable. Install the optional media requirements.")


def check_size(size: int, source: Literal["local", "youtube"] = "local") -> None:
    limit = YOUTUBE_MAX_BYTES if source == "youtube" else MAX_BYTES
    if size > limit:
        raise HTTPException(413, f"Media exceeds the {limit / 1024**3:g} GiB limit.")


@router.post("/upload", status_code=201)
async def upload(request: Request, filename: Annotated[str, Query(min_length=1, max_length=512)], token: UUID | None = None) -> Media:
    if request.headers.get("content-type") != "application/octet-stream":
        raise HTTPException(415, "Send the media file as application/octet-stream.")
    length = request.headers.get("content-length", "")
    expected = int(length) if length.isdecimal() else None
    if expected is not None:
        check_size(expected)
    with operation_slot(), staging_folder() as temporary, track_import(token):
        folder = Path(temporary)
        if expected and shutil.disk_usage(folder).free < expected:
            raise HTTPException(507, DISK_FULL)
        size = 0
        try:
            async with await anyio.open_file(folder / "source", "wb") as file:
                with anyio.fail_after(1200) as scope:
                    if token is not None:
                        _uploads[token] = scope
                    check_cancelled()
                    async for chunk in request.stream():
                        size += len(chunk)
                        check_size(size)
                        data = memoryview(chunk)
                        for offset in range(0, len(data), WRITE_CHUNK_BYTES):
                            await file.write(data[offset:offset + WRITE_CHUNK_BYTES])
        except (ClientDisconnect, TimeoutError) as exc:
            raise HTTPException(408, "The media upload was interrupted.") from exc
        finally:
            if token is not None:
                _uploads.pop(token, None)
        check_cancelled()
        if expected is not None and size != expected:
            raise HTTPException(408, "The media upload was interrupted.")
        if not size:
            raise HTTPException(422, "The uploaded file is empty.")
        return await anyio.to_thread.run_sync(inspect_and_publish, folder, filename, "local", token)


@router.post("/youtube", status_code=201, max_body_size=4096)
def import_youtube(body: YouTubeImport, token: UUID | None = None) -> Media:
    url = youtube_url(body.url)
    tool = downloader()
    executable("ffprobe")
    with operation_slot(), staging_folder() as temporary, track_import(token):
        folder = Path(temporary)
        args = [
            *tool, "--ignore-config", "--no-plugin-dirs", "--no-remote-components", "--js-runtimes", "node",
            "--use-extractors", "youtube", "--no-playlist", "--progress", "--newline", "--no-warnings",
            "--progress-template", "download:stats %(progress.downloaded_bytes)s %(progress.total_bytes)s "
            "%(progress.speed)s %(progress.eta)s",
            "--socket-timeout", "20", "--retries", "2", "--max-filesize", str(YOUTUBE_MAX_BYTES),
            "--match-filters", f"!is_live & !is_upcoming & duration <= {MAX_DURATION}",
            "-f", "b[protocol=https]", "--no-simulate", "--print", "after_move:%(title)j",
            "-o", str(folder / "source"), "--", url,
        ]
        log = folder / "download.log"
        with log.open("wb") as stream:
            set_stage(token, "downloading", log)
            run_tool(args, 900, "YouTube retrieval failed. Check the link, network, and video availability.",
                     502, stdout=stream)
        set_stage(token, "inspecting")
        with log.open(encoding="utf-8", errors="replace") as stream:
            title = next((line for line in stream if line.startswith('"')), "")
        log.unlink()
        if not (folder / "source").is_file():
            raise HTTPException(422, "YouTube did not provide an eligible video within the size and duration limits.")
        return inspect_and_publish(folder, json.loads(title.strip()) if title.strip() else "YouTube video", "youtube", token)


def media_folder(media_id: UUID) -> Path:
    return MEDIA_ROOT / media_id.hex


@router.get("/{media_id}")
def metadata(media_id: UUID) -> Media:
    manifest = media_folder(media_id) / "metadata.json"
    if not manifest.is_file():
        raise HTTPException(404, "Media was not found.")
    return Media.model_validate_json(manifest.read_text(encoding="utf-8"))


@router.head("/{media_id}/playback", include_in_schema=False)
@router.get("/{media_id}/playback")
def playback(media_id: UUID) -> FileResponse:
    media = metadata(media_id)
    filename = "source" if media.playback_uses_original else (
        "preview.mp4" if media.playback_kind == "video" else "preview.m4a"
    )
    path = media_folder(media_id) / filename
    if not path.is_file():
        raise HTTPException(404, "Media playback file was not found.")
    return FileResponse(path, media_type=media.playback_mime, headers={"X-Content-Type-Options": "nosniff"})


def output_format(output: Output) -> AudioFormat:
    return "wav" if output == "speech" else output


def speech_peaks(path: Path) -> WaveformPeaks:
    interval_ms = 20
    frames_per_peak = 320
    peaks = bytearray()
    with wave.open(str(path), "rb") as audio:
        if (audio.getframerate(), audio.getnchannels(), audio.getsampwidth()) != (16000, 1, 2):
            raise wave.Error("Expected 16 kHz mono PCM")
        while block := audio.readframes(frames_per_peak * 128):
            samples = array("h")
            samples.frombytes(block)
            if sys.byteorder != "little":
                samples.byteswap()
            for offset in range(0, len(samples), frames_per_peak):
                window = samples[offset:offset + frames_per_peak]
                peaks.extend(((min(window) >> 8) & 255, (max(window) >> 8) & 255))
    return WaveformPeaks(interval_ms=interval_ms, peaks=b64encode(peaks).decode("ascii"))


@router.get("/{media_id}/waveform")
def waveform(media_id: UUID) -> WaveformPeaks:
    metadata(media_id)
    folder = media_folder(media_id)
    prepared = folder / "audio-speech.wav"
    if not prepared.is_file():
        raise HTTPException(409, "Prepare transcription audio before opening the waveform.")
    target = folder / "waveform-v1.json"
    with _waveform_lock:
        if target.is_file():
            return WaveformPeaks.model_validate_json(target.read_text(encoding="utf-8"))
        with operation_slot(), staging_folder() as temporary:
            try:
                peaks = speech_peaks(prepared)
            except (wave.Error, EOFError) as exc:
                raise HTTPException(422, "The prepared WAV could not be read.") from exc
            pending = Path(temporary) / target.name
            pending.write_text(peaks.model_dump_json(), encoding="utf-8")
            pending.replace(target)
        return peaks


@router.post("/{media_id}/convert/{output}")
def convert(media_id: UUID, output: Output, token: UUID | None = None) -> Conversion:
    with track_import(token):
        set_stage(token, "converting")
        return convert_audio(media_id, output)


def convert_audio(media_id: UUID, output: Output) -> Conversion:
    media = metadata(media_id)
    audio = next((stream for stream in media.streams if stream.kind == "audio"), None)
    if audio is None:
        raise HTTPException(422, "This media has no audio stream to convert.")
    format_name = output_format(output)
    folder = media_folder(media_id)
    target = folder / f"audio-{output}.{format_name}"
    if not target.is_file():
        options = ["-map", f"0:{audio.index}", "-vn", "-c:a", _audio_codecs[format_name][0]]
        if output == "speech":
            options += ["-ac", "1", "-af", "aresample=16000:async=1:first_pts=0,apad",
                        "-t", f"{media.duration_seconds:.6f}"]
        with operation_slot(), staging_folder() as temporary:
            pending = Path(temporary) / target.name
            ffmpeg(folder / "source", options, pending, "Audio conversion failed. Check the source and FFmpeg encoders.")
            with _import_lock:
                check_cancelled()
                if not target.is_file():
                    pending.rename(target)
    return Conversion(media_id=media_id, output=output, format=format_name, size_bytes=target.stat().st_size)


@router.head("/{media_id}/download/{output}", include_in_schema=False)
def segment_output():
    # Request-scoped dependency keeps the file alive through streaming and
    # removes it on completion, extraction failure or disconnect.
    with staging_folder() as temporary:
        yield Path(temporary) / "segment.wav"


@router.get("/{media_id}/segment.wav")
def download_segment(media_id: UUID, start_ms: int, end_ms: int,
                     target: Annotated[Path, Depends(segment_output)]) -> FileResponse:
    media = metadata(media_id)
    if not 0 <= start_ms < end_ms <= math.floor(media.duration_seconds * 1000 + 0.5):
        raise HTTPException(422, "Choose a segment inside the recording.")
    audio = next((stream for stream in media.streams if stream.kind == "audio"), None)
    if not audio or not audio.sample_rate:
        raise HTTPException(422, "No usable source audio stream.")
    source = media_folder(media_id) / "source"
    rate = audio.sample_rate
    start = (start_ms * rate + 500) // 1000
    end = (end_ms * rate + 500) // 1000
    with operation_slot():
        stream = next(s for s in probe(source)["streams"] if s["index"] == audio.index)
        bits = int(stream.get("bits_per_raw_sample") or stream.get("bits_per_sample") or 0)
        if audio.codec in {"pcm_f32le", "pcm_f32be", "pcm_f64le", "pcm_f64be"}:
            codec = audio.codec[:-2] + "le"
        else:
            codec = "pcm_s32le" if bits > 24 else "pcm_s24le" if bits > 16 else "pcm_s16le"
        # Align delayed audio to the same timeline as speech preparation,
        # retaining the original sample rate and channel layout.
        filters = (f"aresample={rate}:async=1:first_pts=0,apad,"
                   f"atrim=start_sample={start}:end_sample={end},asetpts=PTS-STARTPTS")
        ffmpeg(source, ["-map", f"0:{audio.index}", "-vn", "-c:a", codec, "-af", filters],
               target, "Could not export segment audio.")
    return FileResponse(target, media_type="audio/wav")


@router.get("/{media_id}/download/{output}")
def download(media_id: UUID, output: Output) -> FileResponse:
    media = metadata(media_id)
    format_name = output_format(output)
    target = media_folder(media_id) / f"audio-{output}.{format_name}"
    if not target.is_file():
        raise HTTPException(404, "Converted audio was not found.")
    filename = f"{Path(media.name).stem}-{output}.{format_name}"
    return FileResponse(target, filename=filename, media_type=_audio_codecs[format_name][1])
