# Local API

## Projects

Project storage is available through loopback-only endpoints.

- `POST /projects` creates a project and returns HTTP 201.
- `GET /projects` lists projects, newest update first.
- `GET /projects/{id}` retrieves a project.
- `PUT /projects/{id}` replaces its content using the supplied `revision`.
- `GET /projects/{id}/export?revision=N` downloads the saved revision using
  its format and a UTF-8 attachment filename. A stale revision returns 409,
  a missing project returns 404 and an empty selection returns 422.

Create and update accept an optional `document` object. Omitting it on
update preserves existing settings. Older projects use the project title
and the following defaults (shown for a project named Interview).

```json
{"title":"Interview","author":"","inclusion":"reviewed","timestamps":false,"format":"txt"}
```

The document title is required inside this object. Title and author can
each contain up to 200 characters. A blank title falls back to the project
title and a blank author is omitted. Use `reviewed` or `all` for inclusion
and `txt`, `md` or `docx` for UTF-8 plain text, UTF-8 Markdown or Word.

Create and update bodies have `title`, optional `media_id`, optional
`default_provider` (gemini, saarai or hohe, default saarai), and a
`segments` array. Updates additionally require the current integer
`revision`. A successful update increments the revision. A stale revision
returns 409, a missing project or media returns 404, and malformed input
returns 422. The response includes the UUID `id`, UTC `created_at` and
`updated_at`, revision and the content fields.

Each segment has a unique string `id`, integer `start_ms` and `end_ms`,
boolean `included`, optional provider override `provider`, and optional
`transcript`. Optional `corrected_text` holds human edits separately from
the original transcript text. Optional `review_state` is `transcribed`,
`in_review`, or `reviewed`. Both are null without a transcript. Older
records without these fields are interpreted as uncorrected and transcribed.
Segments must be ordered, non-overlapping and within the
associated media duration. A transcript contains the transcription endpoint's
response fields and must match the project media, segment ID and boundaries.
Send a null transcript after changing its media or boundaries. Unknown
fields, including credentials, selections and request queues, are rejected.

```json
{"title":"Interview","media_id":null,"default_provider":"saarai","segments":[]}
```

Updates use the same shape with an additional field such as `"revision": 1`.
Clients must handle 409 explicitly and avoid silently overwriting newer data.

Use http://127.0.0.1:8000 directly or the Vite proxy at /api. GET /health
returns {"status":"ok"}. Media and transcription routes require loopback
clients, hosts and local origins. Cross-site requests are rejected.
See [interactive schemas](http://127.0.0.1:8000/docs) while FastAPI runs.

## Media

| Method and path | Result |
| --- | --- |
| `POST /media/upload?filename=…` | Import an `application/octet-stream` file and return metadata |
| `POST /media/youtube` | Import a single video from the JSON field `url` |
| `GET /media/{id}` | Inspect media metadata and streams |
| `POST /media/{id}/convert/{output}` | Prepare `speech` or convert to `wav`, `mp3`, `m4a`, or `flac` |
| `GET /media/{id}/playback` | Stream a preview with byte-range support |
| `GET /media/{id}/download/{output}` | Download prepared or converted audio |
| `GET /media/{id}/waveform` | Get compact waveform peaks from the prepared speech WAV |

Upload and YouTube import return HTTP 201 with the same JSON as metadata.
Fields include id (UUID), name, source (local or youtube), duration_seconds,
size_bytes, format, streams, playback_kind, playback_mime and playback_uses_original.
Streams contain index, kind, codec and optional channels, sample_rate, width and
height. YouTube requires a single HTTPS video URL.

Conversion returns media_id, output, format and size_bytes. Prepare speech
before waveform or transcription requests. Waveform returns interval_ms (20)
and peaks (base64 signed 8-bit minimum/maximum pairs). Playback and download
also accept HEAD.

Example using a local WAV in a POSIX shell. Replace MEDIA_ID with the returned id.

```sh
curl --data-binary @sample.wav -H 'Content-Type: application/octet-stream' \
  'http://127.0.0.1:8000/media/upload?filename=sample.wav'
curl -X POST http://127.0.0.1:8000/media/MEDIA_ID/convert/speech
```

## Discover providers

`GET /providers` returns a JSON array with one entry each for `gemini`,
`hohe` and `saarai`. Use `id` in project and transcription requests.
`model_id` identifies the actual model. Cloud revisions are null for Gemini.
The endpoint accepts loopback requests only and requires no credentials.

Example array entry

```json
{
  "id": "gemini",
  "display_name": "Gemini",
  "model_id": "gemini-transcribe-1",
  "provider_type": "cloud",
  "model_revision": null,
  "capabilities": {
    "download": "unsupported",
    "preload": "unsupported",
    "unload": "unsupported",
    "device_selection": "unsupported",
    "api_key_configuration": "implemented",
    "connection_test": "planned",
    "advanced_inference": "unsupported"
  }
}
```

Each capability is `implemented` (available today), `planned` (intended
for future support) or `unsupported` (outside the provider's current plan).
Implemented configuration uses backend environment variables only
(`STT_DEVICE` locally and `GEMINI_API_KEY` or `GOOGLE_API_KEY` for Gemini).
Both local providers have planned download, preload, unload and advanced
inference controls. Automatic downloads during transcription still work.
Discovery reports no installation, credential or connectivity status.

## Transcribe one segment through the API

Use `POST /transcriptions` directly on the loopback FastAPI server. Open
`http://127.0.0.1:8000/docs` to try the endpoint. Import media and prepare
its transcription WAV first. Substitute its media ID and the segment's
actual start and end times.

```json
{
  "media_id": "00000000-0000-0000-0000-000000000000",
  "segment_id": "segment-1",
  "start_ms": 1250,
  "end_ms": 18750,
  "provider": "hohe"
}
```

Choose `gemini`, `saarai`, or `hohe`. The interval includes the start
and excludes the end. The segment ID is a caller-supplied identifier echoed
in the result. HTTP 200 returns the request fields plus `model`, `text`,
`duration_seconds`, `processing_seconds`, `input_tokens`, and
`output_tokens`. Token counts are null when the provider supplies none.
Processing time uses the provider's existing measurement and excludes
endpoint extraction. Local timing also excludes model loading.

Send JSON with a nonblank segment_id of at most 128 characters. Times are
integer milliseconds with 0 <= start_ms < end_ms within the prepared audio.
The transcription and YouTube JSON bodies are limited to 4096 bytes.

## Errors

Read the JSON detail field, which may be a message or a list of validation
issues. Correct the request before retrying a validation failure.

- 403 indicates a rejected host, client or origin. 404 indicates missing media or output.
- 408 indicates an interrupted upload, 413 an oversized request and 415 an incorrect upload content type.
- 409 requires speech preparation. 422 covers invalid fields, audio or ranges.
- 429 indicates busy transcription slots or Gemini quota limits. Wait before retrying.
- 502 covers provider or download failures. 503 includes busy media workers,
  missing tools, unavailable models and missing or denied credentials.
- 504 indicates a tool timeout. For 507 check storage permissions and free space.
