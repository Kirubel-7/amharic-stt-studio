import io
import shutil
import subprocess
import tempfile
import unittest
import wave
from base64 import b64decode
from pathlib import Path
from unittest.mock import patch
from uuid import UUID

import anyio
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

from app import media
from app.main import app


class MediaApiTests(unittest.TestCase):
    def setUp(self):
        self.storage = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(self.storage) / "media"
        self.enterContext(patch.object(media, "MEDIA_ROOT", self.root))
        self.client = self.enterContext(TestClient(
            app, base_url="http://localhost", client=("127.0.0.1", 54000)
        ))

    def upload(self, contents: bytes, name="test.wav"):
        return self.client.post(
            "/media/upload", params={"filename": name}, content=contents,
            headers={"Content-Type": "application/octet-stream"},
        )

    def test_blocks_cross_site_and_non_loopback_host(self):
        for headers in [{"Origin": "https://example.test"}, {"Host": "example.test"}]:
            with self.subTest(headers=headers):
                self.assertEqual(self.client.get("/media/00000000-0000-0000-0000-000000000000", headers=headers).status_code, 403)

    def test_rejects_invalid_youtube_urls_without_calling_downloader(self):
        with patch.object(media, "downloader") as downloader:
            for url in [
                "https://www.youtube.com.evil.test/watch?v=abcdefghijk",
                "https://www.youtube.com/playlist?list=abc",
                "https://user@www.youtube.com/watch?v=abcdefghijk",
                "https://youtu.be:8443/abcdefghijk",
                "http://youtu.be/abcdefghijk",
            ]:
                with self.subTest(url=url):
                    self.assertEqual(self.client.post("/media/youtube", json={"url": url, "authorized": True}).status_code, 422)
            downloader.assert_not_called()
        self.assertEqual(self.client.post(
            "/media/youtube", json={"url": "https://youtu.be/abcdefghijk", "authorized": False}
        ).status_code, 422)

    def test_missing_tools_are_reported(self):
        with patch.object(media.shutil, "which", return_value=None), patch.object(media, "find_spec", return_value=None):
            response = self.upload(b"fake file")
            self.assertEqual(response.status_code, 503)
            self.assertIn("ffprobe", response.json()["detail"])
            response = self.client.post("/media/youtube", json={"url": "https://youtu.be/abcdefghijk", "authorized": True})
            self.assertEqual(response.status_code, 503)
            self.assertIn("yt-dlp", response.json()["detail"])
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_failed_youtube_download_uses_canonical_url_and_cleans_partial_file(self):
        def fail(args, **kwargs):
            output = Path(args[args.index("-o") + 1])
            output.with_suffix(".part").write_bytes(b"partial")
            self.assertEqual(args[-1], "https://www.youtube.com/watch?v=abcdefghijk")
            self.assertIn("--ignore-config", args)
            raise subprocess.CalledProcessError(1, args)

        with (
            patch.object(media, "downloader", return_value=["fake-yt-dlp"]),
            patch.object(media, "executable", return_value="ffprobe"),
            patch.object(media.subprocess, "run", side_effect=fail),
        ):
            response = self.client.post("/media/youtube", json={
                "url": "https://youtu.be/abcdefghijk?si=ignored", "authorized": True,
            })
        self.assertEqual(response.status_code, 502)
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_upload_limit_and_invalid_identifier(self):
        with patch.object(media, "MAX_BYTES", 2):
            self.assertEqual(self.upload(b"abc").status_code, 413)
        self.assertEqual(self.client.get("/media/..%2FREADME.md/playback").status_code, 404)

    def test_interrupted_upload_cleans_partial_file(self):
        messages = iter([
            {"type": "http.request", "body": b"partial data", "more_body": True},
            {"type": "http.disconnect"},
        ])

        async def receive():
            return next(messages)

        request = Request({
            "type": "http", "headers": [(b"content-type", b"application/octet-stream")],
        }, receive)
        with self.assertRaises(HTTPException) as error:
            anyio.run(media.upload, request, "interrupted.wav")
        self.assertEqual(error.exception.status_code, 408)
        self.assertEqual(list((self.root / ".staging").iterdir()), [])


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg and FFprobe are required")
class MediaIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = self.folder / "media"
        self.enterContext(patch.object(media, "MEDIA_ROOT", self.root))
        self.client = self.enterContext(TestClient(
            app, base_url="http://localhost", client=("127.0.0.1", 54000)
        ))

    def generate(self, filename: str, *options: str) -> Path:
        target = self.folder / filename
        subprocess.run(["ffmpeg", "-v", "error", "-nostdin", *options, str(target)], check=True)
        return target

    def upload(self, path: Path, filename: str | None = None):
        return self.client.post(
            "/media/upload", params={"filename": filename or path.name}, content=path.read_bytes(),
            headers={"Content-Type": "application/octet-stream"},
        )

    def test_audio_upload_round_trip_and_all_standalone_formats(self):
        source = self.generate("source.wav", "-f", "lavfi", "-i", "sine=d=1:r=44100", "-ac", "2")
        result = self.upload(source, "../../recording.mp4")
        self.assertEqual(result.status_code, 201, result.text)
        info = result.json()
        self.assertEqual((info["name"], info["format"], info["duration_seconds"]), ("recording.mp4", "wav", 1))
        self.assertEqual(info["streams"][0]["sample_rate"], 44100)
        self.assertEqual(info["size_bytes"], source.stat().st_size)
        url = f"/media/{info['id']}"
        self.assertEqual(self.client.get(url).json(), info)
        original = self.client.get(f"{url}/playback")
        self.assertEqual(original.content, source.read_bytes())
        self.assertEqual(self.client.head(f"{url}/playback").status_code, 200)
        partial = self.client.get(f"{url}/playback", headers={"Range": "bytes=8-23"})
        self.assertEqual(partial.status_code, 206)
        self.assertEqual(partial.content, original.content[8:24])
        self.assertIn("bytes 8-23/", partial.headers["content-range"])

        for fmt in ("wav", "mp3", "m4a", "flac"):
            with self.subTest(format=fmt):
                result = self.client.post(f"{url}/convert/{fmt}")
                self.assertEqual(result.status_code, 200, result.text)
                output = self.client.get(f"{url}/download/{fmt}")
                self.assertIn(f".{fmt}", output.headers["content-disposition"])
                self.assertEqual(len(output.content), result.json()["size_bytes"])
                artifact = self.folder / f"download.{fmt}"
                artifact.write_bytes(output.content)
                self.assertEqual(media.probe(artifact)["streams"][0]["codec_type"], "audio")
        self.assertEqual(self.client.get(f"{url}/playback").content, original.content)

    def test_video_preview_and_speech_audio_keep_timeline(self):
        source = self.generate(
            "delayed.mkv", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:d=3",
            "-itsoffset", "0.75", "-f", "lavfi", "-i", "sine=d=1.5:r=44100",
            "-c:v", "libx264", "-c:a", "pcm_s16le",
        )
        result = self.upload(source)
        self.assertEqual(result.status_code, 201, result.text)
        info = result.json()
        self.assertEqual(info["format"], "matroska")
        self.assertEqual(info["playback_kind"], "video")
        self.assertFalse(info["playback_uses_original"])
        self.assertEqual((info["streams"][0]["width"], info["streams"][0]["height"]), (320, 180))
        url = f"/media/{info['id']}"
        preview = self.client.get(f"{url}/playback", headers={"Range": "bytes=0-63"})
        self.assertEqual(preview.status_code, 206)
        self.assertEqual(preview.headers["content-type"], "video/mp4")
        self.assertEqual(self.client.get(f"{url}/waveform").status_code, 409)

        result = self.client.post(f"{url}/convert/speech")
        self.assertEqual(result.status_code, 200, result.text)
        prepared = self.client.get(f"{url}/download/speech")
        with wave.open(io.BytesIO(prepared.content)) as audio:
            self.assertEqual((audio.getframerate(), audio.getnchannels(), audio.getsampwidth()), (16000, 1, 2))
            self.assertAlmostEqual(audio.getnframes() / 16000, info["duration_seconds"], places=3)
            self.assertFalse(any(audio.readframes(10000)))
            audio.setpos(16000)
            self.assertTrue(any(audio.readframes(4000)))
            audio.setpos(44000)
            self.assertFalse(any(audio.readframes(1000)))
        waveform = self.client.get(f"{url}/waveform")
        self.assertEqual(waveform.status_code, 200)
        self.assertEqual(waveform.json()["interval_ms"], 20)
        peaks = b64decode(waveform.json()["peaks"])
        self.assertEqual(len(peaks), 300)
        self.assertFalse(any(peaks[:60]))
        self.assertTrue(any(peaks[100:200]))
        self.assertFalse(any(peaks[-30:]))
        with patch.object(media, "speech_peaks", side_effect=AssertionError("Should use cached peaks")):
            self.assertEqual(self.client.get(f"{url}/waveform").json(), waveform.json())
        self.assertEqual((media.media_folder(UUID(info["id"])) / "source").read_bytes(), source.read_bytes())

    def test_conversion_failure_keeps_original_and_allows_retry(self):
        source = self.generate("source.wav", "-f", "lavfi", "-i", "sine=d=1")
        imported = self.upload(source).json()
        url = f"/media/{imported['id']}"
        with patch.object(media, "run_tool", side_effect=HTTPException(422, "Audio conversion failed.")):
            self.assertEqual(self.client.post(f"{url}/convert/speech").status_code, 422)
        self.assertEqual(self.client.get(f"{url}/download/speech").status_code, 404)
        self.assertEqual(self.client.get(f"{url}/playback").content, source.read_bytes())
        self.assertEqual(self.client.post(f"{url}/convert/speech").status_code, 200)

    def test_rejects_text_with_media_extension_and_cleans_staging(self):
        path = self.folder / "invalid.mp4"
        path.write_text("not media", encoding="utf-8")
        self.assertEqual(self.upload(path).status_code, 422)
        self.assertEqual(list((self.root / ".staging").iterdir()), [])

    def test_remaining_supported_input_formats(self):
        for extension, codec, expected in [
            ("mp3", "libmp3lame", "mp3"), ("m4a", "aac", "m4a"), ("aac", "aac", "aac"),
            ("flac", "flac", "flac"), ("ogg", "libvorbis", "ogg"),
        ]:
            with self.subTest(extension=extension):
                path = self.generate(f"audio.{extension}", "-f", "lavfi", "-i", "sine=d=1", "-c:a", codec)
                response = self.upload(path)
                self.assertEqual(response.status_code, 201, response.text)
                self.assertEqual(response.json()["format"], expected)
        for extension, codec in [("mp4", "libx264"), ("mov", "libx264"), ("webm", "libvpx-vp9")]:
            with self.subTest(extension=extension):
                path = self.generate(f"video.{extension}", "-f", "lavfi", "-i",
                                     "testsrc2=size=160x90:rate=12:d=1", "-an", "-c:v", codec)
                response = self.upload(path)
                self.assertEqual(response.status_code, 201, response.text)
                self.assertEqual(response.json()["format"], extension)
                no_audio = self.client.post(f"/media/{response.json()['id']}/convert/speech")
                self.assertEqual(no_audio.status_code, 422)
