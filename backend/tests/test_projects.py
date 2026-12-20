import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from docx import Document
from fastapi.testclient import TestClient

from app import media, projects
from app.documents import assemble
from app.main import app


class ProjectTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.root = directory / "media"
        self.enterContext(patch.object(media, "MEDIA_ROOT", self.root))
        self.database = directory / "projects.sqlite3"
        self.enterContext(patch.object(projects, "DATABASE", self.database))
        self.enterContext(patch.object(projects, "metadata", return_value=SimpleNamespace(duration_seconds=10)))
        self.client = self.enterContext(TestClient(app, base_url="http://localhost", client=("127.0.0.1", 1234)))

    def create(self, title="Project"):
        response = self.client.post("/projects", json={"title": title})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def managed_import(self):
        identifier = uuid4()
        folder = self.root / identifier.hex
        folder.mkdir(parents=True)
        (folder / "metadata.json").write_text(json.dumps({"id": str(identifier)}))
        (folder / "source").write_bytes(b"recording")
        (folder / "audio-speech.wav").write_bytes(b"converted")
        return str(identifier), folder

    def test_delete_only_removes_last_reference(self):
        identifier, folder = self.managed_import()
        _, unrelated = self.managed_import()
        payload = {"title": "Shared", "media_id": identifier,
                   "segments": [{"id": "a", "start_ms": 0, "end_ms": 1000, "included": True}]}
        first, second = [self.client.post("/projects", json=payload).json()["id"] for _ in range(2)]
        self.assertEqual(self.client.delete(f"/projects/{first}").json()["removed"], [])
        self.assertEqual(self.client.get(f"/projects/{first}").status_code, 404)
        self.assertEqual(self.client.delete(f"/projects/{first}").status_code, 404)
        self.assertTrue((folder / "source").exists())
        self.assertEqual(self.client.get(f"/projects/{second}").json()["segments"][0]["id"], "a")
        self.assertEqual(self.client.delete(f"/projects/{second}").json()["removed"], [identifier])
        self.assertFalse(folder.exists())
        self.assertTrue(unrelated.exists())
        self.assertEqual(self.client.get("/projects").json(), [])

    def test_storage_totals_and_cleanup_are_scoped_to_managed_imports(self):
        identifier, kept = self.managed_import()
        orphan, unused = self.managed_import()
        original = self.database.parent / "original.wav"
        original.write_bytes(b"original")
        staging = self.root / ".staging"
        staging.mkdir()
        (staging / "source").write_bytes(b"active")
        unknown = self.root / uuid4().hex
        unknown.mkdir()
        (unknown / "source").write_bytes(b"unknown")
        with projects.connect() as db:
            db.execute("INSERT INTO inference_settings VALUES ('test', '{}')")
        self.client.post("/projects", json={"title": "Keep", "media_id": identifier}).raise_for_status()
        size = sum(f.stat().st_size for f in kept.iterdir())
        url = "/projects/storage/media"
        usage = self.client.get(url).json()
        self.assertEqual(usage["total_bytes"], 2 * size)
        self.assertEqual(usage["unused_bytes"], size)
        self.assertEqual(self.client.post(url + "/cleanup").json()["removed"], [orphan])
        self.assertFalse(unused.exists())
        self.assertTrue(kept.exists())
        self.assertEqual(original.read_bytes(), b"original")
        self.assertTrue((unknown / "source").exists())
        self.assertTrue((staging / "source").exists())
        self.assertEqual(self.client.get(url).json()["total_bytes"], size)
        self.assertEqual(self.client.post(url + "/cleanup").json()["removed"], [])
        with projects.connect() as db:
            self.assertEqual(db.execute("SELECT settings FROM inference_settings WHERE provider_id='test'").fetchone()[0], "{}")

    def test_create_update_reopen_and_isolation(self):
        first = self.create("One")
        second = self.create("Two")
        media = str(uuid4())
        transcript = {"media_id": media, "segment_id": "s1", "start_ms": 0, "end_ms": 1000,
                      "provider": "hohe", "model": "model", "text": "ሰላም",
                      "duration_seconds": 1, "processing_seconds": 0.4,
                      "input_tokens": None, "output_tokens": None}
        payload = {"revision": 1, "title": "One edited", "media_id": media, "default_provider": "hohe",
                   "segments": [{"id": "s1", "start_ms": 0, "end_ms": 1000, "included": True,
                                 "provider": "gemini", "transcript": transcript}]}
        response = self.client.put(f"/projects/{first['id']}", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["revision"], 2)
        with TestClient(app, base_url="http://localhost", client=("127.0.0.1", 1234)) as reopened:
            restored = reopened.get(f"/projects/{first['id']}").json()
        self.assertEqual(restored["segments"][0]["transcript"], transcript)
        self.assertEqual(restored["media_id"], media)
        self.assertEqual(self.client.get(f"/projects/{second['id']}").json(), second)
        self.assertEqual(len(self.client.get("/projects").json()), 2)
        self.assertEqual(self.client.put(f"/projects/{first['id']}", json=payload).status_code, 409)

        payload["revision"] = 2
        payload["segments"][0]["end_ms"] = 1200
        self.assertEqual(self.client.put(f"/projects/{first['id']}", json=payload).status_code, 422)
        payload["segments"][0]["transcript"] = None
        self.assertIsNone(self.client.put(f"/projects/{first['id']}", json=payload).json()["segments"][0]["transcript"])

    def test_invalid_requests_and_missing_project(self):
        project = self.create()
        url = f"/projects/{project['id']}"
        for payload in [
            {"title": ""},
            {"title": "ok", "api_key": "secret"},
            {"title": "ok", "selections": []},
            {"title": "ok", "queue": []},
            {"title": "ok", "segments": [{"id": "s", "start_ms": 0, "end_ms": 1, "included": True}]},
            {"title": "ok", "media_id": str(uuid4()), "segments": [
                {"id": "s", "start_ms": 0, "end_ms": 10001, "included": True}]},
        ]:
            with self.subTest(payload=payload):
                self.assertEqual(self.client.post("/projects", json=payload).status_code, 422)
        self.assertEqual(self.client.put(url, json={"title": "new"}).status_code, 422)
        self.assertEqual(self.client.get(f"/projects/{uuid4()}").status_code, 404)
        self.assertEqual(self.client.put(f"/projects/{uuid4()}", json={"title": "x", "revision": 1}).status_code, 404)
        self.assertEqual(self.client.get("/projects/not-a-uuid").status_code, 422)

    def test_competing_updates(self):
        project = self.create()
        def update(title):
            return self.client.put(f"/projects/{project['id']}", json={"title": title, "revision": 1}).status_code
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(update, ["A", "B"])), [200, 409])
        self.assertEqual(self.client.get(f"/projects/{project['id']}").json()["revision"], 2)

    def test_upgrade_database_without_document_settings(self):
        project = self.create("Legacy")
        with projects.connect() as db:
            db.execute("ALTER TABLE projects DROP COLUMN document")
        projects.initialize()
        url = "/projects/" + project["id"]
        self.assertEqual(self.client.get(url).json(), project)
        settings = {**project["document"], "author": "Writer"}
        self.client.put(url, json={"revision": 1, "title": "Legacy", "document": settings})
        projects.initialize()
        updated = self.client.put(url, json={"revision": 2, "title": "Renamed"})
        self.assertEqual(updated.json()["document"], settings)

    def test_export_persisted_revision_and_formats(self):
        media = str(uuid4())
        project = self.create("ሰላም")
        url = "/projects/" + project["id"]
        self.assertEqual(project["document"]["title"], "ሰላም")
        self.assertEqual(self.client.get(url + "/export?revision=1").status_code, 422)

        def segment(i, text, correction=None, state="reviewed", included=True):
            result = dict(media_id=media, segment_id=str(i), start_ms=i*1000, end_ms=i*1000+1000,
                          provider="hohe", model="model", text=text, duration_seconds=1,
                          processing_seconds=1, input_tokens=None, output_tokens=None)
            return dict(id=str(i), start_ms=i*1000, end_ms=i*1000+1000, included=included,
                        transcript=result if text else None, corrected_text=correction,
                        review_state=state if text else None)

        segments = [segment(0, "excluded", included=False), segment(1, "old", "ዓለም\n\nሰላም"),
                    segment(2, "hidden", ""), segment(3, "pending", state="in_review"), segment(4, "")]
        options = dict(title="ሰላም *Title*", author="", timestamps=False, inclusion="reviewed", format="txt")
        payload = dict(title="Project", media_id=media, segments=segments, document=options)
        self.assertEqual(assemble({**payload, "segments": segments[::-1]}).sections,
                         [("", "ዓለም\n\nሰላም"), ("", "")])
        for revision, fmt in enumerate(("txt", "md", "docx"), 1):
            options["format"] = fmt
            if revision > 1:
                options.update(author="Author", timestamps=True, inclusion="all")
            saved = self.client.put(url, json={**payload, "revision": revision})
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertEqual(self.client.get(url).json()["document"], options)
            self.assertEqual(self.client.get(f"{url}/export?revision={revision}").status_code, 409)
            response = self.client.get(f"{url}/export?revision={revision+1}")
            self.assertEqual(response.status_code, 200)
            self.assertTrue(response.headers["content-disposition"].endswith("." + fmt))
            if fmt == "docx":
                file = Document(BytesIO(response.content))
                self.assertEqual(file.paragraphs[0].style.name, "Title")
                text = "\n".join(p.text for p in file.paragraphs)
            else:
                text = response.content.decode("utf8")
            if fmt == "md":
                self.assertTrue(text.startswith(r"# ሰላም \*Title\*"))
            for word in ("ዓለም", "ሰላም"):
                self.assertIn(word, text)
            for word in ("hidden", "excluded", "old"):
                self.assertNotIn(word, text)
            for word in ("Author", "pending", "00:00:01.000"):
                self.assertEqual(word in text, revision > 1)

        options.update(format="pdf", pdf_font_size=14, pdf_line_spacing=1.75)
        saved = self.client.put(url, json={**payload, "revision": 4})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(self.client.get(url).json()["document"], options)
        pdf = self.client.get(url + "/export?revision=5")
        self.assertEqual(pdf.headers["content-type"], "application/pdf")
        self.assertTrue(pdf.content.startswith(b"%PDF-"))
        self.assertIn(b"/FontFile2", pdf.content)
        self.assertIn(b"/ToUnicode", pdf.content)

    def test_legacy_transcript_review_persists_across_restart(self):
        project = self.create()
        media = str(uuid4())
        result = {"media_id": media, "segment_id": "s", "start_ms": 0, "end_ms": 1000,
                  "provider": "hohe", "model": "model", "text": "original",
                  "duration_seconds": 1, "processing_seconds": 0.5, "input_tokens": None, "output_tokens": None}
        payload = {"title": "Project", "media_id": media, "revision": 1,
                   "segments": [{"id": "s", "start_ms": 0, "end_ms": 1000, "included": True, "transcript": result}]}
        response = self.client.put(f"/projects/{project['id']}", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["segments"][0]["review_state"], "transcribed")
        payload["revision"] = 2
        payload["segments"][0]["alternatives"] = {"gemini": {
            "transcript": dict(result, provider="gemini", text="another", input_tokens=12),
            "corrected_text": "edited", "review_state": "in_review", "highlights": [{"start": 1, "end": 3}]}}
        payload["segments"][0]["highlights"] = [{"start": 0, "end": 2}]
        payload["segments"][0].update(corrected_text="ሰላም", review_state="reviewed")
        self.assertEqual(self.client.put(f"/projects/{project['id']}", json=payload).status_code, 200)
        with TestClient(app, base_url="http://localhost", client=("127.0.0.1", 1234)) as reopened:
            segment = reopened.get(f"/projects/{project['id']}").json()["segments"][0]
        self.assertEqual(segment["transcript"]["text"], "original")
        self.assertEqual(segment["corrected_text"], "ሰላም")
        self.assertEqual(segment["alternatives"], payload["segments"][0]["alternatives"])
        self.assertEqual(segment["highlights"], [{"start": 0, "end": 2}])
        self.assertEqual(segment["review_state"], "reviewed")
        payload["revision"] = 3
        payload["segments"][0]["review_state"] = "unknown"
        self.assertEqual(self.client.put(f"/projects/{project['id']}", json=payload).status_code, 422)

    def test_old_database_segment_without_review_fields(self):
        project = self.create()
        media = str(uuid4())
        result = {"media_id": media, "segment_id": "s", "start_ms": 0, "end_ms": 1000,
                  "provider": "hohe", "model": "model", "text": "old",
                  "duration_seconds": 1, "processing_seconds": 0.5, "input_tokens": None, "output_tokens": None}
        segment = {"id": "s", "start_ms": 0, "end_ms": 1000, "included": True,
                   "provider": None, "transcript": result}
        with projects.connect() as db:
            db.execute("UPDATE projects SET media_id=?, segments=? WHERE id=?",
                       (media, json.dumps([segment]), project["id"]))
        response = self.client.get(f"/projects/{project['id']}")
        self.assertNotIn("review_state", response.json()["segments"][0])
        update = {"title": "Project", "media_id": media, "revision": 1, "segments": response.json()["segments"]}
        saved = self.client.put(f"/projects/{project['id']}", json=update)
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()["segments"][0]["review_state"], "transcribed")
        self.assertIsNone(saved.json()["segments"][0]["corrected_text"])
