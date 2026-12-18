import tempfile
import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from app import projects
from app.main import app


class ProjectTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.database = directory / "projects.sqlite3"
        self.enterContext(patch.object(projects, "DATABASE", self.database))
        self.enterContext(patch.object(projects, "metadata", return_value=SimpleNamespace(duration_seconds=10)))
        self.client = self.enterContext(TestClient(app, base_url="http://localhost", client=("127.0.0.1", 1234)))

    def create(self, title="Project"):
        response = self.client.post("/projects", json={"title": title})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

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
        payload["segments"][0].update(corrected_text="ሰላም", review_state="reviewed")
        self.assertEqual(self.client.put(f"/projects/{project['id']}", json=payload).status_code, 200)
        with TestClient(app, base_url="http://localhost", client=("127.0.0.1", 1234)) as reopened:
            segment = reopened.get(f"/projects/{project['id']}").json()["segments"][0]
        self.assertEqual(segment["transcript"]["text"], "original")
        self.assertEqual(segment["corrected_text"], "ሰላም")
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
